import { pixabayClient } from './PixabayClient.js';
import { pexelsClient } from './PexelsClient.js';
import { tuning } from '../config/tuning.js';

const PROVIDERS = Object.freeze({
    pixabay: pixabayClient,
    pexels: pexelsClient,
});

function _isConfigured(name) {
    if (name === 'pixabay') return Boolean(process.env.PIXABAY_API_KEY?.trim());
    if (name === 'pexels') return Boolean(process.env.PEXELS_API_KEY?.trim());
    return false;
}

export function getMediaProvider(name) {
    const wanted = String(name || tuning('media.provider', 'pixabay')).toLowerCase();
    const selected = PROVIDERS[wanted] ? wanted : 'pixabay';
    const fallbackName = String(tuning('media.fallback', 'pexels')).toLowerCase();
    const resolvedFallbackName = fallbackName !== selected && PROVIDERS[fallbackName]
        ? fallbackName
        : null;
    return {
        name: selected,
        client: PROVIDERS[selected],
        configured: _isConfigured(selected),
        fallback: resolvedFallbackName ? PROVIDERS[resolvedFallbackName] : null,
        fallbackName: resolvedFallbackName,
        fallbackConfigured: resolvedFallbackName ? _isConfigured(resolvedFallbackName) : false,
    };
}

export const __testing = { PROVIDERS };
