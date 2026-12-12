// src/server.js
// V2.9.3 — Fix REQUIRED_METHODS.chatSessionManager + version bump.
//
// CAMBIOS V2.9.3 (respecto a V2.9.2):
//   · [FIX] `REQUIRED_METHODS.chatSessionManager` ahora exige los
//     métodos REALES de ChatSessionManager V1.2:
//       - `attachScreenshotsToMessage` (antes `appendScreenshotMessage`,
//         renombrado en V1.2 con semántica idempotente)
//       - `getScreenshotsForRun` (nuevo en V1.2, descubre screenshots
//         desde disco con fallback cross-project)
//     Antes el diagnóstico reportaba `appendScreenshotMessage` como
//     faltante aunque el módulo estuviera sano → warning falso.
//   · [BUMP] APP_VERSION 2.9.2 → 2.9.3 (alineado con ProjectManager
//     V1.4.1 y tuning V2.9.1).
//   · Conservado V2.9.2: persona hydration fix, trust proxy,
//     files/recent content-cap-aware, auth hint, logging [http].

import express from 'express';
import crypto from 'crypto';
import { newRunId } from './core/ids.js';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { fileURLToPath } from 'url';
import archiver from 'archiver';

import { systemCore } from './core/AgentCore.js';
import { registerHealthRoute } from './server/routes/health.js';
import { registerConfigRoute } from './server/routes/config.js';
import { registerSystemRoute } from './server/routes/system.js';
import { registerProjectsRoute } from './server/routes/projects.js';
import { registerSessionsRoute } from './server/routes/sessions.js';
import { registerDiagnosticsRoute } from './server/routes/diagnostics.js';
import { registerAuthRoute } from './server/routes/auth.js';
import { registerEventsRoute } from './server/routes/events.js';
import { registerRunsRoute } from './server/routes/runs.js';
import { registerFilesRoute } from './server/routes/files.js';
import { registerToolsRoute } from './server/routes/tools.js';
import { registerTerminalsRoute } from './server/routes/terminals.js';
import { registerTaskRoute } from './server/routes/task.js';
import { registerWorkRoute } from './server/routes/work.js';
import { registerImageGeneratorRoute } from './server/routes/imageGenerator.js';
import { getHostProjectPath, TUNING, tuning } from './config/tuning.js';
import { APP_VERSION } from './config/version.js';
import { eventBus } from './core/EventBus.js';
import { blackboard } from './core/Blackboard.js';
import { reasoningTrace } from './core/ReasoningTrace.js';
import { databaseManager } from './core/DatabaseManager.js';
import { uiPrefs } from './core/UiPrefs.js';
import { yoPersistence } from './core/YoPersistence.js';
import { projectManager } from './core/ProjectManager.js';
import { terminalManager } from './core/TerminalManager.js';
import { chatSessionManager } from './core/ChatSessionManager.js';
import { projectMemory } from './coding/ProjectMemory.js';
import { codeSymbolLayer } from './coding/CodeSymbolLayer.js';
import { dependencyGraph } from './coding/DependencyGraph.js';
import { contextWindow } from './coding/ContextWindow.js';
import { codingToolRegistry, _invalidateProjectCaches } from './coding/CodingToolRegistry.js';
import { taskClassifier } from './coding/TaskClassifier.js';
import { editPlanner } from './coding/EditPlanner.js';
import { editVerifier } from './coding/EditVerifier.js';
import { codingLoop } from './coding/CodingLoop.js';
import { aetherAgent } from './coding/AetherAgent.js';
import { projectArchitect } from './coding/ProjectArchitect.js';
import { proactiveCritic } from './coding/ProactiveCritic.js';
import { selfCritic } from './coding/SelfCritic.js';
import { llmBridge } from './conversation/LLMBridge.js';
import { conversationComposer } from './conversation/ConversationComposer.js';
import { projectManifest } from './coding/ProjectManifest.js';
import { projectContextLoader } from './coding/ProjectContextLoader.js';
import { aetherPersona } from './conversation/AetherPersona.js';
import { conversationalOrchestrator } from './conversation/ConversationalOrchestrator.js';
import {
    clearPendingRun,
    clearPendingPhase,
    consumePendingRun,
    consumeNextPhaseRun,
    peekPendingRun,
    peekPendingPhase,
    recordPhaseRunResult,
} from './conversation/PendingRunStore.js';
import { runtimeVerifier } from './coding/RuntimeVerifier.js';
import {
    readFileSafe,
    getProjectRoot,
    getWorkspaceRoot,
    resolveWorkspacePath,
} from './coding/sandbox.js';

systemCore.captureStderr();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const _phaseLaunchLocks = new Set();

const _TUNE_WRITABLE = Object.freeze({
    'coding.requireUserConfirmationForWrites': { type: 'bool' },
    'coding.maxIterations': { type: 'int', min: 1, max: 20000 },
    'persona.maxToolCallIterations': { type: 'int', min: 6, max: 20000 },
    'persona.maxToolCallDeadlineMs': { type: 'int', min: 0, max: 86400000 },
    'autonomy.maxIterations': { type: 'int', min: 1, max: 20000 },
    'persona.maxPlanCorrections': { type: 'int', min: 0, max: 20 },
    'coding.maxContextChars': { type: 'int', min: 20000, max: 2000000 },
    'coding.exploreIndexWaitMs': { type: 'int', min: 0, max: 120000 },
    'verifier.runtime.enabled': { type: 'bool' },
    'verifier.runtime.maxAutoFixAttempts': { type: 'int', min: 1, max: 20 },
    'verifier.runtime.enableScreenshots': { type: 'bool' },
    'sandbox.auditShell': { type: 'bool' },
    'architect.enabled': { type: 'bool' },
    'architect.maxParts': { type: 'int', min: 1, max: 50 },
    'security.chatExecEnabled': { type: 'bool' },
    'security.chatSecrets': { type: 'bool' },
    'security.chatSecretsReveal': { type: 'bool' },
    'security.secretRedactReadFile': { type: 'bool' },
});

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _logHttp(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '📡';
    const safeMsg = String(msg).replace(
        /([?&](?:token|ticket|api_key|key)=)[^&\s]*/gi,
        '$1<redacted>'
    );
    console.log(`${prefix} [http] ${safeMsg}`);
}

