// src/coding/ImageGeneratorClient.js
// Cliente HTTP para el proyecto generador-de-imagenes-8fb567.
// AetherCode NO habla con sd-server: habla con el generador, que encapsula
// jobs, recuperación de PNG y clasificación de errores.
//
// Contrato:
//   GET  /api/generate-image                -> { up, busy, active, jobs[] }
//   POST /api/generate-image                -> 202 { jobId }
//   GET  /api/generate-image?jobId=X        -> { status, steps, size, elapsedMs, publicPath, error }
//   GET  /api/generate-image?jobId=X&download=1 -> PNG binario
//   DELETE /api/generate-image?jobId=X      -> cancela

import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { tuning } from '../config/tuning.js';

export const IMAGE_GENERATOR_ERROR_KINDS = Object.freeze({
    OFFLINE: 'offline',
    BUSY: 'busy',
    TIMEOUT: 'timeout',
    ABORTED: 'aborted',
    UNAUTHORIZED: 'unauthorized',
    HTTP: 'http',
    PARSE: 'parse',
    WRONG_SERVICE: 'wrong_service',
    UNKNOWN: 'unknown',
});

/** Parsea "768x768" / "768X768" a { width, height }. Devuelve null si no es válido. */
export function parseSize(size) {
    if (size === undefined || size === null || size === '') return null;
    const m = String(size).trim().match(/^(\d{2,4})\s*[xX*]\s*(\d{2,4})$/);
    if (!m) return null;
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
}


function _cfg() {
    return tuning('imageGenerator', {}) || {};
}

function _baseUrl() {
    const raw = String(_cfg().baseUrl || 'http://127.0.0.1:3001').replace(/\/+$/, '');
    return raw;
}

function _classifyError(err) {
    const code = err?.code || '';
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH') {
        return IMAGE_GENERATOR_ERROR_KINDS.OFFLINE;
    }
    if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT') {
        return IMAGE_GENERATOR_ERROR_KINDS.BUSY;
    }
    if (code === 'ABORT_ERR' || err?.name === 'AbortError') {
        return IMAGE_GENERATOR_ERROR_KINDS.ABORTED;
    }
    if (code === 'GENERATOR_TIMEOUT') return IMAGE_GENERATOR_ERROR_KINDS.TIMEOUT;
    return IMAGE_GENERATOR_ERROR_KINDS.UNKNOWN;
}

/** Traduce un status HTTP a un kind accionable. */
export function classifyHttpStatus(status, body = null) {
    if (status === 401 || status === 403) return IMAGE_GENERATOR_ERROR_KINDS.UNAUTHORIZED;
    if (status === 409) return IMAGE_GENERATOR_ERROR_KINDS.BUSY;
    if (status === 400 || status === 422) return IMAGE_GENERATOR_ERROR_KINDS.INVALID;
    return IMAGE_GENERATOR_ERROR_KINDS.HTTP;
}

function _httpFail(status, json, text, extra = {}) {
    const kind = classifyHttpStatus(status);
    const detail = (json && (json.error || json.hint)) || String(text || '').slice(0, 300) || `HTTP ${status}`;
    const out = _fail(kind, `HTTP ${status}: ${detail}`, { status, body: json || text?.slice(0, 500), ...extra });
    if (kind === IMAGE_GENERATOR_ERROR_KINDS.UNAUTHORIZED) {
        out.hint = 'El generador rechazó la petición. Configura AGENT_IMAGE_GENERATOR_TOKEN con el token que espera el generador y reinicia AetherCode.';
    } else if (kind === IMAGE_GENERATOR_ERROR_KINDS.BUSY) {
        out.hint = 'El generador ya tiene un job en curso (solo admite uno a la vez). Espera a que termine o cancélalo.';
    }
    return out;
}

function _fail(kind, error, extra = {}) {
    return { ok: false, kind, error, ...extra };
}

