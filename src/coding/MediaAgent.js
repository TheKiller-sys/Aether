import { tuning } from '../config/tuning.js';
import { getMediaProvider } from './MediaProvider.js';
import { codingToolRegistry } from './CodingToolRegistry.js';
import { SandboxError } from './sandbox.js';
import { mediaEvaluator } from './MediaEvaluator.js';
import { normalizeMediaRequirement, buildSearchQuery } from './MediaRequirement.js';

const DEFAULT_DEST = () => tuning('media.agent.destDir', '.');

function _codeOf(error) {
    if (error instanceof SandboxError) return error.code;
    const message = String(error?.message || error);
    const wrappedCode = message.match(/sandbox:([a-z0-9_]+):/i);
    if (wrappedCode) return wrappedCode[1];
    if (/PIXABAY_API_KEY|pixabay_not_configured/i.test(message)) return 'pixabay_not_configured';
    if (/PEXELS_API_KEY|pexels_not_configured/i.test(message)) return 'pexels_not_configured';
    if (/presupuesto local agotado/i.test(message)) return 'media_budget';
    if (/cuota.*(Pixabay|Pexels)|rate.?limit/i.test(message)) return 'media_rate_limited';
    return 'media_error';
}

export async function search({
    query, kind = 'image', perPage = null, page = 1,
    orientation = 'any', minWidth = null, order = 'popular',
} = {}) {
    if (!['image', 'video'].includes(kind)) {
        throw new SandboxError('invalid_media_kind', 'kind debe ser image o video');
    }
    const primary = getMediaProvider();
    const resolver = tuning('media.resolver', {});
    const allowFallback = resolver.fallbackEnabled !== false;
    const fallbackName = allowFallback ? primary.fallbackName : null;
    const fallbackConfigured = !!fallbackName && primary.fallbackConfigured;
    const width = minWidth ?? (Number(resolver.minWidth) || 0);

    const tryProvider = async (providerName) => {
        const { client } = getMediaProvider(providerName);
        const method = kind === 'video' ? client.searchVideos : client.searchPhotos;
        const providerMax = providerName === 'pexels'
            ? Number(tuning('media.pexels.maxPerPage', 80)) || 80
            : Number(tuning('media.pixabay.maxPerPage', 200)) || 200;
        const count = Math.max(
            providerName === 'pexels' ? 1 : 3,
            Math.min(
                providerMax,
                Math.floor(Number(perPage) || Number(resolver.perQueryResults) || 20)
            )
        );
        const extra = providerName === 'pixabay' && kind === 'image'
            ? { minWidth: width, order }
            : { order };
        const result = await method.call(
            client,
            String(query || '').trim().slice(0, 100),
            count,
            Math.max(1, Math.floor(Number(page) || 1)),
            orientation,
            extra
        );
        const filteredItems = Array.isArray(result.items)
            ? result.items.filter(item =>
                !width || !item.width || Number(item.width) >= width
            )
            : [];
        return {
            ...result,
            provider: providerName,
            items: filteredItems.map(item => ({
                ...item,
                source: providerName,
                credit: { ...item.credit, source: item.credit?.source || providerName },
            })),
        };
    };

    if (!primary.configured) {
        if (fallbackConfigured) return tryProvider(fallbackName);
        throw new SandboxError(
            `${primary.name}_not_configured`,
            `El proveedor ${primary.name} no está configurado` +
                (fallbackName ? ` y ${fallbackName} tampoco está configurado.` : ' y no hay alternativo disponible.')
        );
    }

    try {
        const result = await tryProvider(primary.name);
        if (result.items.length > 0 || !fallbackConfigured) return result;
        return tryProvider(fallbackName);
    } catch (error) {
        if (!fallbackConfigured) throw error;
        try {
            return await tryProvider(fallbackName);
        } catch (fallbackError) {
            throw new SandboxError(
                'media_search_failed',
                `${error.message}; fallback ${fallbackName}: ${fallbackError.message}`
            );
        }
    }
}

export async function download(item, destDir = DEFAULT_DEST()) {
    if (!item?.downloadUrl) {
        return { ok: false, code: 'no_download_url', message: 'El item no tiene URL de descarga' };
    }
    if (item.hlsOnly) {
        return { ok: false, code: 'hls_not_supported', message: 'HLS (.m3u8) no es compatible' };
    }
    const saved = await codingToolRegistry.execute('download_media', {
        url: item.downloadUrl,
        id: item.id,
        source: item.source || 'pixabay',
        destPath: destDir,
    }, { _confirmed: true });
    if (!saved?.ok || !saved?.data?.path) {
        return {
            ok: false,
            code: _codeOf(new Error(saved?.error || 'download_media no devolvió una ruta')),
            message: String(saved?.error || 'download_media no devolvió una ruta'),
        };
    }
    return {
        ok: true,
        path: String(saved.data.path).replace(/\\/g, '/'),
        bytes: saved.data.bytes,
        reused: !!saved.data.reused,
        source: saved.data.source,
    };
}