function _dispatchPhaseEvent(eventName, payload) {
    try {
        systemCore.dispatchEvent(eventName, payload);
    } catch (error) {
        systemCore.logSystem(
            `No se pudo emitir evento de fase ${eventName}: ${error.message}`,
            'warn'
        );
    }
}

async function _cancelPendingPhaseForProjectChange(session, phaseId, pendingPhase) {
    clearPendingPhase(session.id);
    const message =
        `⚠️ Fase ${phaseId} cancelada: el proyecto activo cambió. ` +
        'No ejecutaré los runs restantes sobre otro proyecto.';
    try {
        await chatSessionManager.appendMessage(session.id, {
            role: 'assistant',
            content: message,
            metadata: { phaseId, type: 'phase_finished', route: 'task_edit', status: 'cancelled' },
        });
    } catch (error) {
        systemCore.logSystem(`No se pudo guardar cancelación de fase ${phaseId}: ${error.message}`, 'error');
    }
    _dispatchPhaseEvent('phase_finished', {
        sessionId: session.id,
        phaseId,
        status: 'cancelled',
        completed: pendingPhase.results.length,
        total: pendingPhase.totalRuns,
        results: pendingPhase.results,
    });
    _dispatchPhaseEvent('chat_thinking_end', { sessionId: session.id });
}

async function _recordPhaseRunOutcome({
    session,
    activeProjectId,
    projectContext,
    phaseId,
    runIndex,
    runId,
    resolution,
}) {
    const record = recordPhaseRunResult(session.id, runIndex, runId, resolution);
    if (!record) {
        _logHttp('warn', `Fase ${phaseId}: no se pudo registrar resultado del run ${runIndex + 1}`);
        return;
    }
    if (!record.done) {
        _dispatchPhaseEvent('phase_run_completed', {
            sessionId: session.id,
            phaseId,
            runIndex,
            totalRuns: record.total,
            completed: record.completed,
        });
        _logHttp('info', `Fase ${phaseId}: run ${runIndex + 1}/${record.total} terminó; lanzando siguiente`);
        setImmediate(() => {
            _launchNextPhaseRun({ session, activeProjectId, projectContext, phaseId })
                .catch(error => systemCore.logSystem(
                    `No se pudo lanzar el siguiente run de fase ${phaseId}: ${error.message}`, 'error'
                ));
        });
        return;
    }

    const status = record.aggregate?.status || 'failed';
    const summary = status === 'success'
        ? `✅ Fase ${phaseId} completada: ${record.completed}/${record.total} runs terminaron correctamente.`
        : `⚠️ Fase ${phaseId} terminó: ${record.completed}/${record.total} runs · estado final: ${status}.`;
    try {
        await chatSessionManager.appendMessage(session.id, {
            role: 'assistant',
            content: summary,
            metadata: {
                phaseId,
                type: 'phase_finished',
                route: 'task_edit',
                runs: record.results,
                status,
            },
        });
    } catch (error) {
        systemCore.logSystem(`No se pudo guardar el resumen de fase ${phaseId}: ${error.message}`, 'error');
    }
    _dispatchPhaseEvent('phase_finished', {
        sessionId: session.id,
        phaseId,
        status,
        completed: record.completed,
        total: record.total,
        results: record.results,
    });
    _dispatchPhaseEvent('chat_thinking_step', {
        sessionId: session.id,
        step: 'run',
        status: status === 'success' ? 'ok' : 'warn',
        label: `Fase ${phaseId} terminó: ${status}`,
    });
    _dispatchPhaseEvent('chat_thinking_end', { sessionId: session.id });
    clearPendingPhase(session.id);
}

