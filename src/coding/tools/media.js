import path from 'path';
import { tuning } from '../../config/tuning.js';
import { SandboxError, resolvePath, readFileSafe, statFile, writeFileSafeBinary, MEDIA_EXT, isSafeUrlAsync, getProjectRoot } from '../sandbox.js';
import { getMediaProvider } from '../MediaProvider.js';
import { projectMemory } from '../ProjectMemory.js';
import { eventBus } from '../../core/EventBus.js';
import { toolLog } from './log.js';

const SSRF_DNS_TIMEOUT_MS = 5000;
const MEDIA_EXT_BY_TYPE = Object.freeze({
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/avif': 'avif', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
    'video/mp4': 'mp4', 'video/webm': 'webm',
});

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

export function regImageDecode(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'image_decode',
        category: 'read',
        write: false,
        description:
            'Analiza una imagen del proyecto: estructura técnica, paleta y heurísticas visuales. ' +
            'No realiza OCR ni reconocimiento semántico; usa media_evaluate para validar contenido.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto activo' },
                mode: {
                    type: 'string',
                    enum: ['technical', 'colors', 'design', 'full'],
                    default: 'full',
                },
                maxPixels: { type: 'number', default: 1200000 },
                samples: { type: 'number', default: 20000 },
            },
            required: ['path'],
        },
        handler: async ({ path: inputPath, mode = 'full', maxPixels, samples }) => {
            const { imageDecoder } = await import('../ImageDecoder.js');
            return imageDecoder.decodeImage(inputPath, { mode, maxPixels, samples });
        },
    });
}

export function regViewImage(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'view_image',
        category: 'read',
        write: false,
        description:
            'Analiza una imagen LOCAL del proyecto con visión por computador (OpenCV/Tesseract): ' +
            'nitidez, contornos, líneas, círculos, texto OCR y orientación. ' +
            'Geométrico, no semántico: no reconoce personas ni objetos concretos.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto activo' },
                question: { type: 'string', description: 'Qué quieres saber de la imagen (opcional)' },
            },
            required: ['path'],
        },
        handler: async ({ path: inputPath, question }) => {
            const { imageViewer } = await import('../ImageViewer.js');
            return imageViewer.describeImage({ path: inputPath, question });
        },
    });
}

export function regImageOcr(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'image_ocr',
        category: 'read',
        write: false,
        description: 'Extrae texto de una imagen local con Tesseract (OCR). Devuelve text, words, lines y confidence.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Ruta relativa a la raíz del proyecto activo' },
                lang: { type: 'string', enum: ['eng', 'spa', 'osd'], default: 'eng' },
                psm: { type: 'number', default: 3 },
                preprocess: { type: 'boolean', default: true },
            },
            required: ['path'],
        },
        handler: async ({ path: inputPath, lang = 'eng', psm = 3, preprocess = true }) => {
            const { resolvePath } = await import('../sandbox.js');
            const { ocr } = await import('../OpenCvClient.js');
            const resolved = resolvePath(inputPath);
            const result = await ocr(resolved.abs, { lang, psm, preprocess });
            return result.ok ? { ok: true, path: resolved.rel, ...result.data } : result;
        },
    });
}

export function regImageCompare(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'image_compare',
        category: 'read',
        write: false,
        description: 'Compara dos imágenes locales (pixel, ssim, histogram, phase_correlation, register, regions).',
        parameters: {
            type: 'object',
            properties: {
                path_a: { type: 'string', description: 'Primera imagen (ruta relativa)' },
                path_b: { type: 'string', description: 'Segunda imagen (ruta relativa)' },
                algorithm: { type: 'string', enum: ['pixel', 'ssim', 'histogram', 'phase_correlation', 'register', 'regions'], default: 'ssim' },
            },
            required: ['path_a', 'path_b'],
        },
        handler: async ({ path_a, path_b, algorithm = 'ssim' }) => {
            const { resolvePath } = await import('../sandbox.js');
            const { open, compare } = await import('../OpenCvClient.js');
            const a = await open(resolvePath(path_a).abs);
            const b = await open(resolvePath(path_b).abs);
            if (!a.ok) return a;
            if (!b.ok) return b;
            return compare(a.data.image_id, b.data.image_id, algorithm, {});
        },
    });
}

