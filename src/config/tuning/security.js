import { envBool, envInt, envList, envStr, parseTrustProxy } from './env.js';
import { AUTONOMY_TUNING } from './autonomy.js';

export const SECURITY_TUNING = {
    corsOrigin: process.env.AGENT_CORS_ORIGIN || null,
    authToken: envStr('AGENT_AUTH_TOKEN'),
    trustProxy: parseTrustProxy(),
    chatExecEnabled: AUTONOMY_TUNING.enabled
        ? true
        : envBool('AGENT_CHAT_EXEC', false),
    chatSecrets: envBool('AGENT_CHAT_SECRETS', false),
    chatSecretsReveal: envBool('AGENT_CHAT_SECRETS_REVEAL', false),
    secretRedactReadFile: envBool('AGENT_SECRET_REDACT_READ_FILE', true),

    rateLimit: {
        enabled: envBool('AGENT_RATE_LIMIT_ENABLED', true),
        windowMs: envInt('AGENT_RATE_LIMIT_WINDOW_MS', 60000),
        maxRequests: envInt('AGENT_RATE_LIMIT_MAX', 60),
        heavyMax: envInt('AGENT_RATE_LIMIT_HEAVY_MAX', 10),
    },

    maxChatLength: envInt('AGENT_MAX_CHAT_LENGTH', 30000),
    maxTaskLength: envInt('AGENT_MAX_TASK_LENGTH', 30000),
    maxAnswerLength: envInt('AGENT_MAX_ANSWER_LENGTH', 5000),
    readUrlDomainAllowlist: envList('AGENT_READ_URL_ALLOWLIST', []),
};
