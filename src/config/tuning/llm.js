import { envInt } from './env.js';

export const LLM_TUNING = {
    timeoutMs: envInt('LLM_TIMEOUT_MS', 90000),
    maxResponseChars: envInt('LLM_MAX_RESPONSE_CHARS', 40000),
    maxResponseTokens: envInt('LLM_MAX_RESPONSE_TOKENS', 100000),
    temperaturePlan: 0.3,
    temperatureEdit: 0.2,
    temperatureChat: 0.7,
    maxHistoryMessages: 40,
    maxHistoryChars: 40000,
};