export function regImageApiHealth(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'image_api_health',
        category: 'read',
        write: false,
        description: 'Comprueba el estado del visor local de imágenes (OpenCV/Tesseract).',
        parameters: { type: 'object', properties: {} },
        handler: async () => {
            const { health } = await import('../OpenCvClient.js');
            return health();
        },
    });
}

export function regReadUrl(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'read_url',
        category: 'read',
        write: false,
        description:
            'Descarga contenido de una URL (docs, READMEs). Bloquea localhost/IPs privadas ' +
            'y resuelve DNS para prevenir DNS rebinding.',
        parameters: {
            type: 'object',
            properties: {
                url:      { type: 'string' },
                maxChars: { type: 'number', default: 8000 },
            },
            required: ['url'],
        },
        handler: async ({ url, maxChars = 8000 }) => {
            if (!url || !/^https?:\/\//i.test(url)) {
                return { ok: false, error: 'URL inválida (http/https)' };
            }

            // V2.6: SSRF guard ASÍNCRONO (resuelve DNS, bloquea rebinding).
            // Sin esto, un dominio con A record a 127.0.0.1 pasaba el check.
            // El DNS lookup se envuelve en timeout para no colgar el handler.
            let safe;
            try {
                safe = await Promise.race([
                    isSafeUrlAsync(url),
                    new Promise((_, reject) =>
                        setTimeout(() => reject(new Error('ssrf_dns_timeout')), SSRF_DNS_TIMEOUT_MS).unref?.()
                    ),
                ]);
            } catch (err) {
                if (err.message === 'ssrf_dns_timeout') {
                    metrics.ssrfDnsTimeouts++;
                    toolLog('warn',
                        `read_url ssrf dns timeout (${SSRF_DNS_TIMEOUT_MS}ms): ${url.substring(0, 80)}`
                    );
                    return { ok: false, error: `SSRF guard: DNS timeout (${SSRF_DNS_TIMEOUT_MS}ms)` };
                }
                metrics.readUrlBlocked++;
                toolLog('warn',
                    `read_url ssrf check falló (${err.message}): ${url.substring(0, 80)}`
                );
                return { ok: false, error: `SSRF guard: ${err.message}` };
            }

            if (!safe.ok) {
                metrics.readUrlBlocked++;
                toolLog('warn',
                    `read_url bloqueado (${safe.reason}): ${url.substring(0, 80)}`
                );
                return { ok: false, error: `URL bloqueada por SSRF guard: ${safe.reason}` };
            }

            const cap = Math.min(100000, Math.max(500, maxChars));
            try {
                const ctrl = new AbortController();
                const t = setTimeout(() => ctrl.abort(), 20000);
                const r = await fetch(url, {
                    signal: ctrl.signal,
                    headers: { 'User-Agent': 'aethercode/2.6.0' },
                    redirect: 'manual',
                });
                clearTimeout(t);
                if (r.status >= 300 && r.status < 400) {
                    return {
                        ok: false,
                        error: `redirect bloqueado (HTTP ${r.status}); proporciona URL final`,
                    };
                }
                if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
                const ct = r.headers.get('content-type') || '';
                let text = await r.text();
                if (ct.includes('html')) {
                    text = text
                        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                        .replace(/<[^>]+>/g, ' ')
                        .replace(/&nbsp;/g, ' ')
                        .replace(/&amp;/g, '&')
                        .replace(/\s+/g, ' ')
                        .trim();
                }
                return {
                    ok: true,
                    data: {
                        url,
                        content: text.substring(0, cap),
                        truncated: text.length > cap,
                    },
                };
            } catch (err) {
                return { ok: false, error: err.message };
            }
        },
    });
}

