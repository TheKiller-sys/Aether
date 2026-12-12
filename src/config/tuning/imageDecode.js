import { envBool, envInt, envFloat } from './env.js';

export const IMAGE_DECODE_TUNING = Object.freeze({
    maxBytes: envInt('AGENT_IMAGE_DECODE_MAX_BYTES', 26214400),
    maxPixels: envInt('AGENT_IMAGE_DECODE_MAX_PIXELS', 1200000),
    samples: envInt('AGENT_IMAGE_DECODE_SAMPLES', 20000),
    dominantCount: envInt('AGENT_IMAGE_DECODE_DOMINANT_COUNT', 6),
    semantic: Object.freeze({
        enabled: envBool('AGENT_IMAGE_DECODE_SEMANTIC', false),
        maxThumbBytes: envInt('AGENT_IMAGE_DECODE_THUMB_BYTES', 262144),
        fetchTimeoutMs: envInt('AGENT_IMAGE_SEMANTIC_FETCH_TIMEOUT_MS', 15000),
        evaluateTop: envInt('AGENT_IMAGE_EVALUATE_TOP', 5),
        minConfidence: envFloat('AGENT_IMAGE_MIN_CONFIDENCE', 0.5),
    }),
});
