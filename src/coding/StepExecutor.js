import { tuning } from '../config/tuning.js';

export function createStepExecutor(host) {
    const _log = host.log;
    const _maxIterations = host.maxIterations;
    const _classifyFatalError = host.classifyFatal;

    async function execute(run, steps, startIndex, options = {}) {
        const isWorkMode = run?._workMode === true;
        const {
            isPart = false,
            partId = null,
            initialLocalReplans = 0,
        } = options;

        const maxReplans = tuning('coding.maxReplans', 3);
        run.replansUsed = run.replansUsed || 0;
        let localReplans = isPart ? initialLocalReplans : 0;

        const getReplans = () => isPart ? localReplans : (run.replansUsed || 0);
        const bumpReplan = () => {
            if (isPart) localReplans++;
            else run.replansUsed++;
        };
        const maxIter = Number.isFinite(Number(options.maxSteps)) && Number(options.maxSteps) > 0
            ? Number(options.maxSteps)
            : _maxIterations();
        const prepareReplanSteps = (replanSteps, afterStep) => {
            const blocked = [];
            let droppedTaskDone = 0;
            const allowed = replanSteps.filter(step => {
                // FIX-REPLAN: un task_done en un replan terminaría el run ANTES
                // de ejecutar los pasos originales restantes.
                if (step?.kind === 'task_done') {
                    droppedTaskDone++;
                    return false;
                }

                const requiresScope = ['write', 'edit', 'edit_by_range', 'delete', 'shell']
                    .includes(step?.kind);
                const inScope = typeof host.isPathInScope === 'function'
                    ? host.isPathInScope(run, step.path)
                    : !run._scopeLock;
                if (!requiresScope || inScope) return true;
                blocked.push(step);
                run.scopeViolations = run.scopeViolations || [];
                run.scopeViolations.push({
                    path: step.path || null,
                    kind: step.kind,
                    reason: step.reason || null,
                    at: Date.now(),
                });
                return false;
            }).map(step => ({ ...step, origin: 'replan' }));

            if (droppedTaskDone > 0) {
                _log('warn',
                    `run ${run.id}: ${droppedTaskDone} task_done descartado(s) del replan ` +
                    'para no terminar antes del plan original'
                );
            }
            if (blocked.length > 0) {
                _log('warn',
                    `run ${run.id}: ${blocked.length} paso(s) de replan fuera de alcance descartados`
                );
                host.dispatchEvent('coding_replan_scope_blocked', {
                    runId: run.id,
                    afterStep,
                    blocked: blocked.map(step => ({
                        kind: step.kind,
                        path: step.path || null,
                    })),
                });
            }
            return allowed;
        };

        for (let i = startIndex; i < steps.length && i < maxIter; i++) {
            const step = steps[i];
            run.iterations = i + 1;
            host.metrics().stepsExecuted++;
            const traceStep = host.traceBegin(run, step, i);
            let stepResult;

            try {
                stepResult = await host.executeStep(step, run);
            } catch (execErr) {
                _log('warn',
                    `run ${run.id}: _executeStep throw step ${i + 1} (${step.kind}): ${execErr.message}`
                );
                host.traceFail(run, traceStep, execErr.message);
                host.metrics().stepsFailed++;
                run.errors.push({ stepIndex: i, partId, error: `throw: ${execErr.message}` });
                run.failedSteps = run.failedSteps || [];
                run.failedSteps.push({
                    stepIndex: i,
                    kind: step.kind,
                    path: step.path || null,
                    command: step.command || null,
                    oldPreview: step.kind === 'edit' ? String(step.old || '').substring(0, 100) : null,
                    newPreview: step.kind === 'edit' ? String(step.new || '').substring(0, 100) : null,
                    error: String(`throw: ${execErr.message}`).substring(0, 300),
                    at: Date.now(),
                });

                const fatal = _classifyFatalError(execErr.message);
                if (fatal) {
                    _log('error',
                        `run ${run.id}: fatal en step ${i + 1}: ${execErr.message} · abortando`
                    );
                    return {
                        ok: false,
                        error: `fatal: ${execErr.message}`,
                        stepIndex: i,
                        fatal: true,
                        localReplans,
                    };
                }

                if (isWorkMode) {
                    _log('warn',
                        `run ${run.id}: step ${i + 1} (${step.kind}) falló en plan de trabajo; ` +
                        'se registra y se continúa sin replan'
                    );
                    continue;
                }

                if (getReplans() >= maxReplans) {
                    return {
                        ok: false,
                        error: `Fallo en step ${i + 1}: ${execErr.message}`,
                        stepIndex: i,
                        localReplans,
                    };
                }

                try { await host.refreshDiagnosis(run); } catch (_) {}
                let replan = null;
                try {
                    replan = await host.replan({
                        task: run.task,
                        failedStep: step,
                        error: execErr.message,
                        exploration: run.exploration,
                        mediaAssets: run.mediaAssets || [],
                        userAnswers: run.userAnswers || [],
                        previousAttempts: run.failedSteps || [],
                        // FIX-REPLAN: el LLM ve los pasos restantes del plan original.
                        remainingSteps: steps.slice(i + 1),
                    });
                } catch (replanError) {
                    _log('warn',
                        `run ${run.id}: replan falló en step ${i + 1}: ${replanError.message}`
                    );
                }
                bumpReplan();

                if (replan && Array.isArray(replan.steps) && replan.steps.length > 0) {
                    const replanSteps = prepareReplanSteps(replan.steps, i);
                    const availableSlots = Math.max(0, maxIter - steps.length);
                    const insertable = replanSteps.slice(0, availableSlots);
                    steps.splice(i + 1, 0, ...insertable);

                    if (insertable.length < replanSteps.length) {
                        _log('warn',
                            `run ${run.id}: replan de ${replanSteps.length} steps, ` +
                            `solo caben ${insertable.length}; ` +
                            `${replanSteps.length - insertable.length} steps de REPLAN descartados. ` +
                            'Los steps originales del plan NO se tocan.'
                        );
                    }
                    if (replanSteps.length > 0) {
                        host.dispatchEvent('coding_replan_inserted', {
                            runId: run.id,
                            afterStep: i,
                            newSteps: replanSteps.length,
                            scope: isPart ? 'part' : 'run',
                            perspectiveLevel: run._repairPerspective ?? null,
                        });
                    }
                }
                continue;
            }

            if (stepResult.pending && stepResult.pendingKind === 'confirmation') {
                host.traceEnd(run, traceStep, { output: { pending: true, actionId: stepResult.actionId } });
                host.metrics().confirmationsRequested++;
                return {
                    paused: true,
                    pausedKind: 'awaiting_confirmation',
                    pendingActionId: stepResult.actionId,
                    toolName: stepResult.toolName,
                    preview: stepResult.preview,
                    stepIndex: i,
                    localReplans,
                };
            }

            if (stepResult.paused) {
                host.traceEnd(run, traceStep, { output: { awaitingUser: true } });
                return {
                    paused: true,
                    pausedKind: 'awaiting_user',
                    question: stepResult.question,
                    options: stepResult.options,
                    stepIndex: i,
                    localReplans,
                };
            }

            if (stepResult.taskComplete) {
                host.traceEnd(run, traceStep, { output: { done: true, summary: stepResult.summary } });
                if (isPart) {
                    return { ok: true, status: 'part_done', taskComplete: true, localReplans };
                }
                run.resolution = {
                    status: 'success',
                    message: stepResult.summary,
                    filesChanged: stepResult.filesChanged || run.editsApplied.map(edit => edit.path),
                    testsRun: !!stepResult.testsRun,
                    testsPassed: !!stepResult.testsPassed,
                    nextSteps: stepResult.nextSteps || [],
                    mode: run.mode,
                    abortedEarly: false,
                };
                run.phase = 'done';
                return { ok: true, status: 'run_done', taskComplete: true, localReplans };
            }

            if (!stepResult.ok) {
                host.traceFail(run, traceStep, stepResult.error);
                host.metrics().stepsFailed++;
                run.errors.push({ stepIndex: i, partId, error: stepResult.error });
                run.failedSteps = run.failedSteps || [];
                run.failedSteps.push({
                    stepIndex: i,
                    kind: step.kind,
                    path: step.path || null,
                    command: step.command || null,
                    oldPreview: step.kind === 'edit' ? String(step.old || '').substring(0, 100) : null,
                    newPreview: step.kind === 'edit' ? String(step.new || '').substring(0, 100) : null,
                    error: String(stepResult.error).substring(0, 300),
                    at: Date.now(),
                });

                const fatal = _classifyFatalError(stepResult.error);
                if (fatal) {
                    _log('error',
                        `run ${run.id}: fatal en step ${i + 1} (${step.kind}): ${stepResult.error}`
                    );
                    return {
                        ok: false,
                        error: `fatal: ${stepResult.error}`,
                        stepIndex: i,
                        fatal: true,
                        localReplans,
                    };
                }

                if (isWorkMode) {
                    _log('warn',
                        `run ${run.id}: step ${i + 1} (${step.kind}) falló en plan de trabajo; ` +
                        'se registra y se continúa sin replan'
                    );
                    continue;
                }

                if (getReplans() >= maxReplans) {
                    return {
                        ok: false,
                        error: `Fallo en step ${i + 1}: ${stepResult.error}`,
                        stepIndex: i,
                        localReplans,
                    };
                }

                try { await host.refreshDiagnosis(run); } catch (_) {}
                let replan = null;
                try {
                    replan = await host.replan({
                        task: run.task,
                        failedStep: step,
                        error: stepResult.error,
                        exploration: run.exploration,
                        mediaAssets: run.mediaAssets || [],
                        userAnswers: run.userAnswers || [],
                        previousAttempts: run.failedSteps || [],
                        remainingSteps: steps.slice(i + 1),
                    });
                    host.metrics().llmCalls++;
                } catch (replanError) {
                    _log('warn',
                        `run ${run.id}: replan falló en step ${i + 1}: ${replanError.message}`
                    );
                }
                bumpReplan();

                if (replan && Array.isArray(replan.steps) && replan.steps.length > 0) {
                    const replanSteps = prepareReplanSteps(replan.steps, i);
                    const availableSlots = Math.max(0, maxIter - steps.length);
                    const insertable = replanSteps.slice(0, availableSlots);
                    steps.splice(i + 1, 0, ...insertable);

                    if (insertable.length < replanSteps.length) {
                        _log('warn',
                            `run ${run.id}: replan de ${replanSteps.length} steps, ` +
                            `solo caben ${insertable.length}; ` +
                            `${replanSteps.length - insertable.length} steps de REPLAN descartados. ` +
                            'Los steps originales del plan NO se tocan.'
                        );
                    }
                    if (replanSteps.length > 0) {
                        host.dispatchEvent('coding_replan_inserted', {
                            runId: run.id,
                            afterStep: i,
                            newSteps: replanSteps.length,
                            scope: isPart ? 'part' : 'run',
                            perspectiveLevel: run._repairPerspective ?? null,
                        });
                    }
                }
                continue;
            }

            if (stepResult.ok && (step.kind === 'edit' || step.kind === 'write')) {
                try { await host.refreshDiagnosis(run); } catch (_) {}
            }
            host.traceEnd(run, traceStep, { output: stepResult.data || { ok: true } });
        }

        return { ok: true, status: 'completed', localReplans };
    }

    return { execute };
}