export function mediaSearchDefinition(deps, name, forcedProvider = null) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    return {
        name,
        category: 'read',
        write: false,
        description:
            'Busca imágenes o videos en la librería de stock configurada y devuelve variantes ' +
            'de descarga con atribución. Búsqueda de stock, NO generación. ' +
            'Admite filtros de orientación, tipo, color y tamaño. Solo consulta.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                kind: { type: 'string', enum: ['image', 'video'], default: 'image' },
                orientation: {
                    type: 'string',
                    enum: ['landscape', 'portrait', 'square', 'any'],
                    default: 'any',
                },
                imageType: {
                    type: 'string',
                    enum: ['photo', 'illustration', 'vector'],
                    default: 'photo',
                },
                colors: { type: 'string' },
                minWidth: { type: 'number' },
                minHeight: { type: 'number' },
                editorsChoice: { type: 'boolean', default: false },
                order: { type: 'string', enum: ['popular', 'latest'], default: 'popular' },
                perPage: { type: 'number' },
                page: { type: 'number', default: 1 },
            },
            required: ['query'],
        },
        handler: async (params = {}) => {
            const query = String(params.query || '').trim();
            if (!query) return { ok: false, error: 'query requerida' };
            const kind = params.kind || 'image';
            if (!['image', 'video'].includes(kind)) {
                return { ok: false, error: 'kind debe ser image o video' };
            }
            const orientation = params.orientation || 'any';
            if (!['landscape', 'portrait', 'square', 'any'].includes(orientation)) {
                return { ok: false, error: 'orientation inválida' };
            }

            const selected = getMediaProvider(forcedProvider);
            const search = async (providerName, client) => {
                const pixabay = providerName === 'pixabay';
                const configuredPerPage = params.perPage
                    || tuning(
                        pixabay ? 'media.pixabay.perPage' : 'media.pexels.perPage',
                        pixabay ? 20 : 12
                    );
                const min = pixabay
                    ? Number(tuning('media.pixabay.minPerPage', 3)) || 3
                    : 1;
                const max = Math.max(
                    min,
                    Number(tuning(
                        pixabay ? 'media.pixabay.maxPerPage' : 'media.pexels.maxPerPage',
                        pixabay ? 200 : 80
                    )) || (pixabay ? 200 : 80)
                );
                const perPage = Math.min(max, Math.max(min, Math.floor(Number(configuredPerPage) || min)));
                const pageCap = pixabay
                    ? Number(tuning('media.pixabay.maxPage', 500)) || 500
                    : Number.MAX_SAFE_INTEGER;
                const page = Math.min(pageCap, Math.max(1, Math.floor(Number(params.page) || 1)));
                const extra = {
                    imageType: params.imageType,
                    colors: params.colors,
                    minWidth: params.minWidth,
                    minHeight: params.minHeight,
                    editorsChoice: params.editorsChoice,
                    order: params.order,
                };
                const result = kind === 'video'
                    ? await client.searchVideos(query, perPage, page, orientation, extra)
                    : await client.searchPhotos(query, perPage, page, orientation, extra);
                return {
                    total: result.total,
                    items: result.items.map(item => ({
                        ...item,
                        credit: { ...item.credit, source: item.credit?.source || providerName },
                    })),
                };
            };

            let primary;
            try {
                primary = await search(selected.name, selected.client);
            } catch (primaryError) {
                if (!selected.fallback || selected.fallbackName === selected.name) throw primaryError;
                try {
                    return {
                        data: await search(selected.fallbackName, selected.fallback),
                    };
                } catch (fallbackError) {
                    throw new SandboxError(
                        'media_search_failed',
                        `${primaryError.message}; fallback ${selected.fallbackName}: ${fallbackError.message}`
                    );
                }
            }
            if (primary.items.length > 0
                || !selected.fallback
                || selected.fallbackName === selected.name) {
                return { data: primary };
            }
            try {
                return {
                    data: await search(selected.fallbackName, selected.fallback),
                };
            } catch (fallbackError) {
                throw new SandboxError(
                    'media_fallback_failed',
                    `sin resultados en ${selected.name}; fallback ${selected.fallbackName}: ${fallbackError.message}`
                );
            }
        },
    };
}

