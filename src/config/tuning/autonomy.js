// src/config/tuning/autonomy.js
import { envBool, envInt } from './env.js';

export const AUTONOMY_TUNING = {
    enabled: envBool('AGENT_AUTONOMY_ENABLED', true),
    maxIterations: envInt('AGENT_AUTONOMY_MAX_ITERATIONS', 20000),
    continueOnLimit: envBool('AGENT_AUTONOMY_CONTINUE_ON_LIMIT', true),
    requireUserConfirmationForWrites: envBool(
        'AGENT_REQUIRE_CONFIRMATION_FOR_WRITES', false
    ),
    chatExecEnabled: envBool('AGENT_CHAT_EXEC', false),
};
