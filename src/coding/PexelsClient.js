import { SandboxError } from './sandbox.js';
import { tuning } from '../config/tuning.js';

const API = () => tuning('media.pexels.baseUrl', 'https://api.pexels.com');
const CACHE = new Map();
const _budget = { windowStart: Date.now(), used: 0 };

function _key() {
    const key = process.env.PEXELS_API_KEY;
    if (!key) {
        throw new SandboxError(
            'pexels_not_configured',
            'Falta PEXELS_API_KEY. Crea una en https://www.pexels.com/api/ y expórtala.'
        );
    }
    return key;
}

function _consume(count = 1) {
    const now = Date.now();
    const limit = Number(tuning('media.pexels.requestsPerHour', 150)) || 150;
    if (now - _budget.windowStart >= 3600000) {
        _budget.windowStart = now;
        _budget.used = 0;
    }
    if (_budget.used + count > limit) {
        throw new SandboxError(
            'pexels_budget',
            `presupuesto local agotado (${_budget.used}/${limit} en la última hora)`
        );
    }
    _budget.used += count;
}

async function _get(pathname, params = {}, timeoutMs = 20000) {
    const url = new URL(pathname, API());
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
            url.searchParams.set(key, String(value));
        }
    }

    const cacheKey = url.toString();
    const ttl = Math.max(0, Number(tuning('media.pexels.cacheTtlMs', 300000)) || 0);
    const cached = CACHE.get(cacheKey);
    if (cached && Date.now() - cached.at < ttl) return cached.value;
    if (cached) CACHE.delete(cacheKey);

    const apiKey = _key();
    _consume();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: { Authorization: apiKey, Accept: 'application/json' },
            redirect: 'error',
        });
        if (response.status === 401) {
            throw new SandboxError('pexels_unauthorized', 'API key inválida');
        }
        if (response.status === 429) {
            throw new SandboxError(
                'pexels_rate_limited',
                `cuota agotada; reintenta en ${response.headers.get('x-ratelimit-reset') || '~1h'}`
            );
        }
        if (!response.ok) {
            throw new SandboxError('pexels_http', `HTTP ${response.status}`);
        }
        const value = await response.json();
        CACHE.set(cacheKey, { at: Date.now(), value });
        return value;
    } finally {
        clearTimeout(timer);
    }
}

export function normalizePhoto(photo) {
    return {
        id: photo.id,
        kind: 'image',
        width: photo.width,
        height: photo.height,
        avgColor: photo.avg_color || null,
        alt: (photo.alt || '').trim() || null,
        pageUrl: photo.url,
        credit: {
            author: photo.photographer,
            url: photo.photographer_url,
            source: 'pexels',
        },
        variants: photo.src || {},
        downloadUrl: photo.src?.large2x || photo.src?.original || null,
    };
}

export function normalizeVideo(video) {
    const mp4 = (video.video_files || [])
        .filter(file => file.file_type === 'video/mp4' && !/\.m3u8/i.test(file.link || ''))
        .sort((a, b) => (b.width * b.height) - (a.width * a.height));
    const best = mp4[0] || null;
    return {
        id: video.id,
        kind: 'video',
        width: video.width,
        height: video.height,
        durationSec: video.duration,
        poster: video.image || null,
        pageUrl: video.url,
        credit: { author: video.user?.name, url: video.user?.url, source: 'pexels' },
        variants: mp4.map(file => ({
            w: file.width,
            h: file.height,
            quality: file.quality,
            url: file.link,
        })),
        downloadUrl: best?.link || null,
        hlsOnly: mp4.length === 0,
    };
}

function _normalizePage(result, key, normalize) {
    return {
        total: Number(result.total_results) || 0,
        items: (Array.isArray(result[key]) ? result[key] : []).map(normalize),
    };
}

export const pexelsClient = {
    async searchPhotos(query, perPage, page, orientation = 'any') {
        const result = await _get('/v1/search', {
            query,
            per_page: perPage,
            page,
            orientation: orientation === 'any' ? undefined : orientation,
        });
        return _normalizePage(result, 'photos', normalizePhoto);
    },
    async searchVideos(query, perPage, page, orientation = 'any') {
        const result = await _get('/videos/search', {
            query,
            per_page: perPage,
            page,
            orientation: orientation === 'any' ? undefined : orientation,
        });
        return _normalizePage(result, 'videos', normalizeVideo);
    },
    async curated(perPage, page) {
        const result = await _get('/v1/curated', { per_page: perPage, page });
        return _normalizePage(result, 'photos', normalizePhoto);
    },
    async getPhoto(id) {
        return normalizePhoto(await _get(`/v1/photos/${encodeURIComponent(id)}`));
    },
};

export const __testing = {
    get budget() { return { ..._budget }; },
    clearCache() { CACHE.clear(); },
};