export function regMediaSearch(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool(mediaSearchDefinition(deps, 'media_search'));
}

export function regMediaEvaluate(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'media_evaluate',
        category: 'read',
        write: false,
        description: 'Evalúa semántica y visualmente una imagen remota contra requisitos estructurados.',
        parameters: {
            type: 'object',
            properties: {
                imageUrl: { type: 'string' },
                requirement: { type: 'object' },
            },
            required: ['imageUrl', 'requirement'],
        },
        handler: async ({ imageUrl, requirement }) => {
            const { mediaEvaluator } = await import('../MediaEvaluator.js');
            const result = await mediaEvaluator.evaluateCandidates({
                requirement,
                candidates: [{ id: 'remote', downloadUrl: imageUrl, variants: { preview: imageUrl } }],
                evaluateTop: 1,
            });
            return { ok: true, ...result };
        },
    });
}

export function regPexels(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool(mediaSearchDefinition(deps, 'pexels_search', 'pexels'));
}

export function regPixabayAgent(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'pixabay_agent',
        category: 'write',
        write: true,
        description:
            'Descarga medios de stock (Pixabay con fallback Pexels). No genera imágenes. ' +
            'Evalúa los candidatos con el visor local OpenCV (nitidez, tipo de imagen, entropía) ' +
            'sin llamar a un LLM de visión. Devuelve rutas locales, páginas de origen y créditos.',
        parameters: {
            type: 'object',
            properties: {
                queries: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Búsquedas en inglés, por ejemplo ["modern cafe interior"]',
                },
                kind: { type: 'string', enum: ['image', 'video', 'both'], default: 'image' },
                destDir: { type: 'string', description: 'Carpeta destino relativa al proyecto', default: '.' },
                limit: { type: 'number', description: 'Máximo de descargas', default: 10 },
                orientation: {
                    type: 'string',
                    enum: ['any', 'landscape', 'portrait', 'square'],
                    default: 'landscape',
                },
                minWidth: { type: 'number', default: 800 },
            },
            required: ['queries'],
        },
        handler: async ({
            queries, kind = 'image',
            destDir = tuning('media.agent.destDir', '.'),
            limit = 10, orientation = 'landscape', minWidth = 800,
        }) => {
            if (!Array.isArray(queries) || queries.length === 0) {
                return { ok: false, error: 'pixabay_agent_error: queries vacío' };
            }
            const safeDest = String(destDir || '.').replace(/\\/g, '/');
            if (safeDest.split('/').includes('..')) {
                return { ok: false, error: 'pixabay_agent_error: destDir fuera del proyecto' };
            }
            try {
                const { mediaAgent } = await import('../MediaAgent.js');
                const result = await mediaAgent.runPlan({
                    queries,
                    kind,
                    destDir: safeDest,
                    limit: Math.min(50, Math.max(1, Number(limit) || 10)),
                    orientation,
                    minWidth,
                });
                return { ok: true, data: result };
            } catch (error) {
                return {
                    ok: false,
                    error: `pixabay_agent_error: ${String(error.message || error).slice(0, 300)}`,
                };
            }
        },
    });
}

