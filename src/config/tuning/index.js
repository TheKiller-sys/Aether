import path from 'path';
import { envBool, envInt, envList } from './env.js';
import { LLM_TUNING } from './llm.js';
import { SANDBOX_TUNING } from './sandboxTuning.js';
import {
    ARCHITECT_TUNING,
    CODING_TUNING,
    PLANNER_TUNING,
} from './coding.js';
import { VERIFIER_TUNING } from './verifier.js';
import { CHAT_TUNING } from './chatTuning.js';
import { SECURITY_TUNING } from './security.js';
import { MEDIA_TUNING } from './media.js';
import { IMAGE_DECODE_TUNING } from './imageDecode.js';
import { IMAGE_API_TUNING } from './imageApi.js';
import { IMAGE_GENERATOR_TUNING } from './imageGenerator.js';
import { AUTONOMY_TUNING } from './autonomy.js';
import { PROMPT_INTELLIGENCE_TUNING } from './promptIntelligence.js';

export const TUNING = Object.freeze({
    updateHz: envInt('AGENT_UPDATE_HZ', 4),
    deltaTimeCap: 1.0,
    persistFlushIntervalMs: envInt('PERSIST_FLUSH_INTERVAL_MS', 30000),
    snapshotIntervalMs: envInt('SNAPSHOT_INTERVAL_MS', 45000),

    llm: LLM_TUNING,

    projectManager: {
        mode: (process.env.AGENT_PROJECT_ROOT && !process.env.AGENT_WORKSPACE_ROOT)
            ? 'single'
            : 'multi',
        maxProjects: envInt('AGENT_MAX_PROJECTS', 500),
        autoMigrateLegacy: process.env.AGENT_MIGRATE_WORKSPACE === 'true',
    },

    sandbox: SANDBOX_TUNING,
    coding: CODING_TUNING,
    architect: ARCHITECT_TUNING,
    planner: PLANNER_TUNING,
    verifier: VERIFIER_TUNING,
    media: MEDIA_TUNING,
    imageDecode: IMAGE_DECODE_TUNING,
    imageApi: IMAGE_API_TUNING,
    imageGenerator: IMAGE_GENERATOR_TUNING,
    promptIntelligence: PROMPT_INTELLIGENCE_TUNING,

    memory: {
        maxDecisions: envInt('AGENT_MAX_DECISIONS', 2000),
        maxDiagnostics: envInt('AGENT_MAX_DIAGNOSTICS', 100),
        maxExperiences: envInt('AGENT_MAX_EXPERIENCES', 1000),
        generalizeMinProjects: envInt('AGENT_MEMORY_GENERALIZE_MIN_PROJECTS', 3),
        maxCodeSnippets: 500,
        maxRecentRuns: envInt('AGENT_MAX_RECENT_RUNS', 200),
        snapshotEveryNCycles: 500,
        recentFilesWindowMs: envInt('AGENT_RECENT_FILES_WINDOW_MS', 24 * 60 * 60 * 1000),
        recentFilesMax: envInt('AGENT_RECENT_FILES_MAX', 10),
        recentFilesMaxBytesEach: envInt('AGENT_RECENT_FILES_MAX_BYTES_EACH', 20000),
    },

    persistence: {
        databasePath: process.env.DATABASE_PATH || './database/agent.db',
        maxSnapshotBytes: envInt('AGENT_MAX_SNAPSHOT_BYTES', 5000000),
        maxRestoreHistory: 20,
    },

    eventBus: {
        maxByTypeEntries: 500,
        slowThresholdMs: 50,
    },

    proactiveCritic: {
        intervalMs: envInt('PROACTIVE_CRITIC_INTERVAL_MS', 300000),
        maxSuggestionsPerCycle: envInt('PROACTIVE_CRITIC_MAX_SUGGESTIONS', 5),
        maxFilesPerCycle: envInt('PROACTIVE_CRITIC_MAX_FILES', 100),
        maxBytesPerFile: envInt('PROACTIVE_CRITIC_MAX_BYTES', 500000),
    },

    server: {
        port: envInt('PORT', 4000),
        host: process.env.HOST || '0.0.0.0',
        bodyLimitMb: envInt('AGENT_HTTP_BODY_LIMIT_MB', 20),
        chatBodyLimitMb: envInt(
            'AGENT_CHAT_HTTP_BODY_LIMIT_MB',
            Math.ceil((MEDIA_TUNING.chat.maxAttachments * MEDIA_TUNING.chat.maxAttachmentBytes * 4 / 3
                + 1024 * 1024) / (1024 * 1024))
        ),
        startupTimeoutMs: envInt('AGENT_STARTUP_TIMEOUT_MS', 60000),
    },

    terminal: {
        maxPerProject: envInt('AGENT_TERMINAL_MAX_PER_PROJECT', 5),
    },

    security: SECURITY_TUNING,
    autonomy: AUTONOMY_TUNING,
    persona: CHAT_TUNING,

    manifest: {
        maxFeatures: envInt('AGENT_MANIFEST_MAX_FEATURES', 200),
        maxRuns: envInt('AGENT_MANIFEST_MAX_RUNS', 50),
        maxNotes: envInt('AGENT_MANIFEST_MAX_NOTES', 100),
    },

    zip: {
        excludePatterns: envList('AGENT_ZIP_EXCLUDE', [
            '.git/',
            '.env',
            '.env.local',
            '.env.production',
            '.env.development',
            'node_modules/',
            'dist/',
            'build/',
            '.next/',
            '.turbo/',
            'target/',
            '__pycache__/',
            '.venv/',
            'venv/',
            'coverage/',
            '.cache/',
            '*.db',
            '*.sqlite',
            '*.sqlite3',
            'database/',
            '.project-state.json',
            '.migration-lock',
        ]),
        maxTotalBytes: envInt('AGENT_ZIP_MAX_BYTES', 500 * 1024 * 1024),
    },
});