/**
 * La respuesta no es JSON: el puerto responde, pero no es el generador.
 * Caso típico: AGENT_IMAGE_GENERATOR_URL apunta al propio AetherCode, que
 * devuelve HTML de Express (404 "Cannot GET ..." o 401 unauthorized).
 * Se reporta como 'wrong_service' con un hint accionable en vez de un
 * genérico "respuesta no es JSON", que ocultaba la causa real.
 */
function _wrongService(status, contentType, text, base) {
    const snippet = String(text || '').replace(/\s+/g, ' ').slice(0, 160);
    const looksLikeExpress = /Cannot (GET|POST|DELETE)/i.test(snippet)
        || /x-powered-by/i.test(String(contentType))
        || /<!DOCTYPE html>/i.test(snippet);
    const out = _fail(
        IMAGE_GENERATOR_ERROR_KINDS.WRONG_SERVICE,
        `el servicio en ${base} no es el generador de imágenes (HTTP ${status}, ` +
        `${contentType || 'sin content-type'})`,
        { status, body: snippet }
    );
    out.hint = looksLikeExpress
        ? `En ${base} responde otro servicio (probablemente AetherCode). El generador debe ` +
          `escuchar en un puerto distinto: cambia AGENT_IMAGE_GENERATOR_URL o el PORT del generador.`
        : `Verifica AGENT_IMAGE_GENERATOR_URL: debe apuntar al generador (proyecto ` +
          `generador-de-imagenes-8fb567), no a otro servicio.`;
    return out;
}

/** Cabeceras comunes. Añade Authorization solo si hay token configurado. */
function _authHeaders(cfg) {
    const token = String(cfg?.authToken || '').trim();
    return token ? { Authorization: `Bearer ${token}` } : {};
}


/**
 * Petición HTTP cruda con timeouts desactivados a nivel de socket y un timer
 * de conexión propio enganchado a `socket.once('connect')`.
 *
 * Motivo: el generador puede tardar horas en un job. `headersTimeout`/`setTimeout`
 * de Node disparan aunque la conexión esté viva y el servidor simplemente tarde
 * en responder. Aquí solo medimos el tiempo hasta conectar, no hasta responder.
 */
function _request({ method = 'GET', pathname = '/', query = null, body = null, timeoutMs = null, expectBinary = false, cfg = null }) {
    const activeCfg = cfg || _cfg();
    const base = String(activeCfg.baseUrl || 'http://127.0.0.1:3001').replace(/\/+$/, '');
    let parsed;
    try {
        parsed = new URL(base);
    } catch (err) {
        return Promise.resolve(_fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, `baseUrl inválida: ${base}`));
    }

    const url = new URL(pathname, base);
    if (query) {
        for (const [k, v] of Object.entries(query)) {
            if (v === undefined || v === null || v === '') continue;
            url.searchParams.set(k, String(v));
        }
    }

    const lib = parsed.protocol === 'https:' ? https : http;
    const connectTimeoutMs = Number(timeoutMs) > 0
        ? Number(timeoutMs)
        : Number(activeCfg.requestTimeoutMs) || 30000;

    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = {
        Accept: expectBinary ? 'image/png,application/octet-stream' : 'application/json',
        ..._authHeaders(activeCfg),
    };
    if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
    }


    return new Promise((resolve) => {
        let settled = false;
        let connectTimer = null;

        const finish = (value) => {
            if (settled) return;
            settled = true;
            if (connectTimer) clearTimeout(connectTimer);
            resolve(value);
        };

        const req = lib.request(
            {
                protocol: url.protocol,
                hostname: url.hostname,
                port: url.port || (url.protocol === 'https:' ? 443 : 80),
                path: `${url.pathname}${url.search}`,
                method,
                headers,
                // Desactivamos los timeouts internos de Node: los gestionamos nosotros.
                timeout: 0,
                headersTimeout: 0,
            },
            (res) => {
                if (connectTimer) {
                    clearTimeout(connectTimer);
                    connectTimer = null;
                }
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const buffer = Buffer.concat(chunks);
                    if (expectBinary) {
                        if (res.statusCode >= 200 && res.statusCode < 300) {
                            return finish({ ok: true, status: res.statusCode, buffer, headers: res.headers });
                        }
                        return finish(_httpFail(
                            res.statusCode,
                            null,
                            buffer.toString('utf8'),
                            { phase: 'download' }
                        ));

                    }
                    const text = buffer.toString('utf8');
                    const contentType = String(res.headers?.['content-type'] || '');
                    let json = null;
                    if (text) {
                        try {
                            json = JSON.parse(text);
                        } catch (_) {
                            // No es JSON: casi siempre significa que el puerto apunta a
                            // otro servicio (p.ej. AetherCode mismo) y no al generador.
                            return finish(_wrongService(res.statusCode, contentType, text, base));
                        }
                    }
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        return finish({ ok: true, status: res.statusCode, json, headers: res.headers });
                    }
                    return finish(_httpFail(res.statusCode, json, text));

                });
                res.on('error', (err) => finish(_fail(_classifyError(err), err.message)));

            }
        );

        // Timer de conexión: solo cuenta hasta el evento 'connect'.
        connectTimer = setTimeout(() => {
            if (settled) return;
            try { req.destroy(); } catch (_) {}
            finish(_fail(
                IMAGE_GENERATOR_ERROR_KINDS.TIMEOUT,
                `timeout de conexión (${connectTimeoutMs}ms) contra ${base}`
            ));
        }, connectTimeoutMs);
        if (typeof connectTimer.unref === 'function') connectTimer.unref();

        req.once('connect', () => {
            if (connectTimer) {
                clearTimeout(connectTimer);
                connectTimer = null;
            }
        });

        req.on('error', (err) => finish(_fail(_classifyError(err), err.message)));

        if (payload) req.write(payload);
        req.end();
    });
}

