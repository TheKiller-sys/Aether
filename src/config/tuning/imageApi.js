import { envBool, envInt, envStr } from './env.js';

export const IMAGE_API_TUNING = Object.freeze({
    enabled: envBool('AGENT_IMAGE_API_ENABLED', false),
    baseUrl: envStr('AGENT_IMAGE_API_BASE_URL', 'http://127.0.0.1:8000'),
    timeoutMs: envInt('AGENT_IMAGE_API_TIMEOUT_MS', 30000),
    jobPollIntervalMs: envInt('AGENT_IMAGE_API_POLL_INTERVAL_MS', 200),
    jobTimeoutMs: envInt('AGENT_IMAGE_API_JOB_TIMEOUT_MS', 60000),
    maxImagePixels: envInt('AGENT_IMAGE_API_MAX_PIXELS', 100_000_000),
    healthTtlMs: envInt('AGENT_IMAGE_API_HEALTH_TTL_MS', 15000),
    fallbackToVision: envBool('AGENT_IMAGE_API_FALLBACK_TO_VISION', true),
    evaluateWithViewer: envBool('AGENT_IMAGE_API_EVALUATE', true),
    allowNonLocalhost: envBool('AGENT_IMAGE_API_ALLOW_NON_LOCALHOST', false),
});
