// src/conversation/ChatToolRunner.js
// V1.0 — Expone herramientas de consulta y acciones habilitadas al chat.

import { codingToolRegistry } from '../coding/CodingToolRegistry.js';
import path from 'path';
import fs from 'fs';
import { codingLoop } from '../coding/CodingLoop.js';
import { projectMemory } from '../coding/ProjectMemory.js';
import { projectManager } from '../core/ProjectManager.js';
import { databaseManager } from '../core/DatabaseManager.js';
import { editVerifier } from '../coding/EditVerifier.js';
import { projectManifest } from '../coding/ProjectManifest.js';
import { systemCore } from '../core/AgentCore.js';
import { extraTools } from './ChatToolsExtra.js';
import { tuning } from '../config/tuning.js';
import {
    autonomyEnabled,
    ROUTINE_AUTONOMOUS_TOOLS,
    resolveRoutineToolOptions,
} from '../coding/AutonomyPolicy.js';

const EXEC = new Set([
    'terminal_spawn',
    'terminal_write',
    'terminal_read',
    'terminal_list',
    'terminal_kill',
    'run_shell',
    'terminal_run',
]);
const EXEC_CONFIRM = new Set([
    'run_shell',
    'terminal_spawn',
    'terminal_write',
    'terminal_kill',
    'terminal_run',
]);
const SECRETS = new Set(['list_secrets', 'read_env']);

function _chatExecEnabled() {
    if (autonomyEnabled()) return true;
    return tuning('security.chatExecEnabled', process.env.AGENT_CHAT_EXEC === '1') === true;
}

function _chatSecretsEnabled() {
    return tuning('security.chatSecrets', process.env.AGENT_CHAT_SECRETS === '1') === true;
}

// Herramientas del CodingToolRegistry expuestas al chat: read-only o confirmadas.
const DELEGATED = new Set([
    'read_file',
    'write_file',
    'edit_file',
    'edit_file_by_range',
    'delete_file',
    'delete_path',
    'mkdir_dir',
    'touch_file',
    'copy_file',
    'move_file',
    'apply_patch',
    'media_evaluate',
    'image_decode',
    'view_image',
    'image_ocr',
    'image_compare',
    'image_api_health',
    'generate_image',
    'image_generator_generate',
    'save_chat_image',
    'read_recent_files',
    'list_dir',
    'search_code',
    'find_symbol',
    'analyze_project',
    'list_projects',
    'get_active_project',
    'search_project_knowledge',
    'browse_workspace',
    'detect_working_folders',
    'read_url',
    'pexels_search',
    'media_search',
    'optimization_options',
    'list_secrets',
    // FIX(chat-tools): tools de lectura/escritura absoluta y memoria de entorno.
    // Registradas en CodingToolRegistry pero invisibles al chat sin esta entrada.
    'read_file_absolute',
    'write_file_absolute',
    'edit_file_absolute',
    'set_environment',
]);

const PENDING = new Set([
    'download_media',
    'pixabay_agent',
    'apply_optimizations',
    'adopt_project',
    'set_working_paths',
    'switch_project',
]);


function _trunc(s, n) {
    if (s === null || s === undefined) return s;
    const str = typeof s === 'string' ? s : JSON.stringify(s);
    return str.length > n ? str.substring(0, n) + '…[truncado]' : s;
}

function _sanitizeFailureExplanation(explanation) {
    if (!explanation) return null;
    return {
        reason: _trunc(explanation.reason, 600),
        suggestion: _trunc(explanation.suggestion, 1000),
        rootCauseClass: explanation.rootCauseClass || null,
        errorCodes: (explanation.errorCodes || []).slice(0, 12),
        errorCount: explanation.errorCount || 0,
        errors: (explanation.errors || []).slice(0, 12).map(error => ({
            type: error?.type || null,
            file: error?.file || null,
            line: error?.line ?? null,
            code: error?.code || null,
            name: error?.name || null,
            message: _trunc(error?.message, 500),
        })),
        attempts: explanation.attempts || 0,
        perspectivesTried: (explanation.perspectivesTried || []).slice(0, 10),
        filesTouched: (explanation.filesTouched || []).slice(0, 20),
        rawExcerpt: _trunc(explanation.rawExcerpt, 3000) || null,
        nextSteps: (explanation.nextSteps || []).slice(0, 8),
    };
}

