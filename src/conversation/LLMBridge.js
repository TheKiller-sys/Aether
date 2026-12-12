// src/conversation/LLMBridge.js
// V1.2 — Root cause fix: transient retry + circuit breaker tuning.
//
//   · call() wrapper con retry exponencial sobre _callOnce().
//     Errores 5xx/429/408/network → retry hasta agotar
//     LLM_TRANSIENT_RETRY_MAX_TOTAL_MS (default 4h).
//   · Circuit breaker: backoff diferencial (transient 30s→5min, fatal 1s→15s).
//   · _soonestProbeMs() para esperar el probe time si todo está open.
//   · Errores clasificados con _transient en _fetchJSON.
//   · _callGoogle para Google AI Studio (claves AQ. + x-goog-api-key).
//   · hasCredentials() acepta 'google' y 'gemini'.

import { tuning } from '../config/tuning.js';
import { envBool } from '../config/tuning/env.js';
import { containsToolMarkup, normalizeToolCalls } from './LLMResponseNormalizer.js';

function _log(level, msg) {
    if (process.env.AETHER_LOG_QUIET === '1' && level !== 'error') return;
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '🔌';
    try { console.log(`${prefix} [llm] ${msg}`); }
    catch (_) {}
}

function _contentText(c) {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
        return c.filter(p => p && p.type === 'text' && typeof p.text === 'string')
            .map(p => p.text).join('');
    }
    return '';
}

function _normalizeFinishReason(reason) {
    if (reason === null || reason === undefined || reason === '') return null;
    const value = String(reason).trim().toLowerCase();
    if (/^(?:length|max[_ -]?tokens|token[_ -]?limit)$/.test(value)) return 'length';
    if (/^(?:stop|end_turn|stop_sequence|end_of_turn)$/.test(value)) return 'stop';
    if (/^(?:tool_calls?|tool_use|function_call)$/.test(value)) return 'tool_calls';
    if (/^(?:content_filter|safety|recitation)$/.test(value)) return 'content_filter';
    return value;
}

const TRANSIENT_RETRY = {
    enabled: process.env.LLM_TRANSIENT_RETRY_ENABLED !== 'false',
    maxTotalMs: Number(process.env.LLM_TRANSIENT_RETRY_MAX_TOTAL_MS) || 4 * 60 * 60 * 1000,
    initialBackoffMs: Number(process.env.LLM_TRANSIENT_RETRY_INITIAL_BACKOFF_MS) || 5000,
    maxBackoffMs: Number(process.env.LLM_TRANSIENT_RETRY_MAX_BACKOFF_MS) || 60000,
};
const ROLE_STRICT = envBool('LLM_ROLE_STRICT', false);

// P0-LLM-1 · Los modelos de razonamiento rechazan max_tokens/temperature.
const REASONING_MODEL_RE = /^(?:o[1-9]|gpt-5|gpt-6|codex|gpt-oss)/i;
const PARAM_QUARANTINE_MS = Number(process.env.LLM_PARAM_QUARANTINE_MS) || 10 * 60 * 1000;

class ProviderEndpoint {
    constructor(spec) {
        this.name = spec.name || 'default';
        this.baseUrl = String(spec.baseUrl || '').replace(/\/$/, '');
        this.apiKey = spec.apiKey || null;
        this.legacy = spec.legacy === true;
        this.legacyReason = spec.legacyReason || null;
        this.model = spec.model || 'gpt-4o';
        this.provider = spec.provider || 'openai';
        this.isCloud = spec.isCloud !== undefined
            ? spec.isCloud
            : (this.provider === 'ollama' ? /ollama\.com/i.test(this.baseUrl) : true);
        const declared = Array.isArray(spec.roles) ? spec.roles
            : (spec.role ? [spec.role] : ['*']);
        this.roles = new Set(declared.map(r => String(r).trim().toLowerCase()).filter(Boolean));
        if (this.roles.size === 0) this.roles.add('*');
        this.timeoutMs = Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : null;
        this.vision = spec.vision === true;   // endpoint multimodal
        // P0-LLM-1: negociación de parámetros por modelo, configurable y auto-detectable.
        this.reasoningModel = spec.reasoningModel !== undefined
            ? spec.reasoningModel === true
            : REASONING_MODEL_RE.test(String(this.model));
        this.useCompletionTokens = spec.useCompletionTokens !== undefined
            ? spec.useCompletionTokens === true
            : this.reasoningModel;
        this.supportsTemperature = spec.supportsTemperature !== undefined
            ? spec.supportsTemperature === true
            : !this.reasoningModel;
        this._disabledParams = new Set();   // params rechazados en runtime (auto-curación)

        this._circuitState = 'closed';
        this._consecutiveFailures = 0;
        this._lastError = null;
        this._lastErrorAt = 0;
        this._nextProbeAt = 0;
        this._backoffMs = 1000;
        this._backoffStep = 0;

        this.metrics = {
            totalCalls: 0,
            successful: 0,
            failed: 0,
            totalLatencyMs: 0,
            circuitOpens: 0,
        };
    }