export function regDownloadMedia(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'download_media',
        category: 'write',
        write: true,
        description:
            'Descarga un medio de STOCK a una carpeta del proyecto. Requiere confirmación ' +
            'antes de escribir. Solo acepta imágenes compatibles, MP4 y WebM.',
        parameters: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'URL real de una variante devuelta por media_search' },
                id: { type: 'string', description: 'ID del medio para el nombre local' },
                source: { type: 'string', description: 'Proveedor de origen (pixabay o pexels)' },
                destPath: {
                    type: 'string',
                    description: 'Carpeta destino relativa al proyecto',
                    default: 'public/assets/media',
                },
                maxBytes: { type: 'number' },
                timeoutMs: { type: 'number', default: 90000 },
            },
            required: ['url'],
        },
        handler: async ({
            url,
            id,
            source,
            destPath = tuning('media.destDir', 'public/assets/media'),
            maxBytes,
            timeoutMs = tuning('media.timeoutMs', 90000),
        }) => {
            let currentUrl;
            try {
                currentUrl = new URL(String(url));
            } catch (_) {
                throw new SandboxError('invalid_url', 'URL de descarga inválida');
            }
            if (currentUrl.protocol !== 'https:') {
                throw new SandboxError('protocol_not_allowed', 'solo se permiten URLs HTTPS');
            }
            if (/\.m3u8(?:$|[?#])/i.test(currentUrl.href)) {
                throw new SandboxError('hls_not_supported', 'HLS (.m3u8) no es compatible');
            }

            const configuredCap = Math.max(
                1,
                Number(tuning('media.maxBytes', 26214400)) || 26214400
            );
            const requestedCap = Number(maxBytes);
            const cap = Number.isFinite(requestedCap) && requestedCap > 0
                ? Math.min(configuredCap, Math.floor(requestedCap))
                : configuredCap;
            const configuredRedirects = Number(tuning('media.maxRedirects', 3));
            const maxRedirects = Number.isFinite(configuredRedirects)
                ? Math.max(0, Math.floor(configuredRedirects))
                : 3;
            const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
                ? Math.floor(Number(timeoutMs))
                : 90000;
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), effectiveTimeout);
            let response;
            let finalUrl = currentUrl;

            try {
                for (let hop = 0; hop <= maxRedirects; hop++) {
                    if (/\.m3u8(?:$|[?#])/i.test(finalUrl.href)) {
                        throw new SandboxError(
                            'hls_not_supported',
                            'HLS (.m3u8) no es compatible'
                        );
                    }
                    await _assertSafeMediaUrl(
                        finalUrl.href,
                        tuning('media.domainAllowlist', [])
                    );

                    response = await fetch(finalUrl, {
                        signal: controller.signal,
                        headers: { Accept: 'image/*,video/mp4,video/webm' },
                        redirect: 'manual',
                    });
                    if (![301, 302, 303, 307, 308].includes(response.status)) break;
                    if (hop >= maxRedirects) {
                        await response.body?.cancel();
                        throw new SandboxError(
                            'redirect_limit',
                            `la descarga excedió ${maxRedirects} redirects`
                        );
                    }
                    const location = response.headers.get('location');
                    await response.body?.cancel();
                    if (!location) {
                        throw new SandboxError(
                            'redirect_missing_location',
                            'redirect sin encabezado Location'
                        );
                    }
                    finalUrl = new URL(location, finalUrl);
                    if (finalUrl.protocol !== 'https:') {
                        throw new SandboxError(
                            'protocol_not_allowed',
                            'redirect a una URL no HTTPS'
                        );
                    }
                }

                if (!response || !response.ok) {
                    throw new SandboxError(
                        'media_http',
                        `descarga HTTP ${response?.status || 'sin respuesta'}`
                    );
                }
                const contentType = (response.headers.get('content-type') || '')
                    .split(';')[0]
                    .trim()
                    .toLowerCase();
                if (!Object.prototype.hasOwnProperty.call(MEDIA_EXT_BY_TYPE, contentType)
                    || !Object.prototype.hasOwnProperty.call(
                        MEDIA_EXT,
                        MEDIA_EXT_BY_TYPE[contentType]
                    )) {
                    await response.body?.cancel();
                    throw new SandboxError(
                        'media_type_not_allowed',
                        `Content-Type no permitido: ${contentType || 'desconocido'}`
                    );
                }
                const contentLength = Number(response.headers.get('content-length'));
                if (Number.isFinite(contentLength) && contentLength > cap) {
                    await response.body?.cancel();
                    throw new SandboxError(
                        'file_too_large',
                        `content-length ${contentLength}B > ${cap}B`
                    );
                }

                const chunks = [];
                let bytes = 0;
                if (!response.body) {
                    throw new SandboxError('empty_response', 'respuesta sin contenido');
                }
                const reader = response.body.getReader();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        const chunk = Buffer.from(value);
                        bytes += chunk.length;
                        if (bytes > cap) {
                            controller.abort();
                            await reader.cancel().catch(() => {});
                            throw new SandboxError(
                                'file_too_large',
                                `descarga excedió el límite de ${cap}B`
                            );
                        }
                        chunks.push(chunk);
                    }
                } finally {
                    reader.releaseLock();
                }

                const requestedSource = String(source || '').toLowerCase();
                const mediaSource = ['pixabay', 'pexels'].includes(requestedSource)
                    ? requestedSource
                    : _inferMediaSource(finalUrl.href);
                const filename = _safeMediaName(finalUrl.href, id, contentType, mediaSource);
                let relativeDir = String(destPath || tuning(
                    'media.destDir',
                    'public/assets/media'
                ));
                if (path.extname(relativeDir)) relativeDir = path.dirname(relativeDir);
                const relativePath = path.join(relativeDir, filename);
                let saved;
                let reused = false;
                try {
                    saved = writeFileSafeBinary(
                        relativePath,
                        Buffer.concat(chunks, bytes),
                        { maxBytes: cap }
                    );
                } catch (error) {
                    if (!(error instanceof SandboxError) || error.code !== 'already_exists') {
                        throw error;
                    }
                    const existing = statFile(relativePath);
                    if (!existing.exists || !existing.isFile) throw error;
                    saved = { rel: existing.rel, bytes: existing.size };
                    reused = true;
                }
                const indexed = await projectMemory.reindexFile(saved.rel);
                if (!indexed) {
                    toolLog('warn', `media descargado pero no indexado en ProjectMemory: ${saved.rel}`);
                }
                if (!reused) {
                    eventBus.emit('media_downloaded', {
                        path: saved.rel,
                        kind: contentType.startsWith('video/') ? 'video' : 'image',
                        bytes: saved.bytes,
                        source: mediaSource,
                    });
                }

                return {
                    data: {
                        path: saved.rel,
                        bytes: saved.bytes,
                        contentType,
                        source: mediaSource,
                        indexed,
                        reused,
                    },
                };
            } finally {
                clearTimeout(timer);
            }
        },
    });
}