async function _launchNextPhaseRun({ session, activeProjectId, projectContext, phaseId }) {
    const phaseKey = String(session.id);
    if (_phaseLaunchLocks.has(phaseKey)) return;
    _phaseLaunchLocks.add(phaseKey);
    const releaseLaunchLock = () => _phaseLaunchLocks.delete(phaseKey);
    let runIndex = null;
    let runId = null;

    try {
        const pendingPhase = peekPendingPhase(session.id);
        if (!pendingPhase) return;
        const currentProjectId = projectManager.getActiveId?.() || null;
        if (pendingPhase.projectId && pendingPhase.projectId !== currentProjectId) {
            await _cancelPendingPhaseForProjectChange(session, phaseId, pendingPhase);
            return;
        }

        let runProjectContext = projectContext;
        if (activeProjectId) {
            const projectRoot = projectManager.getActiveRoot?.();
            if (projectRoot) {
                try {
                    runProjectContext = await projectContextLoader.load(
                        activeProjectId, projectRoot, { force: true }
                    );
                } catch (error) {
                    _logHttp('warn',
                        `Fase ${phaseId}: no se pudo refrescar contexto: ${error.message}`
                    );
                }
            }
        }

        const latestProjectId = projectManager.getActiveId?.() || null;
        if (pendingPhase.projectId && pendingPhase.projectId !== latestProjectId) {
            await _cancelPendingPhaseForProjectChange(session, phaseId, pendingPhase);
            return;
        }
        if (codingLoop.isBusy()) {
            setTimeout(() => {
                _launchNextPhaseRun({ session, activeProjectId, projectContext, phaseId })
                    .catch(error => systemCore.logSystem(
                        `No se pudo reintentar fase ${phaseId}: ${error.message}`, 'error'
                    ));
            }, 1000).unref?.();
            return;
        }

        const consumed = consumeNextPhaseRun(session.id, { projectId: activeProjectId });
        if (!consumed) return;
        const { run, totalRuns } = consumed;
        runIndex = consumed.runIndex;
        runId = newRunId();
        chatSessionManager.associateRun(runId, session.id);
        _dispatchPhaseEvent('chat_thinking_step', {
            sessionId: session.id,
            step: 'run',
            status: 'ok',
            label: `Fase ${phaseId}: run ${runIndex + 1}/${totalRuns} lanzado (${runId})`,
        });

        const runPromise = aetherAgent.run(run.task, {
            runId,
            sessionId: session.id,
            mode: run.mode || 'edit',
            projectId: activeProjectId,
            projectContext: runProjectContext,
            diagnosis: run.diagnosis || null,
            proposedFixes: run.proposedFixes || null,
        });
        releaseLaunchLock();
        const result = await runPromise;
        if (result) {
            await databaseManager.saveRun(result).catch(error => {
                systemCore.logSystem(`No se pudo guardar run ${runId} de fase ${phaseId}: ${error.message}`, 'warn');
            });
        }
        try { projectContextLoader.invalidate(activeProjectId); } catch (error) {
            _logHttp('warn', `Fase ${phaseId}: no se pudo invalidar contexto: ${error.message}`);
        }
        const resolution = result?.resolution || { status: 'error', message: 'el run no devolvió resolución' };
        await _recordPhaseRunOutcome({
            session, activeProjectId, projectContext, phaseId, runIndex, runId, resolution,
        });
    } catch (error) {
        systemCore.logSystem(
            `Error en fase ${phaseId} run ${runIndex === null ? '?' : runIndex + 1}: ${error.message}`,
            'error'
        );
        if (runIndex !== null && runId) {
            await _recordPhaseRunOutcome({
                session,
                activeProjectId,
                projectContext,
                phaseId,
                runIndex,
                runId,
                resolution: { status: 'error', message: error.message },
            });
        }
    } finally {
        releaseLaunchLock();
    }
}

// ═══════════════════════════════════════════════════════════════
// REGISTRO DE MÓDULOS
// ═══════════════════════════════════════════════════════════════
systemCore.registerModule('eventBus', eventBus);
systemCore.registerModule('blackboard', blackboard);
systemCore.registerModule('reasoningTrace', reasoningTrace);
systemCore.registerModule('projectManager', projectManager);
systemCore.registerModule('terminalManager', terminalManager);
systemCore.registerModule('projectMemory', projectMemory);
systemCore.registerModule('projectManifest', projectManifest);
systemCore.registerModule('projectContextLoader', projectContextLoader);
systemCore.registerModule('chatSessionManager', chatSessionManager);
systemCore.registerModule('codeSymbolLayer', codeSymbolLayer);
systemCore.registerModule('dependencyGraph', dependencyGraph);
systemCore.registerModule('contextWindow', contextWindow);
systemCore.registerModule('codingToolRegistry', codingToolRegistry);
systemCore.registerModule('taskClassifier', taskClassifier);
systemCore.registerModule('editPlanner', editPlanner);
systemCore.registerModule('editVerifier', editVerifier);
systemCore.registerModule('projectArchitect', projectArchitect);
systemCore.registerModule('codingLoop', codingLoop);
systemCore.registerModule('aetherAgent', aetherAgent);
systemCore.registerModule('proactiveCritic', proactiveCritic);
systemCore.registerModule('selfCritic', selfCritic);
systemCore.registerModule('yoPersistence', yoPersistence);
systemCore.registerModule('aetherPersona', aetherPersona);
systemCore.registerModule('conversationalOrchestrator', conversationalOrchestrator);
systemCore.registerModule('runtimeVerifier', runtimeVerifier);
systemCore.registerModule('conversationComposer', conversationComposer);