    hasCredentials() {
        if (this.provider === 'openai') return !!this.apiKey;
        if (this.provider === 'deepseek') return !!this.apiKey;
        if (this.provider === 'anthropic') return !!this.apiKey;
        if (this.provider === 'google' || this.provider === 'gemini') return !!this.apiKey;
        if (this.provider === 'ollama') return this.isCloud ? !!this.apiKey : true;
        return false;
    }

    servesRole(role) {
        return !role || this.roles.has('*') || this.roles.has(String(role).toLowerCase());
    }

    get rolesList() { return [...this.roles].sort(); }

    isAvailable() {
        const now = Date.now();
        if (this._circuitState === 'closed') return true;
        if (this._circuitState === 'open') {
            if (now >= this._nextProbeAt) {
                this._circuitState = 'half-open';
                _log('info', `endpoint ${this.name}: circuit OPEN → HALF_OPEN (probe)`);
                return true;
            }
            return false;
        }
        return true;
    }

    recordSuccess(latencyMs) {
        this.metrics.successful++;
        this.metrics.totalLatencyMs += latencyMs;
        this._consecutiveFailures = 0;
        this._backoffStep = 0;
        if (this._circuitState !== 'closed') {
            _log('ok', `endpoint ${this.name}: circuit ${this._circuitState} → CLOSED`);
        }
        this._circuitState = 'closed';
        this._backoffMs = 1000;
    }

    recordFailure(error, kind = 'generic', isTransient = false) {
        this.metrics.failed++;
        this._consecutiveFailures++;
        this._lastError = error?.message || String(error);
        this._lastErrorAt = Date.now();

        if (this._circuitState === 'half-open' || this._consecutiveFailures >= 3) {
            const wasOpen = this._circuitState === 'open';
            this._circuitState = 'open';

            const baseMs = isTransient ? 30000 : 1000;
            const capMs = isTransient ? 300000 : 15000;
            const stepMs = Math.min(baseMs * Math.pow(2, this._backoffStep), capMs);
            this._nextProbeAt = Date.now() + stepMs;
            this._backoffStep = Math.min(this._backoffStep + 1, 10);

            if (!wasOpen) {
                this.metrics.circuitOpens++;
                _log('warn',
                    `endpoint ${this.name}: circuit CLOSED → OPEN ` +
                    `(backoff=${Math.round(stepMs / 1000)}s, kind=${kind}, transient=${isTransient})`
                );
            }
        }
    }

    // P0-LLM-2: un 400 de configuración no debe reintentarse cada 5s.
    quarantine(ms = PARAM_QUARANTINE_MS, reason = 'config_error') {
        this._circuitState = 'open';
        this._nextProbeAt = Date.now() + ms;
        this._backoffStep = 10;
        this.metrics.circuitOpens++;
        _log('warn',
            `endpoint ${this.name}: cuarentena ${Math.round(ms / 1000)}s ` +
            `(kind=${reason}, probeAt=${new Date(this._nextProbeAt).toISOString()})`);
    }

    toJSON() {
        return {
            name: this.name,
            provider: this.provider,
            model: this.model,
            baseUrl: this.baseUrl,
            hasApiKey: !!this.apiKey,
            isCloud: this.isCloud,
            roles: this.rolesList,
            timeoutMs: this.timeoutMs,
            vision: this.vision,
            useCompletionTokens: this.useCompletionTokens,
            supportsTemperature: this.supportsTemperature,
            disabledParams: [...this._disabledParams],
            circuitState: this._circuitState,
            consecutiveFailures: this._consecutiveFailures,
            lastError: this._lastError,
            lastErrorAt: this._lastErrorAt || null,
            metrics: { ...this.metrics },
        };
    }
}

