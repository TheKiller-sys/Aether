// src/coding/AutoFixer.js
// V1.0 — Iterative auto-fix loop, targeting one diagnosed error at a time.

import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { tuning } from '../config/tuning.js';
import { systemCore } from '../core/AgentCore.js';
import { blackboard } from '../core/Blackboard.js';
import { projectMemory } from './ProjectMemory.js';
import { editPlanner } from './EditPlanner.js';
import { editVerifier } from './EditVerifier.js';
import { buildSandboxEnv, readFileSafe } from './sandbox.js';
import { createRepairContract, REPAIR_STATES } from './RepairContract.js';
import { redactSecrets } from './SecretPolicy.js';
import { resolveTsc, tscCommand, isTscUnavailable } from './runtime/tscResolver.js';
import { logOnce } from '../core/logOnce.js';
import { spawnPlatform, killTree } from '../core/processSpawn.js';
import {
    isRuntimeProjectType,
    isServerProjectType,
    resolveBuildCheck,
} from './LanguageProfiles.js';

function _log(level, msg) {
    try { systemCore.logSystem(`[autofix] ${msg}`, level); } catch (_) {}
}

function _errorSignature(error) {
    return {
        code: error.code || error.type || '?',
        file: error.file || null,
        line: error.line || null,
        message: String(error.message || '').substring(0, 120),
    };
}

function _computeErrorDelta(before, after) {
    const beforeSigs = new Set(before.map(error => `${error.file}:${error.line}:${error.code}`));
    const afterSigs = new Set(after.map(error => `${error.file}:${error.line}:${error.code}`));
    const same = beforeSigs.size === afterSigs.size
        && [...beforeSigs].every(signature => afterSigs.has(signature));
    if (same) return 'same';
    if (afterSigs.size === 0) return beforeSigs.size === 0 ? 'same' : 'fixed';
    const added = [...afterSigs].some(signature => !beforeSigs.has(signature));
    const removed = [...beforeSigs].some(signature => !afterSigs.has(signature));
    if (added && !removed) return 'worsened';
    if (removed && !added) return 'improved';
    return 'changed';
}

function _hashEditBatch(steps) {
    const parts = steps
        .filter(step => step.kind === 'edit' || step.kind === 'write')
        .map(step => `${step.kind}:${step.path}:${step.old || step.content || ''}:${step.new || ''}`)
        .sort();
    return createHash('sha1').update(parts.join('|')).digest('hex').substring(0, 16);
}

function _summarizeEditBatch(steps) {
    return steps
        .filter(step => step.kind === 'edit' || step.kind === 'write' || step.kind === 'delete')
        .map(step => {
            if (step.kind === 'edit') {
                return `edit ${step.path}: "${String(step.old || '').substring(0, 40)}" → "${String(step.new || '').substring(0, 40)}"`;
            }
            if (step.kind === 'write') {
                return `write ${step.path} (${String(step.content || '').length} chars)`;
            }
            if (step.kind === 'delete') return `delete ${step.path}`;
            return `${step.kind} ${step.path || ''}`;
        })
        .join('; ');
}

function _deltaLabel(delta) {
    switch (delta) {
        case 'fixed': return '✅ RESUELTO';
        case 'improved': return '📉 mejoró (menos errores)';
        case 'worsened': return '📈 EMPEORÓ (más errores)';
        case 'changed': return '🔄 cambió (error distinto)';
        case 'same': return '❌ SIN CAMBIO (mismo error)';
        default: return delta;
    }
}

// FIX-GUARDRAIL: archivos fundacionales que no deben editarse por auto-fix
// sin instrucción explícita del usuario.
const FOUNDATIONAL_FILES = new Set([
    'package.json',
    'tsconfig.json',
    'next.config.js',
    'next.config.mjs',
    'next.config.ts',
    'vite.config.js',
    'vite.config.ts',
    'postcss.config.js',
    'tailwind.config.js',
    'svelte.config.js',
    'server.js',
    'server.ts',
    'index.js',
]);

const PKG_FORBIDDEN_SCRIPT_KEYS = new Set(['start', 'dev', 'serve', 'preview']);

function _isFrameworkFile(rel) {
    const p = String(rel || '').replace(/\\/g, '/');
    return /^(app|src|components|pages|lib|hooks|types)\//.test(p);
}