// ═══════════════════════════════════════════════════════════════
// DIAGNÓSTICO
// ═══════════════════════════════════════════════════════════════
const REQUIRED_METHODS = {
    editPlanner: [
        'plan', 'replan', 'planForPart',
        '_parsePlan', '_validatePlan', '_validateStep',
        '_buildSystemPrompt', '_buildUserPrompt', '_buildReplanPrompt',
        '_buildPartSystemPrompt', '_buildPartUserPrompt',
        'getState', 'initialize',
    ],
    projectArchitect: [
        'shouldRun', 'architect', 'getState', 'initialize',
        '_runThinkingPhase', '_runPartPhase', '_runConsolidationPhase',
    ],
    codingLoop: [
        'run', 'isBusy', 'injectUserAnswer', 'injectConfirmationResult',
        'continuePlan',
        'findPausedRunByActionId', 'getCurrentRunSummary',
        'getState', 'initialize',
        '_runStandardPlan', '_runWithArchitect', '_continueArchitectParts',
        '_executeSteps', '_executePlan', '_explore',
        '_runRuntimeVerificationWithAutoFix',
    ],
    projectManager: [
        'initialize', 'getActiveRoot', 'getActiveId', 'list',
        'create', 'activate', 'delete', 'rename', 'getState',
    ],
    terminalManager: ['initialize', 'spawn', 'write', 'read', 'resize', 'kill', 'killAll', 'list', 'get'],
    // V2.9.3: métodos REALES de ChatSessionManager V1.2.
    // `appendScreenshotMessage` se renombrÃ³ a `attachScreenshotsToMessage`
    // (idempotente) en V1.2. `getScreenshotsForRun` es nuevo (disco
    // fallback cross-project). Antes el diagnóstico reportaba un warning
    // falso aunque el módulo estuviera sano.
    chatSessionManager: [
        'initialize', 'createSession', 'listSessions', 'getSession',
        'getMessages', 'appendMessage', 'deleteSession', 'renameSession',
        'clearMessages', 'associateRun',
        'attachScreenshotsToMessage', 'getScreenshotsForRun',
        'getPersonaHistory', 'getState',
    ],
    projectManifest: [
        'load', 'create', 'save', 'update', 'remove',
        'addRun', 'addFeature', 'addNote', 'updateStack',
        'summarizeForPrompt', 'oneLiner', 'getState',
    ],
    projectContextLoader: [
        'load', 'invalidate', 'findRelevantFiles',
        'formatContextBlock', 'getState',
    ],
    aetherPersona: [
        'reply', 'aboutProject', 'listProjects', 'greeting',
        'getHistory', 'clearHistory', 'getState',
        'ensureHistory', 'isHydrated', 'markHydrated',
    ],
    conversationalOrchestrator: [
        'route', 'getState',
    ],
    runtimeVerifier: [
        'verify', 'getState', 'initialize',
    ],
    editVerifier: [
        'verifyStep', 'verifyAll', 'verifyRuntime',
        'getVerification', 'getState', 'initialize',
    ],
};

function _checkModuleMethods(moduleName, instance) {
    const required = REQUIRED_METHODS[moduleName];
    if (!required || !instance) return { ok: true, missing: [], present: [] };
    const missing = required.filter(m => typeof instance[m] !== 'function');
    const present = required.filter(m => typeof instance[m] === 'function');
    return { ok: missing.length === 0, missing, present };
}

function _runDiagnostics() {
    const report = {};
    for (const name of Object.keys(REQUIRED_METHODS)) {
        const mod = systemCore.modules.get(name);
        report[name] = _checkModuleMethods(name, mod);
    }
    report.initDiagnostics = systemCore.initDiagnostics || null;
    return report;
}

const _diagnosticTimer = { timer: null };

function _startDiagnosticWatch() {
    if (_diagnosticTimer.timer) return;
    const _lastReportedMissing = new Set();
    setTimeout(() => {
        const report = _runDiagnostics();
        for (const [mod, r] of Object.entries(report)) {
            if (mod === 'initDiagnostics') continue;
            if (r.ok) {
                for (const key of _lastReportedMissing) {
                    if (key.startsWith(`${mod}:`)) _lastReportedMissing.delete(key);
                }
            } else {
                const key = `${mod}:${r.missing.slice().sort().join(',')}`;
                if (_lastReportedMissing.has(key)) continue;
                _lastReportedMissing.add(key);
            }
            if (!r.ok) {
                console.error(`🔴 ${mod} métodos faltantes: ${r.missing.join(', ')}`);
            } else {
                console.log(`✅ ${mod} · ${r.present.length} métodos OK`);
            }
        }
    }, 3000).unref?.();

    _diagnosticTimer.timer = setInterval(() => {
        const report = _runDiagnostics();
        for (const [mod, r] of Object.entries(report)) {
            if (mod === 'initDiagnostics') continue;
            if (r.ok) {
                for (const key of _lastReportedMissing) {
                    if (key.startsWith(`${mod}:`)) _lastReportedMissing.delete(key);
                }
            } else {
                const key = `${mod}:${r.missing.slice().sort().join(',')}`;
                if (_lastReportedMissing.has(key)) continue;
                _lastReportedMissing.add(key);
            }
            if (!r.ok) {
                console.error(`🔴 ${mod} métodos faltantes: ${r.missing.join(', ')}`);
            }
        }
    }, 30000);
    _diagnosticTimer.timer.unref?.();
}

function _stopDiagnosticWatch() {
    if (_diagnosticTimer.timer) {
        clearInterval(_diagnosticTimer.timer);
        _diagnosticTimer.timer = null;
    }
}

// ═══════════════════════════════════════════════════════════════
// WATCH interno
// ═══════════════════════════════════════════════════════════════
const _internalWatch = {
    lastPendingSnapshot: new Map(),
    lastAwaitingRunIds: new Set(),
    timer: null,
};

function _startInternalWatch() {
    if (_internalWatch.timer) return;
    _internalWatch.timer = setInterval(() => {
        try {
            const pendings = codingToolRegistry.listPendingActions();
            const currentIds = new Map();
            for (const p of pendings) {
                currentIds.set(p.id, p);
                if (!_internalWatch.lastPendingSnapshot.has(p.id)) {
                    systemCore.dispatchEvent('tool_pending_created', {
                        actionId: p.id, tool: p.tool,
                        preview: (p.preview || '').substring(0, 500),
                        createdAt: p.createdAt, expiresInMs: p.expiresInMs,
                    });
                }
            }
            for (const oldId of _internalWatch.lastPendingSnapshot.keys()) {
                if (!currentIds.has(oldId)) {
                    systemCore.dispatchEvent('tool_pending_resolved', { actionId: oldId });
                }
            }
            _internalWatch.lastPendingSnapshot = currentIds;

            const loopState = codingLoop.getState();
            const currentAwaiting = new Set();
            for (const r of loopState.pausedRuns || []) {
                currentAwaiting.add(r.runId);
                if (_internalWatch.lastAwaitingRunIds.has(r.runId)) continue;

                if (r.kind === 'user_input') {
                    systemCore.dispatchEvent('run_awaiting_user', {
                        runId: r.runId,
                        question: r.question || 'Aclaración necesaria',
                        kind: 'user_input',
                    });
                } else if (r.kind === 'confirmation') {
                    systemCore.dispatchEvent('run_awaiting_confirmation', {
                        runId: r.runId,
                        actionId: r.pendingActionId,
                        kind: 'confirmation',
                    });
                }
            }
            _internalWatch.lastAwaitingRunIds = currentAwaiting;
        } catch (_) {}
    }, 2000);
    _internalWatch.timer.unref?.();
}