export class LLMBridge {
    constructor() {
        this.endpoints = this._buildEndpoints();
        this._currentIndex = 0;
        this._roleCurrent = new Map();
        this._warnedRoles = new Set();
        this.timeoutMs = tuning('llm.timeoutMs', 90000);
        this.maxResponseChars = tuning('llm.maxResponseChars', 12000);
        this.maxResponseTokens = tuning('llm.maxResponseTokens', 100000);

        this.metrics = {
            totalCalls: 0, successful: 0, failed: 0,
            totalLatencyMs: 0,
            circuitOpens: 0, circuitCloses: 0,
            endpointSwitches: 0,
            transientRetries: 0, transientRetriesResolved: 0, transientRetriesExhausted: 0,
            lastSuccessAt: null, lastFailureAt: null,
        };

        const hasCloud = this.endpoints.some(e => e.isCloud);
        const mode = hasCloud ? 'cloud' : 'local';
        _log('ok', `LLMBridge V1.2 · ${this.endpoints.length} endpoint(s) [${mode}]`);
        for (const ep of this.endpoints) {
            _log('info',
                `· ${ep.name} · ${ep.provider}/${ep.model} · ` +
                `${ep.hasCredentials() ? 'key OK' : 'sin key'}` +
                `${ep.legacy ? ` · [LEGACY: ${ep.legacyReason}]` : ''}`
            );
        }
        for (const [role, status] of Object.entries(this.getRoleStatus())) {
            if (status.assigned.length > 0) {
                _log('info', `role ${role.padEnd(8)} → ${status.assigned.join(' → ')}`
                    + (status.strict ? ' [strict]' : ' [fallback]'));
            } else {
                _log('warn', `role ${role.padEnd(8)} → SIN ENDPOINT (fallback: `
                    + `${(status.fallbackTo || []).join(', ') || 'ninguno'})`);
            }
        }
        if (TRANSIENT_RETRY.enabled) {
            _log('info',
                `transient retry: ON · budget=${Math.round(TRANSIENT_RETRY.maxTotalMs / 60000)}min · ` +
                `backoff ${TRANSIENT_RETRY.initialBackoffMs / 1000}s → ${TRANSIENT_RETRY.maxBackoffMs / 1000}s`
            );
        }
    }

    _buildEndpoints() {
        const endpoints = [];
        if (process.env.LLM_PROVIDERS) {
            try {
                const parsed = JSON.parse(process.env.LLM_PROVIDERS);
                if (!Array.isArray(parsed)) {
                    _log('warn', 'LLM_PROVIDERS no es un array; se usa el endpoint único');
                } else {
                    parsed.forEach((p, i) => {
                        if (!p || typeof p !== 'object' || Array.isArray(p)) {
                            _log('warn', `LLM_PROVIDERS[${i}] inválido: se descarta`);
                            return;
                        }
                        if (!p.baseUrl) {
                            _log('warn', `LLM_PROVIDERS[${i}] sin baseUrl: se descarta`);
                            return;
                        }
                        const provider = p.provider || 'openai';
                        endpoints.push(new ProviderEndpoint({
                            name: p.name || `ep-${i + 1}`,
                            baseUrl: p.baseUrl,
                            apiKey: p.apiKey || (typeof p.apiKeyEnv === 'string'
                                ? process.env[p.apiKeyEnv] : null) || null,
                            model: p.model || (provider === 'deepseek' ? 'deepseek-chat' : 'gpt-4o'),
                            provider,
                            isCloud: p.isCloud,
                            roles: p.roles,
                            role: p.role,
                            timeoutMs: p.timeoutMs,
                            useCompletionTokens: p.useCompletionTokens,
                            supportsTemperature: p.supportsTemperature,
                            reasoningModel: p.reasoningModel,
                            vision: p.vision,
                        }));
                    });
                    if (endpoints.length === 0) {
                        _log('error', 'LLM_PROVIDERS declarado pero ningún endpoint válido: se usa el endpoint único');
                    }
                }
            } catch (err) {
                _log('error', `LLM_PROVIDERS parse error: ${err.message}`);
            }
        }
        if (endpoints.length === 0) {
            if (!process.env.LLM_PROVIDERS && !process.env.LLM_PROVIDER) {
                _log('warn',
                    'LLM_PROVIDERS no definido y LLM_PROVIDER ausente: se crea el endpoint ' +
                    'único "default". Verifica que el proceso cargue .env ' +
                    '(npm start / npm run dev con --env-file) o que Docker propague LLM_PROVIDERS.'
                );
            }
            const provider = process.env.LLM_PROVIDER || 'openai';
            const apiKey = process.env.LLM_API_KEY || null;
            const model = process.env.LLM_MODEL
                || (provider === 'deepseek' ? 'deepseek-chat'
                    : provider === 'anthropic' ? 'claude-3-5-sonnet-20241022'
                    : provider === 'ollama' ? 'qwen2.5-coder:14b'
                    : 'gpt-4o');

            let baseUrl;
            if (provider === 'openai') baseUrl = process.env.LLM_BASE_URL || 'https://api.openai.com/v1';
            else if (provider === 'deepseek') baseUrl = process.env.LLM_BASE_URL || 'https://api.deepseek.com';
            else if (provider === 'anthropic') baseUrl = process.env.LLM_BASE_URL || 'https://api.anthropic.com';
            else if (provider === 'google' || provider === 'gemini') baseUrl = process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com';
            else baseUrl = process.env.LLM_BASE_URL || 'http://localhost:11434';

            endpoints.push(new ProviderEndpoint({
                name: 'default',
                baseUrl, apiKey, model, provider,
                legacy: true,
                legacyReason: process.env.LLM_PROVIDERS
                    ? 'LLM_PROVIDERS inválido/vacío'
                    : 'LLM_PROVIDERS ausente',
            }));
        }
        return endpoints;
    }