export function regGenerateImage(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'generate_image',
        category: 'write',
        write: true,
        description:
            'Genera una imagen real con IA (sd-server vía el servicio generador-de-imagenes) y la guarda en el proyecto. ' +
            'Es la tool por defecto para crear imágenes. Devuelve la ruta del PNG. ' +
            'Solo si el generador IA está caído o deshabilitado cae al modo procedural (gradientes/ruido, no es una foto).',
        parameters: {
            type: 'object',
            properties: {
                prompt: {
                    type: 'string',
                    description:
                        'Descripción de la imagen a generar. Máximo 1000 caracteres ' +
                        '(configurable con AGENT_IMAGE_GENERATOR_MAX_PROMPT_CHARS). ' +
                        'Sé específico: sujeto, estilo, iluminación, composición. Sin texto largo ni párrafos.',
                },

                size: { type: 'string', default: '768x768', description: "Ancho x alto, formato 'ANCHOxALTO'. Múltiplos de 64 entre 256 y 1024 (ej. 768x768, 1024x768)." },
                steps: { type: 'number', description: 'Pasos de difusión (solo modo IA). 20 por defecto; más pasos = más calidad y más tiempo.' },
                seed: { type: 'number', description: 'Semilla (opcional, solo modo IA)' },
                destPath: { type: 'string', default: 'public/assets/media' },
                mode: {
                    type: 'string',
                    enum: ['ai', 'procedural'],
                    default: 'ai',
                    description: 'ai = modelo real (default). procedural = gradientes deterministas, sin modelo.',
                },
            },
            required: ['prompt'],
        },
        handler: async ({ prompt, size = '768x768', steps, seed, destPath = 'public/assets/media', mode = 'ai' }) => {

            const _procedural = async (reason) => {
                const { imageGenerator } = await import('../ImageGenerator.js');
                const result = await imageGenerator.generateImage({ prompt, size, destPath });
                return {
                    ...result,
                    data: { ...(result?.data || {}), source: 'procedural', fallbackReason: reason || null },
                };
            };

            if (mode === 'procedural') return _procedural('solicitado_explicitamente');

            const cfg = tuning('imageGenerator', {}) || {};
            if (!cfg.enabled) return _procedural('image_generator_disabled');

            const { imageGeneratorService } = await import('../ImageGeneratorService.js');
            const result = await imageGeneratorService.generate({ prompt, steps, size, seed, destPath });
            if (result.ok) return result;

            // Solo degradamos a procedural cuando el generador NO está disponible.
            // unauthorized / busy / invalid / timeout / wrong_service deben fallar
            // de forma visible: degradar en silencio oculta el problema real.
            if (result.kind === 'offline' || result.kind === 'disabled') {
                const fallback = await _procedural(result.error);
                return {
                    ...fallback,
                    data: {
                        ...(fallback?.data || {}),
                        hint: `Generador IA no disponible en ${cfg.baseUrl}. Se usó modo procedural. ` +
                              'Arranca el generador y sd-server para imágenes reales.',
                    },
                };
            }
            return result;

        },
    });
}