export function createImageGeneratorClient(overrides = {}) {
    const cfg = { ..._cfg(), ...overrides };

    return {
        get config() {
            return cfg;
        },

        async generatorStatus() {
            return _request({ method: 'GET', pathname: '/api/generate-image', cfg });
        },

        async createGeneration({ prompt, steps, cfgScale, size, seed } = {}) {
            if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
                return _fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, 'prompt requerido');
            }
            const maxChars = Number(cfg.maxPromptChars) > 0 ? Number(cfg.maxPromptChars) : 0;
            const cleanPrompt = prompt.trim();
            if (maxChars > 0 && cleanPrompt.length > maxChars) {
                return _fail(
                    IMAGE_GENERATOR_ERROR_KINDS.INVALID,
                    `prompt demasiado largo: ${cleanPrompt.length} caracteres (máximo ${maxChars})`,
                    {
                        promptLength: cleanPrompt.length,
                        maxPromptChars: maxChars,
                        hint: `Acorta el prompt a ${maxChars} caracteres o menos.`,
                    }
                );
            }
            const requestedSize = size || cfg.size;
            const dims = parseSize(requestedSize);
            if (!dims) {
                return _fail(
                    IMAGE_GENERATOR_ERROR_KINDS.INVALID,
                    `size inválido: ${requestedSize}`,
                    { hint: "Usa el formato 'ANCHOxALTO', por ejemplo '768x768' (múltiplos de 64, 256-1024)." }
                );
            }
            // El generador espera width/height numéricos; `size` se mantiene por compatibilidad.
            const body = {
                prompt: cleanPrompt,
                steps: Number.isFinite(Number(steps)) ? Number(steps) : cfg.steps,
                cfgScale: Number.isFinite(Number(cfgScale)) ? Number(cfgScale) : cfg.cfgScale,
                width: dims.width,
                height: dims.height,
                size: `${dims.width}x${dims.height}`,
            };
            if (seed !== undefined && seed !== null && seed !== '') body.seed = Number(seed);
            return _request({ method: 'POST', pathname: '/api/generate-image', body, cfg });
        },


        async getGeneration(jobId) {
            if (!jobId) return _fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, 'jobId requerido');
            return _request({ method: 'GET', pathname: '/api/generate-image', query: { jobId }, cfg });
        },

        /**
         * Descarga el PNG del job.
         * El generador NO sirve binario por ?download=1 (devuelve el JSON de estado);
         * el PNG se publica como estatico en publicPath (/generated/<id>.png).
         * Acepta publicPath explicito para no depender de una segunda peticion.
         */
        async downloadGeneration(jobId, { publicPath = null } = {}) {
            if (!jobId) return _fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, 'jobId requerido');
            let pathname = publicPath;
            if (!pathname) {
                const state = await this.getGeneration(jobId);
                if (!state.ok) return state;
                pathname = state.json?.publicPath;
                if (!pathname) {
                    return _fail(
                        IMAGE_GENERATOR_ERROR_KINDS.INVALID,
                        `el job ${jobId} no tiene publicPath (status=${state.json?.status ?? '?'})`
                    );
                }
            }
            return _request({
                method: 'GET',
                pathname,
                timeoutMs: cfg.downloadTimeoutMs,
                expectBinary: true,
                cfg,
            });
        },

        async cancelGeneration(jobId) {
            if (!jobId) return _fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, 'jobId requerido');
            return _request({ method: 'DELETE', pathname: '/api/generate-image', query: { jobId }, cfg });
        },


        /**
         * Sondea el job hasta que termine, falle o se agote el timeout.
         * onProgress recibe el estado crudo del job en cada tick.
         */
        async waitForGeneration(jobId, { intervalMs = null, timeoutMs = null, onProgress = null } = {}) {
            if (!jobId) return _fail(IMAGE_GENERATOR_ERROR_KINDS.INVALID, 'jobId requerido');
            const pollMs = Number(intervalMs) > 0 ? Number(intervalMs) : Number(cfg.pollIntervalMs) || 3000;
            const limitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : Number(cfg.timeoutMs) || 7200000;
            const startedAt = Date.now();
            let last = null;
            let consecutiveErrors = 0;

            while (Date.now() - startedAt < limitMs) {
                const res = await this.getGeneration(jobId);
                if (!res.ok) {
                    // Un 404 aislado puede ser un reciclado del dev-server de Next
                    // (el registro de jobs vive en memoria y se pierde en HMR).
                    // Se toleran varios fallos seguidos antes de abortar el job.
                    const transient = res.kind === IMAGE_GENERATOR_ERROR_KINDS.HTTP
                        && (res.status === 404 || res.status === 502 || res.status === 503);
                    consecutiveErrors += 1;
                    if (!transient || consecutiveErrors >= 5) return res;
                    await new Promise((r) => setTimeout(r, pollMs));
                    continue;
                }
                consecutiveErrors = 0;
                last = res.json || {};

                if (typeof onProgress === 'function') {
                    try { onProgress(last); } catch (_) {}
                }

                const status = String(last.status || '').toLowerCase();
                if (status === 'done' || status === 'completed' || status === 'success') {
                    return { ok: true, job: last, elapsedMs: Date.now() - startedAt };
                }
                if (status === 'error' || status === 'failed' || status === 'cancelled' || status === 'canceled') {
                    const rawError = String(last.error || `job ${status}`);
                    const kind = /unauthori[sz]ed|401|403/i.test(rawError)
                        ? IMAGE_GENERATOR_ERROR_KINDS.UNAUTHORIZED
                        : /offline|econnrefused|no responde/i.test(rawError)
                            ? IMAGE_GENERATOR_ERROR_KINDS.OFFLINE
                            : IMAGE_GENERATOR_ERROR_KINDS.HTTP;
                    return _fail(kind, rawError, { job: last, status });
                }


                await new Promise((r) => setTimeout(r, pollMs));
            }

            return _fail(
                IMAGE_GENERATOR_ERROR_KINDS.TIMEOUT,
                `job ${jobId} no terminó en ${limitMs}ms`,
                { job: last }
            );
        },
    };
}

export const imageGeneratorClient = createImageGeneratorClient();