    _currentEndpoint() {
        if (this.endpoints.length === 0) return null;
        return this.endpoints[Math.min(this._currentIndex, this.endpoints.length - 1)];
    }

    _selectEndpointOrder(role = null) {
        const wanted = role ? String(role).toLowerCase() : null;
        const pool = wanted ? this.endpoints.filter(ep => ep.servesRole(wanted)) : this.endpoints;
        if (wanted && pool.length === 0 && !this._warnedRoles.has(wanted)) {
            this._warnedRoles.add(wanted);
            _log('warn', `rol "${wanted}" sin endpoint dedicado en LLM_PROVIDERS`);
        }
        const current = wanted
            ? pool.find(ep => ep.name === this._roleCurrent.get(wanted)) || pool[0]
            : this._currentEndpoint();
        const order = [];
        if (current && current.hasCredentials() && current.isAvailable()) order.push(current);
        for (const ep of pool) {
            if (ep !== current && ep.hasCredentials() && ep.isAvailable()) order.push(ep);
        }
        return order;
    }

    _soonestProbeMs(role = null, vision = false) {
        const now = Date.now();
        const wanted = role ? String(role).toLowerCase() : null;
        const eligible = this.endpoints.filter(ep => {
            if (!ep.hasCredentials()) return false;
            if (vision && !ep.vision) return false;
            if (wanted && !ep.servesRole(wanted) && ROLE_STRICT) return false;
            return true;
        });
        if (eligible.length === 0) return 0;
        let soonest = Infinity;
        for (const ep of eligible) {
            if (ep._circuitState === 'closed' || ep._circuitState === 'half-open') return 0;
            if (ep._circuitState === 'open') {
                soonest = Math.min(soonest, Math.max(0, ep._nextProbeAt - now));
            }
        }
        return soonest === Infinity ? 0 : soonest;
    }

    isConfigured() {
        return this.endpoints.length > 0 && this.endpoints.some(e => e.hasCredentials());
    }

    getRoleStatus() {
        const roles = new Set(['analyst', 'executor', 'chat']);
        for (const ep of this.endpoints) {
            for (const role of ep.roles) if (role !== '*') roles.add(role);
        }
        const out = {};
        for (const role of [...roles].sort()) {
            const serving = this.endpoints.filter(ep => ep.servesRole(role));
            out[role] = {
                assigned: serving.map(ep => ep.name),
                withCredentials: serving.filter(ep => ep.hasCredentials()).map(ep => ep.name),
                available: serving.some(ep => ep.hasCredentials() && ep.isAvailable()),
                strict: ROLE_STRICT,
                fallbackTo: serving.length === 0
                    ? this.endpoints.filter(ep => ep.hasCredentials()).map(ep => ep.name)
                    : null,
            };
        }
        return out;
    }

    get provider() { return this._currentEndpoint()?.provider || 'none'; }
    get model() { return this._currentEndpoint()?.model || 'none'; }
    get isCloud() { return this._currentEndpoint()?.isCloud || false; }

    async call(opts = {}) {
        if (!TRANSIENT_RETRY.enabled) {
            return this._callOnce(opts);
        }
        const startTime = Date.now();
        let attempt = 0;
        let backoffMs = TRANSIENT_RETRY.initialBackoffMs;

        while (true) {
            const elapsed = Date.now() - startTime;
            if (elapsed >= TRANSIENT_RETRY.maxTotalMs) {
                this.metrics.transientRetriesExhausted++;
                _log('error', `retry budget exhausted after ${Math.round(elapsed / 60000)}min (${attempt} attempts)`);
                return { ok: false, error: 'retry_budget_exhausted', text: null, _transient: false };
            }

            attempt++;
            const result = await this._callOnce(opts);

            if (result.ok) {
                if (attempt > 1) {
                    this.metrics.transientRetriesResolved++;
                    const totalSec = Math.round((Date.now() - startTime) / 1000);
                    _log('ok', `transient resolved after ${attempt - 1} retries (${totalSec}s total)`);
                }
                return result;
            }

            if (!result._transient) return result;

            let waitMs = backoffMs;
            if (result.error && String(result.error).includes('circuit open')) {
                const soonest = this._soonestProbeMs(opts.role, opts.vision === true);
                if (soonest > 0) {
                    waitMs = Math.max(waitMs, Math.min(soonest + 1000, TRANSIENT_RETRY.maxBackoffMs));
                }
            }
            waitMs = Math.min(waitMs, TRANSIENT_RETRY.maxTotalMs - elapsed);

            this.metrics.transientRetries++;
            const errPreview = String(result.error || '').substring(0, 120);
            _log('warn',
                `[retry ${attempt}] transient: ${errPreview}. ` +
                `Esperando ${Math.round(waitMs / 1000)}s ` +
                `(${Math.round(elapsed / 1000)}s/${Math.round(TRANSIENT_RETRY.maxTotalMs / 60000)}min)`
            );

            await new Promise(r => setTimeout(r, waitMs));
            backoffMs = Math.min(backoffMs * 2, TRANSIENT_RETRY.maxBackoffMs);
        }
    }