function _stopInternalWatch() {
    if (_internalWatch.timer) {
        clearInterval(_internalWatch.timer);
        _internalWatch.timer = null;
    }
}

// ═══════════════════════════════════════════════════════════════
// RATE LIMITER
// ═══════════════════════════════════════════════════════════════
function _createRateLimiter({ windowMs, max, name }) {
    const buckets = new Map();
    const cleaner = setInterval(() => {
        const now = Date.now();
        for (const [ip, times] of buckets) {
            const recent = times.filter(t => now - t < windowMs);
            if (recent.length === 0) buckets.delete(ip);
            else buckets.set(ip, recent);
        }
    }, Math.max(30000, windowMs));
    cleaner.unref?.();

    return (req, res, next) => {
        if (!tuning('security.rateLimit.enabled', true)) return next();
        const ip = req.ip
            || req.headers['x-forwarded-for']?.split(',')[0]?.trim()
            || req.connection?.remoteAddress
            || 'unknown';
        const now = Date.now();
        const times = (buckets.get(ip) || []).filter(t => now - t < windowMs);
        if (times.length >= max) {
            const retryAfterMs = windowMs - (now - times[0]);
            res.setHeader('Retry-After', Math.ceil(retryAfterMs / 1000));
            res.setHeader('X-RateLimit-Limit', max);
            res.setHeader('X-RateLimit-Remaining', 0);
            return res.status(429).json({
                ok: false, error: 'rate_limit_exceeded',
                limiter: name, retryAfterMs, timestamp: Date.now(),
            });
        }
        times.push(now);
        buckets.set(ip, times);
        res.setHeader('X-RateLimit-Limit', max);
        res.setHeader('X-RateLimit-Remaining', Math.max(0, max - times.length));
        next();
    };
}

// ═══════════════════════════════════════════════════════════════
// GATES
// ═══════════════════════════════════════════════════════════════
function _readinessGate(req, res, next) {
    if (!systemCore.initialized) {
        res.setHeader('Retry-After', 2);
        if (req.method === 'GET' && req.path === '/events') {
            res.status(200);
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.write('event: initializing\ndata: {"ready":false,"retryAfterMs":2000}\n\n');
            return res.end();
        }
        return res.status(503).json({
            ok: false, error: 'initializing', ready: false,
            hint: 'El agente está arrancando. Reintenta en 2-3 segundos.',
            timestamp: Date.now(),
        });
    }
    next();
}

