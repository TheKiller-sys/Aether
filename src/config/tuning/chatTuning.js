import { envBool, envInt } from './env.js';

export const CHAT_TUNING = {
    maxHistoryPerSession: envInt('AGENT_PERSONA_MAX_HISTORY', 60),
    chatMaxTokens: envInt('AGENT_CHAT_MAX_TOKENS', 50000),
    // Presupuesto del bucle de tool-calling del chat (20000 = 20k).
    // Las lecturas de contexto NO consumen acción (ver _readOnlyTools en AetherPersona).
    maxToolCallIterations: envInt('AGENT_PERSONA_MAX_TOOL_CALL_ITERATIONS', 20000),
    // 0 o negativo = sin deadline.
    maxToolCallDeadlineMs: envInt('AGENT_PERSONA_MAX_TOOL_CALL_DEADLINE_MS', 0),
    maxPlanCorrections: envInt('AGENT_PERSONA_MAX_PLAN_CORRECTIONS', 2),
    executionNudge: envBool('AGENT_PERSONA_EXECUTION_NUDGE', true),
    persistEveryNMessages: envInt('AGENT_PERSONA_PERSIST_EVERY', 5),
    maxAnalysisFiles: envInt('AGENT_PERSONA_MAX_ANALYSIS_FILES', 500),
    maxFixesPerRun: envInt('AGENT_PERSONA_MAX_FIXES_PER_RUN', 15),
    maxWorkPlanSteps: envInt('AGENT_WORK_PLAN_MAX_STEPS', 20000),
    maxPhaseRuns: envInt('AGENT_PERSONA_MAX_PHASE_RUNS', 8),
    pendingRunTtlMs: envInt('PERSONA_PENDING_RUN_TTL_MS', 1800000),
    pendingPhaseTtlMs: envInt('PERSONA_PENDING_PHASE_TTL_MS', 14400000),
};