// Herramientas propias del chat
const CUSTOM = {
    ...extraTools,
    get_run: {
        schema: {
            type: 'function',
            function: {
                name: 'get_run',
                description: 'Obtiene el detalle completo de un run: status, resolución, partes completadas/fallidas, errores, archivos cambiados. ÚSALO para diagnosticar por qué falló un run.',
                parameters: {
                    type: 'object',
                    properties: {
                        runId: { type: 'string', description: 'ID del run. Ej: run_1794097642464_j53g' },
                    },
                    required: ['runId'],
                },
            },
        },
        execute: async ({ runId }) => {
            if (!runId) return { ok: false, error: 'runId requerido' };

            const activeProjectId = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            const fromMemory = projectMemory.getRecentRuns(500).find(r => r.id === runId) || null;
            const fromDb = await databaseManager.getRun(runId).catch(() => null);

            let pausedInfo = null;
            try {
                const paused = codingLoop._pausedRuns?.get?.(runId) || null;
                if (paused) {
                    pausedInfo = {
                        kind: paused.kind,
                        stepIndex: paused.stepIndex,
                        question: paused.steps?.[paused.stepIndex - 1]?.question || null,
                        createdAt: paused.createdAt || null,
                        hasArchitectState: !!paused.architectState,
                    };
                }
            } catch (_) {}

            let diskVerification = null;
            try {
                const verification = editVerifier.getVerification(runId);
                if (verification) {
                    diskVerification = {
                        ok: verification.ok,
                        summary: _trunc(verification.summary, 600),
                        errorsCount: (verification.errors || []).length,
                        errors: (verification.errors || []).slice(0, 10),
                        errorCodes: verification.errorCodes || [],
                        rawExcerpt: _trunc(verification.rawExcerpt, 3000) || null,
                        regression: verification.regression || null,
                        noConvergence: verification.noConvergence === true,
                    };
                }
            } catch (_) {}

            if (!fromMemory && !fromDb && !pausedInfo && !diskVerification) {
                return {
                    ok: false,
                    error: 'run no encontrado: ' + runId,
                    hint: 'Prueba list_runs para ver los runs recientes del proyecto activo.',
                };
            }

            // Si el run es de otro proyecto, avisar (no devolver datos cruzados)
            const runProjectId = fromMemory?.projectId || null;
            if (runProjectId && activeProjectId && runProjectId !== activeProjectId) {
                return {
                    ok: false,
                    error: 'run pertenece a otro proyecto (' + runProjectId + ', activo: ' + activeProjectId + ')',
                    hint: 'Este run NO es del proyecto actual. Usa list_runs para ver runs del proyecto activo.',
                };
            }

            let resolution = fromMemory?.resolution || null;
            if (fromDb?.resolution) {
                try {
                    resolution = typeof fromDb.resolution === 'string'
                        ? JSON.parse(fromDb.resolution)
                        : fromDb.resolution;
                } catch (_) {}
            }

            const sanitizeResolution = (res) => {
                if (!res) return null;
                return {
                    status: res.status,
                    message: _trunc(res.message, 600),
                    abortReason: res.abortReason || null,
                    abortedEarly: res.abortedEarly === true,
                    noChanges: res.noChanges === true || undefined,
                    nextSteps: Array.isArray(res.nextSteps)
                        ? res.nextSteps.slice(0, 8).map(s => _trunc(s, 400))
                        : [],
                    explanation: _sanitizeFailureExplanation(res.explanation),
                    perspectivesTried: (res.runtimeVerification?.perspectivesTried
                        || res.explanation?.perspectivesTried || []).slice(0, 10),
                    warnings: Array.isArray(res.warnings)
                        ? res.warnings.slice(0, 10).map(w => ({
                            path: w?.path,
                            reason: w?.reason,
                            step: w?.step,
                        }))
                        : [],
                    strategy: res._strategy || null,
                    strategyReason: _trunc(res._strategyReason, 300),
                    partsTotal: res.partsTotal,
                    partsCompleted: res.partsCompleted,
                    partsFailed: (res.partsFailed || []).map(p => ({
                        id: p.id, name: p.name,
                        reason: p.reason,
                        detail: _trunc(p.detail, 400),
                    })),
                    truncatedParts: (res.truncatedParts || []).map(p => ({ id: p.id, name: p.name })),
                    filesChanged: (res.filesChanged || []).slice(0, 60),
                    errors: (res.errors || []).slice(0, 10).map(e => ({
                        source: e.source || null,
                        partName: e.partName || null,
                        type: e.type || null,
                        file: e.file || null,
                        line: e.line ?? null,
                        code: e.code || null,
                        name: e.name || null,
                        reason: e.reason || null,
                        error: _trunc(e.error, 600),
                    })),
                    failedSteps: (res.failedSteps || []).slice(0, 8),
                    verification: res.verification ? {
                        ok: res.verification.ok,
                        summary: _trunc(res.verification.summary, 600),
                        errorsCount: res.verification.errorsCount
                            ?? (res.verification.errors || []).length,
                        errors: (res.verification.errors || []).slice(0, 10),
                        errorCodes: (res.verification.errorCodes || []).slice(0, 12),
                        tests: res.verification.tests || null,
                        rawExcerpt: _trunc(res.verification.rawExcerpt, 3000) || null,
                        regression: res.verification.regression || null,
                        noConvergence: res.verification.noConvergence === true,
                        wasFixed: res.verification.wasFixed === true,
                    } : null,
                    autoFix: (res.autoFixResult || res.autoFixRuns != null) ? {
                        runs: res.autoFixRuns || 0,
                        succeeded: res.autoFixSucceeded || 0,
                        failed: res.autoFixFailed || 0,
                        lastReason: res.autoFixResult?.reason || null,
                        lastError: _trunc(res.autoFixResult?.error, 400),
                    } : null,
                    runtimeVerification: res.runtimeVerification ? {
                        ok: res.runtimeVerification.ok,
                        wasFixed: res.runtimeVerification.wasFixed,
                        skipped: res.runtimeVerification.skipped === true,
                        errorsCount: res.runtimeVerification.errorsCount,
                        httpChecks: res.runtimeVerification.httpChecks,
                        repairCycle: res.runtimeVerification.repairCycle ? {
                            enabled: res.runtimeVerification.repairCycle.enabled,
                            perspectiveLevel: res.runtimeVerification.repairCycle.perspectiveLevel,
                            lastError: _trunc(res.runtimeVerification.repairCycle.lastError, 400),
                            history: (res.runtimeVerification.repairCycle.history || [])
                                .slice(-10)
                                .map(item => ({
                                    attempt: item.attempt,
                                    perspectiveLevel: item.perspectiveLevel,
                                    perspectiveId: item.perspectiveId,
                                    delta: item.delta,
                                })),
                        } : null,
                        explanation: _sanitizeFailureExplanation(res.runtimeVerification.explanation),
                        errors: (res.runtimeVerification.errors || []).slice(0, 5).map(e => ({
                            type: e?.type,
                            message: _trunc(e?.message, 400),
                        })),
                    } : null,
                    timings: res.timings || null,
                };
            };

            return {
                ok: true,
                runId,
                fromDatabase: fromDb ? {
                    status: fromDb.status,
                    task: _trunc(fromDb.task, 300),
                    startedAt: fromDb.started_at,
                    endedAt: fromDb.ended_at,
                    iterations: fromDb.iterations,
                    durationMs: fromDb.duration_ms,
                    resolution: sanitizeResolution(resolution),
                } : null,
                fromMemory: fromMemory ? {
                    status: fromMemory.status,
                    filesChangedCount: (fromMemory.filesChanged || []).length,
                    iterations: fromMemory.iterations,
                    durationMs: fromMemory.durationMs,
                } : null,
                paused: pausedInfo,
                diskVerification,
                projectId: fromMemory?.projectId || null,
            };
        },
    },

    list_runs: {
        schema: {
            type: 'function',
            function: {
                name: 'list_runs',
                description: 'Lista los runs recientes con su status. Útil para ver el historial y saber cuál consultar.',
                parameters: {
                    type: 'object',
                    properties: {
                        limit: { type: 'number', description: 'Cuántos runs devolver (1-50). Default 10.' },
                    },
                    required: [],
                },
            },
        },
        execute: async ({ limit = 10 }) => {
            const n = Math.min(50, Math.max(1, Number(limit) || 10));
            const activeProjectId = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            const fromMemory = (projectMemory.getRecentRuns(n * 3) || []).filter(r => !r.projectId || r.projectId === activeProjectId).slice(0, n);
            const fromDbAll = await databaseManager.getRuns(n * 3).catch(() => []);
            const fromDb = (fromDbAll || []).slice(0, n);

            const map = new Map();
            for (const r of fromMemory) {
                map.set(r.id, {
                    runId: r.id,
                    task: _trunc(r.task, 150),
                    status: r.status,
                    startedAt: r.startedAt,
                    durationMs: r.durationMs,
                    filesChangedCount: (r.filesChanged || []).length,
                });
            }
            for (const r of fromDb) {
                const id = r.run_id;
                const existing = map.get(id);
                map.set(id, {
                    runId: id,
                    task: _trunc(r.task, 150),
                    status: r.status,
                    startedAt: r.started_at,
                    durationMs: r.duration_ms,
                    filesChangedCount: existing?.filesChangedCount ?? null,
                });
            }
            // FIX 3: ageHuman para que el LLM sepa cual es el mas reciente
            const _fmtAge = (ms) => {
                if (!ms || ms < 0) return null;
                if (ms < 60000) return 'hace ' + Math.floor(ms / 1000) + 's';
                if (ms < 3600000) return 'hace ' + Math.floor(ms / 60000) + 'min';
                if (ms < 86400000) return 'hace ' + Math.floor(ms / 3600000) + 'h';
                return 'hace ' + Math.floor(ms / 86400000) + 'd';
            };
            const _now = Date.now();
            const _withAge = [...map.values()].map(r => ({
                ...r,
                ageHuman: r.startedAt ? _fmtAge(_now - r.startedAt) : null,
            }));
            return { ok: true, count: _withAge.length, runs: _withAge };
        },
    },

    get_active_run: {
        schema: {
            type: 'function',
            function: {
                name: 'get_active_run',
                description: 'Estado del run activo AHORA: fase, partes completadas, si está pausado, pregunta pendiente. Úsalo para "¿qué está haciendo?" o "¿por qué está pausado?".',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            const loopState = codingLoop.getState();
            const currentRun = codingLoop.getCurrentRunSummary();
            return {
                ok: true,
                busy: loopState.busy,
                currentRunId: loopState.currentRunId,
                phase: loopState.currentPhase,
                mode: loopState.currentMode,
                partsTotal: loopState.partsTotal,
                partsCompleted: loopState.partsCompleted,
                currentPartId: loopState.currentPartId,
                currentRun: currentRun ? {
                    id: currentRun.id,
                    task: _trunc(currentRun.task, 300),
                    phase: currentRun.phase,
                    partsTotal: currentRun.partsTotal,
                    partsCompleted: currentRun.partsCompleted,
                    abortedEarly: currentRun.abortedEarly,
                    abortReason: currentRun.abortReason,
                } : null,
                pausedRuns: (loopState.pausedRuns || []).map(p => ({
                    runId: p.runId,
                    kind: p.kind,
                    question: _trunc(p.question, 500),
                    pendingActionId: p.pendingActionId,
                    expiresAt: p.expiresAt,
                    partId: p.partId,
                })),
            };
        },
    },

    get_run_verification: {
        schema: {
            type: 'function',
            function: {
                name: 'get_run_verification',
                description: 'Errores runtime exactos de un run: archivos, líneas, columnas, stderr. ÚSALO para diagnosticar por qué falló el runtime auto-fix o el servidor.',
                parameters: {
                    type: 'object',
                    properties: {
                        runId: { type: 'string', description: 'ID del run (opcional — si falta, usa el último run del proyecto)' },
                    },
                    required: [],
                },
            },
        },
        execute: async ({ runId }) => {
            // Fallback: si no hay runId, usar el último run del proyecto
            let _targetRunId = runId;
            if (!_targetRunId) {
                const _activePid = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
                const _recent = (projectMemory.getRecentRuns(10) || []).filter(r => !r.projectId || r.projectId === _activePid);
                if (_recent.length > 0) _targetRunId = _recent[0].id;
                else {
                    const _all = projectMemory.getRecentRuns(10) || [];
                    if (_all.length > 0) _targetRunId = _all[0].id;
                }
                if (!_targetRunId) return { ok: false, error: 'no hay runId y no hay runs recientes' };
            }
            runId = _targetRunId;
            // STALE-RUNID-CHECK: si el runId es >1h y hay uno <10min, avisar
            try {
                const _activePidS = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
                const _recentS = (projectMemory.getRecentRuns(10) || []).filter(r => !r.projectId || r.projectId === _activePidS);
                const _latestS = _recentS[0];
                const _requestedS = _recentS.find(r => r.id === runId);
                if (_latestS && _requestedS && _requestedS.id !== _latestS.id && _requestedS.startedAt && _latestS.startedAt) {
                    const _reqAgeMs = Date.now() - _requestedS.startedAt;
                    const _latAgeMs = Date.now() - _latestS.startedAt;
                    if (_reqAgeMs > 3600000 && _latAgeMs < 600000) {
                        const _reqMin = Math.round(_reqAgeMs / 60000);
                        const _latMin = Math.round(_latAgeMs / 60000);
                        return {
                            ok: false,
                            error: 'stale_runId',
                            requestedRunId: runId,
                            requestedAgeMin: _reqMin,
                            latestRunId: _latestS.id,
                            latestAgeMin: _latMin,
                            hint: 'El run ' + runId + ' es de hace ' + _reqMin + 'min. El mas reciente es ' + _latestS.id + ' (hace ' + _latMin + 'min). Si el usuario preguntaba por el ULTIMO run, usa ' + _latestS.id + '. Si preguntaba por uno especifico, confirma con el usuario.',
                        };
                    }
                }
            } catch (_) {}
            const activeProjectId = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            // FIX 2: detectar si el runId es viejo y hay uno mas reciente
            let staleWarning = null;
            try {
                const _runInfo = (projectMemory.getRecentRuns(50) || []).find(r => r.id === runId);
                if (_runInfo && _runInfo.startedAt) {
                    const _ageMs = Date.now() - _runInfo.startedAt;
                    if (_ageMs > 3600000) {
                        const _others = (projectMemory.getRecentRuns(5) || []).filter(r => r.id !== runId && r.startedAt > _runInfo.startedAt);
                        if (_others.length > 0) {
                            const _ageH = (_ageMs / 3600000).toFixed(1);
                            const _recentMin = ((Date.now() - _others[0].startedAt) / 60000).toFixed(0);
                            staleWarning = 'El runId ' + runId + ' es de hace ' + _ageH + 'h. El run mas reciente es ' + _others[0].id + ' (hace ' + _recentMin + 'min). Si el usuario preguntaba por el ultimo run, verifica con list_runs.';
                        }
                    }
                }
            } catch (_) {}
            const runFromMemory = projectMemory.getRecentRuns(500).find(r => r.id === runId);
            const runProjectId = runFromMemory?.projectId || null;
            if (runProjectId && activeProjectId && runProjectId !== activeProjectId) {
                return {
                    ok: false,
                    error: 'run de otro proyecto (activo: ' + activeProjectId + ')',
                    hint: 'Pide al usuario el runId correcto o usa list_runs.',
                };
            }
            let v = null;
            try { v = editVerifier.getVerification(runId); } catch (_) {}
            let storedResolution = runFromMemory?.resolution || null;
            try {
                const dbRun = await databaseManager.getRun(runId).catch(() => null);
                if (dbRun?.resolution) {
                    storedResolution = typeof dbRun.resolution === 'string'
                        ? JSON.parse(dbRun.resolution)
                        : dbRun.resolution;
                }
            } catch (_) {}

            // Fallback 1: DB (agent_runs.resolution)
            if (!v) {
                try {
                    if (storedResolution) {
                        const res = storedResolution;
                        if (res && res.runtimeVerification && (res.runtimeVerification.errorsCount > 0 || (res.errors && res.errors.length > 0))) {
                            v = {
                                ok: res.runtimeVerification.ok,
                                wasFixed: res.runtimeVerification.wasFixed,
                                errorsCount: res.runtimeVerification.errorsCount || (res.errors || []).length,
                                errors: (res.errors || []).map(e => ({
                                    type: e.type || e.reason || 'unknown',
                                    message: e.message || e.error || '',
                                    file: e.file || null,
                                    line: e.line || null,
                                    column: e.column || null,
                                })),
                                repairCycle: res.runtimeVerification.repairCycle || null,
                                explanation: res.runtimeVerification.explanation || res.explanation || null,
                                source: 'from_db_resolution',
                            };
                            console.log('[tools] get_run_verification DB fallback OK: ' + runId);
                        } else if (res && Array.isArray(res.errors) && res.errors.length > 0) {
                            v = {
                                ok: false,
                                errorsCount: res.errors.length,
                                errors: res.errors.map(e => ({
                                    type: e.type || e.reason || 'unknown',
                                    message: e.message || e.error || '',
                                    file: e.file || null,
                                    line: e.line || null,
                                })),
                                repairCycle: res.runtimeVerification?.repairCycle || null,
                                explanation: res.runtimeVerification?.explanation || res.explanation || null,
                                source: 'from_db_errors',
                            };
                            console.log('[tools] get_run_verification DB (errors) fallback OK: ' + runId);
                        } else if (res?.explanation) {
                            v = {
                                ok: false,
                                errors: [],
                                errorsCount: res.explanation.errorCount || 0,
                                repairCycle: res.runtimeVerification?.repairCycle || null,
                                explanation: res.explanation,
                                source: 'from_db_explanation',
                            };
                        }
                    }
                } catch (_) {}
            }

            // Fallback 2: disco (.aether/verifications/<runId>.json)
            if (!v) {
                try {
                    const projects = projectManager.list?.() || [];
                    for (const p of projects) {
                        if (!p.path) continue;
                        const candidate = path.join(p.path, '.aether', 'verifications', runId + '.json');
                        if (fs.existsSync(candidate)) {
                            try {
                                v = JSON.parse(fs.readFileSync(candidate, 'utf8'));
                                v.source = 'from_disk';
                                console.log('[tools] get_run_verification disk fallback OK: ' + runId);
                                break;
                            } catch (_) {}
                        }
                    }
                } catch (_) {}
            }

            if (!v) {
                // FIX-M: si no hay verificación guardada, consultar el estado actual del proyecto.
                try {
                    const _liveVerify = await extraTools.verify_project_now.execute({});
                    if (_liveVerify && _liveVerify.ok && Array.isArray(_liveVerify.errors) && _liveVerify.errors.length > 0) {
                        return {
                            ok: true,
                            found: true,
                            source: 'verify_project_now_fallback',
                            runId,
                            note: `No hay verificación guardada del run ${runId}, pero el proyecto ACTUAL tiene ${_liveVerify.errors.length} error(es).`,
                            runtimeOk: false,
                            wasFixed: false,
                            errorsCount: _liveVerify.errors.length,
                            errors: _liveVerify.errors.map(e => ({
                                type: e.type,
                                message: String(e.message || '').substring(0, 800),
                                file: e.file || null,
                                line: e.line || null,
                                column: e.column || null,
                                code: e.code || null,
                            })),
                            errorFiles: _liveVerify.errorFiles || {},
                        };
                    }
                } catch (_) {}

                const dbg = {
                    recentRuns: (projectMemory.getRecentRuns(5) || []).map(r => r.id),
                    projectPaths: (projectManager.list?.() || []).map(p => ({ id: p.id, path: p.path })),
                };
                return {
                    ok: true, found: false, runId,
                    message: 'sin verificación runtime (cache, DB y disco fallaron)',
                    debug: dbg,
                };
            }
            return {
                ok: true,
                found: true,
                runId,
                _staleRunWarning: staleWarning || undefined,
                runtimeOk: v.ok,
                wasFixed: v.wasFixed,
                durationMs: v.durationMs,
                repairCycle: v.repairCycle || null,
                explanation: _sanitizeFailureExplanation(
                    v.explanation || storedResolution?.explanation
                ),
                perspectivesTried: v.repairCycle?.history?.map(item => item.perspectiveLevel)
                    || storedResolution?.runtimeVerification?.perspectivesTried
                    || v.explanation?.perspectivesTried
                    || [],
                errorsCount: (v.errors || []).length,
                errors: (v.errors || []).slice(0, 20).map(e => ({
                    type: e.type,
                    message: _trunc(e.message, 800),
                    file: e.file || null,
                    line: e.line || null,
                    column: e.column || null,
                    code: e.code || null,
                    stderr: e.stderr ? _trunc(e.stderr, 800) : null,
                })),
                checks: {
                    staticImports: v.checks?.staticImports ? {
                        ok: v.checks.staticImports.ok,
                        checked: v.checks.staticImports.checked,
                        missing: (v.checks.staticImports.missing || []).slice(0, 10),
                    } : null,
                    install: v.checks?.install ? {
                        ok: v.checks.install.ok,
                        stderr: v.checks.install.stderr ? _trunc(v.checks.install.stderr, 500) : null,
                    } : null,
                    serverStartup: v.checks?.serverStartup ? {
                        ok: v.checks.serverStartup.ok,
                        error: v.checks.serverStartup.error,
                        stderr: v.checks.serverStartup.stderr ? _trunc(v.checks.serverStartup.stderr, 800) : null,
                    } : null,
                    http: v.checks?.http ? {
                        ok: v.checks.http.ok,
                        checks: (v.checks.http.checks || []).map(c => ({
                            url: c.url, status: c.status, ok: c.ok, error: c.error,
                        })),
                    } : null,
                },
            };
        },
    },

    get_system_diagnostics: {
        schema: {
            type: 'function',
            function: {
                name: 'get_system_diagnostics',
                description: 'Estado general del sistema: proyectos, archivos indexados, runs totales/failed, estado del LLM. Útil para vista general.',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            const pm = projectMemory.getState();
            const loop = codingLoop.getState();
            return {
                ok: true,
                projectsCount: (projectManager.list?.() || []).length,
                activeProjectId: projectManager.isInitialized?.() ? projectManager.getActiveId() : null,
                filesIndexed: pm.indexedFiles || 0,
                systemBusy: codingLoop.isBusy(),
                phase: systemCore.systemState?.phase || 'idle',
                runs: {
                    total: loop.metrics?.runsTotal || 0,
                    completed: loop.metrics?.runsCompleted || 0,
                    failed: loop.metrics?.runsFailed || 0,
                    partial: loop.metrics?.runsPartial || 0,
                },
                pausedRunsCount: (loop.pausedRuns || []).length,
            };
        },
    },

    get_project_manifest: {
        schema: {
            type: 'function',
            function: {
                name: 'get_project_manifest',
                description: 'Manifest del proyecto activo: features implementadas, stack, runs, notas. Útil para saber qué ya está construido.',
                parameters: { type: 'object', properties: {}, required: [] },
            },
        },
        execute: async () => {
            if (!projectManager.isInitialized?.()) {
                return { ok: false, error: 'projectManager no inicializado' };
            }
            const id = projectManager.getActiveId();
            const root = projectManager.getActiveRoot();
            const m = projectManifest.load(id, root);
            if (!m) {
                return { ok: true, found: false, projectId: id, message: 'proyecto activo sin manifest' };
            }
            return {
                ok: true,
                found: true,
                projectId: id,
                userTask: _trunc(m.userTask, 500),
                detectedDomain: m.detectedDomain,
                stack: m.stack,
                featuresCount: (m.features || []).length,
                features: (m.features || []).slice(-30).map(f => ({
                    id: f.id, name: f.name,
                    filesCount: (f.files || []).length,
                    addedAt: f.addedAt,
                })),
                runsCount: (m.runs || []).length,
                lastRunAt: m.lastRunAt,
                notes: (m.notes || []).slice(-10),
            };
        },
    },
};

class ChatToolRunner {
    constructor() {
        this._initialized = false;
        this.metrics = { calls: 0, byTool: {} };
    }

    async initialize() {
        this._initialized = true;
    }

    getToolSchemas() {
        const schemas = [];
        const execOn = _chatExecEnabled();
        const secretsOn = _chatSecretsEnabled();
        const all = codingToolRegistry.getToolSchemas();
        for (const t of all) {
            if (!t || !t.function) continue;
            const name = t.function.name;
            if (EXEC.has(name)) {
                if (execOn) schemas.push(t);
                continue;
            }
            if (SECRETS.has(name)) {
                if (secretsOn) schemas.push(t);
                continue;
            }
            if (DELEGATED.has(name) || PENDING.has(name)
                || (autonomyEnabled() && ROUTINE_AUTONOMOUS_TOOLS.has(name))) schemas.push(t);
        }
        for (const spec of Object.values(CUSTOM)) {
            const name = spec.schema.function.name;
            if (EXEC.has(name) && !execOn) continue;
            if (SECRETS.has(name) && !secretsOn) continue;
            schemas.push(spec.schema);
        }
        return schemas;
    }

    async execute(name, params = {}) {
        this.metrics.calls++;
        this.metrics.byTool[name] = (this.metrics.byTool[name] || 0) + 1;

        try {
            if (EXEC.has(name)) {
                if (!_chatExecEnabled()) {
                    return {
                        ok: false,
                        error: 'chat_exec_disabled',
                        hint: 'Define AGENT_CHAT_EXEC=1 (o security.chatExecEnabled) para dar terminal a Aether.',
                    };
                }
                if (EXEC_CONFIRM.has(name)) {
                    const opts = resolveRoutineToolOptions(name);
                    const result = await codingToolRegistry.execute(name, params, opts);
                    return result?.pending
                        ? { ...result, hint: `Confirma con POST /api/tools/confirm/${result.actionId}` }
                        : result;
                }
                if (CUSTOM[name]) return await CUSTOM[name].execute(params);
                return await codingToolRegistry.execute(name, params, { _confirmed: true });
            }
            if (SECRETS.has(name)) {
                if (!_chatSecretsEnabled()) {
                    return {
                        ok: false,
                        error: 'chat_secrets_disabled',
                        hint: 'Define AGENT_CHAT_SECRETS=1 (o security.chatSecrets) para leer .env/credenciales.',
                    };
                }
                return await codingToolRegistry.execute(name, params, { _confirmed: true });
            }
            if (autonomyEnabled() && ROUTINE_AUTONOMOUS_TOOLS.has(name)) {
                return await codingToolRegistry.execute(name, params, { _confirmed: true });
            }
            if (CUSTOM[name]) {
                return await CUSTOM[name].execute(params);
            }
            if (PENDING.has(name)) {
                return await codingToolRegistry.execute(name, params, { _autoConfirm: true });
            }
            if (DELEGATED.has(name)) {
                return await codingToolRegistry.execute(name, params, { _confirmed: true });
            }
            return { ok: false, error: 'herramienta no disponible en chat: ' + name };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    getState() {
        return { initialized: this._initialized, metrics: { ...this.metrics } };
    }
}

export const chatToolRunner = new ChatToolRunner();
