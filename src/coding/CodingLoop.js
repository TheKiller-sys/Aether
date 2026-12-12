// src/coding/CodingLoop.js
// V2.9.3 — Production hardening: ESM fix + verification consistency.
//
// CAMBIOS V2.9.3 (respecto a V2.9.2):
//   · [FIX CRÍTICO] Eliminado `fs_readFileSync()` helper roto. Usaba
//     `require('fs')` que NO EXISTE en ESM → fallaba silenciosamente.
//     Ahora `fs` se importa arriba y se usa directamente.
//   · [FIX CRÍTICO] `_executePlan()` ya NO salta la verificación cuando
//     el run termina vía `task_done` (status 'run_done'). Antes llamaba
//     a `_finalize()` directamente SIN `verifyAll()` ni `verifyRuntime()`
//     → los runs completados por `task_done` no se verificaban. Ahora
//     ambos flujos pasan por `_finalizeStandardRun()`.
//   · [FIX] Degradación de status: si runtime falla Y status final era
//     `success_no_changes`, se degrada a `partial`. Antes quedaba como
//     `success_no_changes` (mentira: runtime roto pero reportado OK).
//   · [FIX] Métricas de status se incrementan UNA VEZ en
//     `_finalizeStandardRun`/`_finalizeArchitectRun` según status final.
//     Antes `_executeSteps` ya incrementaba `runsCompleted++` cuando
//     `taskComplete` y luego runtime podía degradar sin corregir
//     (inflado de "completados" en las métricas).
//   · [CLEANUP] Eliminado `_jsonLooksCorrupt()` (dead code, nunca se
//     llamaba; la validación real está inline en
//     `_ensureProjectPrerequisites`).
//   · [FIX] `MAX_ITERATIONS` y `EXPLORE_INDEX_WAIT_MS` ahora vienen de
//     `tuning('coding.maxIterations')` / `tuning('coding.exploreIndexWaitMs')`.
//   · [IMPROVE] `statFile`, `readFileSafe`, `writeFileSafe`, `mkdirSafe`
//     se importan al TOPE del módulo (antes eran `await import()` dentro
//     de `_ensureProjectPrerequisites`, más lento y menos legible).
//   · [NEW] Logging estructurado con prefijo `[loop]` en hitos: start,
//     classify, explore, architect, plan, execute, verify, runtime,
//     finalize. Facilita grep en producción.
//   · [NEW] Preparación, verificación y cierre de runs delegados a
//     `RunFinalizer`, compartido por los flujos estándar y architect.
//   · Conservado V2.9.2: modo create/edit, auto-rescue edit→write,
//     pausedRuns con architectState, budget, manifest, prerequisites,
//     soft-complete de partes con writes.

import fs from 'fs';
import path from 'path';

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import {
    maxWorkPlanSteps,
    hasSyntaxOnlySteps,
    collectDeclaredPaths,
} from '../conversation/WorkPlanValidator.js';
import { blackboard } from '../core/Blackboard.js';
import { reasoningTrace, STEP_TYPES } from '../core/ReasoningTrace.js';
import { projectManager } from '../core/ProjectManager.js';
import { taskClassifier } from './TaskClassifier.js';
import { editPlanner } from './EditPlanner.js';
import { editVerifier } from './EditVerifier.js';
import { contextWindow } from './ContextWindow.js';
import { projectMemory } from './ProjectMemory.js';
import { codeSymbolLayer } from './CodeSymbolLayer.js';
import { dependencyGraph } from './DependencyGraph.js';
import { codingToolRegistry } from './CodingToolRegistry.js';
import { projectArchitect } from './ProjectArchitect.js';
import { projectManifest } from './ProjectManifest.js';
import { summarize as summarizeBlueprint } from './Blueprint.js';
import { resolveBlueprintMedia } from './MediaResolver.js';
import { isWebishMediaTarget } from './MediaUrls.js';
import { verifyReferencedAssets } from './AssetReferenceScanner.js';
import { createStepExecutor } from './StepExecutor.js';
import { createMediaRepair } from './MediaReferenceRepair.js';
import { createRunFinalizer } from './RunFinalizer.js';
import { resolveTsc, tscCommand, isTscUnavailable } from './runtime/tscResolver.js';
import { logOnce } from '../core/logOnce.js';
import { spawnPlatform, killTree } from '../core/processSpawn.js';
import { newRunId } from '../core/ids.js';
import {
    statFile,
    readFileSafe,
    writeFileSafe,
    deleteFileSafe,
    mkdirSafe,
    buildSandboxEnv,
} from './sandbox.js';
import { taskOrchestrator } from './TaskOrchestrator.js';   // FIX-ALTO-4
import { autoFixer } from './AutoFixer.js';                  // FIX-AUTOFIX
import { isRuntimeProjectType } from './LanguageProfiles.js';
import {
    buildFailureExplanation,
    choosePreReadSteps,
    nextPerspective,
    signatureOfErrors,
} from './RepairPerspectives.js';
import { autonomyEnabled, ROUTINE_WRITE_TOOLS } from './AutonomyPolicy.js';
import { promptIntelligence } from './PromptIntelligence.js';
import { buildExecutionContract } from './ExecutionContract.js';

// ═══════════════════════════════════════════════════════════════
// CONFIGURACIÓN (dinámica vía tuning)
// ═══════════════════════════════════════════════════════════════

const WRITE_TOOLS = ROUTINE_WRITE_TOOLS;

function _maxIterations() {
    const key = autonomyEnabled() ? 'autonomy.maxIterations' : 'coding.maxIterations';
    const v = Number(tuning(key, 20000));
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 20000;
}

function _maxFixesPerRun() {
    const value = Number(tuning('persona.maxFixesPerRun', 15));
    return Number.isFinite(value) && value > 0 ? Math.min(20000, Math.floor(value)) : 15;
}

function _exploreIndexWaitMs() {
    const v = Number(tuning('coding.exploreIndexWaitMs', 30000));
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 30000;
}

// ═══════════════════════════════════════════════════════════════
// LOGGING ESTRUCTURADO
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    try {
        systemCore.logSystem(`[loop] ${msg}`, level);
    } catch (_) {}
}

function _normalizeTscFile(file, root) {
    return path.resolve(root, String(file).trim().replace(/\\/g, '/')).replace(/\\/g, '/');
}

