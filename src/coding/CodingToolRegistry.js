// src/coding/CodingToolRegistry.js
// V2.6 — Production hardening: SSRF async + logging + read_url fix.
//
// CAMBIOS V2.6 (respecto a V2.5.1):
//   · [SECURITY] `read_url` ahora usa `isSafeUrlAsync()` (async, resuelve
//     DNS y bloquea DNS rebinding). Antes `isSafeUrl()` (sync) solo
//     validaba la IP literal — un dominio que resolvía a 127.0.0.1
//     pasaba el check y hacía requests internos (bug SSRF rebinding).
//   · [SECURITY] El `isSafeUrlAsync()` se envuelve en `Promise.race`
//     con timeout de 5s. Sin esto, un DNS que cuelga bloquearía
//     `read_url` indefinidamente (el `fetch` interno tiene 20s, pero
//     el DNS lookup ANTES no tenía timeout).
//   · [NEW] `metrics.readUrlBlocked` — cuenta de URLs bloqueadas por
//     SSRF (para alertas en prod).
//   · [NEW] `metrics.ssrfDnsTimeouts` — cuenta de timeouts de DNS.
//   · [NEW] Logging estructurado con prefijo `[tools]` en:
//     initialize, SSRF block, confirm/reject, timeouts.
//   · [NEW] `__testing` export.
//   · Conservado V2.5.1: read_recent_files con cap contextual
//     (withContent=true → 5 archivos), fuzzy edit, timeouts por
//     categoría, allowlist, path validation.

import fs from 'fs';
import path from 'path';
import { tuning } from '../config/tuning.js';
import { autonomyEnabled, ROUTINE_AUTONOMOUS_TOOLS } from './AutonomyPolicy.js';
import { truncateOutput } from './tools/output.js';
import {
    SandboxError,
    resolvePath,
    statFile,
    readFileSafe,
    writeFileSafe,
    writeFileSafeBinary,
    MEDIA_EXT,
    deleteFileSafe,
    listDirSafe,
    runShellSafe,
    detectTestRunner,
    detectLinter,
    isSafeUrl,
    isSafeUrlAsync,
    getProjectRoot,
    getWorkspaceRoot,
    mkdirSafe,
    touchSafe,
    copySafe,
    moveSafe,
} from './sandbox.js';
import { projectManager } from '../core/ProjectManager.js';
import { projectMemory } from './ProjectMemory.js';
import { projectIndex } from './ProjectIndex.js';
import { getMediaProvider } from './MediaProvider.js';
import { eventBus } from '../core/EventBus.js';
import {
    isSecretPath,
    maskValue,
    parseEnvFile,
} from './SecretPolicy.js';

import * as fileTools from './tools/files.js';
import * as shellTools from './tools/shell.js';
import * as mediaTools from './tools/media.js';
import { regAnalyzeArtifact } from './tools/artifact.js';
import * as projectTools from './tools/projects.js';
import * as terminalTools from './tools/terminals.js';
import * as secretTools from './tools/secrets.js';
import {
    buildCustomTool,
    regCreateTool,
    assertHandlerSpec,
    MAX_DYNAMIC_TOOLS,
    RESERVED_NAME_PREFIXES,
} from './tools/customTools.js';

// ═══════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════

const RATE_LIMIT_MS = 200;
const CONFIRMED_CACHE_TTL_MS = 5000;
const SSRF_DNS_TIMEOUT_MS = 5000;

const EXEC_TOOLS = new Set(['run_shell', 'run_tests', 'run_linter', 'apply_patch', 'terminal_run']);
const MEDIA_EXT_BY_TYPE = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'image/x-icon': 'ico',
    'image/vnd.microsoft.icon': 'ico',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
});

function _validateToolParams(tool, params) {
    const schema = tool?.parameters;
    if (!schema || schema.type !== 'object' || !schema.properties) return null;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        return 'params debe ser un objeto';
    }
    for (const key of Object.keys(params)) {
        if (!Object.hasOwn(schema.properties, key)) return `parámetro no declarado: ${key}`;
    }
    for (const key of schema.required || []) {
        if (params[key] === undefined) return `falta parámetro requerido: ${key}`;
    }
    for (const [key, s] of Object.entries(schema.properties)) {
        const v = params[key];
        if (v === undefined) continue;
        const t = s.type;
        const ok =
            (t === 'string' && typeof v === 'string') ||
            (t === 'number' && typeof v === 'number' && Number.isFinite(v)) ||
            (t === 'integer' && Number.isInteger(v)) ||
            (t === 'boolean' && typeof v === 'boolean') ||
            (t === 'array' && Array.isArray(v));
        if (!ok) return `tipo inválido para ${key} (esperado ${t})`;
        if (s.enum && !s.enum.includes(v)) return `valor no permitido para ${key}`;
    }
    return null;
}

