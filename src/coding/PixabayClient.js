import { SandboxError } from './sandbox.js';
import { tuning } from '../config/tuning.js';

const API = () => tuning('media.pixabay.baseUrl', 'https://pixabay.com/api/');
const CACHE = new Map();
const _budget = { windowStart: Date.now(), used: 0 };
const ORIENTATION_MAP = {
    landscape: 'horizontal',
    portrait: 'vertical',
    square: undefined,
    any: undefined,
};

function _key() {
    const key = process.env.PIXABAY_API_KEY;
    if (!key) {
        throw new SandboxError(
            'pixabay_not_configured',
            'Falta PIXABAY_API_KEY. Obtén una en https://pixabay.com/api/docs/ y expórtala.'
        );
    }
    return key;
}

function _redact(value) {
    const key = process.env.PIXABAY_API_KEY;
    return String(value)
        .replace(/([?&]key=)[^&\s]+/gi, '$1***')
        .replace(key ? new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g') : /$^/, '***');
}

function _consume(count = 1) {
    const now = Date.now();
    const limit = Number(tuning('media.pixabay.requestsPerMinute', 80)) || 80;
    if (now - _budget.windowStart >= 60000) {
        _budget.windowStart = now;
        _budget.used = 0;
    }
    if (_budget.used + count > limit) {
        throw new SandboxError(
            'pixabay_budget',
            `presupuesto local agotado (${_budget.used}/${limit} en el último minuto)`
        );
    }
    _budget.used += count;
}

function _cacheKey(pathname, params) {
    return `${pathname}|${JSON.stringify(
        Object.fromEntries(Object.entries(params).filter(([, value]) =>
            value !== undefined && value !== null && value !== ''
        ).sort(([a], [b]) => a.localeCompare(b)))
    )}`;
}

async function _get(pathname, params = {}, timeoutMs = 20000) {
    const key = _key();
    const cacheKey = _cacheKey(pathname, params);
    const ttl = Math.max(0, Number(tuning('media.pixabay.cacheTtlMs', 300000)) || 0);
    const cached = CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < ttl) return cached.value;
    if (cached) CACHE.delete(cacheKey);

    _consume();
    const url = new URL(pathname, API());
    for (const [param, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            url.searchParams.set(param, String(value));
        }
    }
    url.searchParams.set('key', key);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { Accept: 'application/json' },
            redirect: 'error',
        });
        if (response.status === 429) {
            throw new SandboxError('pixabay_rate_limited', 'cuota de Pixabay agotada');
        }
        if (!response.ok) {
            const body = await response.text();
            let detail = `HTTP ${response.status}`;
            try {
                const parsed = JSON.parse(body);
                if (parsed.error) detail = String(parsed.error);
            } catch (_) {}
            const redacted = _redact(detail);
            const invalidKey = response.status === 400
                && /api.?key|key.*invalid|invalid.*key|key.*valid/i.test(redacted);
            throw new SandboxError(
                invalidKey ? 'pixabay_unauthorized' : 'pixabay_http',
                invalidKey ? 'API key inválida' : _redact(redacted)
            );
        }
        const value = await response.json();
        CACHE.set(cacheKey, { at: Date.now(), value });
        return value;
    } catch (error) {
        if (error instanceof SandboxError) throw error;
        throw new SandboxError('pixabay_request', _redact(error.message));
    } finally {
        clearTimeout(timer);
    }
}

function _credit(hit) {
    return {
        author: hit.user || null,
        url: hit.user_id && hit.user
            ? `https://pixabay.com/users/${encodeURIComponent(hit.user)}-${hit.user_id}/`
            : null,
        avatar: hit.userImageURL || null,
        source: 'pixabay',
    };
}