export async function runPlan({
    queries = [], requirements = [], kind = 'image', destDir = DEFAULT_DEST(), limit = null,
    orientation = 'any', minWidth = null,
} = {}) {
    if (!['image', 'video', 'both'].includes(kind)) {
        throw new SandboxError('invalid_media_kind', 'kind debe ser image, video o both');
    }
    const resolver = tuning('media.resolver', {});
    const maxQueries = Math.max(1, Number(resolver.maxQueriesPerRun) || 40);
    const budget = Math.min(
        50,
        Math.max(1, Number(limit) || Number(tuning('media.agent.maxPerOrder', 20)) || 20)
    );
    const maxPage = Math.max(1, Number(tuning('media.pixabay.maxPage', 500)) || 500);
    const stats = { searched: 0, downloaded: 0, reused: 0, failed: 0, errors: [] };
    const downloaded = [];
    const failed = [];
    const seen = new Set();
    const kinds = kind === 'both' ? ['image', 'video'] : [kind];

    for (const rawQuery of queries.slice(0, maxQueries)) {
        const query = String(rawQuery || '').trim().slice(0, 100);
        if (!query) continue;
        for (const currentKind of kinds) {
            if (downloaded.length >= budget) break;
            let chosen = null;
            let page = 1;
            while (page <= maxPage && !chosen) {
                stats.searched++;
                let result;
                try {
                    result = await mediaAgent.search({
                        query,
                        kind: currentKind,
                        page,
                        orientation,
                        minWidth,
                        perPage: resolver.perQueryResults,
                    });
                } catch (error) {
                    const entry = {
                        query, kind: currentKind, code: _codeOf(error),
                        message: String(error.message || error),
                    };
                    failed.push(entry);
                    stats.failed++;
                    stats.errors.push(entry);
                    break;
                }
                const req = requirements?.find(r => {
                    const rq = buildSearchQuery(r);
                    if (rq === query) return true;
                    const subject = String(r.subject || '').trim().toLowerCase();
                    const q = query.toLowerCase();
                    return subject && (q.includes(subject) || subject.includes(q));
                }) || normalizeMediaRequirement({ query, kind: currentKind, minWidth });
                const usable = (result.items || []).filter(item =>
                    item?.downloadUrl
                    && !item.hlsOnly
                    && !seen.has(`${currentKind}|${item.id}`)
                );
                const evaluated = await mediaEvaluator.evaluateCandidates({
                    requirement: req,
                    candidates: usable,
                    evaluateTop: Math.max(1, Number(tuning('media.resolver.evaluateTop', 5)) || 5),
                });
                stats.rejections ||= [];
                stats.rejections.push(...evaluated.rejections.map(r => ({ query, kind: currentKind, ...r })));
                chosen = evaluated.approved || null;
                if (!chosen && result.items.length === 0) break;
                page++;
            }
            if (!chosen) {
                if (!failed.some(entry => entry.query === query && entry.kind === currentKind)) {
                    const entry = {
                        query,
                        kind: currentKind,
                        code: stats.rejections?.some(r => r.query === query && r.kind === currentKind)
                            ? 'no_suitable_candidates'
                            : 'no_results',
                        message: 'Sin resultados utilizables',
                    };
                    failed.push(entry);
                    stats.failed++;
                    stats.errors.push(entry);
                }
                continue;
            }
            seen.add(`${currentKind}|${chosen.id}`);
            let saved;
            try {
                saved = await mediaAgent.download(chosen, destDir);
            } catch (error) {
                saved = {
                    ok: false,
                    code: _codeOf(error),
                    message: String(error.message || error),
                };
            }
            if (saved.ok) {
                downloaded.push({
                    query,
                    kind: currentKind,
                    path: saved.path,
                    bytes: saved.bytes,
                    reused: saved.reused,
                    pageUrl: chosen.pageUrl || null,
                    credit: chosen.credit || null,
                    source: saved.source || chosen.source,
                });
                if (saved.reused) stats.reused++;
                else stats.downloaded++;
            } else {
                const entry = {
                    query, kind: currentKind, code: saved.code, message: saved.message,
                };
                failed.push(entry);
                stats.failed++;
                stats.errors.push(entry);
            }
        }
    }
    return { downloaded, failed, stats };
}

export const mediaAgent = { search, download, runPlan };
export const __testing = { _codeOf, DEFAULT_DEST };