export function regSaveChatImage(deps) {

    const { registerTool } = deps;
    registerTool({
        name: 'save_chat_image',
        category: 'write',
        write: true,
        description:
            'Copia una imagen ya adjuntada por el usuario (source) a otra ruta del proyecto (dest). ' +
            'No descarga de internet ni genera imágenes: solo copia imágenes adjuntas dentro del proyecto.',
        parameters: {
            type: 'object',
            properties: {
                source: { type: 'string', description: 'Ruta relativa del adjunto guardado' },
                dest: { type: 'string', description: 'Ruta relativa destino dentro del proyecto' },
                overwrite: { type: 'boolean', default: false },
            },
            required: ['source', 'dest'],
        },
        handler: async ({ source, dest, overwrite }) => {
            const { copySafe, resolvePath } = await import('../sandbox.js');
            const attachmentDir = String(tuning('media.chat.attachmentDir', 'public/assets/media'))
                .replace(/\\/g, '/').replace(/\/+$/, '');
            const normalizedDir = path.posix.normalize(attachmentDir).replace(/^\.\//, '');
            const normalizedSource = path.posix.normalize(String(source || '').replace(/\\/g, '/'));
            if (!normalizedSource.startsWith(`${normalizedDir}/chat-`)
                || !/\.(png|jpe?g|webp|gif|avif|ico)$/i.test(normalizedSource)) {
                throw new Error('source debe ser una imagen adjunta guardada por el chat');
            }
            const src = resolvePath(normalizedSource);
            const copied = copySafe(normalizedSource, dest, { overwrite: overwrite === true });
            return {
                ok: true,
                from: src.rel.replace(/\\/g, '/'),
                path: copied.dst.replace(/\\/g, '/'),
            };
        },
    });
}