function _corsMiddleware(req, res, next) {
    const origin = tuning('security.corsOrigin', null);
    if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.setHeader('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
}

function _tokenMatches(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    try { return crypto.timingSafeEqual(a, b); } catch (_) { return false; }
}

const _sseTickets = new Map();
const SSE_TICKET_TTL_MS = 60000;
const SSE_TICKET_LIMIT = 10000;

function _issueSseTicket(ip) {
    const now = Date.now();
    for (const [ticket, record] of _sseTickets) {
        if (record.exp <= now) _sseTickets.delete(ticket);
    }
    while (_sseTickets.size >= SSE_TICKET_LIMIT) {
        const oldest = _sseTickets.keys().next().value;
        if (oldest === undefined) break;
        _sseTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    _sseTickets.set(ticket, { exp: now + SSE_TICKET_TTL_MS, ip: ip || null });
    return ticket;
}

function _consumeSseTicket(ticket, ip) {
    if (!ticket) return false;
    const record = _sseTickets.get(ticket);
    if (!record) return false;
    _sseTickets.delete(ticket);
    if (record.exp <= Date.now()) return false;
    if (record.ip && ip && record.ip !== ip) return false;
    return true;
}

function _authMiddleware(req, res, next) {
    const token = tuning('security.authToken', null);
    if (!token) return next();
    const header = req.headers.authorization || '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (req.method === 'GET' && req.path === '/events') {
        const ticket = req.query?.ticket ? String(req.query.ticket) : null;
        if (_consumeSseTicket(ticket, req.ip)) return next();
    }
    if (!_tokenMatches(provided, token)) {
        return res.status(401).json({
            ok: false,
            error: 'unauthorized',
            hint: 'Se requiere header "Authorization: Bearer <AGENT_AUTH_TOKEN>"',
            timestamp: Date.now(),
        });
    }
    next();
}

// ═══════════════════════════════════════════════════════════════
// ZIP FILTER
// ═══════════════════════════════════════════════════════════════
function _shouldExcludeFromZip(relPath) {
    const normalized = String(relPath || '').replace(/\\/g, '/');

    if (normalized.startsWith('.aether/screenshots/')) return false;
    if (normalized === '.aether/manifest.json') return false;
    if (normalized === '.aether/screenshots') return false;
    if (normalized === '.aether') return false;

    const excludes = tuning('zip.excludePatterns', []);
    for (const pattern of excludes) {
        if (!pattern) continue;
        if (pattern.startsWith('*') && normalized.endsWith(pattern.slice(1))) return true;
        if (normalized.includes(pattern)) return true;
    }
    return false;
}

// ═══════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════

function _sanitizeVerification(verification, runId) {
    if (!verification) return null;
    let cloned;
    try {
        cloned = JSON.parse(JSON.stringify(verification));
    } catch (_) {
        return verification;
    }
    if (cloned.checks?.visual?.screenshots && Array.isArray(cloned.checks.visual.screenshots)) {
        cloned.checks.visual.screenshots = cloned.checks.visual.screenshots.map(s => {
            if (!s || s.error) return s;
            const { path: _abs, ...rest } = s;
            return {
                ...rest,
                url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(s.file)}`,
            };
        });
    }
    return cloned;
}

function _safeRunId(runId) {
    if (!runId || typeof runId !== 'string') return false;
    if (runId.length > 200) return false;
    if (runId.includes('/') || runId.includes('\\')) return false;
    if (runId.includes('..') || runId.includes('\0')) return false;
    if (!/^[a-zA-Z0-9_\-:.]+$/.test(runId)) return false;
    return true;
}

function _traceIdFromRun(run) {
    if (run?.traceId) return run.traceId;
    let resolution = run?.resolution;
    if (typeof resolution === 'string') {
        try {
            resolution = JSON.parse(resolution);
        } catch (_) {
            return null;
        }
    }
    return resolution?.traceId || null;
}

// ═══════════════════════════════════════════════════════════════
// BOOT
// ═══════════════════════════════════════════════════════════════
async function start() {
    console.log(`\n══════════ AETHERCODE · v${APP_VERSION} ══════════`);

    if (!tuning('security.authToken', null)) {
        _logHttp('warn',
            'AGENT_AUTH_TOKEN no configurado · /api/* es PÚBLICO. ' +
            'Define AGENT_AUTH_TOKEN en producción.'
        );
    } else {
        _logHttp('ok', 'AGENT_AUTH_TOKEN configurado · /api/* requiere Bearer');
    }
    if (!tuning('security.corsOrigin', null)) {
        _logHttp('info', 'CORS deshabilitado (mismo origen)');
    } else {
        _logHttp('info', `CORS origin: ${tuning('security.corsOrigin')}`);
    }
    _logHttp('info',
        `trust proxy: ${JSON.stringify(tuning('security.trustProxy', false))} · ` +
        `rate limit: ${tuning('security.rateLimit.maxRequests', 60)}/${tuning('security.rateLimit.windowMs', 60000)}ms (heavy: ${tuning('security.rateLimit.heavyMax', 10)})`
    );

    const httpServer = startHttpServer();

    try {
        await databaseManager.initialize();
        systemCore.setDatabase(databaseManager);
    } catch (err) {
        console.warn('⚠️ DB no disponible:', err.message);
    }

    try {
        await systemCore.initializeSystem({});
    } catch (err) {
        console.error('❌ initSystem:', err.message);
    }

    const dt = 1 / tuning('updateHz', 4);
    setInterval(() => { try { systemCore.update(dt); } catch (_) {} }, dt * 1000).unref?.();
    setInterval(() => { try { systemCore.updateSlow(2); } catch (_) {} }, 2000).unref?.();
    _startInternalWatch();
    _startDiagnosticWatch();

    const shutdown = async (signal) => {
        console.log(`\n⏹️ ${signal} recibido, cerrando...`);
        _stopInternalWatch();
        _stopDiagnosticWatch();
        try { await yoPersistence.forceFlush(); } catch (_) {}
        try { await databaseManager.close(); } catch (_) {}
        try { runtimeVerifier.emergencyProtocol(); } catch (_) {}
        httpServer.close(() => {
            console.log('👋 HTTP cerrado.');
            process.exit(0);
        });
        setTimeout(() => process.exit(0), 5000).unref?.();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// ═══════════════════════════════════════════════════════════════
// HTTP SERVER
// ═══════════════════════════════════════════════════════════════
function startHttpServer() {
    const app = express();

    const trustProxy = tuning('security.trustProxy', false);
    if (trustProxy) {
        app.set('trust proxy', trustProxy);
    }

    if (tuning('security.corsOrigin', null)) {
        app.use(_corsMiddleware);
    }

    app.use('/api/chat', express.json({
        limit: `${tuning('server.chatBodyLimitMb', 85)}mb`,
    }));
    app.use(express.json({ limit: `${tuning('server.bodyLimitMb', 20)}mb` }));
    const staticMaxAge = tuning('server.publicCacheMaxAge', 0);
    app.use(express.static(PUBLIC_DIR, {
        etag: true,
        maxAge: staticMaxAge,
        index: 'index.html',
        setHeaders(res, filePath) {
            if (/\.(html|js|mjs|css|json)$/i.test(filePath)) {
                res.setHeader('Cache-Control', 'no-cache');
            }
            if (/\.(woff2?|ttf|otf)$/i.test(filePath)) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
        },
    }));

    const generalLimiter = _createRateLimiter({
        windowMs: tuning('security.rateLimit.windowMs', 60000),
        max: tuning('security.rateLimit.maxRequests', 60),
        name: 'general',
    });
    const heavyLimiter = _createRateLimiter({
        windowMs: tuning('security.rateLimit.windowMs', 60000),
        max: tuning('security.rateLimit.heavyMax', 10),
        name: 'heavy',
    });

    const routeDeps = {
        APP_VERSION, SSE_TICKET_TTL_MS, TUNING, _TUNE_WRITABLE, _checkModuleMethods,
        _invalidateProjectCaches, _issueSseTicket, _launchNextPhaseRun, _logHttp,
        _runDiagnostics, _safeRunId, _sanitizeVerification, _shouldExcludeFromZip,
        _traceIdFromRun, aetherAgent, aetherPersona, archiver, chatSessionManager,
        clearPendingPhase, clearPendingRun, codingLoop, codingToolRegistry,
        contextWindow, consumePendingRun, conversationalOrchestrator, databaseManager,
        editPlanner, editVerifier, fs, generalLimiter, getHostProjectPath,
        getProjectRoot, getWorkspaceRoot, heavyLimiter, llmBridge, os, path,
        peekPendingPhase, peekPendingRun, proactiveCritic, projectArchitect,
        projectContextLoader, projectManager, projectManifest, projectMemory,
        readFileSafe, reasoningTrace, resolveWorkspacePath, runtimeVerifier,
        selfCritic, systemCore, taskClassifier, terminalManager, tuning, uiPrefs,
        yoPersistence,
    };

    app.use('/api', _authMiddleware);

    // ── HEALTH ──
    registerHealthRoute(app, routeDeps, 0);

    app.use('/api', _readinessGate);

    // ── CONFIG ──
    registerConfigRoute(app, routeDeps, 0);

    registerConfigRoute(app, routeDeps, 1);

    // ── SYSTEM INFO ──
    registerSystemRoute(app, routeDeps, 0);

    // ═══════════════════════════════════════════════════════════
    // MULTI-PROJECT
    // ═══════════════════════════════════════════════════════════
    registerProjectsRoute(app, routeDeps, 0);

    registerProjectsRoute(app, routeDeps, 1);

    registerProjectsRoute(app, routeDeps, 2);

    registerProjectsRoute(app, routeDeps, 3);

    registerProjectsRoute(app, routeDeps, 4);

    registerProjectsRoute(app, routeDeps, 5);

    registerProjectsRoute(app, routeDeps, 6);

    registerProjectsRoute(app, routeDeps, 7);

    registerProjectsRoute(app, routeDeps, 8);

    registerProjectsRoute(app, routeDeps, 9);

    registerProjectsRoute(app, routeDeps, 10);

    registerProjectsRoute(app, routeDeps, 11);

    registerProjectsRoute(app, routeDeps, 12);

    registerProjectsRoute(app, routeDeps, 13);

    registerProjectsRoute(app, routeDeps, 14);

    // ═══════════════════════════════════════════════════════════
    // AETHER WHOAMI
    // ═══════════════════════════════════════════════════════════
    registerAuthRoute(app, routeDeps, 0);

    // ═══════════════════════════════════════════════════════════
    // CHAT SESSIONS
    // ═══════════════════════════════════════════════════════════
    registerSessionsRoute(app, routeDeps, 0);

    registerSessionsRoute(app, routeDeps, 1);

    registerSessionsRoute(app, routeDeps, 2);

    registerSessionsRoute(app, routeDeps, 3);

    registerSessionsRoute(app, routeDeps, 4);

    registerSessionsRoute(app, routeDeps, 5);

    // ═══════════════════════════════════════════════════════════
    // DIAGNOSTICS / METRICS
    // ═══════════════════════════════════════════════════════════
    registerDiagnosticsRoute(app, routeDeps, 0);

    registerDiagnosticsRoute(app, routeDeps, 1);

    // ═══════════════════════════════════════════════════════════
    // SSE
    // ═══════════════════════════════════════════════════════════
    registerAuthRoute(app, routeDeps, 1);

    registerEventsRoute(app, routeDeps, 0);

    // ═══════════════════════════════════════════════════════════
    // EVENTS HISTORY
    // ═══════════════════════════════════════════════════════════
    registerEventsRoute(app, routeDeps, 1);

    // ═══════════════════════════════════════════════════════════
    // ACTIVE RUN
    // ═══════════════════════════════════════════════════════════
    registerRunsRoute(app, routeDeps, 0);

    // ═══════════════════════════════════════════════════════════
    // FILES
    // ═══════════════════════════════════════════════════════════
    registerFilesRoute(app, routeDeps, 0);

    // ═══════════════════════════════════════════════════════════
    // FILES RECENT (cap-aware con withContent)
    // ═══════════════════════════════════════════════════════════
    registerFilesRoute(app, routeDeps, 1);

    registerFilesRoute(app, routeDeps, 2);

    // ═══════════════════════════════════════════════════════════
    // ZIP DOWNLOAD
    // ═══════════════════════════════════════════════════════════
    registerFilesRoute(app, routeDeps, 3);

    // ═══════════════════════════════════════════════════════════
    // RAW FILE (imágenes del proyecto para el chat)
    // ═══════════════════════════════════════════════════════════
    registerFilesRoute(app, routeDeps, 4);


    // ═══════════════════════════════════════════════════════════
    // STATE
    // ═══════════════════════════════════════════════════════════
    registerDiagnosticsRoute(app, routeDeps, 2);

    // ═══════════════════════════════════════════════════════════
    // TOOLS
    // ═══════════════════════════════════════════════════════════
    registerToolsRoute(app, routeDeps, 0);

    registerToolsRoute(app, routeDeps, 1);

    registerToolsRoute(app, routeDeps, 2);

    registerToolsRoute(app, routeDeps, 3);
    registerToolsRoute(app, routeDeps, 4);
    registerToolsRoute(app, routeDeps, 5);

    // ═══════════════════════════════════════════════════════════
    // RUNS
    // ═══════════════════════════════════════════════════════════
    registerRunsRoute(app, routeDeps, 8);

    registerRunsRoute(app, routeDeps, 1);

    registerRunsRoute(app, routeDeps, 2);

    registerRunsRoute(app, routeDeps, 3);

    registerDiagnosticsRoute(app, routeDeps, 3);

    registerDiagnosticsRoute(app, routeDeps, 4);

    // ═══════════════════════════════════════════════════════════
    app.use('/api/terminals', (req, res, next) => {
        if (!tuning('security.authToken', null)) {
            return res.status(503).json({
                ok: false,
                error: 'terminal_auth_required',
                message: 'Configura AGENT_AUTH_TOKEN para habilitar la API de terminales.',
            });
        }
        return next();
    });

    registerTerminalsRoute(app, routeDeps, 0);

    registerTerminalsRoute(app, routeDeps, 1);

    registerTerminalsRoute(app, routeDeps, 2);

    registerTerminalsRoute(app, routeDeps, 3);

    registerTerminalsRoute(app, routeDeps, 4);

    // RUNTIME VERIFICATION
    // ═══════════════════════════════════════════════════════════
    registerRunsRoute(app, routeDeps, 4);

    registerRunsRoute(app, routeDeps, 5);

    registerRunsRoute(app, routeDeps, 6);

    // ═══════════════════════════════════════════════════════════
    // TASK (endpoint legacy)
    // ═══════════════════════════════════════════════════════════
    registerTaskRoute(app, routeDeps, 0);
    registerWorkRoute(app, routeDeps);

    // ═══════════════════════════════════════════════════════════
    // CHAT
    // ═══════════════════════════════════════════════════════════
    registerTaskRoute(app, routeDeps, 1);

    // ═══════════════════════════════════════════════════════════
    // ANSWER
    // ═══════════════════════════════════════════════════════════
    registerTaskRoute(app, routeDeps, 2);

    // ═══════════════════════════════════════════════════════════
    // IMAGE GENERATOR (proxy al servicio generador-de-imagenes)
    // ═══════════════════════════════════════════════════════════
    registerImageGeneratorRoute(app, routeDeps, 0);
    registerImageGeneratorRoute(app, routeDeps, 1);
    registerImageGeneratorRoute(app, routeDeps, 2);

    // ═══════════════════════════════════════════════════════════
    // SPA fallback
    // ═══════════════════════════════════════════════════════════
    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path === '/health') return next();
        if (req.path === '/favicon.ico') return res.status(204).end();
        const index = path.join(PUBLIC_DIR, 'index.html');
        if (fs.existsSync(index)) return res.sendFile(index);
        next();
    });

    app.use((err, req, res, next) => {
        console.error('HTTP error:', err);
        if (!res.headersSent) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    if (!llmBridge.isConfigured()) {
        console.error('❌ [llm] NINGÚN endpoint con credenciales. Los runs fallarán con "LLM no configurado".');
        console.error('   → Verifica LLM_PROVIDERS / LLM_API_KEY y que el proceso cargue .env.');
        console.error('   → npm start ya usa --env-file=.env; npm run dev ahora también.');
        if (process.env.AGENT_REQUIRE_LLM === '1') {
            console.error('   → AGENT_REQUIRE_LLM=1: abortando arranque.');
            process.exit(1);
        }
    } else {
        const roles = llmBridge.getRoleStatus();
        const rolesSinEndpoint = Object.entries(roles)
            .filter(([, status]) => !status.available)
            .map(([role]) => role);
        if (rolesSinEndpoint.length > 0) {
            console.warn(`⚠️  [llm] roles sin endpoint disponible: ${rolesSinEndpoint.join(', ')}`);
        }
    }

    const port = tuning('server.port', 4000);
    const host = tuning('server.host', '0.0.0.0');

    // Guard de colisión de puertos: si AGENT_IMAGE_GENERATOR_URL apunta al mismo
    // puerto que AetherCode, el cliente del generador se hablaría a sí mismo y
    // devolvería 401/404 con HTML de Express ("JSON no válido" en el chat).
    // Un AetherCode huérfano en 0.0.0.0:3001 mientras Terrain escucha en ::1:3001
    // es exactamente lo que causó ese bug. Abortamos antes de arrancar.
    const genUrl = String(tuning('imageGenerator.baseUrl', '') || '').trim();
    if (genUrl) {
        try {
            const genPort = Number(new URL(genUrl).port || (genUrl.startsWith('https:') ? 443 : 80));
            if (genPort && genPort === Number(port)) {
                console.error(`❌ [config] AGENT_IMAGE_GENERATOR_URL (${genUrl}) usa el mismo puerto que AetherCode (${port}).`);
                console.error('   → Cambia PORT en AetherCode o el puerto del generador. Si no, el cliente del');
                console.error('     generador se hablará a sí mismo y devolverá 401/404 con HTML de Express.');
                process.exit(1);
            }
        } catch (_) { /* URL inválida: el cliente la reportará con su propio hint */ }
    }

    const server = app.listen(port, host, () => {
        console.log(`🌐 HTTP escuchando en http://${host}:${port}`);
        console.log(`   /health   → disponible ya (readiness)`);
        console.log(`   /api/*    → 503 hasta que systemCore.initialized=true`);
        console.log(`   /api/chat → orquestado (chat/list/query/create/edit)`);
        console.log(`   /api/files/recent          → archivos modificados recientes (content-cap-aware)`);
        console.log(`   /api/runs/:id/verification → runtime checks`);
        console.log(`   /api/runs/:id/screenshots  → lista de capturas`);
        console.log(`   /api/runs/:id/screenshots/:n → PNG`);
    });
    return server;
}

// ═══════════════════════════════════════════════════════════════
// BOOT
// ═══════════════════════════════════════════════════════════════
start().catch(err => {
    console.error('❌ Arranque fallido:', err);
    process.exit(1);
});

export const __testing = {
    _shouldExcludeFromZip,
    _sanitizeVerification,
    _safeRunId,
    _checkModuleMethods,
    _runDiagnostics,
    _createRateLimiter,
    APP_VERSION,
};