function _safeMediaName(url, id, contentType, source = 'media') {
    let remoteName;
    try {
        remoteName = path.posix.basename(new URL(url).pathname);
    } catch (_) {
        remoteName = 'download';
    }
    const stem = path.basename(remoteName, path.extname(remoteName))
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 100) || 'download';
    const safeId = String(id || 'media').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64);
    const ext = MEDIA_EXT_BY_TYPE[contentType];
    const safeSource = String(source || 'media')
        .replace(/[^a-z0-9_-]+/gi, '')
        .slice(0, 20) || 'media';
    return `${safeSource}-${safeId || 'media'}-${stem}.${ext}`;
}

function _inferMediaSource(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host === 'pixabay.com' || host.endsWith('.pixabay.com')) return 'pixabay';
        if (host === 'pexels.com' || host.endsWith('.pexels.com')) return 'pexels';
    } catch (_) {}
    return 'media';
}

async function _assertSafeMediaUrl(url, domainAllowlist) {
    let timer;
    try {
        const safe = await Promise.race([
            isSafeUrlAsync(url, { domainAllowlist }),
            new Promise((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error('ssrf_dns_timeout')),
                    SSRF_DNS_TIMEOUT_MS
                );
                timer.unref?.();
            }),
        ]);
        if (!safe.ok) {
            throw new SandboxError('ssrf_blocked', `URL bloqueada por SSRF guard: ${safe.reason}`);
        }
    } finally {
        clearTimeout(timer);
    }
}

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '🔧';
    try { console.log(`${prefix} [tools] ${msg}`); }
    catch (_) {}
}

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

function _timeoutForTool(tool, params, options) {
    if (options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        return options.timeoutMs;
    }
    if (params && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
        return params.timeoutMs + 15000;
    }
    if (tool.name === 'media_search') return 45000;
    if (tool.name === 'pexels_search') return 25000;
    if (tool.name === 'download_media') {
        return tuning('media.timeoutMs', 90000) + 15000;
    }
    if (tool.name === 'image_decode') return 60000;
    if (tool.name === 'generate_image') {
        // El sd-server es monohilo y puede tardar mucho en un job (2h por defecto).
        // El timeout de la tool DEBE cubrir la espera completa + descarga + escritura.
        // Sin esto, _withTimeout abandona el handler a los 30s (sandbox.toolTimeoutMs),
        // el finally de ImageGeneratorService no corre y el job queda huérfano en el
        // sd-server, envenenando el siguiente intento con 409 BUSY.
        return tuning('imageGenerator.timeoutMs', 7200000) + 300000;
    }
    if (tool.name === 'pixabay_agent') return 300000;
    if (EXEC_TOOLS.has(tool.name)) {
        if (tool.name === 'run_tests') {
            return tuning('verifier.testTimeoutMs', 300000) + 15000;
        }
        if (tool.name === 'run_linter') {
            return tuning('verifier.linterTimeoutMs', 120000) + 15000;
        }
        if (tool.name === 'apply_patch') {
            return 75000;
        }
        return tuning('sandbox.shellTimeoutMs', 120000) + 15000;
    }
    return tuning('sandbox.toolTimeoutMs', 30000);
}

function _numberedLines(content, offset = 1, limit = 200) {
    const lines = content.split('\n');
    const start = Math.max(0, offset - 1);
    const end = Math.min(lines.length, start + limit);
    const out = [];
    for (let i = start; i < end; i++) {
        out.push(`${i + 1}\t${lines[i]}`);
    }
    return {
        lines: out,
        startLine: start + 1,
        endLine: end,
        totalLines: lines.length,
        truncated: end < lines.length,
    };
}

async function _withTimeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) =>
            setTimeout(
                () => reject(new Error(`timeout (${ms}ms) en ${label}`)),
                ms
            ).unref?.()
        ),
    ]);
}

async function _invalidateProjectCaches(reason = 'switch') {
    try {
        const { projectMemory } = await import('./ProjectMemory.js');
        projectMemory.reset();
        await projectMemory.reindex();
    } catch (_) {}
    try {
        const { contextWindow } = await import('./ContextWindow.js');
        contextWindow.clear();
    } catch (_) {}
    try {
        const { codeSymbolLayer } = await import('./CodeSymbolLayer.js');
        codeSymbolLayer.reset?.();
    } catch (_) {}
    try {
        const { dependencyGraph } = await import('./DependencyGraph.js');
        dependencyGraph.reset?.();
    } catch (_) {}
    projectIndex.invalidate();
    return reason;
}

