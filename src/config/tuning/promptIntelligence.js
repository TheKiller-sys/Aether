import { envBool, envInt } from './env.js';

export const PROMPT_INTELLIGENCE_TUNING = {
    enabled: envBool('AGENT_PROMPT_INTELLIGENCE_ENABLED', true),
    maxTokens: envInt('AGENT_PROMPT_INTELLIGENCE_MAX_TOKENS', 2200),
};