function _runProcess(command, args, cwd, timeoutMs) {
    return new Promise((resolve) => {
        let out = '';
        let err = '';
        let child = null;
        let settled = false;
        let timedOut = false;
        let timer = null;                      // declarado antes de `finish` (evita TDZ)
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve({ ...result, out, err, timedOut });
        };

        try {
            child = spawnPlatform(command, args, {
                cwd,
                env: buildSandboxEnv(),
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (error) {
            finish({ code: -1, error: error.message });
            return;
        }

        timer = setTimeout(() => {
            timedOut = true;
            killTree(child.pid, 'SIGTERM');
            const killTimer = setTimeout(() => killTree(child.pid, 'SIGKILL'), 2000);
            killTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();

        child.stdout.on('data', data => { out += data.toString('utf8'); });
        child.stderr.on('data', data => { err += data.toString('utf8'); });
        child.on('error', error => finish({ code: -1, error: error.message }));
        child.on('close', code => finish({ code: code ?? -1 }));
    });
}

class AutoFixer {
    constructor() {
        this.metrics = {
            fixes: 0,
            iterations: 0,
            fixed: 0,
            failed: 0,
            blacklisted: 0,
            noTarget: 0,
            convergenceStops: 0,
        };
    }

    async fix(opts = {}) {
        const {
            run,
            projectRoot,
            projectType = 'web_app',
            stack = {},
            executor,
            initialErrors = null,
            additionalErrors = null,
            onEvent = () => {},
            maxIterations = tuning('coding.autoFixMaxIterations', 8),
            maxAttemptsPerFile = tuning('coding.autoFixMaxAttemptsPerFile', 3),
            convergenceThreshold = tuning('coding.autoFixConvergenceThreshold', 2),
        } = opts;

        const contract = run?.repairContract || createRepairContract({
            description: run?.task || '',
            files: Array.isArray(initialErrors)
                ? [...new Set(initialErrors.map(error => error?.file).filter(Boolean))]
                : [],
            evidence: Array.isArray(initialErrors) ? initialErrors : [],
            createdBy: 'AutoFixer',
        });
        const finish = result => {
            contract.verification.finalState = result.ok
                ? REPAIR_STATES.VERIFIED
                : REPAIR_STATES.IN_PROGRESS;
            contract.verification.testsFailed = result.remainingErrors || [];
            contract.reasoning.observations.push(...(result.errorsHistory || []));
            contract.reasoning.evidence.push(...(result.errorsHistory || []));
            contract.reasoning.hypotheses.push(...(result.history || []).map(item => ({
                text: item.error || item.plan || 'reparación propuesta',
                state: result.ok ? 'confirmed' : 'hypothesis',
            })));
            if (result.ok) {
                contract.reasoning.confirmations.push({
                    text: 'Las verificaciones de auto-reparación finalizaron sin errores.',
                    at: Date.now(),
                });
            } else if (result.remainingErrors?.length) {
                contract.reasoning.refutations.push({
                    text: `${result.remainingErrors.length} error(es) permanecen tras la reparación.`,
                    at: Date.now(),
                });
            }
            for (const refutation of contract.reasoning.refutations) {
                projectMemory.saveExperience({
                    projectId: run?.projectId || null,
                    type: 'hypothesis_refuted',
                    context: contract.problem.description,
                    outcome: result.reason,
                    rootCause: refutation.text,
                    at: refutation.at || Date.now(),
                });
            }
            contract.provenance.updatedAt = Date.now();
            result.repairContract = contract;
            if (run) run.repairContract = contract;
            return result;
        };

        if (!run || !projectRoot || typeof executor !== 'function') {
            return finish(this._result(false, 'invalid_args', 0, [], [], [], []));
        }

        this.metrics.fixes++;
        const startedAt = Date.now();
        const history = [];
        const errorsHistory = [];
        const attempts = new Map();
        const blacklist = new Set();
        const _readHistory = [];
        const failedAttempts = [];
        let iterations = 0;
        let currentLevel = 'tsc';
        let pendingInitialErrors = Array.isArray(initialErrors) && initialErrors.length > 0
            ? initialErrors
            : null;
        let lastSignature = '';
        let stuckCount = 0;

        _log('info',
            `run ${run.id}: autofix START · maxIter=${maxIterations} · ` +
            `maxAttemptsPerFile=${maxAttemptsPerFile}`
        );

        while (iterations < maxIterations) {
            iterations++;
            this.metrics.iterations++;

            let errors;
            try {
                if (pendingInitialErrors) {
                    errors = pendingInitialErrors;
                    pendingInitialErrors = null;
                } else {
                    errors = await this._collectErrors({
                        projectRoot, projectType, stack, level: currentLevel, run,
                    });
                }
                if (typeof additionalErrors === 'function' && !pendingInitialErrors) {
                    const extra = await additionalErrors();
                    if (Array.isArray(extra)) errors.push(...extra);
                }
            } catch (error) {
                return finish(this._result(false, 'collect_throw', iterations, history, errorsHistory, [], [...blacklist], error.message));
            }

            errorsHistory.push({
                iter: iterations,
                level: currentLevel,
                count: errors.length,
                files: [...new Set(errors.map(error => error.file).filter(Boolean))],
            });

            if (errors.length === 0) {
                if (currentLevel === 'tsc') {
                    currentLevel = 'build';
                    onEvent('coding_autofix_level_up', { runId: run.id, from: 'tsc', to: 'build' });
                    _log('info', `run ${run.id}: tsc limpio → escalando a build`);
                    continue;
                }
                if (currentLevel === 'build') {
                    currentLevel = 'runtime';
                    onEvent('coding_autofix_level_up', { runId: run.id, from: 'build', to: 'runtime' });
                    _log('info', `run ${run.id}: build limpio → escalando a runtime`);
                    continue;
                }
                _log('info',
                    `run ${run.id}: autofix OK · ${iterations - 1} iteraciones · ` +
                    `${((Date.now() - startedAt) / 1000).toFixed(1)}s`
                );
                return finish(this._result(true, 'all_fixed', iterations, history, errorsHistory, [], [...blacklist]));
            }

            if (currentLevel === 'tsc' && errors.length > 0 && errors.every(error => !error.file) &&
                fs.existsSync(path.join(projectRoot, 'package.json'))) {
                currentLevel = 'build';
                onEvent('coding_autofix_level_up', {
                    runId: run.id, from: 'tsc', to: 'build', reason: 'tsc_sin_archivo',
                });
                _log('info', `run ${run.id}: tsc sin errores atribuibles → escalando a build`);
                continue;
            }

            const available = errors.filter(error => !error.file || !blacklist.has(error.file));
            if (available.length === 0) {
                _log('warn', `run ${run.id}: todos los errores son de archivos blacklisted`);
                return finish(this._result(false, 'all_blacklisted', iterations, history, errorsHistory, errors, [...blacklist]));
            }

            const signature = this._signature(available);
            if (signature === lastSignature) {
                stuckCount++;
                if (stuckCount >= convergenceThreshold) {
                    this.metrics.convergenceStops++;
                    _log('warn', `run ${run.id}: SIN CONVERGENCIA → STOP`);
                    return finish(this._result(false, 'no_convergence', iterations, history, errorsHistory, available, [...blacklist]));
                }
            } else {
                stuckCount = 0;
                lastSignature = signature;
            }

            const target = this._pickTarget(available, blacklist);
            if (!target) {
                this.metrics.noTarget++;
                const withoutFile = available.filter(error => !error.file).length;
                _log('warn',
                    `run ${run.id}: ningún error tiene un archivo concreto asignable ` +
                    `(sin_file=${withoutFile}/${available.length}; ` +
                    `tipos=${[...new Set(available.map(error => error.type || error.code || '?'))].slice(0, 8).join(',')})`
                );
                return finish(this._result(false, 'no_target', iterations, history, errorsHistory, available, [...blacklist]));
            }

            const rootCauseHypothesis = {
                text: String(target.message || target.code || 'error detectado').substring(0, 1000),
                confidence: 0.5,
                state: 'hypothesis',
                provenance: 'AutoFixer',
            };
            blackboard.write('diagnosis', 'rootCause', rootCauseHypothesis, 'AutoFixer');
            contract.reasoning.hypotheses.push(rootCauseHypothesis);

            let prompt = await this._buildFocusedPrompt({
                target,
                allErrors: available,
                projectRoot,
                attemptsSoFar: attempts.get(target.file) || 0,
                readHistory: _readHistory,
                failedAttempts,
            });
            if (target.code === 'BUILD_FAIL' && target._logPath) {
                prompt += '\n\nEl build falló pero el parser no atribuyó archivo. ' +
                    `Lee primero ${target._logPath} (step kind="read" con path "${target._logPath}") ` +
                    `y luego ${target.file}.`;
            }
            const attemptForFile = (attempts.get(target.file) || 0) + 1;
            onEvent('coding_autofix_iteration_started', {
                runId: run.id,
                iteration: iterations,
                maxIterations,
                level: currentLevel,
                targetFile: target.file,
                targetLine: target.line,
                targetCode: target.code,
                targetMessage: String(target.message || '').substring(0, 200),
                attemptForFile,
                remainingErrors: available.length,
            });

            let plan;
            try {
                plan = await editPlanner.planFromPrompt({
                    system: this._systemPrompt(),
                    user: prompt,
                    label: `autofix:${target.file}:it${iterations}`,
                    mode: 'edit',
                });
            } catch (error) {
                _log('warn', `run ${run.id}: auto-fix planning failed: ${error.message}`);
                history.push({ iter: iterations, targetFile: target.file, plan: 'throw', error: error.message, fixed: false });
                this._recordTargetFailure(target.file, attempts, blacklist, maxAttemptsPerFile, run, onEvent);
                continue;
            }

            // FIX-T: detect module-resolution errors for targeted diagnostics.
            const _isModuleResolutionError = /TS2307|Cannot find module|Cannot resolve|Module not found/i.test(
                String(target.message || '') + ' ' + String(target.stderr || '')
            );

            const _guardrailRejected = [];
            const _guardrailSafeSteps = (plan?.steps || []).filter(step => {
                if (step.kind === 'read') return true;

                if (step.kind === 'shell') {
                    const _cmd = String(step.command || step.cmd || '');
                    if (!_cmd || _cmd.length > 500 ||
                        /rm\s+-rf|:\(\)\s*\{|curl[^|]*\|\s*sh|>\s*\/dev\/sd/i.test(_cmd)) {
                        _guardrailRejected.push({
                            command: _cmd.substring(0, 120),
                            reason: 'shell_blocked',
                        });
                        return false;
                    }
                    return true;
                }

                if (step.kind === 'edit' || step.kind === 'write') {
                    const _p = String(step.path || '').replace(/\\/g, '/');
                    const _base = _p.split('/').pop();
                    const _isMissingDep =
                        target.code === 'MISSING_DEP' ||
                        target.code === 'PRISMA_NOT_GENERATED' ||
                        /Cannot find module|Module not found/i.test(String(target.message || ''));

                    if (_base === 'package.json') {
                        const _isPkgBroken = String(target.code || '').includes('PACKAGE_JSON');
                        const _targetIsPkg = String(target.file || '').toLowerCase().endsWith('package.json');
                        if (!_isPkgBroken && !_isMissingDep && !_targetIsPkg) {
                            _guardrailRejected.push({
                                path: _p, reason: 'package_json_protected',
                            });
                            return false;
                        }
                    }

                    if (FOUNDATIONAL_FILES.has(_base) && step.kind === 'write' &&
                        !_isFrameworkFile(target.file) &&
                        !_isMissingDep) {
                        _guardrailRejected.push({
                            path: _p, reason: 'foundational_write_blocked',
                        });
                        return false;
                    }

                    const _wasRead = _p === String(target.file || '').replace(/\\/g, '/')
                        || _readHistory.some(h => h.path === _p);
                    if (!_wasRead) {
                        _guardrailRejected.push({ path: _p, reason: 'deferred_to_read' });
                        return false;
                    }
                }

                return true;
            });

            if (_guardrailRejected.length > 0) {
                _log('warn',
                    `run ${run.id}: guardrail rechazó ${_guardrailRejected.length} step(s) ` +
                    `· ${_guardrailRejected.map(r => r.reason + ':' + (r.path || r.command || '')).join(', ')}`
                );
                onEvent('coding_autofix_guardrail_rejected', {
                    runId: run.id,
                    rejected: _guardrailRejected,
                    original: (plan?.steps || []).length,
                });
            }

            const _deferredPaths = _guardrailRejected
                .filter(r => r.reason === 'deferred_to_read' && r.path)
                .map(r => r.path);

            const fixSteps = [
                ..._deferredPaths.map(p => ({ kind: 'read', path: p })),
                ..._guardrailSafeSteps.filter(step => {
                    if (step.kind === 'read') return true;
                    if (step.kind === 'edit' || step.kind === 'write') return true;
                    if (step.kind === 'shell') return true;
                    return false;
                }),
            ];
            if (fixSteps.length === 0) {
                const _hadEditsProposed = (plan?.steps || []).some(s =>
                    s.kind === 'edit' || s.kind === 'write' || s.kind === 'delete'
                );
                const _onlyGuardrailRejected = _hadEditsProposed && _guardrailRejected.length > 0;

                _log('warn',
                    `run ${run.id}: plan sin steps ejecutables` +
                    (_onlyGuardrailRejected ? ' (edits rechazados por guardrail)' : '')
                );
                history.push({
                    iter: iterations,
                    targetFile: target.file,
                    plan: 'empty_after_guardrail',
                    reason: _onlyGuardrailRejected ? 'guardrail_rejected' : 'no_executable_steps',
                    rejected: _guardrailRejected.slice(0, 5),
                    fixed: false,
                });

                if (_onlyGuardrailRejected) {
                    onEvent('coding_autofix_guardrail_empty', {
                        runId: run.id,
                        iteration: iterations,
                        targetFile: target.file,
                        rejected: _guardrailRejected,
                    });
                } else {
                    this._recordTargetFailure(target.file, attempts, blacklist, maxAttemptsPerFile, run, onEvent);
                }
                continue;
            }

            // MEJORA-5: detectar repetición literal (mismo batch de edits que ya falló).
            const newHash = _hashEditBatch(fixSteps);
            const previouslyAttempted = failedAttempts.some(attempt => attempt.editHash === newHash);
            if (previouslyAttempted && fixSteps.some(step =>
                step.kind === 'edit' || step.kind === 'write'
            )) {
                _log('warn',
                    `run ${run.id}: LLM propuso el MISMO edit batch que ya falló ` +
                    `(hash=${newHash}). Descartando sin ejecutar.`
                );
                history.push({
                    iter: iterations,
                    targetFile: target.file,
                    plan: 'repeat_detected',
                    fixed: false,
                    rejected: [{ reason: 'same_edit_batch_as_previous' }],
                });
                continue;
            }

            let execResult;
            try {
                execResult = await executor(fixSteps, {
                    isPart: false,
                    _autofixIteration: iterations,
                    _targetFile: target.file,
                });
            } catch (error) {
                _log('warn', `run ${run.id}: exec throw iter ${iterations}: ${error.message}`);
                history.push({ iter: iterations, targetFile: target.file, exec: 'throw', error: error.message, fixed: false });
                this._recordTargetFailure(target.file, attempts, blacklist, maxAttemptsPerFile, run, onEvent);
                continue;
            }
            if (execResult?.paused || execResult?.ok === false) {
                const error = execResult.error || (execResult.paused ? 'exec_paused' : 'exec_failed');
                history.push({ iter: iterations, targetFile: target.file, exec: error, fixed: false });
                this._recordTargetFailure(target.file, attempts, blacklist, maxAttemptsPerFile, run, onEvent);
                continue;
            }

            if (execResult && !execResult.paused && execResult.ok !== false) {
                for (const step of fixSteps) {
                    if (step.kind === 'read' && step.path) {
                        try {
                            const _r = readFileSafe(step.path, { maxBytes: 200000, root: projectRoot });
                            const readPath = String(step.path).replace(/\\/g, '/');
                            if (!_readHistory.find(h => h.path === readPath)) {
                                _readHistory.push({ path: readPath, content: _r.content });
                            }
                        } catch (_) {}
                    }
                }
            }

            const _editsInThisIter = fixSteps.filter(s =>
                s.kind === 'edit' || s.kind === 'write' || s.kind === 'delete'
            ).length;

            let afterErrors;
            if (_editsInThisIter === 0) {
                afterErrors = errors;
            } else {
                try {
                    afterErrors = await this._collectErrors({
                        projectRoot, projectType, stack, level: currentLevel, run,
                    });
                } catch (error) {
                    _log('warn', `run ${run.id}: re-verification failed: ${error.message}`);
                    afterErrors = errors;
                }
            }

            const targetStillBroken = afterErrors.some(error =>
                error.file === target.file &&
                (error.code === target.code ||
                    (error.line && target.line && Math.abs(error.line - target.line) < 5))
            );
            const beforeCount = available.length;
            const afterCount = afterErrors.length;

            if (!targetStillBroken) {
                const confirmedRootCause = {
                    ...rootCauseHypothesis,
                    confidence: 0.85,
                    state: 'confirmed',
                };
                blackboard.write('diagnosis', 'rootCause', confirmedRootCause, 'AutoFixer');
                contract.reasoning.rootCause = confirmedRootCause;
                contract.reasoning.confirmations.push(confirmedRootCause);
                attempts.delete(target.file);
                history.push({ iter: iterations, targetFile: target.file, beforeCount, afterCount, fixed: true });
                onEvent('coding_autofix_iteration_fixed', {
                    runId: run.id, iteration: iterations, targetFile: target.file, beforeCount, afterCount,
                });
                _log('info', `run ${run.id}: iter ${iterations} FIXED · ${target.file} · ${beforeCount}→${afterCount}`);
            } else {
                const refutedRootCause = {
                    ...rootCauseHypothesis,
                    state: 'refuted',
                    provenance: 'AutoFixer: re-verificación',
                };
                blackboard.write('diagnosis', 'rootCause', refutedRootCause, 'AutoFixer');
                contract.reasoning.rootCause = refutedRootCause;
                contract.reasoning.refutations.push(refutedRootCause);
                const delta = _computeErrorDelta(errors, afterErrors);
                failedAttempts.push({
                    iter: iterations,
                    stepKind: fixSteps[0]?.kind || 'unknown',
                    path: target.file,
                    editHash: _hashEditBatch(fixSteps),
                    editSummary: _summarizeEditBatch(fixSteps),
                    errorsBefore: errors.map(_errorSignature).slice(0, 5),
                    errorsAfter: afterErrors.map(_errorSignature).slice(0, 5),
                    delta,
                });
                if (_editsInThisIter === 0) {
                    history.push({
                        iter: iterations, targetFile: target.file,
                        beforeCount, afterCount, fixed: false,
                        investigation: true,
                        readsCount: fixSteps.filter(step => step.kind === 'read').length,
                    });
                    _log('info',
                        `run ${run.id}: iter ${iterations} INVESTIGACIÓN · ` +
                        `${fixSteps.filter(step => step.kind === 'read').length} reads · error persiste`
                    );
                } else {
                    history.push({
                        iter: iterations, targetFile: target.file, beforeCount, afterCount,
                        fixed: false,
                        delta,
                        attempts: this._recordTargetFailure(
                            target.file, attempts, blacklist, maxAttemptsPerFile, run, onEvent
                        ),
                    });
                    _log('info',
                        `run ${run.id}: iter ${iterations} FAILED · delta=${delta} · ` +
                        `${beforeCount}→${afterCount}`
                    );
                }
            }

            if (blacklist.size >= 5) {
                _log('warn', `run ${run.id}: demasiados archivos blacklisted (${blacklist.size}) → STOP`);
                return finish(this._result(false, 'too_many_blacklisted', iterations, history, errorsHistory, afterErrors, [...blacklist]));
            }
        }

        const finalErrors = await this._collectErrors({
            projectRoot, projectType, stack, level: currentLevel, run,
        }).catch(() => []);
        _log('warn', `run ${run.id}: autofix max_iterations (${iterations}) · ${finalErrors.length} error(es) restantes`);
        return finish(this._result(false, 'max_iterations', iterations, history, errorsHistory, finalErrors, [...blacklist]));
    }

    _recordTargetFailure(file, attempts, blacklist, maxAttemptsPerFile, run, onEvent) {
        const count = (attempts.get(file) || 0) + 1;
        attempts.set(file, count);
        if (count >= maxAttemptsPerFile && !blacklist.has(file)) {
            blacklist.add(file);
            this.metrics.blacklisted++;
            onEvent('coding_autofix_file_blacklisted', { runId: run.id, file, attempts: count });
            _log('warn', `run ${run.id}: ${file} BLACKLISTED tras ${count} intentos`);
        }
        return count;
    }

    _result(ok, reason, iterations, history, errorsHistory, remaining, blacklisted, error) {
        const _history = Array.isArray(history) ? history : [];
        const result = {
            ok,
            reason,
            iterations,
            history: _history,
            errorsHistory,
            remainingErrors: Array.isArray(remaining) ? remaining.slice(0, 30) : [],
            blacklistedFiles: blacklisted,
            emptyPlans: _history.filter(h =>
                h && h.plan === 'empty_after_guardrail'
            ).length,
            guardrailEmptyPlans: _history.filter(h =>
                h && h.plan === 'empty_after_guardrail' && h.reason === 'guardrail_rejected'
            ).length,
        };
        if (error) result.error = error;
        if (ok) this.metrics.fixed++;
        else this.metrics.failed++;
        return result;
    }

    async _collectErrors({ projectRoot, projectType, stack, level, run = null }) {
        const errors = [...await this._runTsc(projectRoot, run)];
        if (level === 'build' || level === 'runtime') {
            errors.push(...await this._runBuild(projectRoot));
        }
        if (level === 'runtime' && isRuntimeProjectType(projectType)) {
            const runtime = await editVerifier.verifyRuntime({ projectRoot, projectType, stack });
            if (!runtime.ok) {
                let _runtimeVerifierModule = null;
                try {
                    _runtimeVerifierModule = await import('./RuntimeVerifier.js');
                } catch (_) {}

                for (const error of (runtime.errors || []).slice(0, 15)) {
                    if (!error.file && /^browser_/.test(error.type || '') && error.stack) {
                        const parsed = _runtimeVerifierModule?.runtimeVerifier
                            ?._parseBrowserStack(error.stack || error.message);
                        if (parsed?.file) {
                            const file = path.resolve(
                                projectRoot,
                                String(parsed.file).replace(/\\/g, '/')
                            ).replace(/\\/g, '/');
                            errors.push({
                                type: error.type,
                                file,
                                line: parsed.line || null,
                                column: null,
                                code: error.code || null,
                                message: String(error.message || '').substring(0, 400),
                                stack: error.stack,
                                isSyntax: false, isBuild: false, isRuntime: true,
                            });
                            continue;
                        }
                    }

                    // FIX-NO-TARGET: extract a concrete file from runtime stderr when possible.
                    if (!error.file && error.stderr && _runtimeVerifierModule?.runtimeVerifier) {
                        const parsed = _runtimeVerifierModule.runtimeVerifier._parseCompileErrors(
                            String(error.stderr),
                            projectRoot,
                        ) || [];
                        if (parsed.length > 0) {
                            for (const p of parsed.slice(0, 10)) {
                                errors.push({
                                    type: error.type || 'runtime',
                                    file: p.file || null,
                                    line: p.line || null,
                                    column: p.column || null,
                                    code: p.code || null,
                                    message: String(p.message || '').substring(0, 400),
                                    stderr: String(error.stderr).substring(0, 4000),
                                    isSyntax: !!p.isSyntax,
                                    isBuild: false,
                                    isRuntime: true,
                                });
                            }
                            continue;
                        }

                        const _cfgMatch = String(error.stderr).match(
                            /\b((?:next|vite|postcss|tailwind|svelte|eslint)\.config\.(?:js|mjs|cjs|ts))\b/
                        );
                        if (_cfgMatch && _cfgMatch[1]) {
                            errors.push({
                                type: error.type || 'runtime',
                                file: _cfgMatch[1],
                                line: null,
                                column: null,
                                code: 'CONFIG_INVALID',
                                message: String(error.message || 'config inválido').substring(0, 400),
                                stderr: String(error.stderr).substring(0, 4000),
                                isSyntax: false,
                                isBuild: false,
                                isRuntime: true,
                            });
                            continue;
                        }
                    }

                    if (error.type === 'game_canvas_missing' && !error.file) {
                        const entry = this._resolveGameEntry(projectRoot);
                        if (entry) {
                            errors.push({
                                type: error.type,
                                file: entry,
                                line: null, column: null,
                                code: 'GAME_CANVAS_MISSING',
                                message: error.message,
                                isSyntax: false, isBuild: false, isRuntime: true,
                            });
                            continue;
                        }
                    }

                    errors.push({
                        type: error.type || 'runtime',
                        file: error.file || null,
                        line: error.line || null,
                        column: error.column || null,
                        code: error.code || null,
                        message: String(error.message || '').substring(0, 400),
                        stderr: error.stderr ? String(error.stderr).substring(0, 4000) : null,
                        isSyntax: false,
                        isBuild: false,
                        isRuntime: true,
                    });
                }
            }
        }
        return errors;
    }

    _resolveGameEntry(projectRoot) {
        const candidates = [
            'src/main.tsx', 'src/main.jsx', 'src/App.tsx', 'src/App.jsx',
            'src/index.ts', 'src/index.js', 'src/game.ts', 'src/game.js',
            'main.ts', 'main.js', 'index.html',
        ];
        for (const rel of candidates) {
            if (fs.existsSync(path.join(projectRoot, rel))) return rel;
        }
        return null;
    }

    _needsTypeScriptInstall(projectRoot, resolution) {
        if (resolution.kind === 'local') return false;
        const hasTsconfig = fs.existsSync(path.join(projectRoot, 'tsconfig.json'));
        if (!hasTsconfig) return false;
        const pkgPath = path.join(projectRoot, 'package.json');
        let pkg = {};
        try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch (_) { return hasTsconfig; }
        const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
        const declared = Object.keys(deps).some(name =>
            name === 'typescript' || name === 'ts-node' || name === 'tsx');
        return !declared;
    }

    async _ensureTypeScript(projectRoot, resolution, run) {
        if (run._tsAttempted) return resolution;
        if (!this._needsTypeScriptInstall(projectRoot, resolution)) return resolution;
        run._tsAttempted = true;
        _log('warn', `run ${run.id}: tsconfig.json sin typescript declarado → instalando devDependency`);
        await _runProcess('npm', ['install', '--no-audit', '--no-fund', '-D', 'typescript@5'],
            projectRoot, tuning('coding.installTimeoutMs', 300000));
        return resolveTsc(projectRoot);
    }

    async _runTsc(projectRoot, run = null) {
        let resolution = resolveTsc(projectRoot);
        if (run && resolution.kind !== 'local') {
            try { resolution = await this._ensureTypeScript(projectRoot, resolution, run); }
            catch (error) { _log('warn', `instalación de typescript falló: ${error.message}`); }
        }
        const { cmd, args, label } = tscCommand(resolution, ['--noEmit', '--pretty', 'false']);
        if (resolution.kind !== 'local') {
            logOnce(`tsc-unresolved:${label}`, () =>
                _log('warn', `tsc no resuelto; probado: ${resolution.probed.join(', ')}; fallback ${label}`));
        }
        const result = await _runProcess(
            cmd, args, projectRoot, tuning('coding.autoFixTscTimeoutMs', 90000)
        );
        const combined = `${result.out}\n${result.err}`;
        if (isTscUnavailable({
            exitCode: result.code, stderr: result.err, stdout: result.out,
            spawnError: result.error,
        })) {
            logOnce(`tsc-unavailable:${label}`, () =>
                _log('warn', `tsc no disponible ni con fallback (${label}); diagnóstico TS omitido`));
            return [];
        }
        const errors = [];
        const pattern = /([^\r\n(]+\.(?:tsx?|jsx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
        let match;
        while ((match = pattern.exec(combined)) !== null) {
            const file = match[1].trim().replace(/\\/g, '/');
            errors.push({
                type: 'tsc', file, line: Number(match[2]), column: Number(match[3]),
                code: match[4], message: match[5].trim(),
                isSyntax: match[4].startsWith('TS1'),
                isBuild: false, isRuntime: false,
                stderr: combined.substring(0, 4000),
                rawExcerpt: combined.substring(0, 4000),
            });
        }
        if (result.code !== 0 && errors.length === 0 && !result.timedOut) {
            const cfgDiag = combined.match(/\berror\s+(TS\d+):\s*([^\n\r]+)/);
            const cfgFile = (combined.match(
                /\b(tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|package\.json)\b/
            ) || [])[1] || 'tsconfig.json';
            errors.push({
                type: 'tsc',
                file: cfgFile,
                line: null,
                column: null,
                code: cfgDiag ? cfgDiag[1] : 'TSC_FAILED',
                message: (cfgDiag ? cfgDiag[2]
                    : (result.error || 'tsc falló sin diagnóstico atribuible a archivo')).substring(0, 400),
                isSyntax: false, isBuild: false, isRuntime: false,
                stderr: combined.substring(0, 4000),
                rawExcerpt: combined.substring(0, 4000),
            });
        }
        return errors;
    }

    async _runBuild(projectRoot) {
        const packagePath = path.join(projectRoot, 'package.json');
        const polyglotEnabled = tuning('coding.polyglotEnabled', false) === true;
        let command = null;
        if (polyglotEnabled) {
            let packageJson = {};
            if (fs.existsSync(packagePath)) {
                try { packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8')); }
                catch (_) {}
            }
            const has = (file) => fs.existsSync(path.join(projectRoot, file));
            const packageManager = has('pnpm-lock.yaml') ? 'pnpm'
                : has('yarn.lock') ? 'yarn'
                    : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
            command = resolveBuildCheck({ has, packageJson, packageManager });
            if (!command) return [];
        } else {
            if (!fs.existsSync(packagePath)) return [];
            let packageJson;
            try { packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8')); }
            catch (error) {
                return [{
                    type: 'build', file: 'package.json', code: 'PACKAGE_JSON_INVALID',
                    message: error.message, isSyntax: false, isBuild: true, isRuntime: false,
                }];
            }
            if (!packageJson.scripts?.build) return [];
            command = { cmd: 'npm', args: ['run', 'build'] };
        }

        const result = await _runProcess(
            command.cmd,
            command.args,
            projectRoot,
            tuning('coding.autoFixBuildTimeoutMs', 180000)
        );
        const buildLog = redactSecrets(
            `# ${new Date().toISOString()} · ${command.cmd} ${(command.args || []).join(' ')}\n` +
            `${result.err}\n${result.out}`
        );
        try {
            const dotAether = path.join(projectRoot, '.aether');
            if (!fs.existsSync(dotAether)) fs.mkdirSync(dotAether, { recursive: true });
            fs.writeFileSync(
                path.join(dotAether, 'build-capture.log'),
                buildLog.substring(0, 1000000),
                'utf8'
            );
        } catch (error) {
            _log('warn', `no pude guardar .aether/build-capture.log: ${error.message}`);
        }
        if (result.code === 0) return [];

        const combined = `${result.err}\n${result.out}`.substring(0, 12000);
        const errors = [];
        try {
            const { runtimeVerifier } = await import('./RuntimeVerifier.js');
            const parsed = runtimeVerifier._parseCompileErrors(combined, projectRoot);
            for (const error of (parsed || []).slice(0, 15)) {
                errors.push({
                    type: 'build', file: error.file || null, line: error.line || null,
                    column: error.column || null, code: error.code || 'BUILD_FAIL',
                    message: String(error.message || '').substring(0, 400),
                    isSyntax: !!error.isSyntax, isBuild: true, isRuntime: false,
                    stderr: combined.substring(0, 4000),
                });
            }
        } catch (error) {
            _log('warn', `no pude parsear errores de build: ${error.message}`);
        }
        if (errors.length === 0) {
            const tail = combined.split(/\r?\n/).slice(-40).join('\n');
            const cfgFile = fs.existsSync(path.join(projectRoot, 'tsconfig.json'))
                ? 'tsconfig.json'
                : (this._resolveGameEntry(projectRoot) || null);
            errors.push({
                type: 'build', file: cfgFile, line: null, column: null,
                code: result.timedOut ? 'BUILD_TIMEOUT' : 'BUILD_FAIL',
                message: result.timedOut
                    ? 'build agotó el tiempo límite'
                    : `build falló (${combined.split(/\r?\n/).length} líneas de log; ver tail)`,
                isSyntax: false, isBuild: true, isRuntime: false,
                stderr: tail.substring(0, 4000),
                _rawTail: tail,
                _logPath: '.aether/build-capture.log',
            });
        }
        return errors;
    }

    _pickTarget(errors, blacklist) {
        // ─── NUEVO V3.0: módulo externo faltante → shell install ───
        const externalModuleErrors = errors.filter(error => {
            const txt = `${error.message || ''} ${error.stderr || ''}`;
            if (!/TS2307|Cannot find module|Module not found/i.test(txt)) return false;
            const m = String(error.message || '').match(
                /(?:Cannot find module|Module not found)[^'"]*['"]([^'"]+)['"]/i
            );
            const spec = m?.[1];
            if (!spec) return false;
            if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/')) return false;
            return true;
        });

        if (externalModuleErrors.length > 0) {
            const first = externalModuleErrors[0];
            const m = String(first.message || '').match(
                /(?:Cannot find module|Module not found)[^'"]*['"]([^'"]+)['"]/i
            );
            const spec = m?.[1] || '';
            const pkg = spec.startsWith('@')
                ? spec.split('/').slice(0, 2).join('/')
                : spec.split('/')[0];

            if (pkg && !blacklist.has('package.json')) {
                _log('info',
                    `FIX-MISSING-DEP: ${externalModuleErrors.length} TS2307 externos. ` +
                    `Target = npm install ${pkg}`
                );
                return {
                    type: 'tsc',
                    file: 'package.json',
                    line: null,
                    column: null,
                    code: 'MISSING_DEP',
                    message:
                        `Módulo faltante: "${pkg}". ` +
                        `Ejecuta "npm install ${pkg}" (o pnpm/yarn/bun add). ` +
                        `NO edites los .tsx: el import está bien, el paquete no existe.`,
                    isSyntax: false, isBuild: false, isRuntime: false,
                    _isInstallFix: true,
                };
            }
        }

        // ─── NUEVO V3.0: prisma client sin generar ───
        const prismaErrors = errors.filter(e =>
            /@prisma\/client.*did not initialize|prisma generate|prisma migrate/i.test(
                `${e.message || ''} ${e.stderr || ''}`
            )
        );
        if (prismaErrors.length > 0 && !blacklist.has('prisma/schema.prisma')) {
            return {
                type: 'tsc', file: 'prisma/schema.prisma', line: null, column: null,
                code: 'PRISMA_NOT_GENERATED',
                message: 'Prisma client no inicializado. Ejecuta "npx prisma generate".',
                isSyntax: false, isBuild: false, isRuntime: false,
                _isInstallFix: true,
            };
        }

        // ─── FIX-R original: alias @/ ───
        const atImportErrors = errors.filter(error =>
            /TS2307/.test(error.code || '') &&
            /['"]@\//.test(error.message || '')
        );
        if (atImportErrors.length > 0 && !blacklist.has('tsconfig.json')) {
            _log('info',
                `FIX-R: ${atImportErrors.length} TS2307 con "@/". ` +
                'Cambiando target a tsconfig.json (causa raíz probable).'
            );
            return {
                type: 'tsc',
                file: 'tsconfig.json',
                line: null,
                column: null,
                code: 'TS2307_AT_ALIAS',
                message: 'Imports "@/..." fallan. Causa probable: ' +
                    'tsconfig.json sin compilerOptions.paths["@/*"]. ' +
                    'Añade "baseUrl": ".", "paths": { "@/*": ["./*"] }. ' +
                    'Si ya están, el problema es otro: revisa el error real.',
                isSyntax: false,
                isBuild: false,
                isRuntime: false,
            };
        }

        // Recover paths when a reporter includes them only in its message.
        const FILE_RE = /\[?([A-Za-z0-9_][A-Za-z0-9_./\\@-]*\.(?:tsx?|jsx?|mjs|cjs|css|scss|json|mdx?|py|go|rs|java))(?::(\d+))?/;
        const recovered = errors
            .filter(error => !error.file)
            .map(error => {
                const match = String(error.message || '').match(FILE_RE);
                if (!match) return null;
                return {
                    ...error,
                    file: match[1].replace(/^\.\//, ''),
                    line: error.line || (match[2] ? Number(match[2]) : null),
                };
            })
            .filter(Boolean);
        const pool = recovered.length > 0 ? [...recovered, ...errors] : errors;

        // ─── prioridad original para el resto ───
        const priority = error => {
            if (error.isSyntax) return 0;
            if (error.type === 'tsc') return 1;
            if (error.isBuild) return 2;
            if (/import|module|not.found/i.test(`${error.type} ${error.code} ${error.message}`)) return 3;
            if (error.isRuntime) return 5;
            return 4;
        };
        return [...pool]
            .filter(error => error.file && !blacklist.has(error.file))
            .sort((a, b) => priority(a) - priority(b))[0] || null;
    }

    _signature(errors) {
        return errors
            .map(error => [
                error.type || '', error.file || '', error.line || '',
                error.code || '', String(error.message || '').substring(0, 100),
            ].join('|'))
            .sort()
            .join('||');
    }

    async _readFileWithMarkers(projectRoot, file, errorLines) {
        const absolutePath = path.resolve(projectRoot, file);
        const relative = path.relative(projectRoot, absolutePath);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(absolutePath)) return null;
        try {
            const content = fs.readFileSync(absolutePath, 'utf8');
            const lines = content.split('\n');
            const validLines = errorLines.filter(line => Number.isInteger(line) && line >= 1 && line <= lines.length);
            const from = lines.length <= 200 || validLines.length === 0 ? 1 : Math.max(1, Math.min(...validLines) - 20);
            const to = lines.length <= 200 || validLines.length === 0 ? lines.length : Math.min(lines.length, Math.max(...validLines) + 20);
            const output = [];
            for (let index = from; index <= to; index++) {
                const marker = validLines.includes(index) ? '>>>' : '   ';
                output.push(`${marker} ${String(index).padStart(4)} | ${lines[index - 1]}`);
            }
            return { totalLines: lines.length, shownLines: { from, to }, text: output.join('\n') };
        } catch (error) {
            _log('warn', `no pude leer ${file}: ${error.message}`);
            return null;
        }
    }

    _filterStderrForFile(stderr, file) {
        if (!stderr || !file) return stderr ? String(stderr).substring(0, 4000) : '';
        const lines = String(stderr).split('\n');
        const basename = path.posix.basename(file);
        const baseNoExtension = basename.replace(/\.[^.]+$/, '');
        const matched = new Set();
        for (let index = 0; index < lines.length; index++) {
            if (lines[index].includes(file) || lines[index].includes(basename) ||
                (baseNoExtension.length > 3 && lines[index].includes(baseNoExtension))) {
                matched.add(index);
            }
        }
        if (matched.size === 0) return String(stderr).substring(0, 2000);
        const output = new Set();
        for (const index of matched) {
            for (let nearby = Math.max(0, index - 1); nearby <= Math.min(lines.length - 1, index + 2); nearby++) {
                output.add(nearby);
            }
        }
        return [...output].sort((a, b) => a - b).map(index => lines[index]).join('\n').substring(0, 4000);
    }

    _relPath(projectRoot, file) {
        const raw = String(file || '').replace(/\\/g, '/');
        if (!raw) return raw;
        if (!path.isAbsolute(raw) && !/^[a-zA-Z]:/.test(raw)) return raw;
        try {
            return path.relative(projectRoot, raw).replace(/\\/g, '/') || raw;
        } catch (_) {
            return raw;
        }
    }

    _systemPrompt() {
        return `Eres un ingeniero senior haciendo auto-fix iterativo de errores de compilación.

Recibes UN error específico con su stderr REAL del compilador. Tu trabajo es
TRAZAR LA CAUSA RAÍZ y corregirla — no solo el síntoma en el archivo que
reporta el error.

PROCESO:
1. Lee el stderr REAL (no solo el resumen). El compilador a veces apunta al
   síntoma, no a la causa.
2. Identifica qué archivos podrían ser la causa raíz:
   · "Cannot find module 'X'" / "Cannot resolve 'X'" / "Module not found" →
     el problema puede estar en:
       - tsconfig.json (falta "baseUrl" o "paths")
       - package.json (dependencia faltante)
       - el import del archivo
   · "Type 'A' is not assignable to type 'B'" → lee el archivo que DEFINE B.
   · "Unexpected end of input" / "Declaration expected" / "';' expected" →
     lee el bloque alrededor de la línea, el problema puede estar 5-10 líneas
     antes o después.
   · "Duplicate identifier X" → lee todos los archivos que exportan X.
3. Si NO sabes la causa con certeza, AÑADE READ steps para investigar
   tsconfig.json, package.json, el archivo del módulo faltante, el archivo
   que define el tipo. Esta es tu FASE INVESTIGACIÓN.
4. Cuando sepas la causa raíz, edita los archivos necesarios. PUEDES editar
   MÚLTIPLES archivos si la causa está en uno distinto del reportado.
   Esta es tu FASE FIX.
5. Cada edit debe llevar "reason" explicando POR QUÉ resuelve la causa raíz
   (no solo el síntoma).

GUARDRAILS (no negociables):
- NUNCA edites package.json / server.js / index.js / next.config.js a menos
  que el error reportado sea explícitamente sobre ellos.
- NUNCA edites archivos fuera del proyecto (paths con ".." o "/").
- NUNCA uses delete.
- SHELL PERMITIDO en estos casos (kind: "shell"):
    · "Cannot find module 'X'" / "Module not found" (X no empieza por "." ni "/")
      → \`npm install X\` (o pnpm/yarn/bun add X)
    · "@prisma/client did not initialize" / "prisma generate"
      → \`npx prisma generate\`
    · "npm ERR!" / ERESOLVE / ETARGET / EJSONPARSE / E404 / EACCES durante install
      → \`npm install\` (o el runner detectado)
    · Cualquier error de tsc/build que requiera código generado
      (protoc, prisma, graphql-codegen, etc.) → ejecuta el comando.
- NUNCA uses ask ni verify.
- Máximo 8 pasos totales (read + edit + task_done).

Devuelve solo JSON válido con reasoning, confidence y steps.`;
    }

    async _buildFocusedPrompt({
        target, allErrors, projectRoot, attemptsSoFar, readHistory = [], failedAttempts = [],
    }) {
        const lines = [
            '═══════════ ERROR A CORREGIR ═══════════',
            `Archivo: ${this._relPath(projectRoot, target.file)}`,
            `Línea: ${target.line || '?'}:${target.column || '?'}`,
            `Código: ${target.code || target.type || '?'}`,
            `Tipo: ${target.isSyntax ? 'SYNTAX' : target.isBuild ? 'BUILD' : target.isRuntime ? 'RUNTIME' : 'TYPE'}`,
            `Mensaje: ${String(target.message || '').substring(0, 500)}`,
        ];
        if (target.stderr) {
            lines.push('', 'Output real del compilador (filtrado a este archivo):', '```');
            lines.push(this._filterStderrForFile(target.stderr, target.file) || '(sin output adicional)', '```');
        }
        const readResult = await this._readFileWithMarkers(projectRoot, target.file, target.line ? [target.line] : []);
        if (readResult) {
            lines.push(
                '',
                `═══════════ CONTENIDO ACTUAL DE ${this._relPath(projectRoot, target.file)} ═══════════`,
                `(total ${readResult.totalLines} líneas; mostrando ${readResult.shownLines.from}-${readResult.shownLines.to})`,
                '(las líneas con >>> contienen el error reportado)',
                '',
                readResult.text,
                `═══════════ FIN ${target.file} ═══════════`
            );
        }

        if (readHistory.length > 0) {
            lines.push('');
            lines.push('═══════════ ARCHIVOS YA LEÍDOS (iteraciones previas) ═══════════');
            lines.push('Ya tienes el contenido real de estos archivos. NO los re-leas.');
            for (const r of readHistory.slice(-6)) {
                const readLines = r.content.split('\n');
                const maxLines = 200;
                lines.push('');
                lines.push(`──── ${r.path} (${readLines.length} líneas) ────`);
                for (let i = 0; i < Math.min(readLines.length, maxLines); i++) {
                    lines.push(`${String(i + 1).padStart(4)} | ${readLines[i]}`);
                }
                if (readLines.length > maxLines) {
                    lines.push(`... (${readLines.length - maxLines} líneas más)`);
                }
                lines.push(`──── FIN ${r.path} ────`);
            }
            lines.push('');
            lines.push('═══════════ FASE FIX ═══════════');
            lines.push('Ya tienes el contenido. PROPÓN LOS EDITS CONCRETOS para la causa raíz.');
            lines.push('Puedes editar CUALQUIERA de estos archivos si es la causa raíz.');
            lines.push('El "old" del edit DEBE coincidir EXACTAMENTE con el contenido real de arriba.');
        } else {
            lines.push('');
            lines.push('═══════════ FASE INVESTIGACIÓN ═══════════');
            lines.push('Si el error es "Cannot find module" / "Cannot resolve" / "Type X not');
            lines.push('assignable" / "Module not found", la causa raíz PUEDE estar en un archivo');
            lines.push('DISTINTO al que reporta el error.');
            lines.push('');
            lines.push('Añade READ steps para investigar:');
            lines.push('  · tsconfig.json  (busca "baseUrl" y "paths")');
            lines.push('  · package.json   (busca dependencias faltantes)');
            lines.push('  · el archivo del módulo faltante (¿existe? ¿tiene el nombre correcto?)');
            lines.push('  · el archivo que define el tipo del error');
            lines.push('');
            lines.push('Máximo 5 reads esta iteración. NO edites todavía si no estás seguro de la causa.');
            lines.push('Si YA sabes la causa raíz, propón los edits directamente.');
        }

        const others = allErrors.filter(error => error !== target && error.file !== target.file).slice(0, 6);
        if (others.length > 0) {
            lines.push('', '═══════════ OTROS ERRORES PENDIENTES (NO TOCAR) ═══════════');
            for (const error of others) {
                lines.push(`- [${error.type || '?'}] ${error.file || '?'}${error.line ? ':' + error.line : ''} ${error.code || ''} ${String(error.message || '').substring(0, 120)}`);
            }
        }
        // MEJORA-4: si hay intentos previos, inyectar historial + instrucción de alternativa
        if (failedAttempts.length > 0) {
            lines.push('');
            lines.push('═══════════ INTENTOS PREVIOS (NO REPETIR) ═══════════');
            lines.push(`Ya intentaste corregir "${target.file}" ${failedAttempts.length} vez/veces. NO repitas los mismos enfoques.`);
            lines.push('');
            for (const attempt of failedAttempts.slice(-5)) {
                lines.push(`── Iteración ${attempt.iter} ──`);
                lines.push(`   Enfoque: ${attempt.editSummary}`);
                lines.push(`   Errores ANTES: ${attempt.errorsBefore.map(error => `${error.file}:${error.line} ${error.code}`).join(', ') || 'ninguno'}`);
                lines.push(`   Errores DESPUÉS: ${attempt.errorsAfter.map(error => `${error.file}:${error.line} ${error.code}`).join(', ') || 'ninguno'}`);
                lines.push(`   Resultado: ${_deltaLabel(attempt.delta)}`);
                lines.push('');
            }

            lines.push('═══════════ INSTRUCCIÓN DE ALTERNATIVA ═══════════');
            const sameCount = failedAttempts.filter(attempt => attempt.delta === 'same').length;
            const worsenedCount = failedAttempts.filter(attempt => attempt.delta === 'worsened').length;
            const changedCount = failedAttempts.filter(attempt => attempt.delta === 'changed').length;
            const improvedCount = failedAttempts.filter(attempt => attempt.delta === 'improved').length;

            if (sameCount >= 2) {
                lines.push(`⚠️ El MISMO error persiste tras ${sameCount} intentos. Tu enfoque NO funciona.`);
                lines.push('');
                lines.push('CAMBIAR DE PERSPECTIVA. Posibles causas alternativas para TS2307 "Cannot find module":');
                lines.push('  · El archivo EXISTE pero tsconfig.json no tiene compilerOptions.paths["@/*"]');
                lines.push('  · El archivo EXISTE pero con otro case (SocialLinks vs sociallinks)');
                lines.push('  · El archivo NO existe donde el import lo busca');
                lines.push('  · El archivo existe pero no tiene export default');
                lines.push('  · package.json NO tiene la dependencia que el import referencia');
                lines.push('');
                lines.push('PRIMERO: añade read steps para VERIFICAR qué es. NO edites a ciegas.');
                lines.push('Lee tsconfig.json, package.json, y el módulo que el import busca.');
            } else if (worsenedCount >= 1) {
                lines.push('⚠️ Tu último intento EMPEORÓ el proyecto (más errores). Reconsidera:');
                lines.push('  · ¿Estabas editando el archivo correcto?');
                lines.push('  · ¿La causa raíz estaba en OTRO archivo?');
                lines.push('  · ¿Tu modelo mental del proyecto es incorrecto?');
                lines.push('');
                lines.push('Lee más archivos antes de proponer el próximo edit.');
            } else if (changedCount >= 2) {
                lines.push('⚠️ Tus cambios están MOVIENDO el error, no eliminándolo. Es más profundo.');
                lines.push('Lee el módulo completo + sus imports + su tsconfig antes de proponer otro edit.');
            } else if (improvedCount > 0) {
                lines.push('📉 Tus cambios REDUJERON los errores. Vas por buen camino, pero no terminaste.');
                lines.push('Enfócate en el error RESTANTE con un enfoque similar al que funcionó.');
            }

            lines.push('');
            lines.push('REGLA: NO propongas el mismo edit que ya falló. Propón un enfoque DIFERENTE.');
            lines.push('');
        }
        if (attemptsSoFar > 0) {
            lines.push(
                '',
                `Ya se intentó corregir ${target.file} ${attemptsSoFar} vez/veces sin éxito.`,
                'Lee primero el archivo si el texto del edit no coincide exactamente. No inventes el contenido.',
                'Si no tienes certeza, responde con task_done explicando el bloqueo.'
            );
        }
        lines.push('');
        lines.push('Reglas:');
        if (readHistory.length === 0) {
            lines.push('1. FASE INVESTIGACIÓN: añade READ steps para trazar la causa raíz.');
            lines.push('2. Máximo 5 reads. NO edites archivos que no hayas leído antes.');
            lines.push('3. Si el error es module resolution, lee tsconfig.json primero.');
        } else {
            lines.push('1. FASE FIX: propón edits para la causa raíz.');
            lines.push('2. Puedes editar archivos de los que YA leíste.');
            lines.push('3. Cada edit resuelve la causa, no el síntoma.');
        }
        lines.push('4. El "old" del edit debe coincidir EXACTAMENTE con el contenido real.');
        lines.push('5. NUNCA uses delete, ask ni verify. El uso de shell está sujeto a las reglas del prompt de sistema.');
        lines.push('6. Devuelve solo JSON con reasoning, confidence y steps.');
        return lines.join('\n');
    }

    getState() {
        return { metrics: { ...this.metrics } };
    }
}

export const autoFixer = new AutoFixer();
export const __testing = { _runProcess };
