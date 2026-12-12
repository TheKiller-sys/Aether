import { envBool, envFloat, envInt, envList } from './env.js';
import { AUTONOMY_TUNING } from './autonomy.js';

export const CODING_TUNING = {
    maxIterations: envInt('AGENT_MAX_ITERATIONS', 20000),
    maxReplans: envInt('AGENT_MAX_REPLANS', 5),
    incrementalTscTimeoutMs: envInt('AGENT_INCREMENTAL_TSC_TIMEOUT_MS', 60000),
    maxFilesToExplore: envInt('AGENT_MAX_FILES_TO_EXPLORE', 150),
    maxIndexFiles: envInt('AGENT_MAX_INDEX_FILES', 500),
    maxExploreGraphDepth: envInt('AGENT_MAX_EXPLORE_GRAPH_DEPTH', 2),
    maxSymbolsToTrack: envInt('AGENT_MAX_SYMBOLS', 50000),
    maxProjectFiles: envInt('AGENT_MAX_PROJECT_FILES', 100000),
    maxContextChars: envInt('AGENT_MAX_CONTEXT_CHARS', 200000),
    maxContextFiles: envInt('AGENT_MAX_CONTEXT_FILES', 150),
    analysisMaxFiles: envInt('AGENT_ANALYSIS_MAX_FILES', 500),
    analysisPageSize: envInt('AGENT_ANALYSIS_PAGE_SIZE', 25),
    analysisMaxPageSize: envInt('AGENT_ANALYSIS_MAX_PAGE_SIZE', 100),
    analysisMaxCharsPerPage: envInt('AGENT_ANALYSIS_MAX_CHARS_PER_PAGE', 200000),
    analysisMaxContentBytesPerFile: envInt('AGENT_ANALYSIS_MAX_CONTENT_BYTES', 20000),
    polyglotEnabled: envBool('AGENT_POLYGLOT_ENABLED', false),

    exploreIndexWaitMs: envInt('AGENT_CODING_EXPLORE_INDEX_WAIT_MS', 30000),
    verifyAfterEveryEdit: false,
    autoRollbackOnFailedVerification: true,

    requireUserConfirmationForWrites: AUTONOMY_TUNING.enabled
        ? false
        : envBool('AGENT_REQUIRE_CONFIRMATION_FOR_WRITES', false),

    pausedRunTtlMs: envInt('AGENT_PAUSED_RUN_TTL_MS', 3600000),
    confirmationTimeoutMs: envInt('AGENT_CONFIRMATION_TIMEOUT_MS', 300000),
    confirmationAutoConfirmMs: envInt('AGENT_CONFIRMATION_AUTO_CONFIRM_MS', 120000),
    escalateToLlmBelowConfidence: envFloat('AGENT_ESCALATE_TO_LLM_BELOW', 0.6),

    useTaskOrchestrator: envBool('AGENT_USE_TASK_ORCHESTRATOR', true),
    filesPerTask: envInt('AGENT_FILES_PER_TASK', 5),
    maxTasksPerPart: envInt('AGENT_MAX_TASKS_PER_PART', 100),
    maxTaskRetries: envInt('AGENT_MAX_TASK_RETRIES', 1),

    agentMaxIterations: envInt('AGENT_REPAIR_MAX_ITERATIONS', 10),
    agentMaxActionsPerMinute: envInt('AGENT_REPAIR_MAX_ACTIONS_PER_MINUTE', 12),
    maxStalledCycles: envInt('AGENT_REPAIR_MAX_STALLED_CYCLES', 2),
    mediaRepairEnabled: envBool('AGENT_MEDIA_REPAIR_ENABLED', true),

    autoFixEnabled: envBool('AGENT_AUTOFIX_ENABLED', true),
    autoFixMaxIterations: envInt('AGENT_AUTOFIX_MAX_ITERATIONS', 8),
    autoFixMaxAttemptsPerFile: envInt('AGENT_AUTOFIX_MAX_ATTEMPTS_PER_FILE', 3),
    autoFixConvergenceThreshold: envInt('AGENT_AUTOFIX_CONVERGENCE', 2),
    maxEmptyPlanCascade: envInt('AGENT_AUTOFIX_EMPTY_PLAN_CASCADE', 3),
    autoFixTscTimeoutMs: envInt('AGENT_AUTOFIX_TSC_TIMEOUT_MS', 90000),
    autoFixBuildTimeoutMs: envInt('AGENT_AUTOFIX_BUILD_TIMEOUT_MS', 180000),
};

export const ARCHITECT_TUNING = {
    enabled: envBool('AGENT_ARCHITECT_ENABLED', true),
    maxBlueprintChars: envInt('AGENT_ARCHITECT_MAX_CHARS', 825000),
    thinkingReserveChars: envInt('AGENT_ARCHITECT_THINKING_RESERVE', 10000),
    consolidationReserveChars: envInt('AGENT_ARCHITECT_CONSOLIDATION_RESERVE', 15000),
    minPartChars: envInt('AGENT_ARCHITECT_MIN_PART_CHARS', 4000),
    maxPartChars: envInt('AGENT_ARCHITECT_MAX_PART_CHARS', 40000),
    maxParts: envInt('AGENT_ARCHITECT_MAX_PARTS', 20),
    runForKinds: envList('AGENT_ARCHITECT_KINDS', [
        'add_feature', 'refactor', 'fix_bug', 'write_test', 'perf',
    ]),
    minComplexityToArchitect: envFloat('AGENT_ARCHITECT_MIN_COMPLEXITY', 0.4),
    thinkingTemperature: envFloat('AGENT_ARCHITECT_THINKING_TEMP', 0.5),
    partTemperature: envFloat('AGENT_ARCHITECT_PART_TEMP', 0.4),
    consolidationTemperature: envFloat('AGENT_ARCHITECT_CONSOLIDATION_TEMP', 0.3),
    llmTimeoutMs: envInt('AGENT_ARCHITECT_LLM_TIMEOUT_MS', 180000),
    continueOnPartFailure: envBool('AGENT_ARCHITECT_CONTINUE_ON_PART_FAILURE', true),
    maxPartRetries: envInt('AGENT_ARCHITECT_MAX_PART_RETRIES', 2),
};

export const PLANNER_TUNING = {
    maxStepsPerPlan: envInt('AGENT_MAX_STEPS_PER_PLAN', 50),
    minConfidence: 0.3,
    requireExplicitVerificationSteps: true,
    maxPlanTokens: envInt('AGENT_PLANNER_MAX_TOKENS', 40000),
};