    async _callOnce(opts = {}) {
        const role = opts.role ? String(opts.role).toLowerCase() : null;
        const strictRole = opts.strictRole !== undefined ? opts.strictRole === true : ROLE_STRICT;
        if (!this.isConfigured()) {
            if (role && strictRole) {
                _log('error', `role_unavailable: "${role}" (sin credenciales)`);
                return { ok: false, error: `role_unavailable:${role}`, text: null, _transient: false, role };
            }
            return { ok: false, error: 'LLM no configurado', text: null, _transient: false };
        }
        let order = this._selectEndpointOrder(role);
        if (opts.vision === true) {
            order = order.filter(ep => ep.vision === true);
        }
        if (role && !strictRole) {
            order = order.concat(this.endpoints.filter(ep =>
                !ep.servesRole(role) && ep.hasCredentials() && ep.isAvailable()));
        }
        if (opts.vision === true) {
            order = order.filter(ep => ep.vision === true);
        }
        if (opts.vision === true
            && !this.endpoints.some(ep => ep.vision === true && ep.hasCredentials())) {
            const error = 'vision_unavailable: ningún endpoint con vision:true configurado';
            _log('error', error);
            return {
                ok: false,
                error,
                text: null,
                _transient: false,
                role,
            };
        }
        if (order.length === 0) {
            if (role && strictRole) {
                _log('error', `role_unavailable: "${role}" (strict mode)`);
                return { ok: false, error: `role_unavailable:${role}`, text: null, _transient: false, role };
            }
            return { ok: false, error: 'sin endpoints disponibles (circuit open)', text: null, _transient: true };
        }

        const system = opts.system || null;
        const messages = Array.isArray(opts.messages) ? opts.messages : [];
        const temperature = typeof opts.temperature === 'number' ? opts.temperature : tuning('llm.temperaturePlan', 0.3);
        const requested = Number(opts.maxTokens) || 4000;
        const maxTokens = Math.min(this.maxResponseTokens, requested);
        if (requested > maxTokens) {
            _log('warn', `maxTokens recortado por maxResponseTokens: ${requested} → ${maxTokens}`);
        }
        const jsonMode = opts.jsonMode === true;
        const tools = Array.isArray(opts.tools) ? opts.tools : null;

        this.metrics.totalCalls++;
        const t0 = Date.now();
        const errors = [];
        let switchCount = 0;

        for (const endpoint of order) {
            if (switchCount > 0) {
                this.metrics.endpointSwitches++;
                _log('warn', `switching endpoint: ${order[switchCount - 1].name} → ${endpoint.name}`);
            }
            switchCount++;

            const tEp = Date.now();
            const roleFallback = !!role && !endpoint.servesRole(role);
            if (roleFallback) {
                _log('warn', `ROLE FALLBACK: "${role}" servido por ${endpoint.name} `
                    + `(roles: ${endpoint.rolesList.join(',')})`);
            }
            try {
                const result = await this._callEndpoint(endpoint, {
                    system, messages, temperature, maxTokens, jsonMode, tools,
                    timeoutMs: Number(opts.timeoutMs) || endpoint.timeoutMs || this.timeoutMs,
                });
                const latencyMs = Date.now() - tEp;
                endpoint.recordSuccess(latencyMs);
                this.metrics.successful++;
                this.metrics.totalLatencyMs += latencyMs;
                this.metrics.lastSuccessAt = Date.now();
                this._currentIndex = this.endpoints.indexOf(endpoint);
                this._roleCurrent.set(role || '*', endpoint.name);
                const totalMs = Date.now() - t0;
                const responseText = typeof result.text === 'string' ? result.text : '';
                const nativeToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
                if (!responseText.trim() && !nativeToolCalls) {
                    _log('warn',
                        `${endpoint.name} devolvió texto vacío ` +
                        `(finishReason=${result.finishReason || '?'}, latency=${latencyMs}ms)`);
                }
                const normalized = containsToolMarkup(responseText)
                    ? normalizeToolCalls(responseText)
                    : { toolCalls: [], cleanedText: responseText, format: 'none', partial: false, dropped: 0 };
                const toolCallPartial = normalized.partial === true || normalized.dropped > 0;
                if (toolCallPartial || normalized.dropped > 0) {
                    _log('warn',
                        `${endpoint.name} tool markup (format=${nativeToolCalls ? 'native' : normalized.format}, ` +
                        `partial=${toolCallPartial}, dropped=${normalized.dropped || 0})`
                    );
                }
                if (totalMs > 5000) {
                    _log('info', `${endpoint.name} OK (${latencyMs}ms, total ${totalMs}ms, json=${jsonMode}, maxTokens=${maxTokens})`);
                }
                return {
                    ok: true,
                    text: normalized.cleanedText,
                    toolCalls: nativeToolCalls
                        ? result.toolCalls
                        : (normalized.toolCalls.length > 0 ? normalized.toolCalls : null),
                    toolCallFormat: nativeToolCalls ? 'native' : normalized.format,
                    toolCallPartial,
                    toolCallsDropped: normalized.dropped || 0,
                    provider: endpoint.name,
                    endpointName: endpoint.name,
                    role,
                    endpointRoles: endpoint.rolesList,
                    roleFallback,
                    latencyMs,
                    finishReason: _normalizeFinishReason(result.finishReason),
                };
            } catch (err) {
                const isTransient = err._transient === true;
                errors.push({ endpoint: endpoint.name, error: err.message, transient: isTransient });
                endpoint.recordFailure(err, err._kind || 'generic', isTransient);
                this.metrics.failed++;
                this.metrics.lastFailureAt = Date.now();
                _log('warn',
                    `${endpoint.name} FAIL (${err._kind || 'generic'}, transient=${isTransient}): ` +
                    `${String(err.message).substring(0, 200)}`
                );
            }
        }

        if (role && strictRole) {
            _log('error', `role_unavailable: "${role}" (strict mode)`);
            return { ok: false, error: `role_unavailable:${role}`, text: null, _transient: false, role };
        }
        const anyTransient = errors.some(e => e.transient);
        return {
            ok: false,
            error: errors.map(e => `${e.endpoint}: ${e.error}`).join(' | '),
            text: null,
            _transient: anyTransient,
            role,
            toolCallFormat: 'none',
            toolCallPartial: false,
            toolCallsDropped: 0,
        };
    }