function _tscFileKey(file, root) {
    const normalized = _normalizeTscFile(file, root);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function _tscErrorsByFile(errors, root) {
    const byFile = new Map();
    for (const error of errors) {
        if (!error.file) continue;
        const fileKey = _tscFileKey(error.file, root);
        if (!byFile.has(fileKey)) byFile.set(fileKey, new Set());
        byFile.get(fileKey).add(`${fileKey}:${error.line}:${error.code}`);
    }
    return byFile;
}

// ═══════════════════════════════════════════════════════════════
// HELPERS DE CLASIFICACIÓN DE ERRORES
// ═══════════════════════════════════════════════════════════════

const FATAL_SPAWN_CODES = new Set([
    'EACCES', 'ENOSPC', 'ENOMEM', 'EMFILE', 'CWD_INVALID',
]);
const FATAL_SANDBOX_CODES = new Set([
    'mkdir_failed', 'path_escape', 'symlink_escape', 'git_write_blocked',
]);

function _classifyFatalError(errorStr) {
    if (!errorStr) return null;
    const e = String(errorStr);
    const spawnMatch = e.match(/spawn_([A-Z_]+)\s*:/);
    if (spawnMatch && FATAL_SPAWN_CODES.has(spawnMatch[1])) {
        return { fatal: true, code: spawnMatch[1], category: 'spawn' };
    }
    const sandboxMatch = e.match(/sandbox:([a-z_]+)\s*:/);
    if (sandboxMatch && FATAL_SANDBOX_CODES.has(sandboxMatch[1])) {
        return { fatal: true, code: sandboxMatch[1], category: 'sandbox' };
    }
    return null;
}

function _isNotFoundError(errorStr) {
    if (!errorStr) return false;
    const e = String(errorStr);
    return e.includes('sandbox:not_found') ||
           e.includes('no existe') ||
           e.includes('ENOENT');
}

function _traceTypeOf(step) {
    const kind = step?.kind;
    if (kind === 'verify') {
        switch (step?.what) {
            case 'syntax': return STEP_TYPES.VERIFY_SYNTAX;
            case 'linter': return STEP_TYPES.VERIFY_LINTER;
            case 'tests': return STEP_TYPES.VERIFY_TESTS;
            default: return STEP_TYPES.VERIFY;
        }
    }
    const TYPE_OF_KIND = {
        read: 'read_file', edit: 'edit', write: 'write', delete: 'delete',
        shell: 'shell', ask: 'ask_user', note: 'note', task_done: 'done',
    };
    return TYPE_OF_KIND[kind] || kind;
}

// ═══════════════════════════════════════════════════════════════
// CLASE
// ═══════════════════════════════════════════════════════════════

class CodingLoop {
    constructor() {
        this._busy = false;
        this._busyOwner = null;
        this._busySince = 0;
        this._currentRun = null;
        this._pausedRuns = new Map();
        this.metrics = {
            runsTotal: 0, runsCompleted: 0, runsFailed: 0,
            runsPartial: 0, runsNoChanges: 0,
            runsAbortedEarly: 0,
            createRuns: 0, editRuns: 0,
            editFallbacksToCreate: 0,
            manifestUpdates: 0,
            editsApplied: 0, editsRolledBack: 0,
            editsRescued: 0, readsSkipped: 0,
            prerequisitesCreated: 0,
            prerequisitesRepaired: 0,
            partsAutoCompleted: 0,
            stepsExecuted: 0, stepsFailed: 0,
            toolCalls: 0, llmCalls: 0,
            explorationsStarted: 0, explorationsDegraded: 0, exploreReads: 0,
            userAnswersReceived: 0, userAnswerReplans: 0,
            confirmationsRequested: 0, confirmationsGranted: 0,
            confirmationsDenied: 0, confirmationsAutoGranted: 0, pausedRunsExpired: 0,
            architectRuns: 0, architectFallbacks: 0,
            partPlansExecuted: 0, partPlansFailed: 0,
            partsDroppedByBudget: 0,
            projectChangedMidRun: 0,
            orphanPausedRunsDiscarded: 0,
            runtimeVerified: 0,
            runtimeFailed: 0,
            runtimeAutoFixesAttempted: 0,
            runtimeAutoFixesSucceeded: 0,
            runtimeAutoFixesFailed: 0,
            autoFixRuns: 0,
            autoFixSucceeded: 0,
            autoFixFailed: 0,
            assetRefsChecked: 0,
            assetRefsMissing: 0,
            assetRefsRepaired: 0,
            mediaUnreferenced: 0,
        };
        this._host = {
            executeStep: (step, run) => this._executeStep(step, run),
            traceBegin: (run, step, index) => this._traceBegin(run, step, index),
            traceEnd: (run, traceStep, payload) => this._traceEnd(run, traceStep, payload),
            traceFail: (run, traceStep, error) => this._traceFail(run, traceStep, error),
            refreshDiagnosis: run => this._refreshDiagnosisFromProject(run),
            log: _log,
            classifyFatal: _classifyFatalError,
            maxIterations: () => _maxIterations(),
            metrics: () => this.metrics,
            replan: payload => editPlanner.replan(payload),
            dispatchEvent: (type, data) => systemCore.dispatchEvent(type, data),
            isPathInScope: (run, filePath) => this._isPathInScope(run, filePath),
        };
        this._stepExecutor = createStepExecutor(this._host);
        this._mediaRepair = createMediaRepair({
            verifyAssets: run => this._verifyReferencedAssets(run),
            executeSteps: (run, steps, index, options) => this._executeSteps(run, steps, index, options),
            recordRescue: (run, type, step, detail) => this._recordRescue(run, type, step, detail),
            metrics: () => this.metrics,
            log: _log,
        });
        this._runFinalizer = createRunFinalizer({
            getMetrics: () => this.metrics,
            repairMediaReferences: run => this._repairMediaReferences(run),
            countFilesChanged: run => this._countFilesChanged(run),
            currentProjectRoot: () => this._currentProjectRoot(),
            currentProjectId: () => this._currentProjectId(),
            verifyReferencedAssets: run => this._verifyReferencedAssets(run),
            runVerifyAllWithAutoFix: run => this._runVerifyAllWithAutoFix(run),
            runRuntimeVerificationWithAutoFix: run => this._runRuntimeVerificationWithAutoFix(run),
            runtimeHasHardFailure: result => this._runtimeHasHardFailure(result),
            buildFailureExplanation: (run, verification, runtime) =>
                this._buildFailureExplanation(run, verification, runtime),
            executeSteps: (run, steps, index, options) => this._executeSteps(run, steps, index, options),
            updateManifestAfterRun: run => this._updateManifestAfterRun(run),
        }, {
            autoFixer,
            blackboard,
            editVerifier,
            log: _log,
            projectMemory,
            reasoningTrace,
            systemCore,
            tuning,
        });
        this._initialized = false;
    }

    _countFilesChanged(run) {
        return new Set((run.editsApplied || []).map(edit => edit.path).filter(Boolean)).size;
    }

    async initialize() {
        this._initialized = true;
        _log('info',
            'CodingLoop V2.9.3 inicializado · auto-rescue=ON · ' +
            'prerequisites=ON · task-done-implicit=ON · ' +
            'modes=create|edit|syntax · manifest-tracking=ON · runtime-verify=ON · ' +
            `maxIterations=${_maxIterations()}`
        );
    }

    isBusy() {
        this._reapStuckBusy();
        return this._busy;
    }

    _reapStuckBusy() {
        if (!this._busy || !this._busyOwner || !this._busySince) return false;
        const maxMs = tuning('coding.busyMaxMs', 45 * 60 * 1000);
        if (Date.now() - this._busySince <= maxMs) return false;
        _log('warn',
            `busy watchdog: liberando ${this._busyOwner} retenido ` +
            `${Math.round((Date.now() - this._busySince) / 1000)}s (max ${Math.round(maxMs / 1000)}s)`
        );
        try { systemCore.dispatchEvent('run_abandoned', { runId: this._busyOwner, reason: 'busy_timeout' }); } catch (_) {}
        this._busy = false;
        this._busyOwner = null;
        this._busySince = 0;
        try { systemCore.systemState.busy = false; systemCore.systemState.currentRunId = null; } catch (_) {}
        try { systemCore.setPhase('idle', null); } catch (_) {}
        return true;
    }

    findPausedRunByActionId(actionId) {
        if (!this._pausedRuns) this._pausedRuns = new Map();
        if (!actionId || typeof actionId !== 'string') return null;
        for (const [runId, paused] of this._pausedRuns) {
            if (paused.pendingActionId === actionId) return runId;
        }
        return null;
    }

    _acquireBusy(runId) {
        if (this._busy) return false;
        this._busy = true;
        this._busyOwner = runId;
        this._busySince = Date.now();
        return true;
    }

    _releaseBusy(runId) {
        if (this._busyOwner !== runId) return false;
        this._busy = false;
        this._busyOwner = null;
        this._busySince = 0;
        return true;
    }

    _currentProjectId() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveId();
            }
        } catch (_) {}
        return null;
    }

    _currentProjectRoot() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveRoot();
            }
        } catch (_) {}
        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // ENTRADA
    // ═══════════════════════════════════════════════════════════

    async run(task, options = {}) {
        const runId = options.runId || newRunId();
        const requestedMode = options.mode === 'syntax'
            ? 'syntax'
            : options.mode === 'edit' ? 'edit' : 'create';

        if (!options._alreadyBusy) {
            if (!this._acquireBusy(runId)) {
                _log('warn', `run ${runId} rechazado: otro run en curso (${this._busyOwner})`);
                return { id: null, resolution: { status: 'busy', message: 'hay otro run en curso' } };
            }
        } else if (this._busyOwner !== runId) {
            _log('warn', `run ${runId}: _alreadyBusy=true pero owner es ${this._busyOwner}`);
            return { id: null, resolution: { status: 'error', message: 'busy_ownership_mismatch' } };
        }

        if (!task || typeof task !== 'string') {
            this._releaseBusy(runId);
            return { id: null, resolution: { status: 'error', message: 'task vacía' } };
        }
        if (requestedMode === 'syntax' && !hasSyntaxOnlySteps(options.proposedFixes)) {
            this._releaseBusy(runId);
            return {
                id: null,
                resolution: {
                    status: 'error',
                    message: 'modo syntax requiere únicamente pasos verify con what:"syntax"',
                },
            };
        }

        this.metrics.runsTotal++;
        _log('info',
            `run ${runId} iniciado · mode=${requestedMode} · ` +
            `task="${task.substring(0, 80)}${task.length > 80 ? '…' : ''}"`
        );

        const projectIdAtStart = options.projectId || this._currentProjectId();
        const projectRoot = this._currentProjectRoot();

        let mode = requestedMode;
        let modeDegradeReason = null;
        if (mode === 'edit') {
            try {
                await projectMemory.ensureIndexed(_exploreIndexWaitMs());
                const indexedFiles = projectMemory.getAllFiles?.() || [];
                if (indexedFiles.length === 0) {
                    mode = 'create';
                    modeDegradeReason = 'empty_project';
                    this.metrics.editFallbacksToCreate++;
                    _log('warn',
                        `run ${runId}: mode=edit sobre proyecto vacío → degradado a create`
                    );
                }
            } catch (err) {
                _log('warn', `run ${runId}: no se pudo esperar el índice antes de validar edit: ${err.message}`);
            }
        }

        if (mode === 'create') this.metrics.createRuns++;
        else if (mode === 'edit') this.metrics.editRuns++;

        const timings = {
            classify: 0, explore: 0, architect: 0, plan: 0,
            execute: 0, verify: 0, runtime: 0,
        };

        const run = {
            id: runId,
            task: task.trim(),
            mode,
            modeRequested: requestedMode,
            modeDegradeReason,
            projectId: projectIdAtStart,
            projectRoot,
            projectContext: options.projectContext || null,
            sessionId: options.sessionId || null,
            startedAt: Date.now(),
            phase: 'classifying',
            classification: null,
            exploration: null,
            plan: null,
            steps: [],
            iterations: 0,
            editsApplied: [],
            testsRun: 0,
            errors: [],
            resolution: null,
            userAnswers: [],
            replansUsed: 0,
            traceId: null,
            blueprint: null,
            blueprintId: null,
            partsTotal: 0,
            partsCompleted: 0,
            partsFailed: [],
            truncatedParts: [],
            currentPartId: null,
            timings,
            abortedEarly: false,
            abortReason: null,
            rescuedSteps: [],
            prerequisitesCreated: [],
            partsAutoCompleted: [],
            runtimeVerification: null,
            // FIX-CRITICO-2: proposedFixes precalculados por el chat (F7)
            proposedFixes: Array.isArray(options.proposedFixes)
                ? (() => {
                    const incoming = options.proposedFixes.length;
                    const isWorkMode = options.source === 'work_mode' || options.workMode === true;
                    const limit = isWorkMode ? maxWorkPlanSteps() : _maxFixesPerRun();
                    const kept = options.proposedFixes.slice(0, limit);
                    if (incoming > kept.length) {
                        _log('warn',
                            `proposedFixes truncado ${incoming}→${kept.length} ` +
                            `(limit=${limit}, workMode=${isWorkMode})`
                        );
                    }
                    return kept;
                })()
                : null,
            diagnosis: Array.isArray(options.diagnosis) ? options.diagnosis.slice(0, 30) : null,
            _aetherAgent: options._aetherAgent || null,
            _strategy: options._strategy || null,
            _forceArchitect: options.forceArchitect === true,
            _skipArchitect: options.skipArchitect === true,
            _workMode: options.source === 'work_mode' || options.workMode === true,
            _hasPlan: options.hasPlan === true || options.planProvided === true
                || (Array.isArray(options.proposedFixes) && options.proposedFixes.length > 0),
        };
        run.declaredFiles = run.proposedFixes
            ? [...collectDeclaredPaths(run.proposedFixes)]
            : null;
        run._scopeLock = tuning('coding.scopeLock.enabled', false) === true
            && !!run.declaredFiles;
        this._currentRun = run;
        systemCore.systemState.busy = true;
        systemCore.systemState.currentRunId = run.id;

        // FIX-F2: heal broken package.json / configs BEFORE classify/explore.
        // Runs in BOTH create and edit modes. Deletes invalid files, regenerates
        // a safe version based on detected framework (or lets LLM regenerate).
        // FIX-CRITICO-1d: publicar options.diagnosis en ContextWindow para el planner
        if (Array.isArray(options.diagnosis) && options.diagnosis.length > 0) {
            try {
                contextWindow.set('diagnosis:latest', JSON.stringify(options.diagnosis.slice(0, 30)), 'note');
                contextWindow.set('diagnosis:projectId', String(run.projectId || '_no_project_'), 'note');
                _log('info', `run ${runId}: diagnosis publicado (${options.diagnosis.length} errores)`);
            } catch (_) {}
        }

        try {
            blackboard.openScope(runId);
            blackboard.write('task', 'description', run.task, 'CodingLoop');
            blackboard.write('task', 'mode', mode, 'CodingLoop');
        } catch (_) {}

        try {
            run.traceId = reasoningTrace.startTrace(run.task, 'plan');
        } catch (_) {}

        try {
            // FIX-Y: mantener la validación dentro del try/finally para asegurar
            // que cualquier error libere el estado busy del CodingLoop.
            if (run.mode === 'syntax') {
                run.phase = 'verifying';
                systemCore.setPhase('verifying', run.id);
                const traceStep = this._traceBegin(
                    run,
                    { kind: 'verify', what: 'syntax', reason: 'verificación de sintaxis (mode=syntax)' },
                    0
                );
                run.iterations = 1;
                let verification;
                try {
                    verification = await editVerifier.verifyStep({ kind: 'verify', what: 'syntax' });
                } catch (verifyErr) {
                    this._traceFail(run, traceStep, verifyErr.message);
                    throw verifyErr;
                }
                this._traceEnd(run, traceStep, {
                    output: {
                        ok: verification.ok === true,
                        skipped: verification.skipped === true,
                        summary: verification.summary || null,
                        syntaxErrors: verification.syntax?.syntaxErrors ?? null,
                        typeErrors: verification.syntax?.typeErrors ?? null,
                        hasSyntaxErrors: verification.syntax?.hasSyntaxErrors ?? null,
                        durationMs: verification.syntax?.durationMs ?? null,
                    },
                    justification: 'mode=syntax: comprobación de sintaxis, sin tests ni auto-fix',
                    confidence: verification.ok === true ? 0.9 : 0.3,
                    metadata: { mode: 'syntax', what: 'syntax' },
                });
                run.finalVerification = verification;
                timings.verify = verification.syntax?.durationMs || 0;
                return await this._runFinalizer.finalizeSyntaxRun(run, verification);
            }

            await this._validateExistingJsonFiles(run);

            run.phase = 'classifying';
            systemCore.setPhase('classifying', run.id);
            const tClassify0 = Date.now();
            run.classification = await taskClassifier.classify(task);
            timings.classify = Date.now() - tClassify0;
            try { blackboard.write('task', 'classification', run.classification, 'CodingLoop'); } catch (_) {}
            systemCore.dispatchEvent('coding_task_classified', {
                runId: run.id, classification: run.classification,
            });
            _log('info',
                `run ${run.id}: classified kind=${run.classification.kind} ` +
                `conf=${Number(run.classification.confidence || 0).toFixed(2)} ` +
                `(${timings.classify}ms)`
            );

            run.phase = 'exploring';
            systemCore.setPhase('exploring', run.id);
            const tExplore0 = Date.now();
            run.exploration = await this._explore(task, run.classification);
            timings.explore = Date.now() - tExplore0;
            try {
                blackboard.write('exploration', 'files', run.exploration.files, 'CodingLoop');
                blackboard.write('exploration', 'degraded', run.exploration.degraded, 'CodingLoop');
            } catch (_) {}
            const indexedCount = run.exploration.indexedFiles?.length || 0;
            const contentCount = run.exploration.contentFiles?.length
                || run.exploration.files.length;
            systemCore.dispatchEvent('coding_exploration_done', {
                runId: run.id,
                filesFound: indexedCount,
                indexedFound: indexedCount,
                contentFilesFound: contentCount,
            });
            _log('info',
                `run ${run.id}: indexed ${indexedCount} files, read ${contentCount} files ` +
                `(degraded=${run.exploration.degraded}, ${timings.explore}ms)`
            );

            if (run._aetherAgent) {
                return await run._aetherAgent.executeStrategy(run, task);
            }
            const useArchitect = projectArchitect.shouldRun(run.classification, {
                forceArchitect: run._forceArchitect && !run._hasPlan,
                skipArchitect: run._skipArchitect || run._hasPlan,
                hasPlan: run._hasPlan,
            });
            if (useArchitect) {
                _log('info', `run ${run.id}: using architect`);
                return await this._runWithArchitect(run, task);
            }
            _log('info', `run ${run.id}: using standard plan`);
            return await this._runStandardPlan(run, task);

        } catch (err) {
            const failedPhase = run.phase;
            run.phase = 'error';
            run.errors.push({
                error: err.message,
                stack: err.stack,
                phase: failedPhase,
                at: Date.now(),
            });
            run.resolution = {
                status: 'error',
                message: err.message,
                phase: failedPhase,
                stack: String(err.stack || '').slice(0, 800),
            };
            this.metrics.runsFailed++;
            _log('error', `run ${run.id}: [${failedPhase}] ${err.message}`);
            try { if (run.traceId) reasoningTrace.failTrace(run.traceId, err.message); } catch (_) {}
            return this._finalize(run);
        } finally {
            const paused = run.phase === 'awaiting_user' || run.phase === 'awaiting_confirmation';
            if (!paused) {
                this._releaseBusy(runId);
                systemCore.systemState.busy = false;
                this._currentRun = null;
                systemCore.systemState.currentRunId = null;
                systemCore.setPhase('idle', null);
            } else {
                _log('info',
                    `run ${run.id}: finally skip _releaseBusy (paused, kind=${run.phase}). ` +
                    `_busy sigue true hasta que se reanude.`
                );
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // FLUJO ESTÁNDAR
    // ═══════════════════════════════════════════════════════════

    async _runStandardPlan(run, task) {
        run.phase = 'planning';
        systemCore.setPhase('planning', run.id);

        if (!run.executionContract) {
            const projectId = this._activeProjectId?.() || run.projectId || null;
            const projectRoot = this._activeProjectRoot?.() || run.projectRoot || null;
            const manifest = projectManifest.load(projectId, projectRoot);
            const intent = await promptIntelligence.analyzeProjectIntent({
                task,
                classification: run.classification,
                exploration: run.exploration,
                manifest,
            });
            run.intent = intent;
            run.executionContract = buildExecutionContract({ intent, manifest });
            editPlanner.setActiveContract(run.executionContract);
        } else {
            editPlanner.setActiveContract(run.executionContract);
        }

        // FIX-CRITICO-2: si el chat ya propuso steps concretos, ejecutarlos sin re-planificar
        if (Array.isArray(run.proposedFixes) && run.proposedFixes.length > 0) {
            const _validFixes = [];
            for (const step of run.proposedFixes) {
                if (step.kind === 'edit') {
                    if (!step.old || String(step.old).trim().length < 5) {
                        if (typeof step.content === 'string' && step.content.length > 200) {
                            _validFixes.push({ ...step, kind: 'write' });
                            continue;
                        }
                        const error = 'edit descartado: "old" vacío o demasiado corto.';
                        _log('warn', `proposedFix edit sin old válido: ${step.path}`);
                        run.errors.push({ step: 'proposedFix', path: step.path, error });
                        continue;
                    }
                    try {
                        const _fc = readFileSafe(step.path, { maxBytes: 200000 }).content;
                        if (!_fc.includes(step.old)) {
                            const _replacement = typeof step.content === 'string'
                                ? step.content
                                : (typeof step.new === 'string' ? step.new : null);
                            if (_replacement && _replacement.length > 200) {
                                _log('warn',
                                    `proposedFix edit con old no encontrado en ${step.path} ` +
                                    `(old_len=${step.old.length}, new_len=${_replacement.length}) → convertido a write`
                                );
                                _validFixes.push({ ...step, kind: 'write', content: _replacement, overwrite: true });
                                continue;
                            }
                            const error = 'edit descartado: "old" no encontrado. ' +
                                'Si querías reescribir entero, envía write con content >200 chars.';
                            run.errors.push({ step: 'proposedFix', path: step.path, error });
                            _log('warn', `run ${run.id}: ${error} (${step.path})`);
                            continue;
                        }
                    } catch (err) {
                        run.errors.push({
                            step: 'proposedFix',
                            path: step.path,
                            error: `edit descartado: no se pudo leer el archivo (${err.message}).`,
                        });
                        continue;
                    }
                }
                _validFixes.push(step);
            }

            const reportProposedFixCounts = executed => {
                const proposed = run.proposedFixes.length;
                const dropped = Math.max(0, proposed - executed);
                _log(dropped > 0 ? 'warn' : 'info',
                    `run ${run.id}: ${proposed} proposedFix(s) propuestos, ` +
                    `${executed} ejecutado(s), ${dropped} descartado(s)`
                );
                if (dropped > 0) {
                    systemCore.dispatchEvent('coding_proposed_fixes_dropped', {
                        runId: run.id,
                        proposed,
                        executed,
                        dropped,
                    });
                }
            };

            if (_validFixes.length === 0) {
                reportProposedFixCounts(0);
                _log('error',
                    `run ${run.id}: proposedFixes=${run.proposedFixes.length} TODOS inválidos ` +
                    `→ fallback a planner (el plan del chat se descartó; revisa old/new)`
                );
                systemCore.dispatchEvent('coding_proposed_fixes_all_invalid', {
                    runId: run.id,
                    proposed: run.proposedFixes.length,
                    errors: run.errors.slice(-5),
                });
            } else {
                _log('info',
                    `run ${run.id}: ejecutando ${_validFixes.length} proposedFixes del chat (skip planner)`
                );
                run.plan = {
                    steps: _validFixes,
                    confidence: 0.9,
                    reasoning: 'steps precalculados por ChatToolsExtra.propose_fix_run',
                    proposed: true,
                };
                try {
                    blackboard.write('plan', 'steps', _validFixes.map(s => ({
                        kind: s.kind, path: s.path, reason: s.reason,
                    })), 'CodingLoop');
                } catch (_) {}
                systemCore.dispatchEvent('coding_plan_created', {
                    runId: run.id,
                    stepsCount: _validFixes.length,
                    confidence: 0.9,
                    reasoning: 'proposedFixes (chat)',
                    source: 'chat_proposed',
                });
                await this._ensureErrorBudget(run);
                run.phase = 'executing';
                systemCore.setPhase('executing', run.id);
                const workMode = run._workMode === true;
                const stepsLimit = workMode
                    ? maxWorkPlanSteps()
                    : Math.min(_maxIterations(), _maxFixesPerRun());
                const stepsFix = _validFixes.slice(0, stepsLimit);
                reportProposedFixCounts(stepsFix.length);
                return await this._executePlan(run, stepsFix, 0, workMode ? stepsFix.length : null);
            }
        }

        if (run.mode === 'create'
            || this._looksLikeWebCreation(task)
            || this._looksLikeMediaRequest(task)) {
            if (tuning('media.resolver.enabled', true)) {
                try {
                    const { resolveMediaForRun } = await import('./MediaPlanner.js');
                    const mediaThinking = {
                        framework: run.projectContext?.manifest?.framework
                            || run.exploration?.framework || '',
                        projectType: run.projectContext?.manifest?.projectType
                            || run.classification?.projectType || '',
                    };
                    const webish = isWebishMediaTarget(mediaThinking);
                    const media = await resolveMediaForRun({
                        task,
                        classification: run.classification,
                        framework: mediaThinking.framework,
                        projectType: mediaThinking.projectType,
                        destDir: tuning(
                            webish ? 'media.resolver.destDirWeb' : 'media.resolver.destDirRoot',
                            webish ? 'public/assets/media' : '.'
                        ),
                    });
                    run.mediaAssets = media.downloaded || [];
                    run.mediaStats = media.stats;
                    run.mediaNeeds = media.needs || [];
                    if (media.stats?.errors?.length) {
                        _log('warn',
                            `run ${run.id}: standard media resolver recorded ` +
                            `${media.stats.errors.length} errors`
                        );
                    }
                } catch (mediaError) {
                    _log('warn', `run ${run.id}: standard media throw: ${mediaError.message}`);
                    run.mediaAssets = [];
                    run.mediaStats = {
                        searched: 0, downloaded: 0, reused: 0,
                        failed: 1, errors: [{ message: mediaError.message }],
                    };
                }
            }
        }

        const tPlan0 = Date.now();
        const planInput = {
            task,
            classification: run.classification,
            exploration: run.exploration,
            mediaAssets: run.mediaAssets || [],
        };

        if (run.mode === 'edit' && run.projectContext) {
            planInput.projectContext = run.projectContext;
            planInput.mode = 'edit';
            try {
                const { projectContextLoader } = await import('./ProjectContextLoader.js');
                planInput.relevantFiles = projectContextLoader.findRelevantFiles(
                    run.projectContext,
                    task,
                    { max: 25 }
                );
            } catch (_) {}
        }

        run.plan = await editPlanner.plan(planInput);
        run.plannedImpact = run.plan?.impact || [];
        run.timings.plan = Date.now() - tPlan0;
        this.metrics.llmCalls++;

        try {
            blackboard.write('plan', 'steps', (run.plan?.steps || []).map(s => ({
                kind: s.kind, path: s.path, reason: s.reason,
            })), 'CodingLoop');
            blackboard.write('plan', 'confidence', run.plan?.confidence ?? null, 'CodingLoop');
        } catch (_) {}

        if (!run.plan || !run.plan.steps || run.plan.steps.length === 0) {
            // FIX-R: no_plan + 0 diagnosis → success_no_changes
            const _hasDiagnosisR = Array.isArray(run.diagnosis) && run.diagnosis.length > 0;
            if (run.mode === 'edit' && !_hasDiagnosisR) {
                run.resolution = {
                    status: 'success_no_changes',
                    message: 'El proyecto compila, 0 errores. No hay nada que corregir. Dime qué archivo o qué cambio específico quieres.',
                    filesChanged: [],
                    abortedEarly: false,
                    mode: run.mode,
                };
                run.phase = 'done';
                this.metrics.runsNoChanges++;
                _log('info', `run ${run.id}: no_plan but project compiles -> success_no_changes`);
                return this._finalize(run);
            }
            run.resolution = {
                status: 'no_plan',
                message: run.plan?.reasoning || 'No pude generar un plan.',
            };
            _log('warn',
                `run ${run.id}: no_plan (${run.plan?.reasoning || 'sin razón'})`
            );
            run.phase = 'verifying';
            return await this._finalizeStandardRun(run);
        }

        _log('info',
            `run ${run.id}: plan ${run.plan.steps.length} steps ` +
            `(confidence=${Number(run.plan.confidence || 0).toFixed(2)}, ${run.timings.plan}ms)`
        );

        systemCore.dispatchEvent('coding_plan_created', {
            runId: run.id,
            stepsCount: run.plan.steps.length,
            confidence: run.plan.confidence,
            reasoning: run.plan.reasoning,
        });

        await this._ensureErrorBudget(run);
        run.phase = 'executing';
        systemCore.setPhase('executing', run.id);
        const maxIter = _maxIterations();
        const truncated = run.plan.steps.length > maxIter;
        const steps = run.plan.steps.slice(0, maxIter);
        if (truncated) {
            run.planContinuation = {
                remaining: run.plan.steps.slice(maxIter),
                allowContinue: tuning('autonomy.continueOnLimit', true) === true,
                reason: 'maxIterations_alcanzado',
            };
            try {
                systemCore.dispatchEvent('run_iteration_limit', {
                    runId: run.id,
                    executed: steps.length,
                    remaining: run.planContinuation.remaining.length,
                    allowContinue: run.planContinuation.allowContinue,
                });
            } catch (_) {}
        }
        return await this._executePlan(run, steps, 0);
    }

    // ═══════════════════════════════════════════════════════════
    // FLUJO ARCHITECT
    // ═══════════════════════════════════════════════════════════

    async _runWithArchitect(run, task) {
        this.metrics.architectRuns++;
        run.phase = 'architecting';
        systemCore.setPhase('architecting', run.id);

        const tArch0 = Date.now();
        let blueprint = null;
        const projectId = this._activeProjectId?.() || run.projectId || null;
        const projectRoot = this._activeProjectRoot?.() || run.projectRoot || null;
        const manifest = projectManifest.load(projectId, projectRoot);
        const intent = await promptIntelligence.analyzeProjectIntent({
            task,
            classification: run.classification,
            exploration: run.exploration,
            manifest,
        });
        const contract = buildExecutionContract({ intent, manifest });
        run.intent = intent;
        run.executionContract = contract;
        editPlanner.setActiveContract(contract);
        try {
            blueprint = await projectArchitect.architect({
                runId: run.id,
                task,
                classification: run.classification,
                exploration: run.exploration,
                intent,
                contract,
            });
        } catch (archErr) {
            _log('warn', `run ${run.id}: architect throw: ${archErr.message}`);
            blueprint = null;
        }
        run.timings.architect = Date.now() - tArch0;

        if (!blueprint) {
            this.metrics.architectFallbacks++;
            _log('warn',
                `run ${run.id}: architect falló → standard plan (${run.timings.architect}ms)`
            );
            systemCore.dispatchEvent('coding_architect_fallback', {
                runId: run.id, reason: 'architect_returned_null',
            });
            return await this._runStandardPlan(run, task);
        }

        run.blueprint = blueprint;
        run.blueprintId = blueprint.id;
        run.partsTotal = blueprint.parts.length;
        run.partsCompleted = 0;
        run.partsFailed = [];
        run.truncatedParts = (blueprint.truncatedParts || []).map(tp => ({
            id: tp.id, name: tp.name, importance: tp.importance,
        }));
        if (run.truncatedParts.length > 0) {
            this.metrics.partsDroppedByBudget += run.truncatedParts.length;
        }

        _log('info',
            `run ${run.id}: blueprint ${run.partsTotal} parts ` +
            `(${run.truncatedParts.length} truncated, ${run.timings.architect}ms)`
        );

        try {
            blackboard.write('plan', 'blueprint_summary', summarizeBlueprint(blueprint), 'CodingLoop');
        } catch (_) {}

        if (run.mode === 'create') {
            await this._ensureProjectPrerequisites(run, blueprint);
        } else {
            _log('info',
                `run ${run.id}: mode=edit → skip _ensureProjectPrerequisites (proyecto ya existe)`
            );
        }

        await this._resolveBlueprintMedia(run, blueprint);
        await this._ensureErrorBudget(run);
        return await this._continueArchitectParts(run, blueprint, 0);
    }

    _mediaDestDir(blueprint) {
        const thinking = blueprint?.thinking || {};
        return isWebishMediaTarget(thinking)
            ? tuning('media.resolver.destDirWeb', 'public/assets/media')
            : tuning('media.resolver.destDirRoot', '.');
    }

    _looksLikeWebCreation(task) {
        const text = String(task || '');
        return /\b(crea|crear|construye|construir|genera|generar|haz|hacer|monta|montar|build|create|generate)\b/i.test(text)
            && /\b(sitio|web|website|site|app|aplicaci[oó]n|p[aá]gina|landing|tienda|ecommerce|e-commerce|portafolio|portfolio)\b/i.test(text);
    }

    _looksLikeMediaRequest(task) {
        const text = String(task || '');
        return /\b(im[aá]genes?|fotos?|fotograf[ií]as?|picture|photo|image|media|pixabay|galer[ií]a)\b/i.test(text)
            && /\b(a[ñn]ade|a[ñn]adir|agrega|agregar|pon(?:le)?|poner|coloca|colocar|incluye|incluir|inserta|insertar|usa|usar|descarga|descargar|busca|buscar)\b/i.test(text);
    }

    async _resolveBlueprintMedia(run, blueprint) {
        if (!tuning('media.resolver.enabled', true)) return null;
        const startedAt = Date.now();
        let stats = null;
        try {
            stats = await resolveBlueprintMedia({
                run,
                blueprint,
                destDir: this._mediaDestDir(blueprint),
            });
        } catch (error) {
            _log('warn', `run ${run.id}: media resolver throw: ${error.message}`);
        }
        run.timings.media = Date.now() - startedAt;
        run.mediaStats = stats || {
            searched: 0, downloaded: 0, failed: 0, reused: 0, skipped: 0, byPart: {}, errors: [],
        };
        run.mediaAssets = (blueprint.parts || []).flatMap(part =>
            [...(part.aesthetics?.images || []), ...(part.aesthetics?.videos || [])]
                .filter(media => media.assetPath)
                .map(media => ({
                    query: media.searchQuery || media.description || '',
                    path: media.assetPath,
                    publicUrl: media.publicUrl || '',
                    part: part.id,
                    framework: blueprint.thinking?.framework || '',
                    projectType: blueprint.thinking?.projectType || '',
                }))
        );
        if (run.mediaStats.errors?.length) {
            const firstError = run.mediaStats.errors[0]?.message || 'error no especificado';
            _log('warn',
                `run ${run.id}: media resolver registró ${run.mediaStats.errors.length} errores; ` +
                `primero: ${firstError}`
            );
        }
        try {
            blackboard.write('plan', 'media_stats', run.mediaStats, 'CodingLoop');
        } catch (error) {
            _log('warn', `run ${run.id}: media stats blackboard write failed: ${error.message}`);
        }
        systemCore.dispatchEvent('coding_media_resolved', {
            runId: run.id,
            ...run.mediaStats,
        });
        return stats;
    }

    // ═══════════════════════════════════════════════════════════
    // PREREQUISITES DEL PROYECTO
    // ═══════════════════════════════════════════════════════════

    // FIX-F3: validate + heal broken JSON config files at run start
    async _validateExistingJsonFiles(run) {
        const root = this._currentProjectRoot();
        if (!root) return;

        // FIX-J: node --check next.config.js (bug EJSONPARSE-adjacent)
        await this._validateExistingJsConfigs(run);

        const criticalJsonFiles = [
            'package.json', 'tsconfig.json', 'jsconfig.json',
            'renovate.json', 'biome.json', 'deno.json',
        ];
        for (const f of criticalJsonFiles) {
            try {
                const info = statFile(f);
                if (!info.exists || !info.isFile) continue;
                const { content } = readFileSafe(f);

                try {
                    JSON.parse(content);
                    // Valid - nothing to do
                } catch (jsonErr) {
                    _log('warn',
                        `run ${run.id}: ${f} corrupto (${jsonErr.message.substring(0, 200)}); reparando`
                    );
                    run.errors.push({
                        error: `${f} corrupto reparado automaticamente: ${jsonErr.message.substring(0, 200)}`,
                    });
                    try { deleteFileSafe(f); } catch (_) {}

                    if (f === 'package.json') {
                        // Also nuke lock + node_modules so next npm install is clean
                        try { deleteFileSafe('package-lock.json'); } catch (_) {}
                        try {
                            const nmAbs = String(root).replace(/\\/g, '/').replace(/\/$/, '') + '/node_modules';
                            if (fs.existsSync(nmAbs)) {
                                fs.rmSync(nmAbs, { recursive: true, force: true });
                                _log('info', `run ${run.id}: node_modules eliminado para reinstalacion limpia`);
                            }
                        } catch (_) {}

                        // Regenerate safe package.json based on detected framework
                        const fw = this._detectFrameworkForRepair(root);
                        const safe = this._buildSafePackageJsonForFramework(fw);
                        if (safe) {
                            try {
                                writeFileSafe('package.json', safe);
                                _log('info',
                                    `run ${run.id}: package.json regenerado (framework=${fw || 'fallback'})`
                                );
                            } catch (wErr) {
                                _log('warn', `run ${run.id}: writeFileSafe fallo al regenerar: ${wErr.message}`);
                            }
                        } else {
                            _log('warn',
                                `run ${run.id}: package.json eliminado pero framework no detectado; ` +
                                `el LLM debera regenerarlo en el plan`
                            );
                        }
                    }
                }
            } catch (_) {}
        }
    }

    async _validateExistingJsConfigs(run) {
        try {
            const { spawnSync: _spawnSync } = await import('child_process');
            const candidates = [
                'next.config.js', 'next.config.mjs', 'next.config.cjs',
                'vite.config.js', 'vite.config.mjs',
                'postcss.config.js', 'postcss.config.cjs', 'postcss.config.mjs',
                'tailwind.config.js', 'tailwind.config.cjs',
                'svelte.config.js', 'astro.config.mjs',
                'eslint.config.js', 'eslint.config.mjs',
            ];

            for (const file of candidates) {
                const stat = statFile(file);
                if (!stat.exists || !stat.isFile) continue;

                const check = _spawnSync(process.execPath, ['--check', stat.abs], {
                    encoding: 'utf8',
                });
                if (check.status === 0) continue;

                const errorText = String((check.stderr || '') + (check.stdout || '')).substring(0, 400);
                _log('warn', `run ${run.id}: ${file} corrupto (node --check fallo); eliminando`);
                run.errors.push({ error: `${file} corrupto: ${errorText.substring(0, 200)}` });
                try { deleteFileSafe(file); } catch (_) {}

                if (file === 'next.config.js') {
                    try {
                        writeFileSafe(file, this._buildNextConfig());
                        _log('info', `run ${run.id}: next.config.js regenerado`);
                    } catch (_) {}
                } else {
                    if (!run.diagnosis) run.diagnosis = [];
                    run.diagnosis.push({
                        file,
                        code: 'CONFIG_SYNTAX',
                        message: `Config corrupto eliminado: ${errorText.substring(0, 200)}`,
                    });
                }
            }
        } catch (err) {
            _log('warn', `run ${run.id}: config syntax validation failed: ${err.message}`);
        }
    }

    _detectFrameworkForRepair(root) {
        const norm = String(root).replace(/\\/g, '/').replace(/\/$/, '');
        const has = (f) => { try { return fs.existsSync(norm + '/' + f); } catch (_) { return false; } };

        // Framework configs (highest confidence)
        if (has('next.config.js') || has('next.config.mjs') || has('next.config.ts')) return 'nextjs';
        if (has('svelte.config.js')) return 'svelte';
        if (has('vue.config.js') || has('vue.config.ts')) return 'vue';
        if (has('vite.config.ts') || has('vite.config.js') || has('vite.config.mjs')) {
            if (has('src/App.vue')) return 'vue';
            if (has('src/App.svelte')) return 'svelte';
            return 'react';
        }

        // File-structure fallback
        if (has('app/layout.tsx') || has('app/page.tsx') || has('src/app/layout.tsx')) return 'nextjs';
        if (has('src/main.tsx') || has('src/main.jsx') || has('src/App.tsx') || has('src/App.jsx')) return 'react';

        return null;
    }

    _buildSafePackageJsonForFramework(fw) {
        try {
            if (fw === 'nextjs') return this._buildPackageJsonNextjs();
            if (fw === 'react')  return this._buildPackageJsonReact();
            if (fw === 'vue')    return this._buildPackageJsonVue();
            if (fw === 'svelte') return this._buildPackageJsonSvelte();
        } catch (_) {}
        return null;
    }

    async _ensureProjectPrerequisites(run, blueprint) {
        const projectType = String(blueprint?.thinking?.projectType || '').toLowerCase();
        const framework = String(blueprint?.thinking?.framework || '').toLowerCase();
        const stack = blueprint?.thinking?.stack || {};

        const isWeb = ['web_app', 'dashboard', 'mobile_app'].includes(projectType);
        if (!isWeb) return { created: [], skipped: [] };

        const isNextjs = framework === 'nextjs' || framework === 'next.js';
        const isReactVite = framework === 'react' && !isNextjs;
        const isVue = framework === 'vue';
        const isSvelte = framework === 'svelte' || framework === 'sveltekit';

        const requiredFiles = [];

        if (isNextjs) {
            requiredFiles.push(
                { path: 'package.json', content: this._buildPackageJsonNextjs() },
                { path: 'tsconfig.json', content: this._buildTsconfigNextjs() },
                { path: 'next.config.js', content: this._buildNextConfig() },
                { path: '.env.example', content: this._buildEnvExample() },
                { path: '.gitignore', content: this._buildGitignore() },
            );
        } else if (isReactVite) {
            requiredFiles.push(
                { path: 'package.json', content: this._buildPackageJsonReact() },
                { path: 'tsconfig.json', content: this._buildTsconfigReact() },
                { path: 'vite.config.ts', content: this._buildViteConfig() },
                { path: '.env.example', content: this._buildEnvExample() },
                { path: '.gitignore', content: this._buildGitignore() },
            );
        } else if (isVue) {
            requiredFiles.push(
                { path: 'package.json', content: this._buildPackageJsonVue() },
                { path: 'vite.config.ts', content: this._buildViteVueConfig() },
                { path: '.env.example', content: this._buildEnvExample() },
                { path: '.gitignore', content: this._buildGitignore() },
            );
        } else if (isSvelte) {
            requiredFiles.push(
                { path: 'package.json', content: this._buildPackageJsonSvelte() },
                { path: 'svelte.config.js', content: this._buildSvelteConfig() },
                { path: 'vite.config.ts', content: this._buildViteSvelteConfig() },
                { path: '.env.example', content: this._buildEnvExample() },
                { path: '.gitignore', content: this._buildGitignore() },
            );
        } else {
            return { created: [], skipped: [] };
        }

        const missing = [];
        const existing = [];
        const corrupt = [];

        for (const f of requiredFiles) {
            let stat;
            try {
                stat = statFile(f.path);
            } catch (_) {
                missing.push(f);
                continue;
            }

            if (!stat.exists) {
                missing.push(f);
                continue;
            }

            // Validar JSON si aplica
            if (f.path.endsWith('.json') && stat.isFile && stat.size > 0) {
                try {
                    const { content } = readFileSafe(f.path);
                    JSON.parse(content);
                    existing.push(f.path);
                } catch (jsonErr) {
                    _log('warn',
                        `run ${run.id}: prerequisite corrupto ${f.path} ` +
                        `(${jsonErr.message}) → regenerando`
                    );
                    corrupt.push(f);
                    this.metrics.prerequisitesRepaired++;
                }
            } else {
                existing.push(f.path);
            }
        }

        if (existing.length > 0) {
            _log('info',
                `run ${run.id}: prerequisites OK: ${existing.join(', ')}`
            );
        }

        const toCreate = [...missing, ...corrupt];
        if (toCreate.length === 0) {
            return { created: [], skipped: requiredFiles.map(f => f.path) };
        }

        const created = [];
        const skipped = [];

        for (const f of toCreate) {
            try {
                const parts = f.path.split('/');
                if (parts.length > 1) {
                    const dir = parts.slice(0, -1).join('/');
                    try { mkdirSafe(dir, { recursive: true }); } catch (_) {}
                }

                writeFileSafe(f.path, f.content);
                created.push(f.path);

                run.editsApplied.push({
                    path: f.path,
                    kind: 'write',
                    origin: 'prerequisite',
                    reason: corrupt.includes(f)
                        ? 'prerequisite-auto-repaired'
                        : 'prerequisite-auto-generated',
                });
                this.metrics.editsApplied++;
                this.metrics.prerequisitesCreated++;

                _log('info',
                    `run ${run.id}: prerequisite ${f.path} ` +
                    `(${f.content.length} chars) creado`
                );
            } catch (err) {
                skipped.push(f.path);
                _log('warn',
                    `run ${run.id}: no pude crear prerequisite ${f.path}: ${err.message}`
                );
            }
        }

        if (created.length > 0) {
            run.prerequisitesCreated = created;
            systemCore.dispatchEvent('coding_prerequisites_created', {
                runId: run.id,
                files: created,
                framework: isNextjs ? 'nextjs'
                    : isReactVite ? 'react'
                    : isVue ? 'vue'
                    : isSvelte ? 'svelte'
                    : 'unknown',
            });
        }

        return { created, skipped };
    }

    _buildGitignore() {
        return `node_modules/
.next/
dist/
build/
.env
.env.local
.env.*.local
*.log
.DS_Store
*.db
*.sqlite
prisma/dev.db
.aether/
coverage/
`;
    }

    _buildPackageJsonNextjs() {
        return JSON.stringify({
            name: 'app',
            version: '0.1.0',
            private: true,
            scripts: {
                dev: 'next dev -p 3001',
                build: 'next build',
                start: 'next start -p 3001',
                lint: 'next lint',
                'db:push': 'prisma db push',
                'db:generate': 'prisma generate',
                'db:studio': 'prisma studio',
            },
            dependencies: {
                'next': '14.2.0',
                'react': '^18.3.0',
                'react-dom': '^18.3.0',
                '@prisma/client': '^5.22.0',
                'zustand': '^4.5.0',
                'zod': '^3.23.0',
                'lucide-react': '^0.460.0',
                'recharts': '^2.13.0',
                'tailwindcss': '^3.4.14',
            },
            devDependencies: {
                'typescript': '^5.6.0',
                '@types/node': '^20.17.0',
                '@types/react': '^18.3.0',
                '@types/react-dom': '^18.3.0',
                'prisma': '^5.22.0',
                'postcss': '^8.4.0',
                'autoprefixer': '^10.4.0',
                'eslint': '^8.57.0',
                'eslint-config-next': '14.2.0',
            },
        }, null, 2) + '\n';
    }

    _buildTsconfigNextjs() {
        return JSON.stringify({
            compilerOptions: {
                target: 'es2017',
                lib: ['dom', 'dom.iterable', 'esnext'],
                allowJs: true,
                skipLibCheck: true,
                strict: true,
                noEmit: true,
                esModuleInterop: true,
                module: 'esnext',
                moduleResolution: 'bundler',
                resolveJsonModule: true,
                isolatedModules: true,
                jsx: 'preserve',
                incremental: true,
                plugins: [{ name: 'next' }],
                paths: { '@/*': ['./*'] },
            },
            include: ['next-env.d.ts', '**/*.ts', '**/*.tsx', '.next/types/**/*.ts'],
            exclude: ['node_modules'],
        }, null, 2) + '\n';
    }

    _buildNextConfig() {
        return `/** @type {import('next').NextConfig} */
const nextConfig = {
    reactStrictMode: true,
    experimental: {
        typedRoutes: false,
    },
};

module.exports = nextConfig;
`;
    }

    _buildPackageJsonReact() {
        return JSON.stringify({
            name: 'app',
            version: '0.1.0',
            private: true,
            type: 'module',
            scripts: {
                dev: 'vite --port 3001',
                build: 'tsc -b && vite build',
                preview: 'vite preview --port 3001',
            },
            dependencies: {
                'react': '^18.3.0',
                'react-dom': '^18.3.0',
                'zustand': '^4.5.0',
                'zod': '^3.23.0',
                'lucide-react': '^0.460.0',
            },
            devDependencies: {
                'typescript': '^5.6.0',
                '@types/node': '^20.17.0',
                '@types/react': '^18.3.0',
                '@types/react-dom': '^18.3.0',
                'vite': '^5.4.0',
                '@vitejs/plugin-react': '^4.3.0',
            },
        }, null, 2) + '\n';
    }

    _buildTsconfigReact() {
        return JSON.stringify({
            compilerOptions: {
                target: 'ES2020',
                useDefineForClassFields: true,
                lib: ['ES2020', 'DOM', 'DOM.Iterable'],
                module: 'ESNext',
                skipLibCheck: true,
                moduleResolution: 'bundler',
                allowImportingTsExtensions: true,
                resolveJsonModule: true,
                isolatedModules: true,
                noEmit: true,
                jsx: 'react-jsx',
                strict: true,
                noUnusedLocals: true,
                noUnusedParameters: true,
                noFallthroughCasesInSwitch: true,
            },
            include: ['src'],
        }, null, 2) + '\n';
    }

    _buildViteConfig() {
        return `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
    plugins: [react()],
    server: {
        port: parseInt(process.env.PORT || '3001', 10),
        strictPort: false,
    },
});
`;
    }

    _buildPackageJsonVue() {
        return JSON.stringify({
            name: 'app',
            version: '0.1.0',
            private: true,
            type: 'module',
            scripts: {
                dev: 'vite',
                build: 'vite build',
                preview: 'vite preview',
            },
            dependencies: {
                'vue': '^3.5.0',
                'vue-router': '^4.4.0',
                'pinia': '^2.2.0',
            },
            devDependencies: {
                'vite': '^5.4.0',
                '@vitejs/plugin-vue': '^5.1.0',
                'typescript': '^5.6.0',
                'vue-tsc': '^2.1.0',
            },
        }, null, 2) + '\n';
    }

    _buildViteVueConfig() {
        return `import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
    plugins: [vue()],
    server: { port: 5173 },
});
`;
    }

    _buildPackageJsonSvelte() {
        return JSON.stringify({
            name: 'app',
            version: '0.1.0',
            private: true,
            type: 'module',
            scripts: {
                dev: 'vite dev',
                build: 'vite build',
                preview: 'vite preview',
            },
            devDependencies: {
                '@sveltejs/kit': '^2.8.0',
                '@sveltejs/adapter-auto': '^3.3.0',
                '@sveltejs/vite-plugin-svelte': '^4.0.0',
                'svelte': '^5.1.0',
                'vite': '^5.4.0',
                'typescript': '^5.6.0',
            },
        }, null, 2) + '\n';
    }

    _buildSvelteConfig() {
        return `import adapter from '@sveltejs/adapter-auto';

/** @type {import('@sveltejs/kit').Config} */
const config = {
    kit: {
        adapter: adapter(),
    },
};

export default config;
`;
    }

    _buildViteSvelteConfig() {
        return `import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
    plugins: [sveltekit()],
});
`;
    }

    _buildEnvExample() {
        return `# Base de datos (SQLite por defecto, cambia a postgres en prod)
DATABASE_URL="file:./dev.db"

# LLM (opcional si usas Ollama local)
# LLM_PROVIDER=ollama
# LLM_BASE_URL=http://localhost:11434
# LLM_MODEL=qwen2.5-coder:32b
`;
    }

    // ═══════════════════════════════════════════════════════════
    // EJECUCIÓN DE PARTES DEL ARCHITECT
    // ═══════════════════════════════════════════════════════════

    async _continueArchitectParts(run, blueprint, startIndex) {
        const orderedParts = [...blueprint.parts].sort((a, b) => a.order - b.order);

        for (let i = startIndex; i < orderedParts.length; i++) {
            const part = orderedParts[i];
            run.currentPartId = part.id;
            run.phase = 'executing';
            systemCore.setPhase('executing', run.id);

            _log('info',
                `run ${run.id}: part ${i + 1}/${orderedParts.length} "${part.name}" iniciando`
            );

            systemCore.dispatchEvent('coding_part_started', {
                runId: run.id,
                partId: part.id,
                partName: part.name,
                index: i + 1,
                total: orderedParts.length,
            });

            const editsBeforePart = run.editsApplied.length;

            // FIX-ALTO-4: si la parte tiene >filesPerTask archivos, delegar a TaskOrchestrator
            const _filesPerTask = Number(tuning('coding.filesPerTask', 5)) || 5;
            const _partFileCount = (part.files || []).length;
            if (tuning('coding.useTaskOrchestrator', true) && _partFileCount > _filesPerTask) {
                _log('info', `run ${run.id}: part "${part.name}" tiene ${_partFileCount} archivos -> TaskOrchestrator`);
                try {
                    const orchResult = await taskOrchestrator.executePart(run, part, blueprint, {
                        executor: (steps, opts) => this._executeSteps(run, steps, 0, opts),
                    });
                    if (orchResult.paused) {
                        run.phase = orchResult.pausedKind === 'awaiting_user' ? 'awaiting_user' : 'awaiting_confirmation';
                        this._pausedRuns.set(run.id, {
                            run, steps: orchResult.tasks?.[orchResult.taskIndex]?.plan?.steps || [],
                            stepIndex: orchResult.stepIndex, pendingActionId: orchResult.pendingActionId || null,
                            kind: orchResult.pausedKind === 'awaiting_user' ? 'user_input' : 'confirmation',
                            expiresAt: Date.now() + tuning('coding.pausedRunTtlMs', 3600000),
                            autoConfirmAt: orchResult.pausedKind === 'confirmation'
                                ? Date.now() + tuning('coding.confirmationAutoConfirmMs', 120000)
                                : null,
                            architectState: { blueprint, partIndex: i, partId: part.id, planSteps: [], stepIndex: orchResult.stepIndex, orderedParts, localReplans: orchResult.localReplans || 0, editsBeforePart },
                        });
                        this._busy = false; this._busyOwner = null;
                        systemCore.systemState.busy = false;
                        systemCore.setPhase(run.phase, run.id);
                        return { ...run, resolution: { status: run.phase } };
                    }
                    if (orchResult.ok || orchResult.partial) {
                        if (orchResult.tasksCompleted > 0) {
                            run.partsCompleted++;
                            systemCore.dispatchEvent('coding_part_completed', { runId: run.id, partId: part.id, index: i + 1, total: orderedParts.length, viaOrchestrator: true });
                        }
                        if (!orchResult.ok && orchResult.tasksFailed?.length > 0) {
                            this._recordPartFailure(run, part, 'orchestrator_partial', JSON.stringify(orchResult.tasksFailed));
                        }
                        continue;
                    }
                } catch (orchErr) {
                    _log('warn', `run ${run.id}: TaskOrchestrator throw en "${part.name}": ${orchErr.message}`);
                }
            }

            let plan = null;
            try {
                const planInput = {
                    part, blueprint, task: run.task,
                    exploration: run.exploration,
                    mediaAssets: run.mediaAssets || [],
                };
                if (run.mode === 'edit' && run.projectContext) {
                    planInput.projectContext = run.projectContext;
                    planInput.mode = 'edit';
                }
                plan = await editPlanner.planForPart(planInput);
                run.plannedImpact = [
                    ...(run.plannedImpact || []),
                    ...(plan?.impact || []),
                ];
                this.metrics.llmCalls++;
            } catch (planErr) {
                this._recordPartFailure(run, part, 'plan_throw', planErr.message);
                this.metrics.partPlansFailed++;
                _log('warn',
                    `run ${run.id}: planForPart throw en "${part.name}": ${planErr.message}`
                );
                systemCore.dispatchEvent('coding_part_failed', {
                    runId: run.id, partId: part.id,
                    reason: `plan_throw: ${planErr.message}`,
                    fatal: false,
                });
                continue;
            }

            if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) {
                this._recordPartFailure(run, part, 'plan_empty', plan?.reasoning || 'empty_plan');
                this.metrics.partPlansFailed++;
                systemCore.dispatchEvent('coding_part_failed', {
                    runId: run.id, partId: part.id,
                    reason: plan?.reasoning || 'plan_generation_failed',
                    fatal: false,
                });
                _log('warn',
                    `run ${run.id}: planForPart vacío para "${part.name}": ${plan?.reasoning || 'sin razón'}`
                );
                continue;
            }

            this.metrics.partPlansExecuted++;

            let result;
            try {
                result = await this._executeSteps(run, plan.steps, 0, {
                    isPart: true,
                    partId: part.id,
                    initialLocalReplans: 0,
                });
            } catch (execErr) {
                this._recordPartFailure(run, part, 'exec_throw', execErr.message);
                this.metrics.partPlansFailed++;
                _log('warn',
                    `run ${run.id}: _executeSteps throw en "${part.name}": ${execErr.message}`
                );
                const fatal = _classifyFatalError(execErr.message);
                systemCore.dispatchEvent('coding_part_failed', {
                    runId: run.id, partId: part.id,
                    reason: `exec_throw: ${execErr.message}`,
                    fatal: !!fatal,
                });
                if (fatal) {
                    this._abortEarly(run, part, `exec_throw: ${execErr.message}`, fatal);
                    break;
                }
                continue;
            }

            if (result.paused) {
                run.phase = result.pausedKind === 'awaiting_user'
                    ? 'awaiting_user'
                    : 'awaiting_confirmation';
                const _pendingForPause = codingToolRegistry.pendingActions.get(result.pendingActionId) || null;
                this._pausedRuns.set(run.id, {
                    run,
                    steps: plan.steps,
                    stepIndex: result.stepIndex,
                    pendingActionId: result.pendingActionId || null,
                    kind: result.pausedKind === 'awaiting_user' ? 'user_input' : 'confirmation',
                    toolName: result.toolName || _pendingForPause?.tool || null,
                    params: _pendingForPause?.params || null,
                    expiresAt: Date.now() + tuning('coding.pausedRunTtlMs', 3600000),
                    autoConfirmAt: result.pausedKind === 'confirmation'
                        ? Date.now() + tuning('coding.confirmationAutoConfirmMs', 120000)
                        : null,
                    architectState: {
                        blueprint,
                        partIndex: i,
                        partId: part.id,
                        planSteps: plan.steps,
                        stepIndex: result.stepIndex,
                        orderedParts,
                        localReplans: result.localReplans || 0,
                        editsBeforePart,
                    },
                });
                this._busy = false;
                this._busyOwner = null;
                systemCore.systemState.busy = false;
                systemCore.setPhase(run.phase, run.id);

                _log('info',
                    `run ${run.id}: paused (${result.pausedKind}) en part "${part.name}"`
                );

                if (result.pausedKind === 'awaiting_user') {
                    systemCore.dispatchEvent('run_awaiting_user', {
                        runId: run.id,
                        question: result.question,
                        options: result.options,
                        kind: 'user_input',
                    });
                } else {
                    systemCore.dispatchEvent('tool_pending_created', {
                        actionId: result.pendingActionId,
                        tool: result.toolName,
                        preview: result.preview,
                        runId: run.id,
                        expiresInMs: tuning('coding.confirmationTimeoutMs', 300000),
                    });
                    systemCore.dispatchEvent('run_awaiting_confirmation', {
                        runId: run.id,
                        actionId: result.pendingActionId,
                        tool: result.toolName,
                        preview: result.preview,
                        kind: 'confirmation',
                    });
                }
                return { ...run, resolution: { status: run.phase } };
            }

            if (!result.ok && !result.paused) {
                const editsInThisPart = run.editsApplied.length - editsBeforePart;
                const fatalInfo = _classifyFatalError(result.error);

                if (fatalInfo) {
                    this._recordPartFailure(run, part, 'exec_fatal', result.error);
                    this.metrics.partPlansFailed++;
                    systemCore.dispatchEvent('coding_part_failed', {
                        runId: run.id, partId: part.id, reason: result.error,
                        fatal: true,
                    });
                    this._abortEarly(run, part, result.error, fatalInfo);
                    break;
                }

                if (editsInThisPart > 0) {
                    _log('warn',
                        `run ${run.id}: part "${part.name}" sin task_done explícito ` +
                        `pero ${editsInThisPart} archivo(s) escritos → soft-complete`
                    );

                    run.partsCompleted++;
                    run.partsAutoCompleted.push({
                        partId: part.id,
                        partName: part.name,
                        filesWritten: editsInThisPart,
                        reason: result.error,
                        at: Date.now(),
                    });
                    this.metrics.partsAutoCompleted++;

                    systemCore.dispatchEvent('coding_part_completed', {
                        runId: run.id,
                        partId: part.id,
                        index: i + 1,
                        total: orderedParts.length,
                        partial: true,
                        filesWritten: editsInThisPart,
                        autoCompleted: true,
                    });
                    continue;
                }

                this._recordPartFailure(run, part, 'exec_fail', result.error);
                this.metrics.partPlansFailed++;
                systemCore.dispatchEvent('coding_part_failed', {
                    runId: run.id, partId: part.id, reason: result.error,
                    fatal: false,
                });
                continue;
            }

            if (result.ok) {
                run.partsCompleted++;
                _log('info',
                    `run ${run.id}: part "${part.name}" completada`
                );
                systemCore.dispatchEvent('coding_part_completed', {
                    runId: run.id,
                    partId: part.id,
                    index: i + 1,
                    total: orderedParts.length,
                });
            }
        }

        return await this._finalizeArchitectRun(run, blueprint);
    }

    _abortEarly(run, part, error, fatalInfo) {
        run.abortedEarly = true;
        run.abortReason = error;
        run.abortFatalCode = fatalInfo?.code || null;
        run.abortFatalCategory = fatalInfo?.category || null;
        run.phase = 'aborted';
        this.metrics.runsAbortedEarly++;

        _log('error',
            `run ${run.id}: ABORT EARLY · parte "${part?.name || '?'}" · ${error}`
        );
        try {
            blackboard.write('result', 'abortedEarly', {
                reason: error, partId: part?.id || null, at: Date.now(),
            }, 'CodingLoop');
        } catch (_) {}
    }

    _recordPartFailure(run, part, reason, detail) {
        run.partsFailed.push({
            id: part.id,
            name: part.name,
            reason,
            detail: String(detail || '').substring(0, 500),
        });
        run.errors.push({
            partId: part.id,
            partName: part.name,
            reason,
            error: String(detail || '').substring(0, 500),
        });
    }

    // ═══════════════════════════════════════════════════════════
    // FINAL VERIFICATION (compartido)
    // ═══════════════════════════════════════════════════════════

    // FIX-VERIFY-3: auto-fix loop para verifyAll (tests + linter)
    // Mismo patrón que _runRuntimeVerificationWithAutoFix pero para la verificación estática.
    async _runVerifyAllWithAutoFix(run) {
        const previousAutoFixPhase = run._autoFixPhase === true;
        run._autoFixPhase = true;
        try {
            return await this._runVerifyAllWithAutoFixCore(run);
        } finally {
            run._autoFixPhase = previousAutoFixPhase;
        }
    }

    async _runVerifyAllWithAutoFixCore(run) {
        const verificationContext = {
            filesChanged: [...new Set((run.editsApplied || []).map(edit => edit.path).filter(Boolean))],
            task: run.task || '',
        };
        let verification = await editVerifier.verifyAll(verificationContext).catch(error => ({
            ok: false,
            error: error.message,
            summary: `verifyAll threw: ${error.message}`,
            linter: null,
            tests: null,
        }));
        if (verification.ok || !tuning('verifier.investigation.enabled', true)) {
            return verification;
        }

        const testsFail = verification.tests?.passed === false;
        const linterFail = !!verification.linter && !verification.linter.ok && !verification.linter.skipped;
        const scope = testsFail && linterFail ? 'both' : testsFail ? 'tests' : 'linter';
        const initialOutput = this._formatVerificationErrors(verification);
        const projectRoot = run.projectRoot || this._currentProjectRoot();
        const previousPhase = run.phase;
        run.phase = 'investigating';
        systemCore.setPhase('investigating', run.id);
        if (!blackboard.write('verification', 'investigating', { scope, at: Date.now() }, 'CodingLoop')) {
            _log('warn', `run ${run.id}: no se pudo registrar la fase de investigación en blackboard`);
        }

        let result;
        try {
            const { verificationRepairAgent } = await import('./VerificationRepairAgent.js');
            result = await verificationRepairAgent.investigate({
                run,
                projectRoot,
                scope,
                initialOutput,
                recheck: async () => {
                    const checked = await editVerifier.verifyAll(verificationContext).catch(error => ({
                        ok: false,
                        output: `verifyAll threw: ${error.message}`,
                    }));
                    return {
                        ok: checked.ok,
                        output: checked.output || this._formatVerificationErrors(checked),
                    };
                },
                executor: (steps, options) => this._executeSteps(run, steps, 0, {
                    isPart: false,
                    ...options,
                }),
                onEvent: (type, data) => systemCore.dispatchEvent(type, data),
            });
            this.metrics.llmCalls += result.attempts || 0;
        } catch (error) {
            _log('error', `run ${run.id}: verification investigation failed: ${error.message}`);
            result = {
                ok: false,
                reason: 'investigation_throw',
                attempts: 0,
                wasFixed: false,
                explanation: { reason: error.message },
            };
        } finally {
            run.phase = result?.reason === 'paused' && run.phase !== 'investigating'
                ? run.phase
                : previousPhase || 'verifying';
            systemCore.setPhase(run.phase, run.id);
        }

        if (result?.wasFixed) {
            verification = await editVerifier.verifyAll(verificationContext).catch(error => ({
                ok: false,
                error: error.message,
                summary: `verifyAll threw after repair: ${error.message}`,
                linter: null,
                tests: null,
            }));
            verification.wasFixed = verification.ok === true;
            verification.investigation = {
                scope,
                attempts: result.attempts,
                fixed: verification.wasFixed,
            };
            if (result.history?.length) {
                verification.repairCycle = {
                    enabled: tuning('verifier.investigation.perspectiveLadder', true),
                    perspectiveLevel: Math.max(
                        0,
                        ...result.history.map(item => Number(item.perspectiveLevel) || 0)
                    ),
                    history: result.history,
                };
            }
            if (!verification.ok) verification.noConvergence = true;
            return verification;
        }

        verification.explanation = result?.explanation || null;
        verification.repairCycle = {
            enabled: tuning('verifier.investigation.perspectiveLadder', true),
            perspectiveLevel: Math.max(
                0,
                ...(result?.history || []).map(item => Number(item.perspectiveLevel) || 0)
            ),
            history: result?.history || [],
            startedAt: run.startedAt || Date.now(),
            lastError: result?.reason || 'investigation_failed',
            explanation: result?.explanation || null,
        };
        verification.investigation = {
            scope,
            attempts: result?.attempts || 0,
            fixed: false,
            paused: result?.reason === 'paused',
            explanation: result?.explanation || null,
        };
        verification.noConvergence = !['paused', 'no_plan'].includes(result?.reason);
        if (!verification.noConvergence && result?.reason) {
            verification.investigationReason = result.reason;
        }
        return verification;
    }


    // FIX-VERIFY-3b: helper para armar el texto de error que recibe el planner
    _formatVerificationErrors(verification) {
        const parts = [];
        if (verification.linter && !verification.linter.ok && !verification.linter.skipped) {
            parts.push(`[LINTER ${verification.linter.kind || '?'}] exit=${verification.linter.exitCode}`);
            if (verification.linter.output) {
                parts.push('STDOUT:\n' + String(verification.linter.output).substring(0, 3000));
            }
            if (verification.linter.stderr) {
                parts.push('STDERR:\n' + String(verification.linter.stderr).substring(0, 2000));
            }
        }
        if (verification.tests && !verification.tests.passed && !verification.tests.skipped) {
            parts.push(`[TESTS ${verification.tests.kind || '?'}] exit=${verification.tests.exitCode}`);
            if (verification.tests.timedOut) parts.push('TIMED OUT');
            if (verification.tests.stdout) {
                parts.push('STDOUT:\n' + String(verification.tests.stdout).substring(0, 3000));
            }
            if (verification.tests.stderr) {
                parts.push('STDERR:\n' + String(verification.tests.stderr).substring(0, 2000));
            }
        }
        return parts.join('\n\n---\n\n') || '(sin detalles disponibles)';
    }

    _buildFailureExplanation(run, finalVerif, runtimeVerif) {
        const runtimeErrors = runtimeVerif?.errors || [];
        const parsedLinterErrors = (finalVerif?.linter?.errors || [])
            .filter(error => error.severity !== 'warning')
            .slice(0, 10)
            .map(error => ({
                type: 'linter',
                file: error.file,
                line: error.line,
                code: error.code || 'LINTER_FAILURE',
                message: error.message,
            }));
        const errors = runtimeErrors.length
            ? runtimeErrors
            : (finalVerif?.errors?.length
                ? finalVerif.errors
                : [
                    ...parsedLinterErrors,
                    ...(finalVerif?.linter && !finalVerif.linter.ok
                        && parsedLinterErrors.length === 0
                        ? [{
                            type: 'linter',
                            code: finalVerif.linter.exitCode
                                ? `LINTER_${finalVerif.linter.exitCode}`
                                : 'LINTER_FAILURE',
                            message: String(
                                finalVerif.linter.output || finalVerif.linter.stderr || 'linter falló'
                            ).substring(0, 1000),
                        }]
                        : []),
                    ...(finalVerif?.tests && finalVerif.tests.passed === false
                        ? [{
                            type: 'test',
                            code: finalVerif.tests.exitCode
                                ? `TEST_${finalVerif.tests.exitCode}`
                                : 'TEST_FAILURE',
                            message: String(
                                finalVerif.tests.stderr || finalVerif.tests.stdout || 'tests fallaron'
                            ).substring(0, 1000),
                        }]
                        : []),
                ]);
        const repairCycle = run.repairCycle || runtimeVerif?.repairCycle || finalVerif?.repairCycle;
        return buildFailureExplanation({
            lastError: repairCycle?.lastError
                || runtimeVerif?.error
                || finalVerif?.summary
                || run.abortReason
                || null,
            errors,
            history: repairCycle?.history || [],
            filesTouched: (run.editsApplied || []).map(edit => edit.path),
            attempts: repairCycle?.attempts?.length || repairCycle?.history?.length || 0,
            projectRoot: run.projectRoot,
        });
    }

    _runtimeHasHardFailure(runtimeVerif) {
        return (runtimeVerif?.errors || []).some(error =>
            /^(browser_|game_|cli_)/.test(error.type || '')
        );
    }

    async _verifyReferencedAssets(run) {
        if (!run) return { ok: true, errors: [], warnings: [], checked: 0 };
        const root = run.projectRoot || this._currentProjectRoot() || null;
        if (!root) {
            return { ok: true, errors: [], warnings: [], checked: 0, skipped: 'no_project_root' };
        }
        const framework = run.blueprint?.thinking?.framework
            || run.projectContext?.manifest?.framework || '';
        const projectType = run.blueprint?.thinking?.projectType
            || run.projectContext?.manifest?.projectType || '';
        const result = await verifyReferencedAssets(run, { framework, projectType, root });

        if (result.cacheKey && run._assetMetricsKey !== result.cacheKey) {
            const errors = Array.isArray(result.errors) ? result.errors : [];
            this.metrics.assetRefsChecked += result.checked || 0;
            this.metrics.assetRefsMissing += errors
                .filter(error => error.code === 'ASSET_MISSING').length;
            this.metrics.mediaUnreferenced += (result.unused || []).length;
            run._assetMetricsKey = result.cacheKey;
        }
        if ((result.unused || []).length > 0) {
            run.mediaStats = { ...(run.mediaStats || {}), unused: result.unused };
        }
        try {
            systemCore.dispatchEvent('coding_assets_verified', {
                runId: run.id,
                checked: result.checked || 0,
                missing: (result.errors || []).filter(error => error.code === 'ASSET_MISSING').length,
                unreferenced: (result.unused || []).length,
                truncated: result.truncated === true,
            });
        } catch (_) {}
        return result;
    }

    async _repairMediaReferences(run) {
        return this._mediaRepair.run(run);
    }

    async _prepareVerificationPhase(run) {
        return this._runFinalizer.prepareVerificationPhase(run);
    }

    async _maybeRunAutoFix(run) {
        return this._runFinalizer.maybeRunAutoFix(run);
    }

    async _runFinalVerification(run) {
        return this._runFinalizer.runFinalVerification(run);
    }

    _buildResolution(run, options) {
        return this._runFinalizer.buildResolution(run, options);
    }

    async _finalizeArchitectRun(run, blueprint) {
        return this._runFinalizer.finalizeArchitectRun(run, blueprint, {
            verification: () => this._runFinalVerification(run),
        });
    }

    async _executeSteps(run, steps, startIndex, options = {}) {
        if (options.isPart === true && tuning('coding.scopeLock.enabled', false) === true) {
            run.declaredFiles = [...new Set([
                ...(run.declaredFiles || []),
                ...collectDeclaredPaths(steps),
            ])];
            run._scopeLock = true;
        }
        return this._stepExecutor.execute(run, steps, startIndex, options);
    }

    // ═══════════════════════════════════════════════════════════
    // FINALIZE STANDARD (nuevo en V2.9.3)
    // ═══════════════════════════════════════════════════════════

    /**
     * V2.9.3: cierre unificado del flujo estándar. Se llama cuando
     * `_executeSteps` retorna con `run_done` (task_done) o
     * `completed` (steps agotados). En AMBOS casos se corre
     * `_runFinalVerification()` (linter + tests + runtime) y se
     * degrada el status si es necesario.
     *
     * Antes (V2.9.2), el path `run_done` llamaba directamente a
     * `_finalize()` → se saltaba la verificación runtime (bug).
     */
    async _collectErrors(options) {
        return this._runFinalizer.collectErrors(options);
    }

    async _finalizeStandardRun(run) {
        return this._runFinalizer.finalizeStandardRun(run, {
            verification: () => this._runFinalVerification(run),
        });
    }

    async _executePlan(run, steps, startIndex, maxSteps = null) {
        if (!Array.isArray(run.declaredFiles)) {
            run.declaredFiles = [...collectDeclaredPaths(steps)];
            run._scopeLock = tuning('coding.scopeLock.enabled', false) === true;
        }
        const tExec0 = Date.now();
        try {
            const r = await this._executeSteps(run, steps, startIndex, { isPart: false, maxSteps });

            if (r.paused) {
                if (r.pausedKind === 'awaiting_user') {
                    run.phase = 'awaiting_user';
                    this._pausedRuns.set(run.id, {
                        run, steps, maxSteps, stepIndex: r.stepIndex + 1,
                        kind: 'user_input',
                        expiresAt: Date.now() + tuning('coding.pausedRunTtlMs', 3600000),
                    });
                    this._busy = false;
                    this._busyOwner = null;
                    systemCore.systemState.busy = false;
                    systemCore.setPhase('awaiting_user', run.id);
                    systemCore.dispatchEvent('run_awaiting_user', {
                        runId: run.id, question: r.question, options: r.options,
                        kind: 'user_input',
                    });
                    return { ...run, resolution: { status: 'awaiting_user', message: 'Esperando respuesta del usuario' } };
                }
                run.phase = 'awaiting_confirmation';
                const _pendingForPause = codingToolRegistry.pendingActions.get(r.pendingActionId) || null;
                this._pausedRuns.set(run.id, {
                    run, steps, maxSteps, stepIndex: r.stepIndex,
                    pendingActionId: r.pendingActionId,
                    kind: 'confirmation',
                    toolName: r.toolName || _pendingForPause?.tool || null,
                    params: _pendingForPause?.params || null,
                    expiresAt: Date.now() + tuning('coding.pausedRunTtlMs', 3600000),
                    autoConfirmAt: Date.now() + tuning('coding.confirmationAutoConfirmMs', 120000),
                });
                this._busy = false;
                this._busyOwner = null;
                systemCore.systemState.busy = false;
                systemCore.setPhase('awaiting_confirmation', run.id);
                systemCore.dispatchEvent('tool_pending_created', {
                    actionId: r.pendingActionId, tool: r.toolName, preview: r.preview,
                    runId: run.id,
                    expiresInMs: tuning('coding.confirmationTimeoutMs', 300000),
                });
                systemCore.dispatchEvent('run_awaiting_confirmation', {
                    runId: run.id, actionId: r.pendingActionId,
                    tool: r.toolName, preview: r.preview,
                    kind: 'confirmation',
                });
                return { ...run, resolution: { status: 'awaiting_confirmation', actionId: r.pendingActionId } };
            }

            if (!r.ok && r.fatal) {
                this._abortEarly(run, null, r.error, _classifyFatalError(r.error));
                run.resolution = {
                    status: 'failed', message: `Run abortado: ${r.error}`,
                    abortedEarly: true, abortReason: r.error,
                    filesChanged: [...new Set(run.editsApplied.map(e => e.path).filter(Boolean))],
                    mode: run.mode, errors: (run.errors || []).slice(0, 5),
                };
                run.phase = 'done';
                this.metrics.runsFailed++;
                return this._finalize(run);
            }

            // FIX-CONVERGENCE: los fallos no-fatales pasan por los motores de reparación.
            return this._finalizeStandardRun(run);
        } finally {
            run.timings.execute = (run.timings.execute || 0) + (Date.now() - tExec0);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // RUNTIME VERIFICATION + AUTO-FIX
    // ═══════════════════════════════════════════════════════════

    async _runRuntimeVerificationWithAutoFix(run) {
        if (!tuning('verifier.runtime.enabled', true)) {
            return { ok: true, skipped: 'disabled' };
        }
        if (run.abortedEarly) return { ok: true, skipped: 'aborted_early' };
        if (!run.projectRoot) return { ok: true, skipped: 'no_project_root' };

        const previousAutoFixPhase = run._autoFixPhase === true;
        run._autoFixPhase = true;
        try {
            return await this._runRuntimeVerificationWithAutoFixCore(run);
        } finally {
            run._autoFixPhase = previousAutoFixPhase;
        }
    }

    async _runRuntimeVerificationWithAutoFixCore(run) {
        const projectType = run.blueprint?.thinking?.projectType
            || run.projectContext?.manifest?.detectedDomain
            || 'web_app';
        const needsRuntime = isRuntimeProjectType(projectType);
        if (!needsRuntime) return { ok: true, skipped: 'not_runtime_project' };

        const stack = run.blueprint?.thinking?.stack
            || run.projectContext?.stack
            || {};

        let verification;
        try {
            verification = await editVerifier.verifyRuntime({
                projectRoot: run.projectRoot,
                projectType,
                stack,
                runId: run.id,
                skipVisual: String(projectType || '').toLowerCase() === 'api',
            });
        } catch (err) {
            _log('warn',
                `run ${run.id}: runtime verify throw: ${err.message}`
            );
            return {
                ok: false,
                skipped: false,
                wasFixed: false,
                errors: [{ type: 'verify_throw', message: err.message }],
                warnings: [],
                checks: { visual: { screenshots: [] } },
                durationMs: 0,
            };
        }

        if (verification.ok) {
            _log('info',
                `run ${run.id}: runtime OK · ${verification.durationMs}ms` +
                (verification.checks?.visual?.screenshots?.length > 0
                    ? ` · ${verification.checks.visual.screenshots.filter(s => !s.error).length} screenshots`
                    : '')
            );
            return verification;
        }

        const maxAttempts = tuning('verifier.runtime.maxAutoFixAttempts', 7);
        _log('warn',
            `run ${run.id}: runtime falló (${(verification.errors || []).length} errores) ` +
            `· auto-fix hasta ${maxAttempts} intentos`
        );

        let lastVerification = verification;
        let lastError = null;
        let anyAttemptRun = false;
        let rootCauseClass = null;
        let _prevCount = (verification.errors || []).length;
        let _regressions = 0;

        const _ladderOn = tuning('verifier.runtime.perspectiveLadder', true);
        const _maxLevel = tuning('verifier.runtime.maxPerspectiveLevel', 5);
        const _maxPreReads = tuning('verifier.runtime.maxPreReadSteps', 5);
        const _sigOf = v => signatureOfErrors((v && v.errors) || []);
        let _prevSig = _sigOf(lastVerification);
        let _stuckAttempts = 0;
        const runtimeAttempts = [];
        const isEnvironmentOnly = errors => errors.length > 0 && errors.every(error =>
            /^(?:http_|playwright)/i.test(String(error.type || '')) && !error.file
        );
        const repairState = run.repairCycle = {
            enabled: _ladderOn,
            perspectiveLevel: 0,
            history: [],
            startedAt: Date.now(),
        };
        let perspective = null;
        let _forceLevel = null;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            this.metrics.runtimeAutoFixesAttempted++;
            anyAttemptRun = true;
            const verificationBeforeAttempt = lastVerification;

            const errText = (lastVerification.errors || [])
                .map(e => {
                    const bits = [`[${e.type}] ${e.message}`];
                    if (e.stderr) bits.push(`STDERR: ${String(e.stderr).substring(0, 4000)}`);  // Fix C: 1500 -> 4000
                    if (e.stdout) bits.push(`STDOUT: ${String(e.stdout).substring(0, 800)}`);
                    if (e.bodySnippet) bits.push(`BODY: ${String(e.bodySnippet).substring(0, 500)}`);
                    if (e.extractedText) bits.push(`TEXTO RENDERIZADO: ${String(e.extractedText).substring(0, 500)}`);
                    if (e.url) bits.push(`URL: ${e.url}`);
                    return bits.join('\n');
                })
                .join('\n\n---\n\n');

            if (_ladderOn) {
                perspective = nextPerspective({
                    level: _forceLevel !== null ? _forceLevel : repairState.perspectiveLevel,
                    history: runtimeAttempts,
                    maxLevel: _maxLevel,
                });
                _forceLevel = null;
                repairState.perspectiveLevel = perspective.level;
                run._repairPerspective = perspective.level;

                if (perspective.resetStreak) {
                    try { run._sameErrorStreak?.clear?.(); } catch (_) {}
                }

                const preSteps = choosePreReadSteps({
                    errors: lastVerification.errors || [],
                    perspective,
                    maxReads: _maxPreReads,
                });
                if (preSteps.length > 0) {
                    _log('info',
                        `run ${run.id}: perspectiva L${perspective.level} (${perspective.id}) · ` +
                        `${preSteps.length} read(s) previos`);
                    try {
                        await this._executeSteps(run, preSteps, 0, { isPart: false });
                    } catch (_) {}
                }
            }

            let replan = null;
            try {
                replan = await editPlanner.replan({
                    task: run.task,
                    failedStep: { kind: 'verify', what: 'runtime' },
                    error:
                        `Errores detectados al arrancar/probar el proyecto:\n\n${errText}\n\n` +
                        `Arregla los archivos necesarios para que el proyecto arranque y renderice ` +
                        `correctamente. Prioriza: imports rotos, configuración faltante, errores de ` +
                        `sintaxis, y componentes que no renderizan.`,
                    exploration: run.exploration,
                    mediaAssets: run.mediaAssets || [],
                    userAnswers: run.userAnswers || [],
                    remainingSteps: [],
                    previousAttempts: runtimeAttempts,
                    perspective: perspective
                        ? { ...perspective, errors: lastVerification.errors || [] }
                        : null,
                });
                this.metrics.llmCalls++;
            } catch (err) {
                lastError = `replan_throw: ${err.message}`;
                _log('warn', `run ${run.id}: runtime-fix replan throw: ${err.message}`);
                break;
            }

            if (!replan || !Array.isArray(replan.steps) || replan.steps.length === 0) {
                lastError = 'replan_empty';
                if (isEnvironmentOnly(lastVerification.errors || [])) {
                    rootCauseClass = 'environment';
                    lastVerification.rootCauseClass = rootCauseClass;
                }
                _log('warn', `run ${run.id}: runtime-fix: planner no propuso steps`);
                break;
            }

            let fixSteps = replan.steps.filter(s => s.kind !== 'task_done');
            if (!fixSteps.length) fixSteps = replan.steps.filter(s => s.kind === 'read');

            if (_ladderOn && perspective?.readOnly) {
                const readOnly = fixSteps.filter(s => s.kind === 'read' || s.kind === 'note');
                if (readOnly.length === 0) {
                    lastError = 'diagnostic_without_reads';
                    _log('warn',
                        `run ${run.id}: L3 pidió diagnóstico y el planner no propuso reads`);
                    _forceLevel = perspective.level + 1;
                    continue;
                }
                fixSteps = readOnly;
            }

            if (fixSteps.length === 0) {
                lastError = 'no_fix_steps';
                if (isEnvironmentOnly(lastVerification.errors || [])) {
                    rootCauseClass = 'environment';
                    lastVerification.rootCauseClass = rootCauseClass;
                }
                break;
            }

            systemCore.dispatchEvent('coding_runtime_autofix_started', {
                runId: run.id,
                attempt: attempt + 1,
                maxAttempts,
                errorsCount: (lastVerification.errors || []).length,
                stepsCount: fixSteps.length,
            });

            _log('info',
                `run ${run.id}: runtime-fix intento ${attempt + 1}/${maxAttempts} ` +
                `· ${fixSteps.length} step(s)`
            );

            let execResult;
            try {
                execResult = await this._executeSteps(run, fixSteps, 0, { isPart: false });
            } catch (err) {
                lastError = `exec_throw: ${err.message}`;
                _log('warn', `run ${run.id}: runtime-fix exec throw: ${err.message}`);
                continue;
            }
            if (execResult.paused) {
                lastError = 'exec_paused';
                _log('warn', `run ${run.id}: runtime-fix: steps pausaron, cortando auto-fix`);
                break;
            }
            if (!execResult.ok) {
                lastError = execResult.error;
                _log('warn', `run ${run.id}: runtime-fix exec falló: ${execResult.error}`);
            }

            try {
                lastVerification = await editVerifier.verifyRuntime({
                    projectRoot: run.projectRoot,
                    projectType,
                    stack,
                    runId: run.id,
                });
            } catch (err) {
                lastError = `reverify_throw: ${err.message}`;
                _log('warn', `run ${run.id}: re-verify throw: ${err.message}`);
                break;
            }

            const stepsExecuted = fixSteps
                .map(step => ({
                    kind: step.kind,
                    path: step.path,
                    old: step.old,
                    new: step.new,
                    command: step.command,
                }));
            const errorsBefore = verificationBeforeAttempt.errors || [];
            const errorsAfter = lastVerification.errors || [];
            let delta;
            if (errorsAfter.length === 0) {
                delta = 'fixed';
            } else if (errorsAfter.length > errorsBefore.length) {
                delta = 'worsened';
            } else if (errorsAfter.length < errorsBefore.length) {
                delta = 'improved';
            } else {
                const beforeSignatures = new Set(
                    errorsBefore.map(error => `${error.file}:${error.line}:${error.code}`)
                );
                const afterSignatures = new Set(
                    errorsAfter.map(error => `${error.file}:${error.line}:${error.code}`)
                );
                delta = [...beforeSignatures].every(signature => afterSignatures.has(signature))
                    ? 'same'
                    : 'changed';
            }
            const attemptRecord = {
                attempt: attempt + 1,
                perspectiveLevel: perspective ? perspective.level : 0,
                perspectiveId: perspective ? perspective.id : 'direct',
                stepsProposed: stepsExecuted.length,
                stepsSummary: stepsExecuted
                    .map(step => `${step.kind} ${step.path || step.command || ''}`)
                    .join('; '),
                errorBefore: errorsBefore.slice(0, 3)
                    .map(error => `${error.file || '?'}:${error.line || '?'} ${error.code || ''}`),
                errorAfter: errorsAfter.slice(0, 3)
                    .map(error => `${error.file || '?'}:${error.line || '?'} ${error.code || ''}`),
                delta,
            };
            runtimeAttempts.push(attemptRecord);
            repairState.history.push({
                at: Date.now(),
                attempt: attempt + 1,
                perspectiveLevel: perspective?.level ?? 0,
                delta,
                signature: _sigOf(lastVerification),
                filesTouched: stepsExecuted.map(step => step.path).filter(Boolean),
            });

            const environmentOnly = isEnvironmentOnly(errorsAfter);
            if (environmentOnly) {
                rootCauseClass = 'environment';
                lastError = 'environment';
                lastVerification.rootCauseClass = rootCauseClass;
                _log('warn',
                    `run ${run.id}: errores HTTP/Playwright sin archivo atribuible; ` +
                    `rootCauseClass=environment, se detiene el auto-fix`
                );
                break;
            }

            if (!lastVerification.ok) {
                const _newCount = (lastVerification.errors || []).length;
                if (_newCount > _prevCount) {
                    _log('warn',
                        `run ${run.id}: REGRESIÓN (${_prevCount} → ${_newCount})`
                    );
                    _regressions++;
                    if (_ladderOn) {
                        _forceLevel = Math.max(2, (perspective?.level ?? 0) + 1);
                        _log('warn',
                            `run ${run.id}: regresión → forzando perspectiva L${_forceLevel}`);
                        if (_regressions >= 3) {
                            lastError = `regression (${_prevCount} → ${_newCount})`;
                            break;
                        }
                    } else if (_regressions >= 2 || attempt >= maxAttempts - 1) {
                        lastError = `regression (${_prevCount} → ${_newCount})`;
                        break;
                    }
                } else {
                    _regressions = 0;
                }
                _prevCount = _newCount;

                const _curSig = _sigOf(lastVerification);
                if (_curSig === _prevSig) {
                    _stuckAttempts++;
                    if (_ladderOn) {
                        _log('warn',
                            `run ${run.id}: misma firma (${_stuckAttempts}×) → escalando perspectiva ` +
                            `(L${perspective?.level ?? 0})`
                        );
                        if ((perspective?.level ?? 0) >= _maxLevel) {
                            lastError = `max_perspective (L${_maxLevel} sin cambio)`;
                            _log('warn',
                                `run ${run.id}: perspectiva máxima agotada → cortando con explicación`);
                            break;
                        }
                    } else if (_stuckAttempts >= 2) {
                        lastError = `no_convergence (${_stuckAttempts} intentos sin cambio)`;
                        _log('warn', `run ${run.id}: runtime-fix SIN CONVERGENCIA → cortando`);
                        break;
                    }
                } else {
                    _stuckAttempts = 0;
                }
                _prevSig = _curSig;
            }

            if (lastVerification.ok) {
                lastVerification.wasFixed = true;
                this.metrics.runtimeAutoFixesSucceeded++;
                _log('info',
                    `run ${run.id}: runtime auto-fix exitoso tras ${attempt + 1} intento(s)`
                );
                systemCore.dispatchEvent('coding_runtime_autofix_succeeded', {
                    runId: run.id,
                    attempts: attempt + 1,
                });
                return lastVerification;
            }
        }

        if (!anyAttemptRun) {
            return lastVerification;
        }

        this.metrics.runtimeAutoFixesFailed++;
        const explanation = buildFailureExplanation({
            lastError,
            errors: lastVerification.errors || [],
            history: runtimeAttempts,
            filesTouched: (run.editsApplied || []).map(edit => edit.path),
            attempts: runtimeAttempts.length,
            projectRoot: run.projectRoot,
        });
        lastVerification.wasFixed = false;
        lastVerification.repairCycle = {
            ...repairState,
            attempts: runtimeAttempts,
            lastError,
            rootCauseClass,
            explanation,
        };
        lastVerification.explanation = explanation;
        if (rootCauseClass) {
            lastVerification.rootCauseClass = rootCauseClass;
            lastVerification.explanation.rootCauseClass = rootCauseClass;
        }

        systemCore.dispatchEvent('coding_runtime_autofix_failed', {
            runId: run.id,
            errorsCount: (lastVerification.errors || []).length,
            errors: (lastVerification.errors || []).slice(0, 5),
            lastError,
            perspectivesTried: explanation.perspectivesTried,
            rootCauseClass: rootCauseClass || explanation.rootCauseClass,
        });
        _log('error',
            `run ${run.id}: runtime auto-fix agotado · ${lastError || 'sin_error_específico'} · ` +
            `perspectivas=${explanation.perspectivesTried.join(',') || 'ninguna'} · ` +
            `clase=${explanation.rootCauseClass}`
        );
        return lastVerification;
    }

    // ═══════════════════════════════════════════════════════════
    // REANUDACIÓN
    // ═══════════════════════════════════════════════════════════

    async continuePlan(runId) {
        const run = this._currentRun?.id === runId ? this._currentRun : null;
        const continuation = run?.planContinuation;
        if (!run || !continuation) {
            return { ok: false, error: 'plan_continuation_not_available' };
        }
        if (!continuation.allowContinue) {
            return { ok: false, error: 'plan_continuation_disabled' };
        }
        if (this._busy) {
            return { ok: false, error: 'otro_run_en_curso' };
        }
        if (!Array.isArray(continuation.remaining) || continuation.remaining.length === 0) {
            return { ok: false, error: 'plan_continuation_empty' };
        }

        if (!this._acquireBusy(runId)) {
            return { ok: false, error: 'otro_run_en_curso' };
        }
        systemCore.systemState.busy = true;
        systemCore.systemState.currentRunId = runId;
        run.phase = 'executing';
        systemCore.setPhase('executing', runId);
        const remaining = continuation.remaining;
        run.planContinuation = null;

        try {
            const result = await this._executePlan(run, remaining, 0, remaining.length);
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            systemCore.systemState.currentRunId = null;
            systemCore.setPhase('idle', null);
            return { ok: true, run: result };
        } catch (error) {
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            systemCore.systemState.currentRunId = null;
            systemCore.setPhase('idle', null);
            return { ok: false, error: error.message };
        }
    }

    async injectUserAnswer(runId, answer) {
        const paused = this._pausedRuns.get(runId);
        if (!paused) {
            _log('warn', `no hay run pausado con ID ${runId}`);
            return { ok: false, error: 'run_not_paused_or_expired' };
        }
        if (paused.kind !== 'user_input') {
            return { ok: false, error: 'run_no_espera_respuesta_de_usuario' };
        }
        if (!answer || typeof answer !== 'string') {
            return { ok: false, error: 'answer requerido (string)' };
        }

        if (paused.architectState) {
            return this._resumeArchitect(runId, paused, { answer });
        }

        const run = paused.run;
        const askIdx = paused.stepIndex - 1;
        const askStep = paused.steps[askIdx] || { question: '?' };
        const trimmedAnswer = String(answer).substring(0, 5000);

        run.userAnswers = run.userAnswers || [];
        run.userAnswers.push({ at: Date.now(), question: askStep.question || '', answer: trimmedAnswer });
        this.metrics.userAnswersReceived++;

        contextWindow.set(
            `user_answer_${run.id}_${run.userAnswers.length}`,
            `[PREGUNTA #${run.userAnswers.length}] ${askStep.question || ''}\n[RESPUESTA] ${trimmedAnswer}`,
            'note'
        );

        this._pausedRuns.delete(runId);
        if (!this._acquireBusy(runId)) {
            return { ok: false, error: 'otro_run_en_curso' };
        }
        systemCore.systemState.busy = true;
        systemCore.systemState.currentRunId = runId;
        systemCore.setPhase('planning', runId);
        systemCore.dispatchEvent('coding_user_answer_received', { runId, answer: trimmedAnswer });
        _log('info', `reanudando run ${runId} con respuesta`);

        const remainingSteps = paused.steps.slice(paused.stepIndex);
        let finalSteps = paused.steps;
        const resumeIndex = paused.stepIndex;

        try {
            const replan = await editPlanner.replan({
                task: run.task,
                failedStep: { kind: 'ask', question: askStep.question || '' },
                error: `user_answer: ${trimmedAnswer}`,
                exploration: run.exploration,
                mediaAssets: run.mediaAssets || [],
                userAnswers: run.userAnswers,
                remainingSteps,
                isUserAnswerReplan: true,
            });
            this.metrics.llmCalls++;
            if (replan && Array.isArray(replan.steps) && replan.steps.length > 0) {
                finalSteps = paused.steps.slice(0, paused.stepIndex).concat(replan.steps);
                systemCore.dispatchEvent('coding_replan_inserted', {
                    runId, afterStep: askIdx, newSteps: replan.steps.length,
                    scope: 'run',
                    perspectiveLevel: run._repairPerspective ?? null,
                });
                this.metrics.userAnswerReplans++;
            }
        } catch (err) {
            _log('warn', `replan tras respuesta falló: ${err.message}`);
        }

        systemCore.setPhase('executing', runId);

        try {
            const r = await this._executePlan(run, finalSteps, resumeIndex, paused.maxSteps);
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;

            if (r.resolution?.status !== 'awaiting_user' &&
                r.resolution?.status !== 'awaiting_confirmation') {
                systemCore.setPhase('idle', null);
                systemCore.systemState.currentRunId = null;
                try {
                    const { databaseManager } = await import('../core/DatabaseManager.js');
                    await databaseManager.saveRun(r).catch(() => {});
                } catch (_) {}
            }
            return { ok: true, run: r };
        } catch (err) {
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            systemCore.setPhase('idle', null);
            systemCore.systemState.currentRunId = null;
            _log('error', `error al reanudar: ${err.message}`);
            return { ok: false, error: err.message };
        }
    }

    async injectConfirmationResult(runId, actionId, toolResult) {
        const paused = this._pausedRuns.get(runId);
        if (!paused) {
            return { ok: false, error: 'run_not_paused_or_expired' };
        }
        if (paused.kind !== 'confirmation' || paused.pendingActionId !== actionId) {
            return { ok: false, error: 'actionId_no_coincide' };
        }

        if (paused.architectState) {
            return this._resumeArchitect(runId, paused, { toolResult });
        }

        const { run, steps, stepIndex } = paused;
        const step = steps[stepIndex];
        this._pausedRuns.delete(runId);

        if (!this._acquireBusy(runId)) {
            return { ok: false, error: 'otro_run_en_curso' };
        }
        systemCore.systemState.busy = true;
        systemCore.systemState.currentRunId = runId;
        systemCore.setPhase('executing', runId);

        systemCore.dispatchEvent('tool_pending_resolved', { actionId, runId });

        if (toolResult && toolResult.ok) {
            this.metrics.confirmationsGranted++;
            const applied = await this._applyStepSideEffects(step, run, toolResult);
            if (!applied.ok) {
                _log('warn',
                    `post-proceso step ${stepIndex} falló: ${applied.error || '?'}`
                );
            }
        } else {
            this.metrics.confirmationsDenied++;
            run.errors.push({ stepIndex, error: `user_rejected: ${toolResult?.error || 'sin razón'}` });
        }

        try {
            const r = await this._executePlan(run, steps, stepIndex + 1, paused.maxSteps);
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            if (r.resolution?.status !== 'awaiting_user' &&
                r.resolution?.status !== 'awaiting_confirmation') {
                systemCore.setPhase('idle', null);
                systemCore.systemState.currentRunId = null;
                try {
                    const { databaseManager } = await import('../core/DatabaseManager.js');
                    await databaseManager.saveRun(r).catch(() => {});
                } catch (_) {}
            }
            return { ok: true, run: r };
        } catch (err) {
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            systemCore.setPhase('idle', null);
            systemCore.systemState.currentRunId = null;
            return { ok: false, error: err.message };
        }
    }

    async _resumeArchitect(runId, paused, { answer, toolResult }) {
        const { run, architectState } = paused;
        const {
            blueprint, partIndex, partId, planSteps, stepIndex, orderedParts,
            localReplans: initialLocalReplans = 0,
            editsBeforePart: savedEditsBeforePart = null,
        } = architectState;

        this._pausedRuns.delete(runId);

        if (!this._acquireBusy(runId)) {
            return { ok: false, error: 'otro_run_en_curso' };
        }
        systemCore.systemState.busy = true;
        systemCore.systemState.currentRunId = runId;

        if (answer !== undefined && answer !== null) {
            const askStep = planSteps[stepIndex] || { question: '?' };
            run.userAnswers = run.userAnswers || [];
            run.userAnswers.push({
                at: Date.now(),
                question: askStep.question || '',
                answer: String(answer).substring(0, 5000),
            });
            this.metrics.userAnswersReceived++;

            contextWindow.set(
                `user_answer_${run.id}_${run.userAnswers.length}`,
                `[PREGUNTA] ${askStep.question || ''}\n[RESPUESTA] ${answer}`,
                'note'
            );

            systemCore.dispatchEvent('coding_user_answer_received', { runId, answer });
            _log('info', `reanudando architect ${runId} con respuesta`);

            const part = blueprint.parts.find(p => p.id === partId);
            if (part) {
                try {
                    const replan = await editPlanner.replan({
                        task: run.task,
                        failedStep: { kind: 'ask', question: askStep.question || '' },
                        error: `user_answer: ${answer}`,
                        exploration: run.exploration,
                        mediaAssets: run.mediaAssets || [],
                        userAnswers: run.userAnswers,
                        remainingSteps: planSteps.slice(stepIndex + 1),
                        isUserAnswerReplan: true,
                    });
                    this.metrics.llmCalls++;
                    if (replan?.steps?.length > 0) {
                        const merged = planSteps.slice(0, stepIndex + 1).concat(replan.steps);
                        this.metrics.userAnswerReplans++;
                        systemCore.dispatchEvent('coding_replan_inserted', {
                            runId, afterStep: stepIndex, newSteps: replan.steps.length,
                            scope: 'part',
                            perspectiveLevel: run._repairPerspective ?? null,
                        });
                        architectState.planSteps = merged;
                        paused.steps = merged;
                    }
                } catch (err) {
                    _log('warn', `replan architect falló: ${err.message}`);
                }
            }
        }

        if (toolResult !== undefined && toolResult !== null) {
            systemCore.dispatchEvent('tool_pending_resolved', {
                actionId: paused.pendingActionId, runId,
            });

            if (toolResult.ok) {
                this.metrics.confirmationsGranted++;
                const step = planSteps[stepIndex];
                if (step) {
                    const applied = await this._applyStepSideEffects(step, run, toolResult);
                    if (!applied.ok) {
                        _log('warn',
                            `post-proceso architect step ${stepIndex} falló: ${applied.error}`
                        );
                    }
                }
            } else {
                this.metrics.confirmationsDenied++;
                run.errors.push({
                    partId, stepIndex,
                    error: `user_rejected: ${toolResult?.error || 'sin razón'}`,
                });
            }
        }

        systemCore.setPhase('executing', runId);

        try {
            const continueResult = await this._executeSteps(run, architectState.planSteps, stepIndex + 1, {
                isPart: true,
                partId,
                initialLocalReplans,
            });

            if (continueResult.paused) {
                run.phase = continueResult.pausedKind === 'awaiting_user'
                    ? 'awaiting_user'
                    : 'awaiting_confirmation';
                this._pausedRuns.set(runId, {
                    run,
                    steps: architectState.planSteps,
                    stepIndex: continueResult.stepIndex,
                    pendingActionId: continueResult.pendingActionId || null,
                    kind: continueResult.pausedKind === 'awaiting_user' ? 'user_input' : 'confirmation',
                    expiresAt: Date.now() + tuning('coding.pausedRunTtlMs', 3600000),
                    autoConfirmAt: continueResult.pausedKind === 'confirmation'
                        ? Date.now() + tuning('coding.confirmationAutoConfirmMs', 120000)
                        : null,
                    architectState: {
                        blueprint,
                        partIndex,
                        partId,
                        planSteps: architectState.planSteps,
                        stepIndex: continueResult.stepIndex,
                        orderedParts,
                        localReplans: continueResult.localReplans || 0,
                        editsBeforePart: savedEditsBeforePart,
                    },
                });
                this._releaseBusy(runId);
                systemCore.systemState.busy = false;
                systemCore.setPhase(run.phase, runId);

                if (continueResult.pausedKind === 'awaiting_user') {
                    systemCore.dispatchEvent('run_awaiting_user', {
                        runId, question: continueResult.question, options: continueResult.options,
                        kind: 'user_input',
                    });
                } else {
                    systemCore.dispatchEvent('tool_pending_created', {
                        actionId: continueResult.pendingActionId,
                        tool: continueResult.toolName,
                        preview: continueResult.preview,
                        runId,
                        expiresInMs: tuning('coding.confirmationTimeoutMs', 300000),
                    });
                    systemCore.dispatchEvent('run_awaiting_confirmation', {
                        runId,
                        actionId: continueResult.pendingActionId,
                        tool: continueResult.toolName,
                        preview: continueResult.preview,
                        kind: 'confirmation',
                    });
                }
                return { ok: true, run, paused: true };
            }

            if (!continueResult.ok) {
                const fatal = _classifyFatalError(continueResult.error);
                const part = blueprint.parts.find(p => p.id === partId);
                const editsInThisPart = savedEditsBeforePart !== null
                    ? run.editsApplied.length - savedEditsBeforePart
                    : 0;

                if (fatal) {
                    this.metrics.partPlansFailed++;
                    if (part) {
                        this._recordPartFailure(run, part, 'resume_exec_fail', continueResult.error);
                    }
                    systemCore.dispatchEvent('coding_part_failed', {
                        runId, partId, reason: continueResult.error,
                        fatal: true,
                    });
                    this._abortEarly(run, part, continueResult.error, fatal);
                    const finalRun = await this._finalizeArchitectRun(run, blueprint);
                    this._releaseBusy(runId);
                    systemCore.systemState.busy = false;
                    systemCore.setPhase('idle', null);
                    systemCore.systemState.currentRunId = null;
                    try {
                        const { databaseManager } = await import('../core/DatabaseManager.js');
                        await databaseManager.saveRun(finalRun).catch(() => {});
                    } catch (_) {}
                    return { ok: true, run: finalRun };
                }

                if (editsInThisPart > 0 && part) {
                    _log('warn',
                        `part resumida "${part.name}": sin task_done pero ` +
                        `${editsInThisPart} archivo(s) escritos → soft-complete`
                    );
                    run.partsCompleted = (run.partsCompleted || 0) + 1;
                    run.partsAutoCompleted = run.partsAutoCompleted || [];
                    run.partsAutoCompleted.push({
                        partId: part.id,
                        partName: part.name,
                        filesWritten: editsInThisPart,
                        reason: continueResult.error,
                        at: Date.now(),
                    });
                    this.metrics.partsAutoCompleted++;
                    systemCore.dispatchEvent('coding_part_completed', {
                        runId, partId,
                        index: partIndex + 1,
                        total: orderedParts.length,
                        partial: true,
                        filesWritten: editsInThisPart,
                        autoCompleted: true,
                    });
                } else {
                    this.metrics.partPlansFailed++;
                    if (part) {
                        this._recordPartFailure(run, part, 'resume_exec_fail', continueResult.error);
                    }
                    systemCore.dispatchEvent('coding_part_failed', {
                        runId, partId, reason: continueResult.error,
                        fatal: false,
                    });
                }
            } else {
                run.partsCompleted = (run.partsCompleted || 0) + 1;
                systemCore.dispatchEvent('coding_part_completed', {
                    runId, partId,
                    index: partIndex + 1,
                    total: orderedParts.length,
                });
            }

            const finalRun = await this._continueArchitectParts(run, blueprint, partIndex + 1);

            this._releaseBusy(runId);
            systemCore.systemState.busy = false;

            if (finalRun?.resolution?.status !== 'awaiting_user' &&
                finalRun?.resolution?.status !== 'awaiting_confirmation') {
                systemCore.setPhase('idle', null);
                systemCore.systemState.currentRunId = null;
                try {
                    const { databaseManager } = await import('../core/DatabaseManager.js');
                    await databaseManager.saveRun(finalRun).catch(() => {});
                } catch (_) {}
            }

            return { ok: true, run: finalRun };
        } catch (err) {
            this._releaseBusy(runId);
            systemCore.systemState.busy = false;
            systemCore.setPhase('idle', null);
            systemCore.systemState.currentRunId = null;
            _log('error', `error al reanudar architect: ${err.message}`);
            return { ok: false, error: err.message };
        }
    }

    // ═══════════════════════════════════════════════════════════
    // EXPLORACIÓN
    // ═══════════════════════════════════════════════════════════

    async _explore(task, classification) {
        this.metrics.explorationsStarted++;
        const indexWaitMs = _exploreIndexWaitMs();
        const indexed = await projectMemory.ensureIndexed(indexWaitMs);

        const result = {
            files: [], snippets: [], symbols: [],
            indexedFiles: [], contentFiles: [],
            degraded: !indexed,
            degradeReason: indexed ? null : 'index_timeout',
        };

        if (!indexed) {
            this.metrics.explorationsDegraded++;
            _log('warn', `exploración degradada tras ${indexWaitMs}ms`);
            systemCore.dispatchEvent('coding_exploration_degraded', {
                reason: 'index_timeout', waitMs: indexWaitMs,
            });
        }

        const maxIndexFiles = Math.max(
            1,
            Number(tuning('coding.maxIndexFiles', 500)) || 500
        );
        const hardExploreCap = Math.max(
            1,
            Number(tuning('coding.maxFilesToExplore', 150)) || 150
        );
        const maxExploreFiles = Math.min(maxIndexFiles, hardExploreCap);
        const configuredDepth = Number(tuning('coding.maxExploreGraphDepth', 2));
        const graphDepth = Number.isFinite(configuredDepth) && configuredDepth >= 0
            ? Math.floor(configuredDepth)
            : 2;
        const candidates = new Map();
        const addCandidate = (file, score) => {
            if (typeof file !== 'string' || !file || !projectMemory.getFile(file)) return;
            candidates.set(file, Math.max(candidates.get(file) || 0, score));
        };

        // Archivos modificados recientemente (últimas 24h)
        try {
            if (typeof projectMemory.getRecentFiles === 'function') {
                const recent = projectMemory.getRecentFiles({
                    sinceMs: 24 * 3600 * 1000,
                    max: 10,
                });
                for (const f of recent) {
                    addCandidate(f.path, 800);
                }
            }
        } catch (_) {}

        const mentioned = classification?.hints?.filesMentioned || [];
        for (const f of mentioned) {
            addCandidate(f, 1000);
        }

        const keywords = classification?.hints?.keywords || [];
        const activeKeywords = keywords.slice(0, 6);
        const keywordLimit = Math.max(
            30,
            Math.ceil(maxIndexFiles / Math.max(1, activeKeywords.length))
        );
        for (const kw of activeKeywords) {
            try {
                const r = await codingToolRegistry.execute('search_code', {
                    pattern: kw,
                    maxResults: keywordLimit,
                });
                this.metrics.toolCalls++;
                if (r.ok && r.data?.matches) {
                    for (const match of r.data.matches) addCandidate(match.path, 400);
                }
            } catch (_) {}
        }

        const allFiles = projectMemory.getAllFiles();
        for (const file of allFiles) addCandidate(file.rel, 50);

        const seeds = [...candidates.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([file]) => file);
        const direct = dependencyGraph.getRelevantFiles(seeds, Math.min(1, graphDepth), maxIndexFiles);
        for (const file of direct) addCandidate(file, 600);
        const expanded = dependencyGraph.getRelevantFiles(seeds, graphDepth, maxIndexFiles);
        for (const file of expanded) addCandidate(file, 300);

        const indexedFiles = [...candidates.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, maxIndexFiles)
            .map(([file]) => file);
        result.indexedFiles = indexedFiles;

        // Contenido completo: top-N ponderado por relevancia (hasta 150).
        const toRead = indexedFiles.slice(0, maxExploreFiles);
        const concurrency = 8;
        let cursor = 0;
        const readWorker = async () => {
            while (cursor < toRead.length) {
                const file = toRead[cursor++];
                try {
                    const read = await codingToolRegistry.execute(
                        'read_file',
                        { path: file, limit: 1000 }
                    );
                    if (read.ok && read.data) {
                        contextWindow.set(
                            `file:${file}`,
                            `// Archivo: ${file}\n` + read.data.content,
                            'file'
                        );
                    }
                } catch (_) {}
            }
        };
        this.metrics.exploreReads += toRead.length;
        await Promise.all(
            Array.from({ length: Math.min(concurrency, toRead.length) }, readWorker)
        );

        try {
            for (const file of indexedFiles) {
                const symbols = codeSymbolLayer.getForFile(file);
                if (symbols && symbols.length > 0) {
                    result.symbols.push({ file, symbols });
                }
            }
        } catch (_) {}

        result.files = toRead;
        result.contentFiles = toRead;
        return result;
    }

    // ═══════════════════════════════════════════════════════════
    // DESPACHO Y SIDE-EFFECTS
    // ═══════════════════════════════════════════════════════════

    async _dispatchToolCall(toolName, params, step, run) {
        this.metrics.toolCalls++;
        const _inAutoFix = run?._autoFixPhase === true;
        const requireConfirm = !autonomyEnabled()
            && tuning('coding.requireUserConfirmationForWrites', true);
        const needsConfirm = requireConfirm && WRITE_TOOLS.has(toolName) && !_inAutoFix;

        if (needsConfirm) {
            const pending = await codingToolRegistry.execute(toolName, params, {
                _confirmed: false,
                _autoConfirm: true,
            });
            if (pending && pending.pending) {
                return {
                    pending: true,
                    pendingKind: 'confirmation',
                    actionId: pending.actionId,
                    toolName,
                    preview: pending.preview,
                };
            }
            return await codingToolRegistry.execute(toolName, params, { _confirmed: true });
        }

        return await codingToolRegistry.execute(toolName, params, { _confirmed: true });
    }

    _recordRescue(run, type, step, detail) {
        if (!run.rescuedSteps) run.rescuedSteps = [];
        run.rescuedSteps.push({
            type, path: step.path || null, kind: step.kind,
            detail, at: Date.now(),
        });
        systemCore.dispatchEvent('coding_step_rescued', {
            runId: run.id,
            rescueType: type,
            stepKind: step.kind,
            path: step.path || null,
            detail,
        });
    }

    async _applyStepSideEffects(step, run, toolResult) {
        if (!toolResult || !toolResult.ok) {
            return { ok: false, error: toolResult?.error || 'tool_failed' };
        }
        try {
            if (step.kind === 'edit' || step.kind === 'edit_by_range') {
                run.editsApplied.push({
                    path: step.path,
                    kind: step.kind,
                    origin: run._autoFixPhase ? 'autofix' : step.origin || 'plan',
                });
                this.metrics.editsApplied++;
                projectMemory.addDecision({
                    task: run.task, kind: step.kind,
                    description: step.reason || `${step.kind} ${step.path}`,
                    filesAffected: [step.path],
                });
                await this._refreshFileInContext(step.path);
                await this._reindexAfterEdit(step.path);
                try { blackboard.append('edits', 'applied', { path: step.path, kind: step.kind, at: Date.now() }, 'CodingLoop'); } catch (_) {}
                const normalizedPath = path.normalize(String(step.path || ''));
                const indexedFile = projectMemory.getFile(normalizedPath)
                    || projectMemory.getFile(normalizedPath.replace(/\\/g, '/'));
                systemCore.dispatchEvent('coding_edit_applied', {
                    runId: run.id,
                    path: step.path,
                    size: indexedFile?.size ?? null,
                    language: indexedFile?.language || null,
                });
            } else if (step.kind === 'write') {
                run.editsApplied.push({
                    path: step.path,
                    kind: 'write',
                    origin: run._autoFixPhase ? 'autofix' : step.origin || 'plan',
                });
                this.metrics.editsApplied++;
                projectMemory.addDecision({
                    task: run.task, kind: 'write',
                    description: step.reason || `write ${step.path}`,
                    filesAffected: [step.path],
                });
                await this._refreshFileInContext(step.path);
                await this._reindexAfterEdit(step.path);
                try { blackboard.append('edits', 'applied', { path: step.path, kind: 'write', at: Date.now() }, 'CodingLoop'); } catch (_) {}
                const normalizedPath = path.normalize(String(step.path || ''));
                const indexedFile = projectMemory.getFile(normalizedPath)
                    || projectMemory.getFile(normalizedPath.replace(/\\/g, '/'));
                systemCore.dispatchEvent('coding_file_written', {
                    runId: run.id,
                    path: step.path,
                    size: indexedFile?.size ?? null,
                    language: indexedFile?.language || null,
                });
            } else if (step.kind === 'delete') {
                run.editsApplied.push({
                    path: step.path,
                    kind: 'delete',
                    origin: run._autoFixPhase ? 'autofix' : step.origin || 'plan',
                });
                this.metrics.editsApplied++;
                projectMemory.addDecision({
                    task: run.task, kind: 'delete',
                    description: step.reason || `delete ${step.path}`,
                    filesAffected: [step.path],
                });
                contextWindow.remove(`file:${step.path}`);
                await this._reindexAfterEdit(step.path);
                try { blackboard.append('edits', 'applied', { path: step.path, kind: 'delete', at: Date.now() }, 'CodingLoop'); } catch (_) {}
            }
            return { ok: true };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    _isPathInScope(run, filePath) {
        if (!run?._scopeLock) return true;
        const normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (!normalized) return false;
        if ((run.declaredFiles || []).includes(normalized)) return true;
        return (run.prerequisitesCreated || []).includes(normalized);
    }

    async _executeStep(step, run) {
        if (['write', 'edit', 'edit_by_range', 'delete'].includes(step.kind)
            && !this._isPathInScope(run, step.path)) {
            run.scopeViolations = run.scopeViolations || [];
            run.scopeViolations.push({
                path: step.path,
                kind: step.kind,
                reason: step.reason || null,
                at: Date.now(),
            });
            _log('warn',
                `run ${run.id}: BLOQUEADO ${step.kind} fuera de alcance: ${step.path}`
            );
            return {
                ok: false,
                error: `out_of_scope: ${step.path} no está en el plan declarado`,
            };
        }
        try {
            switch (step.kind) {
                case 'read': {
                    const r = await codingToolRegistry.execute('read_file', {
                        path: step.path, limit: step.limit || 1000,
                    });
                    this.metrics.toolCalls++;

                    if (r.ok && r.data) {
                        contextWindow.set(
                            `file:${step.path}`,
                            `// Archivo: ${step.path}\n` + r.data.content,
                            'file'
                        );
                        return r;
                    }

                    if (_isNotFoundError(r.error)) {
                        this.metrics.readsSkipped++;
                        _log('info',
                            `run ${run.id}: read skip "${step.path}" no existe (non-fatal)`
                        );
                        return {
                            ok: true,
                            data: {
                                path: step.path,
                                content: '',
                                notFound: true,
                                skipped: true,
                            },
                        };
                    }

                    return r;
                }

                case 'edit': {
                    const params = { path: step.path, old: step.old, new: step.new };
                    const snapshot = this._snapshotFile(step.path, run);
                    if (!snapshot.ok) return { ok: false, error: snapshot.error };
                    const raw = await this._dispatchToolCall('edit_file', params, step, run);
                    if (raw.pending) return raw;

                    if (raw.ok) {
                        const validation = await this._validateIncrementalTscAfterWrite(
                            step.path, snapshot, run
                        );
                        if (!validation.ok) return validation;
                        const applied = await this._applyStepSideEffects(step, run, raw);
                        if (!applied.ok) return { ok: false, error: applied.error };
                        return raw;
                    }

                    if (_isNotFoundError(raw.error) &&
                        typeof step.new === 'string' && step.new.length > 0) {

                        this.metrics.editsRescued++;
                        _log('warn',
                            `run ${run.id}: auto-rescue edit→write "${step.path}" ` +
                            `(${step.new.length} chars)`
                        );

                        const content = step.new;
                        const rescuedStep = { ...step, kind: 'write', content };
                        const writeRaw = await this._dispatchToolCall(
                            'write_file',
                            { path: step.path, content },
                            rescuedStep,
                            run
                        );
                        if (writeRaw.pending) return writeRaw;
                        if (!writeRaw.ok) {
                            _log('warn',
                                `run ${run.id}: auto-rescue write falló: ${writeRaw.error}`
                            );
                            return writeRaw;
                        }

                        const applied = await this._applyStepSideEffects(
                            rescuedStep, run, writeRaw
                        );
                        if (!applied.ok) {
                            return { ok: false, error: applied.error };
                        }

                        this._recordRescue(run, 'edit_to_write', step, 'file_not_found');

                        return {
                            ok: true,
                            data: {
                                ...writeRaw.data,
                                rescued: true,
                                rescueType: 'edit_to_write',
                                originalKind: 'edit',
                            },
                        };
                    }

                    // FIX-AUTO-READ: refrescar el contenido si el bloque `old` no coincide.
                    if (!raw.ok && typeof raw.error === 'string' &&
                        /old no encontrado|old aparece.*veces|old es ambiguo/i.test(raw.error) &&
                        step.path) {
                        try {
                            const r = await codingToolRegistry.execute('read_file', {
                                path: step.path, limit: 1000,
                            });
                            this.metrics.toolCalls++;
                            if (r.ok && r.data) {
                                contextWindow.set(
                                    `file:${step.path}`,
                                    `// Archivo: ${step.path}\n` + r.data.content,
                                    'file'
                                );
                                _log('info',
                                    `run ${run.id}: auto-read post-fallo-edit · ${step.path}`
                                );
                            }
                        } catch (_) {}
                    }

                    return raw;
                }

                case 'write': {
                    const snapshot = this._snapshotFile(step.path, run);
                    if (!snapshot.ok) return { ok: false, error: snapshot.error };
                    const raw = await this._dispatchToolCall(
                        'write_file',
                        { path: step.path, content: step.content, overwrite: step.overwrite === true },
                        step, run
                    );
                    if (raw.pending) return raw;
                    if (!raw.ok) return raw;
                    const validation = await this._validateIncrementalTscAfterWrite(
                        step.path, snapshot, run
                    );
                    if (!validation.ok) return validation;
                    const applied = await this._applyStepSideEffects(step, run, raw);
                    if (!applied.ok) return { ok: false, error: applied.error };
                    return raw;
                }

                case 'edit_by_range': {
                    const raw = await this._dispatchToolCall('edit_file_by_range', {
                        path: step.path,
                        fromLine: step.fromLine,
                        toLine: step.toLine,
                        newContent: step.newContent,
                    }, step, run);
                    if (raw.pending) return raw;
                    if (!raw.ok) return raw;
                    const applied = await this._applyStepSideEffects(step, run, raw);
                    if (!applied.ok) return { ok: false, error: applied.error };
                    return raw;
                }

                case 'delete': {
                    const raw = await this._dispatchToolCall(
                        'delete_file',
                        { path: step.path },
                        step, run
                    );
                    if (raw.pending) return raw;

                    if (!raw.ok && _isNotFoundError(raw.error)) {
                        _log('info',
                            `run ${run.id}: delete skip "${step.path}" ya no existe (non-fatal)`
                        );
                        return {
                            ok: true,
                            data: {
                                path: step.path,
                                alreadyDeleted: true,
                                notFound: true,
                            },
                        };
                    }

                    if (!raw.ok) return raw;
                    const applied = await this._applyStepSideEffects(step, run, raw);
                    if (!applied.ok) return { ok: false, error: applied.error };
                    return raw;
                }

                case 'shell': {
                    return await this._dispatchToolCall('run_shell', {
                        command: step.command,
                        timeoutMs: step.timeoutMs || 120000,
                    }, step, run);
                }

                case 'verify': {
                    const r = await editVerifier.verifyStep(step);
                    return { ok: r.ok, data: r, error: r.ok ? null : r.summary };
                }

                case 'ask':
                    return { ok: true, paused: true, question: step.question, options: step.options };

                case 'note': {
                    const note = step.note || step.reason || '';
                    if (note) {
                        try { blackboard.append('notes', 'notes', { note, at: Date.now() }, 'CodingLoop'); } catch (_) {}
                    }
                    return { ok: true, data: { note } };
                }

                case 'task_done':
                    return {
                        ok: true, taskComplete: true,
                        summary: step.summary || 'Tarea completada',
                        filesChanged: step.filesChanged || run.editsApplied.map(e => e.path),
                        testsRun: !!step.testsRun, testsPassed: !!step.testsPassed,
                        nextSteps: step.nextSteps || [],
                    };

                default:
                    return { ok: false, error: `kind desconocido: ${step.kind}` };
            }
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    async _refreshFileInContext(path) {
        try {
            const r = await codingToolRegistry.execute('read_file', { path, limit: 1000 });
            if (r.ok && r.data) contextWindow.set(`file:${path}`, `// Archivo: ${path}\n` + r.data.content, 'file');
        } catch (_) {}
    }

    _snapshotFile(filePath, run) {
        try {
            const info = statFile(filePath);
            if (!info.exists) return { ok: true, exists: false, content: null };
            if (!info.isFile) {
                return { ok: false, error: `No se puede respaldar un archivo no regular: ${filePath}` };
            }
            return {
                ok: true,
                exists: true,
                content: fs.readFileSync(info.abs, 'utf8'),
            };
        } catch (err) {
            _log('warn',
                `run ${run.id}: no se pudo respaldar ${filePath} antes de editar: ${err.message}`
            );
            return { ok: false, error: `No se pudo respaldar ${filePath} antes de editar: ${err.message}` };
        }
    }

    async _ensureErrorBudget(run) {
        if (run.errorBudget && !run.errorBudget.baselineUnknown) return;
        const root = run.projectRoot || this._currentProjectRoot();
        try {
            const verification = await this._incrementalTscCheck(run, root);
            if (verification.timedOut) {
                _log('warn', `run ${run.id}: tsc timeout — se omite validación (no es error de código)`);
                run.errorBudget = { baselineUnknown: true, current: null, history: [] };
                return;
            }
            const perFile = _tscErrorsByFile(verification.errors, root);
            run.errorBudget = {
                current: { global: verification.errors.length, perFile },
                history: [],
            };
            _log('info',
                `run ${run.id}: errorBudget initialized (baseline=${verification.errors.length})`
            );
        } catch (error) {
            run.errorBudget = { baselineUnknown: true, current: null, history: [] };
            _log('warn', `run ${run.id}: errorBudget baseline desconocido: ${error.message}`);
        }
    }

    async _validateIncrementalTscAfterWrite(filePath, snapshot, run) {
        if (!/\.(tsx?|jsx?)$/i.test(filePath || '')) return { ok: true };
        if (!run.errorBudget || run.errorBudget.baselineUnknown || !run.errorBudget.current) {
            _log('warn',
                `run ${run.id}: baseline tsc desconocido — se conserva ${filePath} sin comparar`
            );
            return { ok: true, _validationSkipped: true, _baselineUnknown: true };
        }

        let verification;
        try {
            verification = await this._incrementalTscCheck(run);
        } catch (error) {
            _log('warn', `run ${run.id}: no se pudo validar tsc tras editar ${filePath}: ${error.message}`);
            return { ok: true };
        }

        if (verification.timedOut) {
            _log('warn', `run ${run.id}: tsc timeout — se omite validación (no es error de código)`);
            return { ok: true, _validationSkipped: true };
        }

        const root = run.projectRoot || this._currentProjectRoot();
        const beforeGlobal = run.errorBudget.current.global;
        const afterGlobal = verification.errors.length;
        const fileKey = _tscFileKey(filePath, root);
        const beforePerFile = run.errorBudget.current.perFile || new Map();
        const beforeFileErrors = beforePerFile.get(fileKey) || new Set();
        const afterPerFile = _tscErrorsByFile(verification.errors, root);
        const afterFileErrors = afterPerFile.get(fileKey) || new Set();
        const fileDelta = afterFileErrors.size - beforeFileErrors.size;

        if (fileDelta > 0 && snapshot.exists) {
            _log('warn',
                `run ${run.id}: edit ${filePath} empeoró (archivo +${fileDelta} errores) → revirtiendo`
            );
            return this._revertEdit(filePath, snapshot,
                `edit empeoró en el archivo: ${beforeFileErrors.size}→${afterFileErrors.size} errores`);
        }

        if (fileDelta > 0) {
            _log('info',
                `run ${run.id}: archivo nuevo ${filePath} con errores durante construcción — se conserva`
            );
        }

        const beforeSignatures = new Set(
            [...beforePerFile.values()].flatMap(signatures => [...signatures])
        );
        const afterSignatures = new Set(
            [...afterPerFile.values()].flatMap(signatures => [...signatures])
        );
        const sameSignatures = beforeSignatures.size === afterSignatures.size
            && [...beforeSignatures].every(signature => afterSignatures.has(signature));
        run.errorBudget.current = { global: afterGlobal, perFile: afterPerFile };
        run.errorBudget.history.push({
            at: Date.now(),
            file: filePath,
            before: beforeGlobal,
            after: afterGlobal,
            delta: afterGlobal - beforeGlobal,
            fileDelta,
        });
        _log('info',
            `run ${run.id}: edit ${filePath} conservado ` +
            `(archivo ${beforeFileErrors.size}→${afterFileErrors.size}, global ${beforeGlobal}→${afterGlobal})`
        );
        return {
            ok: true,
            _progress: fileDelta < 0 ? 'improved' : sameSignatures ? 'neutral' : 'changed',
            _globalBefore: beforeGlobal,
            _globalAfter: afterGlobal,
        };
    }

    async _revertEdit(filePath, snapshot, reason) {
        try {
            if (snapshot.exists) writeFileSafe(filePath, snapshot.content);
            else deleteFileSafe(filePath);
            await this._refreshFileInContext(filePath);
            await this._reindexAfterEdit(filePath);
            return { ok: false, error: reason, _reverted: true };
        } catch (err) {
            return { ok: false, error: `${reason} (no se pudo revertir: ${err.message})`, _reverted: false };
        }
    }

    _sameProjectFile(diagnosticPath, editedPath) {
        if (!diagnosticPath || !editedPath) return false;
        const root = this._currentProjectRoot();
        if (!root) return false;
        const diagnosticAbsolute = path.resolve(root, diagnosticPath);
        const editedAbsolute = path.resolve(root, editedPath);
        const diagnosticNormalized = process.platform === 'win32'
            ? diagnosticAbsolute.toLowerCase()
            : diagnosticAbsolute;
        const editedNormalized = process.platform === 'win32'
            ? editedAbsolute.toLowerCase()
            : editedAbsolute;
        return diagnosticNormalized === editedNormalized;
    }

    async _countTscErrors(projectRoot) {
        const verification = await this._incrementalTscCheck(
            { id: 'count-only' },
            projectRoot
        );
        return verification.errors.length;
    }

    async _incrementalTscCheck(run, projectRoot = null) {
        const root = projectRoot || this._currentProjectRoot();
        if (!root) return { ok: true, brokenFile: null, errors: [], skipped: 'no_root' };
        const resolution = resolveTsc(root);
        const { cmd, args, label } = tscCommand(resolution, ['--noEmit', '--pretty', 'false']);
        if (resolution.kind !== 'local') {
            logOnce(`tsc-unresolved:${label}`, () =>
                _log('warn', `tsc incremental sin binario local; usando ${label}`));
        }

        const result = await new Promise((resolve) => {
            let out = '';
            let err = '';
            let child;
            let timedOut = false;
            try {
                child = spawnPlatform(cmd, args, {
                    cwd: root,
                    env: buildSandboxEnv(),
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch (spawnError) {
                _log('warn', `run ${run.id}: no se pudo iniciar tsc incremental: ${spawnError.message}`);
                return resolve({ code: -1, out: '', err: '', spawnError: spawnError.message });
            }

            const timer = setTimeout(() => {
                timedOut = true;
                killTree(child.pid, 'SIGKILL');
            }, tuning('coding.incrementalTscTimeoutMs', 60000));
            timer.unref?.();
            child.stdout.on('data', data => { out += data.toString(); });
            child.stderr.on('data', data => { err += data.toString(); });
            child.on('exit', code => {
                clearTimeout(timer);
                resolve({ code, out, err, timedOut });
            });
            child.on('error', spawnError => {
                clearTimeout(timer);
                _log('warn', `run ${run.id}: error en tsc incremental: ${spawnError.message}`);
                resolve({ code: -1, out, err, timedOut, spawnError: spawnError.message });
            });
        });

        // "no hay tsc" no equivale a "0 errores": se devuelve skipped explícito.
        if (isTscUnavailable({
            exitCode: result.code, stderr: result.err, stdout: result.out,
            spawnError: result.spawnError,
        })) {
            logOnce(`tsc-incr-unavailable:${label}`, () =>
                _log('warn', `run ${run.id}: tsc incremental no disponible (${label}) → verificación TS omitida`));
            return { ok: true, skipped: 'tsc_unresolvable', brokenFile: null, errors: [] };
        }

        const combined = `${result.out || ''}\n${result.err || ''}`;
        const errors = [];
        const pattern = /([^\r\n(]+\.(?:tsx?|jsx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
        let match;
        while ((match = pattern.exec(combined)) !== null) {
            errors.push({
                file: _normalizeTscFile(match[1], root),
                line: Number(match[2]),
                column: Number(match[3]),
                code: match[4],
                message: match[5].trim(),
            });
        }

        if (result.timedOut) {
            return {
                ok: false, brokenFile: null, timedOut: true,
                errors: [{
                    file: null, line: 0, column: 0,
                    code: 'TSC_TIMEOUT',
                    message: 'tsc --noEmit superó 60s sin respuesta',
                }],
            };
        }

        if (result.code !== 0 && errors.length === 0) {
            return {
                ok: false, brokenFile: null, exitCode: result.code,
                errors: [{
                    file: null, line: 0, column: 0,
                    code: 'TSC_FAILED_NONPARSEABLE',
                    message: `tsc exit=${result.code} sin errores parseables: ` +
                        (result.err || result.out || '').substring(0, 500),
                }],
            };
        }

        if (errors.length === 0) return { ok: true, brokenFile: null, errors: [] };

        const byFile = new Map();
        for (const error of errors) {
            byFile.set(error.file, (byFile.get(error.file) || 0) + 1);
        }
        const brokenFile = [...byFile.entries()]
            .sort((a, b) => b[1] - a[1])[0]?.[0] || null;

        return { ok: false, brokenFile, errors };
    }

    async _reindexAfterEdit(path) {
        try { await projectMemory.reindexFile(path); } catch (_) {}
        try { codeSymbolLayer.invalidateFile(path); } catch (_) {}
        try { dependencyGraph.invalidateFile(path); } catch (_) {}
    }

    // FIX-STALE-DIAGNOSIS: refrescar diagnosis:latest con el estado actual del proyecto.
    async _refreshDiagnosisFromProject(run) {
        try {
            const root = this._currentProjectRoot();
            if (!root) return null;
            const resolution = resolveTsc(root);
            const { cmd, args, label } = tscCommand(resolution, ['--noEmit', '--pretty', 'false']);
            if (resolution.kind !== 'local') {
                logOnce(`tsc-unresolved:${label}`, () =>
                    _log('warn', `tsc para diagnóstico sin binario local; usando ${label}`));
            }

            const timeoutMs = tuning('coding.autoFixTscTimeoutMs', 90000);
            const r = await new Promise((resolve) => {
                let out = '', err = '';
                let child;
                try {
                    child = spawnPlatform(cmd, args, {
                        cwd: root,
                        env: buildSandboxEnv(),
                        stdio: ['ignore', 'pipe', 'pipe'],
                    });
                } catch (e) { return resolve({ code: -1, out: '', err: '', spawnError: e.message }); }
                const timer = setTimeout(() => {
                    killTree(child.pid, 'SIGKILL');
                }, timeoutMs);
                timer.unref?.();
                child.stdout.on('data', (d) => { out += d.toString('utf8'); });
                child.stderr.on('data', (d) => { err += d.toString('utf8'); });
                child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
                child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: '', spawnError: e.message }); });
            });

            if (isTscUnavailable({
                exitCode: r.code, stderr: r.err, stdout: r.out, spawnError: r.spawnError,
            })) {
                logOnce(`tsc-diag-unavailable:${label}`, () =>
                    _log('warn', 'tsc no disponible para diagnóstico'));
                return null;
            }

            const combined = (r.out || '') + '\n' + (r.err || '');
            const errors = [];
            const reTs = /([^\r\n(]+\.(?:tsx?|jsx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
            let m;
            while ((m = reTs.exec(combined)) !== null) {
                errors.push({
                    type: 'tsc',
                    file: _normalizeTscFile(m[1], root),
                    line: +m[2],
                    column: +m[3],
                    code: m[4],
                    message: m[5].trim(),
                });
            }
            const shouldPublish = run.mode === 'edit' || !run.currentPartId;
            if (shouldPublish) {
                if (errors.length > 0) {
                    contextWindow.set('diagnosis:latest', JSON.stringify(errors.slice(0, 30)), 'note');
                    contextWindow.set('diagnosis:projectId', String(run.projectId || '_no_project_'), 'note');
                } else {
                    contextWindow.remove('diagnosis:latest');
                    contextWindow.remove('diagnosis:projectId');
                }
            } else {
                _log('info',
                    `run ${run.id}: diagnosis NO publicado ` +
                    `(create mode, part=${run.currentPartId})`
                );
            }
            _log('info',
                `run ${run.id}: diagnosis refrescado desde tsc (${errors.length} errores)`
            );
            return errors;
        } catch (err) {
            _log('warn', `run ${run.id}: _refreshDiagnosisFromProject throw: ${err.message}`);
            return null;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // TRACE HELPERS
    // ═══════════════════════════════════════════════════════════

    _traceBegin(run, step, index) {
        if (!run.traceId) return null;
        try {
            return reasoningTrace.beginStep(run.traceId, {
                type: _traceTypeOf(step),
                label: step.reason || `${step.kind}:${step.path || ''}`,
                input: {
                    kind: step.kind, path: step.path, what: step.what,
                    command: step.command, question: step.question,
                    index,
                },
            });
        } catch (_) { return null; }
    }

    _traceEnd(run, traceStep, { output, justification, confidence, metadata } = {}) {
        if (!run.traceId || !traceStep) return;
        try {
            reasoningTrace.endStep(run.traceId, { output, justification, confidence, cost: 0, metadata });
        } catch (_) {}
    }

    _traceFail(run, traceStep, error) {
        if (!run.traceId || !traceStep) return;
        try { reasoningTrace.failStep(run.traceId, error); } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════
    // MANIFEST UPDATE
    // ═══════════════════════════════════════════════════════════

    async _updateManifestAfterRun(run) {
        if (!run || !run.id) return;
        try {
            const projectId = run.projectId || this._currentProjectId();
            const projectRoot = run.projectRoot || this._currentProjectRoot();
            if (!projectId || !projectRoot) return;

            projectManifest.addRun(projectId, projectRoot, {
                runId: run.id,
                task: run.task,
                status: run.resolution?.status || 'unknown',
                parts: `${run.partsCompleted || 0}/${run.partsTotal || 0}`,
                filesChanged: this._countFilesChanged(run),
                mode: run.mode || 'create',
                at: run.completedAt || Date.now(),
                filesIndexed: projectMemory.getState?.()?.indexedFiles || 0,
                runtimeOk: run.runtimeVerification?.ok ?? null,
                runtimeWasFixed: run.runtimeVerification?.wasFixed ?? false,
                screenshotsCount: Array.isArray(run.runtimeVerification?.checks?.visual?.screenshots)
                    ? run.runtimeVerification.checks.visual.screenshots.filter(s => !s.error).length
                    : 0,
            });

            if (run.blueprint && Array.isArray(run.blueprint.parts)) {
                const completedIds = new Set();
                for (const part of run.blueprint.parts) {
                    const failed = (run.partsFailed || []).find(p => p.id === part.id);
                    if (!failed) completedIds.add(part.id);
                }
                for (const part of run.blueprint.parts) {
                    if (!completedIds.has(part.id)) continue;
                    if (!part.name) continue;

                    const featureId = String(part.id || part.name)
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, '-')
                        .replace(/^-+|-+$/g, '')
                        .substring(0, 60);
                    if (!featureId) continue;

                    projectManifest.addFeature(projectId, projectRoot, {
                        id: featureId,
                        name: part.name,
                        files: (part.files || []).map(f => f.path),
                    });
                }
            }

            if (run.mode === 'edit' && run.projectContext?.stack) {
                projectManifest.updateStack(projectId, projectRoot, run.projectContext.stack);
            }

            if (run.mode === 'create' && run.task) {
                projectManifest.update(projectId, projectRoot, (m) => {
                    if (!m.userTask) {
                        m.userTask = run.task.substring(0, 2000);
                    }
                });
            }

            if (run.executionContract) {
                projectManifest.setExecutionContract(projectId, projectRoot, run.executionContract);
            }

            try {
                const { projectContextLoader } = await import('./ProjectContextLoader.js');
                projectContextLoader.invalidate(projectId);
            } catch (_) {}

            this.metrics.manifestUpdates++;
            systemCore.dispatchEvent('coding_manifest_updated', {
                runId: run.id,
                projectId,
                mode: run.mode,
                featuresAdded: run.blueprint ? (run.blueprint.parts || []).length : 0,
                filesChanged: this._countFilesChanged(run),
            });
        } catch (err) {
            _log('warn', `updateManifest error: ${err.message}`);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // FINALIZACIÓN
    // ═══════════════════════════════════════════════════════════

    _finalize(run) {
        return this._runFinalizer.finalize(run);
    }

    _autoConfirmDue(now) {
        if (!this._pausedRuns) this._pausedRuns = new Map();
        if (!tuning('coding.confirmationAutoConfirmMs', 120000)) return 0;
        const due = [];
        for (const [runId, paused] of this._pausedRuns) {
            if (paused.kind !== 'confirmation' || !paused.pendingActionId) continue;
            if (paused._autoConfirming) continue;
            if (paused.autoConfirmAt && paused.autoConfirmAt <= now) due.push([runId, paused]);
        }
        for (const [runId, paused] of due) {
            this._autoConfirmPaused(runId, paused).catch(err => {
                _log('warn', `run ${runId}: auto-confirm falló: ${err.message}`);
            });
        }
        return due.length;
    }

    async _autoConfirmPaused(runId, paused) {
        const actionId = paused.pendingActionId;
        paused._autoConfirming = true;
        this.metrics.confirmationsAutoGranted++;
        systemCore.dispatchEvent('confirmation_auto_confirmed', {
            runId,
            actionId,
            tool: paused.toolName || null,
            afterMs: tuning('coding.confirmationAutoConfirmMs', 120000),
        });

        const pending = codingToolRegistry.pendingActions.get(actionId) || null;
        const toolName = paused.toolName || pending?.tool || null;
        const params = paused.params || pending?.params || {};

        if (!toolName && !pending) {
            _log('error',
                `run ${runId}: auto-confirm sin toolName ni pending para action ${actionId}; ` +
                'no se puede reanudar'
            );
            if (this._pausedRuns.has(runId)) {
                this._pausedRuns.get(runId)._autoConfirming = false;
            }
            return { ok: false, error: 'auto_confirm_sin_tool' };
        }

        let toolResult;
        try {
            const confirm = await codingToolRegistry.confirmAction(actionId);
            if (confirm?.ok) {
                toolResult = confirm.result && typeof confirm.result.ok === 'boolean'
                    ? confirm.result
                    : { ok: true };
            } else if (confirm?.error === 'pending_expired' ||
                       confirm?.error === 'pending_not_found_or_already_confirmed') {
                const direct = await codingToolRegistry.execute(toolName, params, {
                    _confirmed: true,
                    _actionId: actionId,
                });
                toolResult = direct && direct.ok === false
                    ? { ok: false, error: direct.error }
                    : { ok: true };
            } else {
                toolResult = { ok: false, error: confirm?.error || 'auto_confirm_failed' };
            }
        } catch (err) {
            toolResult = { ok: false, error: err.message };
        }

        try {
            await this.injectConfirmationResult(runId, actionId, toolResult);
        } catch (err) {
            _log('warn', `run ${runId}: auto-confirm resume falló: ${err.message}`);
            if (this._pausedRuns.has(runId)) {
                this._pausedRuns.get(runId)._autoConfirming = false;
            }
        }
    }

    updateSlow() {
        if (!this._pausedRuns) this._pausedRuns = new Map();
        const now = Date.now();
        const autoConfirmed = this._autoConfirmDue(now);
        const expired = [];
        for (const [id, paused] of this._pausedRuns) {
            if (paused.expiresAt && paused.expiresAt <= now) expired.push(id);
        }
        for (const id of expired) {
            const paused = this._pausedRuns.get(id);
            this._pausedRuns.delete(id);
            this.metrics.pausedRunsExpired++;
            systemCore.dispatchEvent('run_expired', {
                runId: id,
                reason: 'paused_ttl_expired',
                pendingActionId: paused?.pendingActionId || null,
            });
            _log('warn', `run ${id} expirado (pausado > TTL)`);
            if (this._busyOwner === id) {
                this._busy = false;
                this._busyOwner = null;
                this._busySince = 0;
                try { systemCore.systemState.busy = false; systemCore.systemState.currentRunId = null; } catch (_) {}
                try { systemCore.setPhase('idle', null); } catch (_) {}
                _log('warn', `run ${id} expirado: lock _busy liberado`);
            }
            try {
                if (paused?.run?.traceId) {
                    reasoningTrace.abortTrace(paused.run.traceId, 'paused_ttl_expired');
                }
            } catch (_) {}
            if (paused?.pendingActionId) {
                try { codingToolRegistry.rejectAction(paused.pendingActionId, 'ttl_expired'); } catch (_) {}
            }
        }
        return { expired: expired.length, autoConfirmed };
    }

    update() { return this.getState(); }

    getState() {
        if (!this._pausedRuns) this._pausedRuns = new Map();
        return {
            busy: this._busy,
            busyOwner: this._busyOwner,
            currentRunId: this._currentRun?.id || null,
            currentPhase: this._currentRun?.phase || null,
            currentPartId: this._currentRun?.currentPartId || null,
            currentMode: this._currentRun?.mode || null,
            partsTotal: this._currentRun?.partsTotal || 0,
            partsCompleted: this._currentRun?.partsCompleted || 0,
            projectId: this._currentRun?.projectId || null,
            pausedRuns: Array.from(this._pausedRuns.values()).map(p => ({
                runId: p.run.id,
                traceId: p.run.traceId || null,
                kind: p.kind,
                question: p.kind === 'user_input'
                    ? (p.steps[p.stepIndex - 1]?.question || 'Aclaración necesaria')
                    : null,
                pendingActionId: p.pendingActionId || null,
                userAnswersCount: (p.run.userAnswers || []).length,
                expiresAt: p.expiresAt || null,
                autoConfirmAt: p.autoConfirmAt || null,
                architect: !!p.architectState,
                partId: p.architectState?.partId || null,
                projectId: p.run.projectId || null,
                mode: p.run.mode || 'create',
            })),
            metrics: { ...this.metrics },
        };
    }

    getCurrentRunSummary() {
        if (!this._currentRun) return null;
        const r = this._currentRun;
        return {
            id: r.id,
            traceId: r.traceId || null,
            task: r.task,
            mode: r.mode,
            phase: r.phase,
            startedAt: r.startedAt,
            classification: r.classification,
            partsTotal: r.partsTotal,
            partsCompleted: r.partsCompleted,
            currentPartId: r.currentPartId,
            abortedEarly: !!r.abortedEarly,
            abortReason: r.abortReason || null,
            abortFatalCode: r.abortFatalCode || null,
            rescuedSteps: r.rescuedSteps || [],
            prerequisitesCreated: r.prerequisitesCreated || [],
            partsAutoCompleted: r.partsAutoCompleted || [],
            runtimeVerification: r.runtimeVerification
                ? {
                    ok: r.runtimeVerification.ok,
                    wasFixed: !!r.runtimeVerification.wasFixed,
                    errorsCount: (r.runtimeVerification.errors || []).length,
                    screenshots: r.runtimeVerification.checks?.visual?.screenshots || [],
                }
                : null,
            blueprint: r.blueprint ? {
                id: r.blueprint.id,
                parts: (r.blueprint.parts || []).map(p => ({
                    id: p.id, name: p.name, order: p.order,
                })),
                totalChars: r.blueprint.totalChars,
                truncated: r.blueprint.truncated,
                truncatedParts: r.blueprint.truncatedParts,
            } : null,
        };
    }

    reset() {
        if (!this._pausedRuns) this._pausedRuns = new Map();
        this._busy = false;
        this._busyOwner = null;
        this._currentRun = null;
        this._pausedRuns.clear();
        this.metrics = {
            runsTotal: 0, runsCompleted: 0, runsFailed: 0,
            runsPartial: 0, runsNoChanges: 0,
            runsAbortedEarly: 0,
            createRuns: 0, editRuns: 0,
            editFallbacksToCreate: 0,
            manifestUpdates: 0,
            editsApplied: 0, editsRolledBack: 0,
            editsRescued: 0, readsSkipped: 0,
            prerequisitesCreated: 0,
            prerequisitesRepaired: 0,
            partsAutoCompleted: 0,
            stepsExecuted: 0, stepsFailed: 0,
            toolCalls: 0, llmCalls: 0,
            explorationsStarted: 0, explorationsDegraded: 0, exploreReads: 0,
            userAnswersReceived: 0, userAnswerReplans: 0,
            confirmationsRequested: 0, confirmationsGranted: 0,
            confirmationsDenied: 0, confirmationsAutoGranted: 0, pausedRunsExpired: 0,
            architectRuns: 0, architectFallbacks: 0,
            partPlansExecuted: 0, partPlansFailed: 0,
            partsDroppedByBudget: 0,
            projectChangedMidRun: 0,
            orphanPausedRunsDiscarded: 0,
            runtimeVerified: 0,
            runtimeFailed: 0,
            runtimeAutoFixesAttempted: 0,
            runtimeAutoFixesSucceeded: 0,
            runtimeAutoFixesFailed: 0,
            autoFixRuns: 0,
            autoFixSucceeded: 0,
            autoFixFailed: 0,
            assetRefsChecked: 0,
            assetRefsMissing: 0,
            assetRefsRepaired: 0,
            mediaUnreferenced: 0,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            pausedRunsFull: Array.from(this._pausedRuns.entries()).map(([id, p]) => ({
                runId: id,
                kind: p.kind,
                stepIndex: p.stepIndex,
                pendingActionId: p.pendingActionId || null,
                expiresAt: p.expiresAt || null,
                autoConfirmAt: p.autoConfirmAt || null,
                steps: p.steps,
                architectState: p.architectState ? {
                    blueprint: p.architectState.blueprint,
                    partIndex: p.architectState.partIndex,
                    partId: p.architectState.partId,
                    planSteps: p.architectState.planSteps,
                    stepIndex: p.architectState.stepIndex,
                    orderedParts: p.architectState.orderedParts,
                    localReplans: p.architectState.localReplans || 0,
                    editsBeforePart: p.architectState.editsBeforePart ?? null,
                } : null,
                run: {
                    id: p.run.id,
                    task: p.run.task,
                    mode: p.run.mode || 'create',
                    projectId: p.run.projectId || null,
                    projectRoot: p.run.projectRoot || null,
                    projectContext: p.run.projectContext || null,
                    sessionId: p.run.sessionId || null,
                    startedAt: p.run.startedAt,
                    phase: p.run.phase,
                    classification: p.run.classification,
                    exploration: p.run.exploration,
                    plan: p.run.plan,
                    editsApplied: p.run.editsApplied || [],
                    userAnswers: p.run.userAnswers || [],
                    replansUsed: p.run.replansUsed || 0,
                    errors: p.run.errors || [],
                    traceId: p.run.traceId,
                    blueprintId: p.run.blueprintId || null,
                    partsTotal: p.run.partsTotal || 0,
                    partsCompleted: p.run.partsCompleted || 0,
                    partsFailed: p.run.partsFailed || [],
                    truncatedParts: p.run.truncatedParts || [],
                    prerequisitesCreated: p.run.prerequisitesCreated || [],
                    partsAutoCompleted: p.run.partsAutoCompleted || [],
                    abortedEarly: !!p.run.abortedEarly,
                    abortReason: p.run.abortReason || null,
                    planContinuation: p.run.planContinuation || null,
                },
            })),
        };
    }

    importData(data) {
        if (!data || !Array.isArray(data.pausedRunsFull)) return true;
        const now = Date.now();
        let restored = 0;
        let skipped = 0;
        let skippedWrongProject = 0;
        let skippedOrphanAction = 0;

        const currentProjectId = this._currentProjectId();

        for (const p of data.pausedRunsFull) {
            if (!p.runId || !p.run) continue;
            if (p.expiresAt && p.expiresAt <= now) {
                skipped++;
                if (p.pendingActionId) {
                    try { codingToolRegistry.rejectAction(p.pendingActionId, 'expired_on_restore'); } catch (_) {}
                }
                continue;
            }
            if (p.run.projectId && currentProjectId && p.run.projectId !== currentProjectId) {
                skippedWrongProject++;
                continue;
            }
            if (p.pendingActionId && !codingToolRegistry.pendingActions.has(p.pendingActionId)) {
                skippedOrphanAction++;
                this.metrics.orphanPausedRunsDiscarded++;
                _log('warn',
                    `pausedRun ${p.runId} descartado: acción ${p.pendingActionId} ya no existe`
                );
                continue;
            }
            this._pausedRuns.set(p.runId, {
                run: p.run,
                steps: Array.isArray(p.steps) ? p.steps : [],
                stepIndex: Number(p.stepIndex) || 0,
                pendingActionId: p.pendingActionId || null,
                kind: p.kind || 'user_input',
                expiresAt: p.expiresAt || (now + tuning('coding.pausedRunTtlMs', 3600000)),
                autoConfirmAt: p.autoConfirmAt || null,
                architectState: p.architectState
                    ? {
                        ...p.architectState,
                        localReplans: p.architectState.localReplans || 0,
                        editsBeforePart: p.architectState.editsBeforePart ?? null,
                    }
                    : null,
            });
            restored++;
        }
        if (restored > 0 || skipped > 0 || skippedWrongProject > 0 || skippedOrphanAction > 0) {
            _log('info',
                `CodingLoop restaurado · ${restored} runs pausados · ` +
                `${skipped} expirados · ${skippedWrongProject} de otro proyecto · ` +
                `${skippedOrphanAction} con acción huérfana`
            );
        }
        return true;
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        for (const [, p] of this._pausedRuns) {
            try {
                if (p.run?.traceId) reasoningTrace.abortTrace(p.run.traceId, 'emergency');
            } catch (_) {}
            if (p.pendingActionId) {
                try { codingToolRegistry.rejectAction(p.pendingActionId, 'emergency'); } catch (_) {}
            }
        }
        this._pausedRuns.clear();
        this._busy = false;
        this._busyOwner = null;
    }
}

export const codingLoop = new CodingLoop();

export const __testing = {
    _classifyFatalError,
    _isNotFoundError,
    _maxIterations,
    _exploreIndexWaitMs,
    FATAL_SPAWN_CODES,
    FATAL_SANDBOX_CODES,
    WRITE_TOOLS,
};