function _formatShellError(result) {
    if (!result || result.ok) return null;
    if (result.spawnError) {
        const code = result.spawnError.code || 'UNKNOWN';
        const msg = result.spawnError.message || '';
        const category = _categorizeSpawnCode(code);
        return `spawn_${code}: ${category}: ${msg}`;
    }
    if (result.timedOut) {
        return `timeout: proceso superó el límite`;
    }
    return `exit_${result.exitCode}: proceso falló`;
}

function _categorizeSpawnCode(code) {
    switch (code) {
        case 'ENOENT':    return 'binario no encontrado';
        case 'EACCES':    return 'permiso denegado';
        case 'ENOMEM':    return 'memoria insuficiente';
        case 'ENOSPC':    return 'disco lleno';
        case 'EMFILE':    return 'demasiados archivos abiertos';
        case 'E2BIG':     return 'argumentos demasiado largos';
        case 'ENOEXEC':   return 'binario no ejecutable';
        case 'CWD_INVALID':return 'cwd inválido';
        default:          return 'error de spawn';
    }
}

function _fuzzyFindOld(content, oldStr) {
    if (!content || !oldStr) return { found: false, tried: 'none' };

    const contentLines = content.split('\n');
    const oldLines = oldStr.split('\n');

    try {
        const trimmedContentLines = contentLines.map(l => l.trim());
        const trimmedOldLines = oldLines.map(l => l.trim());
        const trimmedContentJoined = trimmedContentLines.join('\n');
        const trimmedOldJoined = trimmedOldLines.join('\n');

        const trimmedIdx = trimmedContentJoined.indexOf(trimmedOldJoined);

        if (trimmedIdx >= 0) {
            const before = trimmedContentJoined.substring(0, trimmedIdx);
            const lineOffset = before.split('\n').length - 1;
            const lineCount = trimmedOldLines.length;

            const originalBlock = contentLines
                .slice(lineOffset, lineOffset + lineCount)
                .join('\n');

            const occurrences = trimmedContentJoined.split(trimmedOldJoined).length - 1;
            if (occurrences === 1 && originalBlock.length > 0) {
                return {
                    found: true,
                    matched: originalBlock,
                    strategy: 'line-trim',
                    confidence: 0.95,
                    tried: 'line-trim',
                };
            }
            if (occurrences > 1) {
                return {
                    found: false,
                    ambiguous: true,
                    occurrences,
                    strategy: 'line-trim',
                    tried: 'line-trim (ambiguo)',
                };
            }
        }
    } catch (_) {}

    try {
        const normalizeWs = (s) => s
            .split('\n')
            .map(l => l.replace(/[ \t]+/g, ' ').trimEnd())
            .join('\n');

        const normContent = normalizeWs(content);
        const normOld = normalizeWs(oldStr);

        if (normContent !== content) {
            const normIdx = normContent.indexOf(normOld);
            if (normIdx >= 0) {
                const before = normContent.substring(0, normIdx);
                const lineOffset = before.split('\n').length - 1;
                const lineCount = normOld.split('\n').length;

                const originalBlock = contentLines
                    .slice(lineOffset, lineOffset + lineCount)
                    .join('\n');

                const occurrences = normContent.split(normOld).length - 1;
                if (occurrences === 1 && originalBlock.length > 0) {
                    return {
                        found: true,
                        matched: originalBlock,
                        strategy: 'normalized-ws',
                        confidence: 0.85,
                        tried: 'normalized-ws',
                    };
                }
                if (occurrences > 1) {
                    return {
                        found: false,
                        ambiguous: true,
                        occurrences,
                        strategy: 'normalized-ws',
                        tried: 'normalized-ws (ambiguo)',
                    };
                }
            }
        }
    } catch (_) {}

    try {
        const trimmedContentLines = contentLines.map(l => l.trim());
        const trimmedOldLines = oldLines.map(l => l.trim());
        const lowerTrimmedContent = trimmedContentLines.join('\n').toLowerCase();
        const lowerTrimmedOld = trimmedOldLines.join('\n').toLowerCase();

        const caseIdx = lowerTrimmedContent.indexOf(lowerTrimmedOld);
        if (caseIdx >= 0) {
            const before = lowerTrimmedContent.substring(0, caseIdx);
            const lineOffset = before.split('\n').length - 1;
            const lineCount = trimmedOldLines.length;

            const originalBlock = contentLines
                .slice(lineOffset, lineOffset + lineCount)
                .join('\n');

            const occurrences = lowerTrimmedContent.split(lowerTrimmedOld).length - 1;
            if (occurrences === 1 && originalBlock.length > 0) {
                return {
                    found: true,
                    matched: originalBlock,
                    strategy: 'case-insensitive',
                    confidence: 0.7,
                    tried: 'case-insensitive',
                };
            }
            if (occurrences > 1) {
                return {
                    found: false,
                    ambiguous: true,
                    occurrences,
                    strategy: 'case-insensitive',
                    tried: 'case-insensitive (ambiguo)',
                };
            }
        }
    } catch (_) {}

    return {
        found: false,
        tried: 'line-trim,normalized-ws,case-insensitive',
    };
}