    async _callEndpoint(endpoint, opts) {
        if (endpoint.provider === 'openai') return this._callOpenAI(endpoint, opts);
        if (endpoint.provider === 'deepseek') return this._callOpenAI(endpoint, opts);
        if (endpoint.provider === 'anthropic') return this._callAnthropic(endpoint, opts);
        if (endpoint.provider === 'ollama') return this._callOllama(endpoint, opts);
        if (endpoint.provider === 'google' || endpoint.provider === 'gemini') return this._callGoogle(endpoint, opts);
        throw new Error(`provider no soportado: ${endpoint.provider}`);
    }

    _findEndpointByName(name) {
        const wanted = String(name || '').toLowerCase();
        return this.endpoints.find(ep => String(ep.name || '').toLowerCase() === wanted) || null;
    }

    async generateImage({
        endpointName = null,
        prompt,
        size = '1024x1024',
        quality = 'standard',
        model = null,
        timeoutMs = null,
    } = {}) {
        const wanted = endpointName || this.endpoints.find(ep => ep.provider === 'openai' || ep.provider === 'deepseek')?.name;
        if (!wanted) return { ok: false, error: 'sin_endpoint_imagen' };
        const endpoint = this._findEndpointByName(wanted);
        if (!endpoint) return { ok: false, error: `endpoint_no_encontrado:${wanted}` };
        if (!endpoint.hasCredentials()) return { ok: false, error: `endpoint_sin_key:${wanted}` };
        if (endpoint.provider !== 'openai' && endpoint.provider !== 'deepseek') {
            return { ok: false, error: `generacion_no_soportada:${endpoint.provider}` };
        }
        const body = {
            model: model || 'gpt-image-1',
            prompt: String(prompt || '').trim().slice(0, 4000),
            n: 1,
            size,
        };
        if (quality) body.quality = quality;

        try {
            const data = await this._fetchJSON(`${endpoint.baseUrl}/images/generations`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${endpoint.apiKey}`,
                },
                body: JSON.stringify(body),
            }, timeoutMs || endpoint.timeoutMs || this.timeoutMs);

            const images = Array.isArray(data?.data) ? data.data.map(item => ({
                b64_json: item.b64_json || null,
                url: item.url || null,
                revised_prompt: item.revised_prompt || null,
            })) : [];
            return { ok: true, images, endpointName: endpoint.name, model: endpoint.model };
        } catch (err) {
            return { ok: false, error: String(err.message || err).slice(0, 400) };
        }
    }

    _buildOpenAIBody(endpoint, { system, messages, temperature, maxTokens, jsonMode, tools }) {
        const msgs = [];
        if (system) msgs.push({ role: 'system', content: system });
        msgs.push(...messages);

        const body = { model: endpoint.model, messages: msgs };
        const tokenParam = endpoint.useCompletionTokens ? 'max_completion_tokens' : 'max_tokens';
        if (!endpoint._disabledParams.has(tokenParam)) body[tokenParam] = maxTokens;
        if (endpoint.supportsTemperature
            && !endpoint._disabledParams.has('temperature')
            && typeof temperature === 'number') {
            body.temperature = temperature;
        }
        if (jsonMode && !endpoint._disabledParams.has('response_format')) {
            body.response_format = { type: 'json_object' };
        }
        if (Array.isArray(tools) && tools.length > 0 && !endpoint._disabledParams.has('tools')) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }
        return body;
    }

    _paramFromOpenAIError(message) {
        const text = String(message || '');
        const quoted = text.match(/Unsupported (?:parameter|value):\s*'([^']+)'/i)
            || text.match(/Invalid parameter:\s*'([^']+)'/i)
            || text.match(/Unrecognized request argument supplied:\s*([a-z_]+)/i);
        if (quoted) return String(quoted[1]).toLowerCase();
        if (/max_completion_tokens/i.test(text)) return 'max_completion_tokens';
        if (/\bmax_tokens\b/i.test(text)) return 'max_tokens';
        if (/\btemperature\b/i.test(text)) return 'temperature';
        if (/response_format/i.test(text)) return 'response_format';
        if (/tool_choice|\btools\b/i.test(text)) return 'tools';
        return null;
    }

    async _callOpenAI(endpoint, opts) {
        let body = this._buildOpenAIBody(endpoint, opts);
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                return await this._postChatCompletions(endpoint, body, opts.timeoutMs);
            } catch (err) {
                const param = err._status === 400 ? this._paramFromOpenAIError(err.message) : null;
                if (!param || attempt === 2) {
                    if (err._status === 400 && !param) endpoint.quarantine();
                    throw err;
                }
                if (param === 'max_tokens') {
                    endpoint.useCompletionTokens = true;
                    _log('warn', `${endpoint.name}: el modelo exige max_completion_tokens → renegociado`);
                } else if (param === 'max_completion_tokens') {
                    endpoint.useCompletionTokens = false;
                } else if (param === 'temperature') {
                    endpoint.supportsTemperature = false;
                } else {
                    endpoint._disabledParams.add(param);
                }
                _log('warn', `${endpoint.name}: HTTP 400 por "${param}" → reintento sin ese parámetro`);
                body = this._buildOpenAIBody(endpoint, opts);
            }
        }
        throw new Error('unreachable: _callOpenAI');
    }

    async _postChatCompletions(endpoint, body, timeoutMs) {
        const data = await this._fetchJSON(`${endpoint.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${endpoint.apiKey}` },
            body: JSON.stringify(body),
        }, timeoutMs);
        const choice = data.choices?.[0];
        if (!choice) throw new Error('respuesta sin choices');
        const msg = choice.message || {};
        return {
            text: _contentText(msg.content),
            toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : null,
            finishReason: _normalizeFinishReason(choice.finish_reason),
        };
    }

    async _callAnthropic(endpoint, opts) {
        const { system, messages, temperature, maxTokens, jsonMode, tools, timeoutMs } = opts;
        const msgs = messages.map(m => ({
            role: m.role === 'system' ? 'user' : m.role,
            content: typeof m.content === 'string'
                ? m.content
                : m.content.map(part => part.type === 'image_url'
                    ? {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: part.image_url?.url?.match(/^data:([^;]+)/)?.[1] || 'image/jpeg',
                            data: part.image_url?.url?.split(',')[1] || '',
                        },
                    }
                    : { type: 'text', text: part.text || '' }),
        }));
        let sys = system || '';
        if (jsonMode) sys += '\n\nDevuelve EXCLUSIVAMENTE un objeto JSON válido. Sin markdown. Sin texto antes ni después.';
        const body = { model: endpoint.model, max_tokens: maxTokens, temperature, messages: msgs };
        if (sys) body.system = sys;
        if (tools && tools.length > 0) {
            body.tools = tools.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
        }
        const data = await this._fetchJSON(`${endpoint.baseUrl}/v1/messages`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': endpoint.apiKey,
                'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
        }, timeoutMs);
        const content = Array.isArray(data.content) ? data.content : [];
        const textBlocks = content.filter(c => c.type === 'text').map(c => c.text).join('');
        const toolBlocks = content.filter(c => c.type === 'tool_use');
        return {
            text: textBlocks,
            toolCalls: toolBlocks.length > 0
                ? toolBlocks.map(t => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.input || {}) } }))
                : null,
            finishReason: _normalizeFinishReason(data.stop_reason),
        };
    }

    async _callOllama(endpoint, opts) {
        const { system, messages, temperature, maxTokens, jsonMode, tools, timeoutMs } = opts;
        const msgs = [];
        if (system) msgs.push({ role: 'system', content: system });
        msgs.push(...messages);
        const headers = { 'Content-Type': 'application/json' };
        if (endpoint.isCloud) headers['Authorization'] = `Bearer ${endpoint.apiKey}`;
        const body = {
            model: endpoint.model, messages: msgs, stream: false,
            options: { temperature, num_predict: maxTokens },
        };
        if (jsonMode) body.format = 'json';
        if (tools && tools.length > 0) body.tools = tools;
        const data = await this._fetchJSON(`${endpoint.baseUrl}/api/chat`, {
            method: 'POST', headers, body: JSON.stringify(body),
        }, timeoutMs);
        const msg = data.message || {};
        return {
            text: _contentText(msg.content),
            toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls : null,
            finishReason: _normalizeFinishReason(data.done_reason),
        };
    }

    async _callGoogle(endpoint, opts) {
        const { system, messages, temperature, maxTokens, jsonMode, tools, timeoutMs } = opts;
        const contents = [];
        for (const m of messages) {
            if (!m || m.role === 'system') continue;
            const parts = typeof m.content === 'string'
                ? [{ text: m.content }]
                : m.content.flatMap(part => part.type === 'image_url'
                    ? [{
                        inline_data: {
                            mime_type: part.image_url?.url?.match(/^data:([^;]+)/)?.[1] || 'image/jpeg',
                            data: part.image_url?.url?.split(',')[1] || '',
                        },
                    }]
                    : [{ text: part.text || '' }]);
            contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
        }
        const body = {
            contents,
            generationConfig: {
                temperature: typeof temperature === 'number' ? temperature : 0.3,
                maxOutputTokens: maxTokens || 4000,
            },
        };
        if (system) body.systemInstruction = { parts: [{ text: String(system) }] };
        if (jsonMode) body.generationConfig.responseMimeType = 'application/json';
        if (Array.isArray(tools) && tools.length > 0) {
            body.tools = [{ functionDeclarations: tools.map(t => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })) }];
        }
        const base = String(endpoint.baseUrl || '').replace(/\/$/, '').replace(/\/v1beta.*$/, '');
        const model = String(endpoint.model || '').startsWith('models/') ? endpoint.model : `models/${endpoint.model}`;
        const url = `${base}/v1beta/${model}:generateContent`;
        const data = await this._fetchJSON(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': endpoint.apiKey },
            body: JSON.stringify(body),
        }, timeoutMs);
        const candidate = data.candidates?.[0];
        if (!candidate) throw new Error('respuesta sin candidates');
        const parts = candidate.content?.parts || [];
        const text = parts.filter(p => p && p.text).map(p => p.text).join('');
        const toolCalls = parts
            .filter(p => p && p.functionCall)
            .map((p, i) => ({ id: `call_${i}_${Date.now()}`, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } }));
        return {
            text,
            toolCalls: toolCalls.length > 0 ? toolCalls : null,
            finishReason: _normalizeFinishReason(candidate.finishReason),
        };
    }

    async _fetchJSON(url, options, timeoutMs) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
            let response;
            try {
                response = await fetch(url, { ...options, signal: ctrl.signal });
            } catch (err) {
                if (err.name === 'AbortError') {
                    const e = new Error(`timeout (${timeoutMs}ms)`);
                    e._kind = 'timeout';
                    e._transient = true;
                    throw e;
                }
                const e = new Error(`network: ${err.message}`);
                e._kind = 'network';
                e._transient = true;
                throw e;
            }
            if (!response.ok) {
                let bodyText = '';
                try { bodyText = await response.text(); } catch (_) {}
                const err = new Error(`HTTP ${response.status}${bodyText ? ': ' + bodyText.substring(0, 300) : ''}`);
                err._status = response.status;
                err._kind = response.status >= 500 ? 'http_server' : 'http_client';
                err._transient = (response.status >= 500 || response.status === 429 || response.status === 408);
                throw err;
            }
            const text = await response.text();
            try { return JSON.parse(text); }
            catch (_) {
                const e = new Error(`parse: ${text.substring(0, 200)}`);
                e._kind = 'parse';
                e._transient = false;
                throw e;
            }
        } finally {
            clearTimeout(timer);
        }
    }

    getState() {
        return {
            configured: this.isConfigured(),
            provider: this.provider,
            model: this.model,
            isCloud: this.isCloud,
            roleStrict: ROLE_STRICT,
            roles: this.getRoleStatus(),
            endpoints: this.endpoints.map(e => e.toJSON()),
            currentIndex: this._currentIndex,
            transientRetry: {
                enabled: TRANSIENT_RETRY.enabled,
                maxTotalMin: Math.round(TRANSIENT_RETRY.maxTotalMs / 60000),
                initialBackoffSec: TRANSIENT_RETRY.initialBackoffMs / 1000,
                maxBackoffSec: TRANSIENT_RETRY.maxBackoffMs / 1000,
            },
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.metrics = {
            totalCalls: 0, successful: 0, failed: 0,
            totalLatencyMs: 0,
            circuitOpens: 0, circuitCloses: 0,
            endpointSwitches: 0,
            transientRetries: 0, transientRetriesResolved: 0, transientRetriesExhausted: 0,
            lastSuccessAt: null, lastFailureAt: null,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const llmBridge = new LLMBridge();