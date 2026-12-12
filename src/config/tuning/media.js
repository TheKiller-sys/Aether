import { envBool, envFloat, envInt, envList, envStr } from './env.js';

export const MEDIA_TUNING = {
    maxBytes: envInt('AGENT_MEDIA_MAX_BYTES', 26214400),
    maxRedirects: envInt('AGENT_MEDIA_MAX_REDIRECTS', 3),
    timeoutMs: envInt('AGENT_MEDIA_TIMEOUT_MS', 90000),
    destDir: envStr('AGENT_MEDIA_DIR', 'public/assets/media'),
    provider: envStr('AGENT_MEDIA_PROVIDER', 'pixabay'),
    fallback: envStr('AGENT_MEDIA_FALLBACK', 'pexels'),
    domainAllowlist: envList('AGENT_MEDIA_ALLOWLIST', [
        'pixabay.com', '*.pixabay.com',
        'api.pexels.com', 'images.pexels.com', 'videos.pexels.com', '*.pexels.com',
    ]),
    pixabay: {
        baseUrl: 'https://pixabay.com/api/',
        perPage: envInt('AGENT_PIXABAY_PER_PAGE', 20),
        minPerPage: 3,
        maxPerPage: 200,
        maxPage: 500,
        lang: envStr('AGENT_PIXABAY_LANG', 'es'),
        imageType: envStr('AGENT_PIXABAY_IMAGE_TYPE', 'photo'),
        safesearch: envBool('AGENT_PIXABAY_SAFE', true),
        requestsPerMinute: envInt('AGENT_PIXABAY_REQ_PER_MIN', 80),
        cacheTtlMs: envInt('AGENT_PIXABAY_CACHE_TTL_MS', 300000),
    },
    pexels: {
        baseUrl: 'https://api.pexels.com',
        perPage: envInt('AGENT_PEXELS_PER_PAGE', 12),
        maxPerPage: 80,
        requestsPerHour: envInt('AGENT_PEXELS_REQ_PER_HOUR', 150),
        cacheTtlMs: envInt('AGENT_PEXELS_CACHE_TTL_MS', 300000),
    },
    evaluator: {
        mode: envStr('AGENT_MEDIA_EVALUATOR_MODE', 'geometric'),
        minGeometricConfidence: envFloat('AGENT_MEDIA_GEOMETRIC_MIN_CONFIDENCE', 0.35),
    },
    resolver: {
        enabled: envBool('AGENT_MEDIA_RESOLVER_ENABLED', true),
        maxQueriesPerRun: envInt('AGENT_MEDIA_MAX_QUERIES', 40),
        maxAssetsPerRun: envInt('AGENT_MEDIA_MAX_ASSETS', 60),
        perQueryResults: envInt('AGENT_MEDIA_PER_QUERY', 20),
        concurrency: envInt('AGENT_MEDIA_CONCURRENCY', 2),
        minWidth: envInt('AGENT_MEDIA_MIN_WIDTH', 800),
        minRelevance: envFloat('AGENT_MEDIA_MIN_RELEVANCE', 0.34),
        fallbackEnabled: envBool('AGENT_MEDIA_FALLBACK_ENABLED', true),
        destDirRoot: envStr('AGENT_MEDIA_DIR_ROOT', '.'),
        destDirWeb: envStr('AGENT_MEDIA_DIR_WEB', 'public/assets/media'),
        destDirGeneric: envStr('AGENT_MEDIA_DIR_GENERIC', 'assets/media'),
    },
    agent: {
        destDir: envStr('AGENT_MEDIA_AGENT_DIR', '.'),
        maxPerOrder: envInt('AGENT_MEDIA_AGENT_MAX_PER_ORDER', 20),
    },
    chat: {
        maxAttachments: envInt('AGENT_CHAT_MAX_ATTACHMENTS', 6),
        attachmentDir: envStr('AGENT_CHAT_ATTACHMENT_DIR', 'public/assets/media'),
        maxAttachmentBytes: envInt('AGENT_CHAT_MAX_ATTACHMENT_BYTES', 10485760),
    },
};