// ═══════════════════════════════════════════════════════════════
// REGISTRY
// ═══════════════════════════════════════════════════════════════

export class CodingToolRegistry {
    constructor() {
        this.tools = new Map();
        this.pendingActions = new Map();
        this._recentlyConfirmed = new Map();
        this._inflightActions = new Map();
        this._actionCounter = 0;
        this._lastActionAt = new Map();
        this._rateChains = new Map();
        // jobIds en curso por tool. Permite cancelar el job del generador
        // cuando el handler se abandona por timeout (ver execute/_withTimeout).
        this._inflightJobs = new Map();

        this.metrics = {
            totalCalls: 0,
            successful: 0,
            failed: 0,
            rateLimited: 0,
            dedupeHits: 0,
            pendingCreated: 0,
            pendingConfirmed: 0,
            pendingRejected: 0,
            spawnErrors: 0,
            timeoutErrors: 0,
            toolTimeouts: 0,
            execTimeouts: 0,
            editFuzzyRescues: 0,
            recentFilesCalls: 0,
            recentFilesWithContentCalls: 0,
            readUrlBlocked: 0,      // V2.6
            ssrfDnsTimeouts: 0,     // V2.6
            byTool: {},
        };

        this._registerAll();
    }

    async initialize() {
        const { systemCore } = await import('../core/AgentCore.js');
        const storedTools = await systemCore.database?.getTools?.() || [];
        for (const stored of storedTools) {
            try {
                const config = assertHandlerSpec(stored.handler_spec || stored.handler_code || '{}');
                if (this.tools.has(stored.name)) continue;
                const definition = buildCustomTool({
                    name: stored.name,
                    description: stored.description || '',
                    targetTool: config.targetTool,
                    parameters: JSON.parse(stored.parameters || '{}'),
                    executeTool: (name, params, extra = {}) => this.execute(name, params, { _confirmed: true, ...extra }),
                    getTool: name => this.tools.get(name),
                });
                definition._dynamic = true;
                this._registerTool(definition);
            } catch (error) {
                _log('warn', `no pude cargar tool dinámica ${stored.name}: ${error.message}`);
            }
        }
        _log('ok',
            `CodingToolRegistry V2.6 · ${this.tools.size} tools · ` +
            `workspace=${getWorkspaceRoot()} · active=${getProjectRoot()} · ` +
            `exec-timeouts=ON · edit-fuzzy=ON · recent-files=ON · ` +
            `recent-content-cap=5 · ssrf-async=ON`
        );

        setInterval(() => {
            const now = Date.now();
            for (const [id, entry] of this._recentlyConfirmed) {
                if (now - entry.at > CONFIRMED_CACHE_TTL_MS * 4) {
                    this._recentlyConfirmed.delete(id);
                }
            }
        }, 10000).unref?.();
    }

    getToolByName(name) {
        return this.tools.get(name) || null;
    }

