// src/coding/ImageGeneratorService.js
// Orquesta: crear job -> esperar -> descargar PNG -> escribir en el proyecto.
// El cliente HTTP es lo único que habla con el generador (puerto 3001).

import path from 'node:path';
import { tuning } from '../config/tuning.js';
import { writeFileSafeBinary } from './sandbox.js';
import { projectMemory } from './ProjectMemory.js';
import { eventBus } from '../core/EventBus.js';
import { imageGeneratorClient, IMAGE_GENERATOR_ERROR_KINDS } from './ImageGeneratorClient.js';

function _safeStem(prompt) {
    return String(prompt || 'img')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'img';
}

/** Detecta extensión por magic bytes. Devuelve null si no es una imagen conocida. */
export function detectImageExt(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;
    if (buffer.length >= 4
        && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) return 'png';
    if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) return 'jpg';
    if (buffer.length >= 12
        && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
        && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'webp';
    return null;
}

/** Lee width/height de la cabecera IHDR de un PNG. Devuelve null si no aplica. */
function _pngSize(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
    if (detectImageExt(buffer) !== 'png') return null;
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function _normalizeDest(destPath, fallback) {
    const raw = String(destPath || fallback || 'public/assets/media').replace(/\\/g, '/');
    if (raw.split('/').includes('..')) return null;
    return raw.replace(/^\/+/, '').replace(/\/+$/, '');
}

/** Hint accionable por kind de error del generador. */
function _kindHint(kind, baseUrl) {
    switch (kind) {
        case 'offline':
            return `El generador no responde en ${baseUrl}. Arráncalo con: npm start (en generador-de-imagenes-8fb567).`;
        case 'wrong_service':
            return `En ${baseUrl} hay otro servicio, no el generador. Usa un puerto distinto para cada uno ` +
                   `(AGENT_IMAGE_GENERATOR_URL vs PORT de AetherCode).`;
        case 'unauthorized':
            return `El generador exige Bearer válido. Ajusta AGENT_IMAGE_GENERATOR_TOKEN (no reutilices AGENT_AUTH_TOKEN).`;
        case 'busy':
            return 'El generador ya tiene un job en curso. Espera a que termine o cancélalo.';
        case 'timeout':
            return 'El job excedió el margen de espera. Revisa AGENT_IMAGE_GENERATOR_TIMEOUT_MS y el log del generador.';
        default:
            return undefined;
    }
}

/**
 * Cancela el job activo del generador si lo hay. El sd-server es monohilo:
 * un job huérfano deja el servicio ocupado y el siguiente POST recibe 409.
 * Best-effort: cualquier fallo aquí no debe bloquear la generación.
 */
async function _clearOrphanJob(client) {
    try {
        const st = await client.generatorStatus();
        if (st?.ok && st.json?.busy && st.json?.active?.id) {
            await client.cancelGeneration(st.json.active.id);
        }
    } catch (_) { /* el generador pudo terminar solo */ }
}

export function createImageGeneratorService({ client = imageGeneratorClient, config = null } = {}) {
    const readCfg = () => config || tuning('imageGenerator', {}) || {};
    return {
        async generate({ prompt, steps, cfgScale, size, seed, destPath, onJobCreated } = {}) {
            const cfg = readCfg();
            if (!cfg.enabled) {
                return {
                    ok: false,
                    error: 'image_generator_disabled',
                    kind: 'disabled',
                    hint: 'Configura AGENT_IMAGE_GENERATOR_ENABLED=true',
                };
            }
            if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
                return { ok: false, error: 'image_generator_prompt_requerido', kind: 'invalid' };
            }
            const cleanPrompt = prompt.trim();
            const maxChars = Number(cfg.maxPromptChars) > 0 ? Number(cfg.maxPromptChars) : 0;
            if (maxChars > 0 && cleanPrompt.length > maxChars) {
                return {
                    ok: false,
                    error: `image_generator_prompt_demasiado_largo: ${cleanPrompt.length} caracteres (máximo ${maxChars})`,
                    kind: 'invalid',
                    promptLength: cleanPrompt.length,
                    maxPromptChars: maxChars,
                    hint: `Acorta el prompt a ${maxChars} caracteres o menos.`,
                };
            }


            const destDir = _normalizeDest(destPath, cfg.destDir);
            if (destDir === null) {
                return {
                    ok: false,
                    error: 'image_generator_dest_invalido',
                    kind: 'invalid',
                    hint: 'destPath no puede salir del proyecto',
                };
            }

            // El sd-server es monohilo. Si quedó un job huérfano de un turno
            // anterior (proceso reiniciado, handler abandonado), el POST devolverá
            // 409 BUSY y el usuario tendría que esperar a que termine solo.
            // Cancelarlo antes de crear el nuevo convierte el 409 en auto-recuperación.
            await _clearOrphanJob(client);

            let created = await client.createGeneration({ prompt: cleanPrompt, steps, cfgScale, size, seed });
            if (!created.ok && created.kind === IMAGE_GENERATOR_ERROR_KINDS.BUSY) {
                // Carrera entre el preflight y el POST: reintentar una vez.
                await _clearOrphanJob(client);
                created = await client.createGeneration({ prompt: cleanPrompt, steps, cfgScale, size, seed });
            }
            if (!created.ok) {
                return {
                    ok: false,
                    error: created.error,
                    kind: created.kind,
                    hint: created.hint || _kindHint(created.kind, cfg.baseUrl),
                };
            }


            // El generador devuelve { id }, no { jobId }.
            const jobId = created.json?.id || created.json?.jobId;
            if (!jobId) {
                return { ok: false, error: 'image_generator_sin_jobId', kind: 'invalid' };
            }

            // Permite al registry cancelar el job si el handler se abandona por timeout.
            if (typeof onJobCreated === 'function') {
                try { onJobCreated(jobId); } catch (_) { /* no crítico */ }
            }

            // El sd-server es monohilo: si abandonamos la espera sin cancelar,
            // el job sigue vivo y el siguiente intento recibe 409 BUSY.
            // Todo camino de fallo pasa por aquí antes de devolver.
            let completed = false;
            let waited = null;
            let downloaded = null;
            try {
                waited = await client.waitForGeneration(jobId);
                if (!waited.ok) {
                    return {
                        ok: false,
                        error: waited.error,
                        kind: waited.kind,
                        jobId,
                        job: waited.job || null,
                        hint: waited.hint || _kindHint(waited.kind, cfg.baseUrl),
                    };
                }

                downloaded = await client.downloadGeneration(jobId, {
                    publicPath: waited.job?.publicPath || null,
                });
                if (!downloaded.ok) {
                    return {
                        ok: false,
                        error: downloaded.error,
                        kind: downloaded.kind,
                        jobId,
                        hint: downloaded.hint || _kindHint(downloaded.kind, cfg.baseUrl),
                    };
                }
                completed = true;
            } finally {
                if (!completed) {
                    // Best-effort: liberar el sd-server para la siguiente imagen.
                    try {
                        await client.cancelGeneration(jobId);
                    } catch (_) { /* el generador pudo terminar solo */ }
                }
            }



            const bytes = downloaded.buffer;
            const ext = detectImageExt(bytes);
            if (!ext) {
                return {
                    ok: false,
                    error: 'image_generator_formato_desconocido',
                    kind: 'invalid',
                    jobId,
                    hint: 'Los bytes descargados no son PNG/JPEG/WebP',
                };
            }

            const relativePath = path.posix.join(destDir, `sd-${_safeStem(prompt)}-${jobId}.${ext}`);

            let written;
            try {
                written = writeFileSafeBinary(relativePath, bytes, { overwrite: true });
            } catch (err) {
                return {
                    ok: false,
                    error: `image_generator_write_failed: ${err.message}`,
                    kind: 'write',
                    jobId,
                };
            }

            await projectMemory.reindexFile(written.rel).catch(() => {});

            const dims = _pngSize(bytes);
            eventBus.emit('media_generated', {
                path: written.rel,
                kind: 'image',
                bytes: written.bytes,
                source: 'image-generator',
                jobId,
                prompt: String(prompt).slice(0, 300),
            });

            return {
                ok: true,
                data: {
                    path: written.rel.replace(/\\/g, '/'),
                    bytes: written.bytes,
                    jobId,
                    elapsedMs: waited.elapsedMs,
                    width: dims?.width ?? null,
                    height: dims?.height ?? null,
                    size: size || cfg.size,
                    source: 'image-generator',
                },
            };
        },
    };
}

export const imageGeneratorService = createImageGeneratorService();
