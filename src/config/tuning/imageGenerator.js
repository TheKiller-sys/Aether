import { envBool, envFloat, envInt, envStr } from './env.js';

export const IMAGE_GENERATOR_TUNING = {
    enabled: envBool('AGENT_IMAGE_GENERATOR_ENABLED', false),
    baseUrl: envStr('AGENT_IMAGE_GENERATOR_URL', 'http://127.0.0.1:3001'),
    authToken: envStr('AGENT_IMAGE_GENERATOR_TOKEN', ''),
    steps: envInt('AGENT_IMAGE_GENERATOR_STEPS', 20),
    cfgScale: envFloat('AGENT_IMAGE_GENERATOR_CFG', 7),
    size: envStr('AGENT_IMAGE_GENERATOR_SIZE', '768x768'),
    maxPromptChars: envInt('AGENT_IMAGE_GENERATOR_MAX_PROMPT_CHARS', 1000),
    pollIntervalMs: envInt('AGENT_IMAGE_GENERATOR_POLL_MS', 3000),
    timeoutMs: envInt('AGENT_IMAGE_GENERATOR_TIMEOUT_MS', 7200000),
    destDir: envStr('AGENT_IMAGE_GENERATOR_DEST', 'public/assets/media'),
    requestTimeoutMs: envInt('AGENT_IMAGE_GENERATOR_REQUEST_TIMEOUT_MS', 30000),
    downloadTimeoutMs: envInt('AGENT_IMAGE_GENERATOR_DOWNLOAD_TIMEOUT_MS', 120000),
};