export function getHostProjectPath(projectPath) {
    const hostWorkspaceRoot = process.env.AGENT_HOST_WORKSPACE_ROOT;
    if (!hostWorkspaceRoot || typeof projectPath !== 'string') return projectPath;

    const relative = path.relative(
        path.resolve(TUNING.sandbox.workspaceRoot),
        path.resolve(projectPath)
    );
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return projectPath;
    }

    if (/^[a-zA-Z]:[\\/]/.test(hostWorkspaceRoot)) {
        return path.win32.join(hostWorkspaceRoot, ...relative.split(/[\\/]+/).filter(Boolean));
    }
    return path.join(hostWorkspaceRoot, relative);
}

export function getTuningSummary() {
    return {
        workspaceRoot: TUNING.sandbox.workspaceRoot,
        port: TUNING.server.port,
        host: TUNING.server.host,
        authEnabled: !!TUNING.security.authToken,
        media: {
            provider: TUNING.media.provider,
            fallback: TUNING.media.fallback,
            pexelsConfigured: !!process.env.PEXELS_API_KEY,
            pixabayConfigured: !!process.env.PIXABAY_API_KEY,
            destDir: TUNING.media.destDir,
            maxBytes: TUNING.media.maxBytes,
        },
        trustProxy: TUNING.security.trustProxy,
        corsOrigin: TUNING.security.corsOrigin,
        rateLimit: TUNING.security.rateLimit,
        llmTimeoutMs: TUNING.llm.timeoutMs,
        maxIterations: TUNING.coding.maxIterations,
        promptIntelligence: {
            enabled: TUNING.promptIntelligence.enabled,
            maxTokens: TUNING.promptIntelligence.maxTokens,
        },
        autonomy: {
            enabled: TUNING.autonomy.enabled,
            maxIterations: TUNING.autonomy.maxIterations,
            continueOnLimit: TUNING.autonomy.continueOnLimit,
        },
        repair: {
            maxIterations: TUNING.coding.agentMaxIterations,
            maxActionsPerMinute: TUNING.coding.agentMaxActionsPerMinute,
            maxStalledCycles: TUNING.coding.maxStalledCycles,
            maxEmptyPlanCascade: TUNING.coding.maxEmptyPlanCascade,
        },
        exploreIndexWaitMs: TUNING.coding.exploreIndexWaitMs,
        architect: {
            enabled: TUNING.architect.enabled,
            maxBlueprintChars: TUNING.architect.maxBlueprintChars,
            maxParts: TUNING.architect.maxParts,
            maxPartRetries: TUNING.architect.maxPartRetries,
        },
        sandbox: {
            auditShell: TUNING.sandbox.auditShell,
            trustedNpxPackagesCount: TUNING.sandbox.trustedNpxPackages.length,
            shellTimeoutMs: TUNING.sandbox.shellTimeoutMs,
            maxFileBytes: TUNING.sandbox.maxFileBytes,
            maxReadLines: TUNING.sandbox.maxReadLines,
            maxReadChars: TUNING.sandbox.maxReadChars,
        },
        runtime: {
            enabled: TUNING.verifier.runtime.enabled,
            maxAutoFixAttempts: TUNING.verifier.runtime.maxAutoFixAttempts,
            enableScreenshots: TUNING.verifier.runtime.enableScreenshots,
            maxScreenshots: TUNING.verifier.runtime.maxScreenshots,
            globalScreenshotTimeoutMs: TUNING.verifier.runtime.globalScreenshotTimeoutMs,
        },
        persona: TUNING.persona,
        manifest: TUNING.manifest,
        memory: {
            recentFilesWindowMs: TUNING.memory.recentFilesWindowMs,
            recentFilesMax: TUNING.memory.recentFilesMax,
        },
    };
}