export function normalizePhoto(hit) {
    return {
        id: hit.id,
        kind: 'image',
        width: hit.imageWidth,
        height: hit.imageHeight,
        avgColor: null,
        alt: (hit.tags || '').trim() || null,
        pageUrl: hit.pageURL,
        credit: _credit(hit),
        variants: {
            preview: hit.previewURL,
            webformat: hit.webformatURL,
            large: hit.largeImageURL,
            previewSize: `${hit.previewWidth}x${hit.previewHeight}`,
            webformatSize: `${hit.webformatWidth}x${hit.webformatHeight}`,
            largeSize: `${hit.imageWidth}x${hit.imageHeight}`,
        },
        downloadUrl: hit.largeImageURL || hit.webformatURL || null,
        maxWidthAvailable: 1280,
        isOriginal: false,
    };
}

export function normalizeVideo(hit) {
    const order = ['large', 'medium', 'small', 'tiny'];
    const videoFiles = order
        .map(tier => ({ tier, video: hit.videos?.[tier] }))
        .filter(({ video }) => typeof video?.url === 'string' && video.url.length > 0);
    const variants = videoFiles
        .filter(({ video }) => !/\.m3u8(?:$|[?#])/i.test(video.url))
        .map(({ tier, video }) => ({
            w: video.width,
            h: video.height,
            size: video.size,
            tier,
            url: video.url,
        }));
    return {
        id: hit.id,
        kind: 'video',
        width: hit.videos?.large?.width || null,
        height: hit.videos?.large?.height || null,
        durationSec: hit.duration,
        poster: hit.videos?.medium?.thumbnail || null,
        pageUrl: hit.pageURL,
        credit: _credit(hit),
        variants,
        downloadUrl: variants[0]?.url || null,
        hlsOnly: variants.length === 0
            && videoFiles.length > 0
            && videoFiles.every(({ video }) => /\.m3u8(?:$|[?#])/i.test(video.url)),
    };
}

function _normalizePage(result, normalize) {
    return {
        total: Number(result.totalHits) || 0,
        items: (Array.isArray(result.hits) ? result.hits : []).map(normalize),
    };
}

function _config() {
    return {
        minPerPage: Number(tuning('media.pixabay.minPerPage', 3)) || 3,
        maxPerPage: Number(tuning('media.pixabay.maxPerPage', 200)) || 200,
        maxPage: Number(tuning('media.pixabay.maxPage', 500)) || 500,
        lang: tuning('media.pixabay.lang', 'es'),
        imageType: tuning('media.pixabay.imageType', 'photo'),
        safesearch: tuning('media.pixabay.safesearch', true),
    };
}

function _pageParams(query, perPage, page, orientation, extra, kind) {
    const config = _config();
    const count = Math.min(config.maxPerPage, Math.max(config.minPerPage, Math.floor(Number(perPage) || 20)));
    const pageNumber = Math.min(config.maxPage, Math.max(1, Math.floor(Number(page) || 1)));
    return {
        q: query || undefined,
        lang: extra.lang || config.lang,
        image_type: kind === 'video' ? undefined : (extra.imageType || config.imageType),
        orientation: ORIENTATION_MAP[orientation] ?? undefined,
        category: extra.category,
        colors: extra.colors,
        min_width: extra.minWidth,
        min_height: extra.minHeight,
        editors_choice: extra.editorsChoice ? 'true' : undefined,
        safesearch: config.safesearch ? 'true' : 'false',
        order: extra.order || 'popular',
        page: pageNumber,
        per_page: count,
    };
}

export const pixabayClient = {
    async searchPhotos(query, perPage, page, orientation = 'any', extra = {}) {
        const result = await _get('', _pageParams(query, perPage, page, orientation, extra, 'image'));
        return _normalizePage(result, normalizePhoto);
    },
    async searchVideos(query, perPage, page, orientation = 'any', extra = {}) {
        const params = _pageParams(query, perPage, page, orientation, extra, 'video');
        const result = await _get('videos/', params);
        return _normalizePage(result, normalizeVideo);
    },
    async curated(perPage, page) {
        const result = await _get('', _pageParams(
            '',
            perPage,
            page,
            'any',
            { editorsChoice: true, order: 'popular' },
            'image'
        ));
        return _normalizePage(result, normalizePhoto);
    },
};

export const __testing = {
    get budget() { return { ..._budget }; },
    clearCache() { CACHE.clear(); },
    redact: _redact,
};