    getToolSchemas() {
        const out = [];
        for (const tool of this.tools.values()) {
            out.push({
                type: 'function',
                function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                },
            });
        }
        return out;
    }

    listAvailableTools() {
        return [...this.tools.values()].map(t => ({
            name: t.name,
            description: t.description,
            write: !!t.write,
            category: t.category,
            timeoutMs: _timeoutForTool(t, {}, {}),
        }));
    }

    async _waitForRateSlot(toolName) {
        const prev = this._rateChains.get(toolName) || Promise.resolve();
        let resolveChain;
        const myTurn = new Promise(r => { resolveChain = r; });
        this._rateChains.set(toolName, myTurn);

        try {
            await prev;
        } catch (_) {}

        const now = Date.now();
        const lastAt = this._lastActionAt.get(toolName) || 0;
        const wait = Math.max(0, RATE_LIMIT_MS - (now - lastAt));
        if (wait > 0) {
            await new Promise(r => setTimeout(r, wait));
        }
        this._lastActionAt.set(toolName, Date.now());
        resolveChain();
    }

    async execute(name, params = {}, options = {}) {
        const tool = this.tools.get(name);
        if (!tool) return this._fail(`tool_desconocida:${name}`, name);
        if (options._viaCustomTool) {
            this.metrics.byCustomTool = this.metrics.byCustomTool || {};
            this.metrics.byCustomTool[options._viaCustomTool] =
                (this.metrics.byCustomTool[options._viaCustomTool] || 0) + 1;
        }

        if (tool.write && options._confirmed && options._actionId) {
            const cached = this._recentlyConfirmed.get(options._actionId);
            if (cached && Date.now() - cached.at < CONFIRMED_CACHE_TTL_MS) {
                this.metrics.dedupeHits++;
                return cached.result;
            }
        }

        if (tool.write && !options._confirmed) {
            if (autonomyEnabled() && ROUTINE_AUTONOMOUS_TOOLS.has(name)) {
                return await this.execute(name, params, { ...options, _confirmed: true });
            }
            const pending = this._createPending(name, params, options);
            return {
                ok: true,
                pending: true,
                actionId: pending.id,
                preview: pending.preview,
                tool: name,
            };
        }

        if (tool.write) {
            await this._waitForRateSlot(name);
        }

        this.metrics.totalCalls++;
        const toolStats = this.metrics.byTool[name] || { calls: 0, success: 0, failed: 0 };
        toolStats.calls++;

        const effectiveTimeout = _timeoutForTool(tool, params, options);
        const isExec = EXEC_TOOLS.has(name);
        if (tool._dynamic) {
            const paramError = _validateToolParams(tool, params);
            if (paramError) {
                this.metrics.failed++;
                return this._fail(`params_invalidos:${paramError}`, name);
            }
        }

        // Canal para que el handler registre su jobId en curso (solo generate_image
        // lo usa hoy). Si el handler se abandona por timeout, el catch de abajo
        // cancela el job en el generador para no dejar el sd-server ocupado.
        const inflightKey = `${name}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
        const handlerOptions = {
            ...options,
            onJobCreated: (jobId) => {
                if (jobId) this._inflightJobs.set(inflightKey, String(jobId));
            },
        };

        try {
            const result = await _withTimeout(
                Promise.resolve(tool.handler(params, handlerOptions)),
                effectiveTimeout,
                name
            );
            if (result && result.ok !== false) {
                this.metrics.successful++;
                toolStats.success++;
                this.metrics.byTool[name] = toolStats;
                const finalResult = { ok: true, data: result.data ?? result, tool: name };

                if (tool.write && options._actionId) {
                    this._recentlyConfirmed.set(options._actionId, {
                        at: Date.now(), result: finalResult,
                    });
                }
                return finalResult;
            }
            this.metrics.failed++;
            toolStats.failed++;
            this.metrics.byTool[name] = toolStats;
            const failure = this._fail(result?.error || 'handler_error', name);
            if (result?.data !== undefined) failure.data = result.data;
            return failure;
        } catch (err) {
            this.metrics.failed++;
            toolStats.failed++;
            this.metrics.byTool[name] = toolStats;

            if (err && /timeout/i.test(err.message || '')) {
                this.metrics.timeoutErrors++;
                if (isExec) this.metrics.execTimeouts++;
                else this.metrics.toolTimeouts++;
                _log('warn', `tool ${name} timeout (${effectiveTimeout}ms)`);
            }

            // Job huérfano: el handler fue abandonado y su finally no corrió.
            // Cancelarlo aquí libera el sd-server para el siguiente intento.
            const orphanJobId = this._inflightJobs.get(inflightKey);
            if (orphanJobId) {
                this._cancelOrphanJob(orphanJobId, name);
            }

            if (err instanceof SandboxError) {
                return this._fail(`sandbox:${err.code}:${err.message}`, name);
            }
            return this._fail(`exception:${err.message}`, name);
        } finally {
            this._inflightJobs.delete(inflightKey);
        }
    }

    /**
     * Cancela best-effort un job del generador que quedó huérfano porque el
     * handler fue abandonado por timeout. No bloquea el retorno del error.
     */
    _cancelOrphanJob(jobId, toolName) {
        if (!jobId) return;
        import('./ImageGeneratorClient.js')
            .then(({ imageGeneratorClient }) => imageGeneratorClient.cancelGeneration(jobId))
            .then((res) => {
                if (res?.ok) {
                    _log('warn', `job huérfano ${jobId} (${toolName}) cancelado en el generador`);
                } else {
                    _log('warn', `no pude cancelar job huérfano ${jobId}: ${res?.error || 'desconocido'}`);
                }
            })
            .catch((e) => _log('warn', `error cancelando job huérfano ${jobId}: ${e.message}`));
    }

    _fail(error, tool) {
        return { ok: false, error, tool };
    }

    _createPending(toolName, params, options = {}) {
        this._actionCounter++;
        const id = `act_${Date.now().toString(36)}_${this._actionCounter}_${Math.random().toString(36).slice(2, 6)}`;
        const now = Date.now();
        const autoConfirmMs = Number(tuning('coding.confirmationAutoConfirmMs', 120000)) || 0;
        const pending = {
            id, tool: toolName, params,
            preview: this._buildPreview(toolName, params),
            createdAt: now,
            expiresAt: now + tuning('coding.confirmationTimeoutMs', 300000),
            autoConfirmAt: options._autoConfirm === true && autoConfirmMs > 0
                ? now + autoConfirmMs
                : null,
            _autoConfirming: false,
        };
        this.pendingActions.set(id, pending);
        this.metrics.pendingCreated++;
        _log('info', `pending ${id} creado · tool=${toolName}`);
        return pending;
    }

    _buildPreview(toolName, params) {
        const lines = [`Tool: ${toolName}`];
        const order = [
            'path', 'destPath', 'url', 'query', 'queries', 'kind', 'source', 'id', 'command',
            'old', 'new', 'content', 'src', 'dst', 'summary',
        ];
        for (const k of order) {
            if (params[k] === undefined) continue;
            let v = params[k];
            if (typeof v === 'string' && v.length > 200) v = v.substring(0, 200) + '…';
            lines.push(`${k}: ${v}`);
        }
        return lines.join('\n');
    }

    async confirmAction(actionId) {
        const cached = this._recentlyConfirmed.get(actionId);
        if (cached && Date.now() - cached.at < CONFIRMED_CACHE_TTL_MS) {
            this.metrics.dedupeHits++;
            return { ok: true, actionId, dedupe: true, result: cached.result };
        }

        // F8a · idempotencia real: si la acción ya está en vuelo se comparte la misma promesa.
        const inflight = this._inflightActions.get(actionId);
        if (inflight) {
            this.metrics.dedupeHits++;
            _log('info', `pending ${actionId} ya en ejecución · join al resultado`);
            return inflight;
        }

        const pending = this.pendingActions.get(actionId);
        if (!pending) {
            const stale = this._recentlyConfirmed.get(actionId);
            if (stale) {
                return { ok: true, actionId, dedupe: true, result: stale.result };
            }
            return { ok: false, error: 'pending_not_found_or_already_confirmed' };
        }
        if (pending.expiresAt <= Date.now()) {
            this.pendingActions.delete(actionId);
            _log('warn', `pending ${actionId} expirado`);
            return { ok: false, error: 'pending_expired' };
        }

        this.pendingActions.delete(actionId);
        this.metrics.pendingConfirmed++;
        _log('ok', `pending ${actionId} confirmado · tool=${pending.tool}`);

        const run = this._executeConfirmed(actionId, pending);
        this._inflightActions.set(actionId, run);
        try {
            return await run;
        } finally {
            this._inflightActions.delete(actionId);
        }
    }

    // F8b · El caché guarda SIEMPRE la forma de `execute()` ({ ok, data, tool }),
    // porque `execute()` la relee para su propio dedupe.
    async _executeConfirmed(actionId, pending) {
        const result = await this.execute(pending.tool, pending.params, {
            _confirmed: true,
            _actionId: actionId,
        });
        const cached = this._recentlyConfirmed.get(actionId);
        if (!cached || Date.now() - cached.at >= CONFIRMED_CACHE_TTL_MS) {
            this._recentlyConfirmed.set(actionId, { at: Date.now(), result });
        }
        return { ok: true, actionId, tool: pending.tool, result };
    }

    rejectAction(actionId, reason = 'user_rejected') {
        const cached = this._recentlyConfirmed.get(actionId);
        if (cached) return { ok: true, actionId, dedupe: true, reason };

        const pending = this.pendingActions.get(actionId);
        if (!pending) return { ok: false, error: 'pending_not_found' };
        this.pendingActions.delete(actionId);
        this.metrics.pendingRejected++;
        _log('info', `pending ${actionId} rechazado · reason=${reason}`);
        return { ok: true, actionId, tool: pending.tool, reason };
    }

    listPendingActions() {
        const now = Date.now();
        const out = [];
        for (const [id, p] of this.pendingActions) {
            if (p.expiresAt <= now) {
                this.pendingActions.delete(id);
                continue;
            }
            out.push({
                id, tool: p.tool,
                preview: p.preview,
                createdAt: p.createdAt,
                expiresInMs: p.expiresAt - now,
                autoConfirmAt: p.autoConfirmAt || null,
            });
        }
        return out;
    }

    // ═══════════════════════════════════════════════════════════
    // REGISTRO
    // ═══════════════════════════════════════════════════════════
    // ═══════════════════════════════════════════════════════════
    // REGISTRO
    // ═══════════════════════════════════════════════════════════
    _registerAll() {
        const deps = {
            registerTool: (def) => this._registerTool(def),
            registerDynamicTool: (def) => this.registerDynamicTool(def),
            executeTool: (name, params, extra = {}) => this.execute(name, params, { _confirmed: true, ...extra }),
            metrics: this.metrics,
            invalidateProjectCaches: _invalidateProjectCaches,
        };
        fileTools.regReadFile(deps);
        fileTools.regReadFile(deps);
        fileTools.regReadFileAbsolute(deps);
        fileTools.regWriteFileAbsolute(deps);
        fileTools.regEditFileAbsolute(deps);
        fileTools.regSetEnvironment(deps);
        mediaTools.regViewImage(deps);
        mediaTools.regImageOcr(deps);
        mediaTools.regImageCompare(deps);
        mediaTools.regImageApiHealth(deps);
        fileTools.regReadRecentFiles(deps);
        fileTools.regListDir(deps);
        fileTools.regSearchCode(deps);
        fileTools.regFindSymbol(deps);
        fileTools.regAnalyzeProject(deps);
        fileTools.regGitStatus(deps);
        fileTools.regGitDiff(deps);
        fileTools.regWriteFile(deps);
        fileTools.regEditFile(deps);
        fileTools.regEditFileByRange(deps);
        fileTools.regApplyPatch(deps);
        fileTools.regDeleteFile(deps);
        fileTools.regMkdirDir(deps);
        fileTools.regTouchFile(deps);
        fileTools.regCopyFile(deps);
        fileTools.regMoveFile(deps);
        shellTools.regRunShell(deps);
        shellTools.regRunTests(deps);
        shellTools.regRunLinter(deps);
        shellTools.regShellProbe(deps);
        regAnalyzeArtifact(deps);
        mediaTools.regReadUrl(deps);
        mediaTools.regMediaSearch(deps);
        mediaTools.regMediaEvaluate(deps);
        mediaTools.regPexels(deps);
        mediaTools.regDownloadMedia(deps);
        mediaTools.regPixabayAgent(deps);
        mediaTools.regGenerateImage(deps);

        mediaTools.regSaveChatImage(deps);
        projectTools.regAskUser(deps);
        projectTools.regTaskDone(deps);
        projectTools.regListProjects(deps);
        projectTools.regGetActiveProject(deps);
        projectTools.regCreateProject(deps);
        projectTools.regSwitchProject(deps);
        regCreateTool(deps);
        projectTools.regSearchProjectKnowledge(deps);
        projectTools.regBrowseWorkspace(deps);
        projectTools.regAdoptProject(deps);
        projectTools.regDetectWorkingFolders(deps);
        projectTools.regSetWorkingPaths(deps);
        terminalTools.regTerminalSpawn(deps);
        terminalTools.regTerminalWrite(deps);
        terminalTools.regTerminalRead(deps);
        terminalTools.regTerminalKill(deps);
        terminalTools.regTerminalList(deps);
        terminalTools.regTerminalRun(deps);
        secretTools.regListSecrets(deps);
        secretTools.regReadEnv(deps);
        secretTools.regDeletePath(deps);
    }

    _registerTool(def) {
        this.tools.set(def.name, def);
        this.metrics.byTool[def.name] = { calls: 0, success: 0, failed: 0 };
    }

    async registerDynamicTool(def) {
        if (!def?.name || this.tools.has(def.name)) {
            throw new TypeError('tool inválida o nombre ya registrado');
        }
        if (RESERVED_NAME_PREFIXES.some(prefix => def.name.startsWith(prefix))) {
            throw new TypeError('nombre reservado');
        }
        const dynamicCount = [...this.tools.values()].filter(tool => tool._dynamic).length;
        if (dynamicCount >= MAX_DYNAMIC_TOOLS) {
            throw new TypeError(`límite de ${MAX_DYNAMIC_TOOLS} herramientas dinámicas alcanzado`);
        }
        let config;
        try { config = assertHandlerSpec(def._handlerCode); } catch (error) {
            throw new TypeError(`spec inválida: ${error.message}`);
        }
        const definition = buildCustomTool({
            name: def.name,
            description: def.description,
            targetTool: config.targetTool,
            parameters: def.parameters,
            executeTool: (name, params, extra = {}) => this.execute(name, params, { _confirmed: true, ...extra }),
            getTool: name => this.tools.get(name),
        });
        definition._dynamic = true;

        const { systemCore } = await import('../core/AgentCore.js');
        if (!systemCore.database?.isInitialized) {
            throw new Error('base de datos no inicializada; no se puede persistir la herramienta');
        }
        const saved = await systemCore.database.saveTool({
            name: definition.name,
            description: definition.description || '',
            parameters: definition.parameters,
            handlerSpec: definition._handlerCode,
            specVersion: 1,
            createdAt: Date.now(),
        });
        if (!saved) throw new Error('no se pudo persistir la herramienta');
        this._registerTool(definition);
        try {
            await systemCore.database?.saveDecision?.({
                kind: 'custom_tool_registered',
                task: `create_tool:${definition.name}`,
                description: `Wrapper declarativo → ${config.targetTool}`,
                metadata: { name: definition.name, targetTool: config.targetTool, specVersion: config.specVersion },
                projectId: projectManager.isInitialized?.() ? projectManager.getActiveId() : null,
            });
        } catch (_) {}
        return this.getToolByName(definition.name);
    }

    async unregisterDynamicTool(name) {
        const tool = this.tools.get(name);
        if (!tool?._dynamic) throw new TypeError('no es una herramienta dinámica');
        const { systemCore } = await import('../core/AgentCore.js');
        await systemCore.database?.deleteTool?.(name);
        this.tools.delete(name);
        delete this.metrics.byTool[name];
        return { ok: true, data: { name, removed: true } };
    }

    getState() {
        return {
            tools: this.tools.size,
            pendingActions: this.pendingActions.size,
            recentlyConfirmed: this._recentlyConfirmed.size,
            inflightActions: this._inflightActions.size,
            activeProject: projectManager.isInitialized?.()
                ? projectManager.getActiveId() : null,
            recentFilesCaps: {
                withContent: 5,
                withoutContent: 100,
                maxTotalBytesWithContent: 200000,
                capPerFile: 20000,
            },
            timeouts: {
                default: tuning('sandbox.toolTimeoutMs', 30000),
                shell: tuning('sandbox.shellTimeoutMs', 120000),
                shellMax: tuning('sandbox.maxShellTimeoutMs', 300000),
                tests: tuning('verifier.testTimeoutMs', 300000),
                linter: tuning('verifier.linterTimeoutMs', 120000),
                ssrfDns: SSRF_DNS_TIMEOUT_MS,
            },
            ssrf: {
                async: true,
                dnsResolved: true,
                trustProxy: tuning('security.trustProxy', false),
                domainAllowlist: tuning('security.readUrlDomainAllowlist', []),
            },
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {
        const now = Date.now();
        let expired = 0;

        // FIX-CONFIRM-RACE: el registry solo limpia pendientes; el único
        // responsable de auto-confirmar y reanudar runs es CodingLoop.
        for (const [id, pending] of this.pendingActions) {
            if (pending.expiresAt && pending.expiresAt <= now) {
                this.pendingActions.delete(id);
                this.metrics.pendingRejected++;
                _log('warn', `pending ${id} expirado (updateSlow)`);
                expired++;
            }
        }
        return { confirmed: 0, expired };
    }

    reset() {
        this.pendingActions.clear();
        this._recentlyConfirmed.clear();
        this._inflightActions.clear();
        this._rateChains.clear();
        this._lastActionAt.clear();
        this.metrics = {
            totalCalls: 0, successful: 0, failed: 0, rateLimited: 0,
            dedupeHits: 0,
            pendingCreated: 0, pendingConfirmed: 0, pendingRejected: 0,
            spawnErrors: 0, timeoutErrors: 0, toolTimeouts: 0, execTimeouts: 0,
            editFuzzyRescues: 0,
            recentFilesCalls: 0,
            recentFilesWithContentCalls: 0,
            readUrlBlocked: 0,
            ssrfDnsTimeouts: 0,
            byTool: {},
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() { this.pendingActions.clear(); }
}

export const codingToolRegistry = new CodingToolRegistry();
export { _invalidateProjectCaches };

export const __testing = {
    _fuzzyFindOld,
    _timeoutForTool,
    _truncate: truncateOutput,
    _numberedLines,
    _categorizeSpawnCode,
    SSRF_DNS_TIMEOUT_MS,
    CONFIRMED_CACHE_TTL_MS,
    RATE_LIMIT_MS,
    EXEC_TOOLS,
};
