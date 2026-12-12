import { projectMemory } from './ProjectMemory.js';
import { predictImpact } from './ChangeImpactPredictor.js';

/**
 * Host callbacks: getMetrics, repairMediaReferences, countFilesChanged,
 * currentProjectRoot, currentProjectId, verifyReferencedAssets,
 * runVerifyAllWithAutoFix, runRuntimeVerificationWithAutoFix,
 * runtimeHasHardFailure, buildFailureExplanation, executeSteps, and
 * updateManifestAfterRun. Services provide the application-level singletons.
 */
export function createRunFinalizer(host, services) {
    return new RunFinalizer(host, services);
}

class RunFinalizer {
    constructor(host, services) {
        this.host = host;
        this.services = services;
    }

    get metrics() {
        return this.host.getMetrics();
    }

    _applyRepairContractGate(run, status, filesChanged, log) {
        const contract = run.repairContract || run.autoFixResult?.repairContract;
        if (!contract) return status;

        const verified = contract.verification?.finalState === 'verified'
            && (contract.verification?.regressions || []).length === 0;
        if (!verified && status.startsWith('success')) {
            const gatedStatus = filesChanged > 0 ? 'partial' : 'failed';
            log('warn',
                `run ${run.id}: reparación no verificada por contrato ` +
                `(state=${contract.verification?.finalState || 'unknown'}, ` +
                `regressions=${(contract.verification?.regressions || []).length}) ` +
                `→ status="${gatedStatus}"`
            );
            return gatedStatus;
        }
        return status;
    }

    _recordImpactExperience(run, status, filesChanged, log) {
        const files = [...new Set((run.editsApplied || []).map(edit => edit.path).filter(Boolean))];
        const impact = Array.isArray(run.plannedImpact) && run.plannedImpact.length > 0
            ? run.plannedImpact
            : predictImpact(run.projectRoot || this.host.currentProjectRoot(), files);
        const predictedAffected = new Set(impact.flatMap(item => [
            item.file,
            ...(item.directDependents || item.dependents || []),
        ]));
        const unpredictedChanges = filesChanged > 0
            ? files.filter(file => !predictedAffected.has(file))
            : [];
        run.impactComparison = { predicted: impact, actualFiles: files, unpredictedChanges };
        const contract = run.repairContract || run.autoFixResult?.repairContract;
        if (contract && unpredictedChanges.length > 0) {
            contract.verification.regressions = [...new Set([
                ...(contract.verification.regressions || []),
                ...unpredictedChanges,
            ])];
        }
        status = this._applyRepairContractGate(run, status, filesChanged, log);
        projectMemory.saveExperience({
            projectId: run.projectId || null,
            type: unpredictedChanges.length
                ? 'regression_introduced'
                : status.startsWith('success') ? 'repair_success' : 'repair_failed',
            context: { files, impact: impact.map(item => item.estimatedScope) },
            outcome: status,
            rootCause: run.diagnosis?.[0]?.message || run.task || null,
            regressions: unpredictedChanges,
        });
        return status;
    }

    async prepareVerificationPhase(run) {
        run.phase = 'verifying';
        this.services.systemCore.setPhase('verifying', run.id);
        try {
            await this.host.repairMediaReferences(run);
        } catch (error) {
            this.services.log('warn', `run ${run.id}: media repair throw: ${error.message}`);
        }
    }

    async collectErrors({ projectRoot, level = 'build' }) {
        try {
            return await this.services.autoFixer._collectErrors({ projectRoot, level });
        } catch (_) {
            return [];
        }
    }

    async maybeRunAutoFix(run) {
        const { autoFixer, systemCore, tuning, log } = this.services;
        if (!tuning('coding.autoFixEnabled', true) || run.autoFixResult) {
            return run.autoFixResult || null;
        }

        const attributable = (Array.isArray(run.diagnosis) ? run.diagnosis : [])
            .filter(error => error && error.file).length;
        const hasWork = (run.editsApplied || []).length > 0
            || attributable > 0
            || this.host.countFilesChanged(run) > 0
            || (run.partsCompleted || 0) > 0
            || (run.mediaStats?.downloaded || 0) > 0;
        if (!hasWork) {
            if (Array.isArray(run.diagnosis) && run.diagnosis.length > 0) {
                log('warn',
                    `run ${run.id}: autofix omitido — ${run.diagnosis.length} diagnóstico(s) ` +
                    'sin archivo atribuible'
                );
            }
            return null;
        }

        const projectRoot = run.projectRoot || this.host.currentProjectRoot();
        const projectType = run.blueprint?.thinking?.projectType
            || run.projectContext?.manifest?.detectedDomain || 'web_app';
        const stack = run.blueprint?.thinking?.stack || run.projectContext?.stack || {};

        try {
            const initialErrors = [
                ...(await this.collectErrors({ projectRoot, level: 'build' })),
                ...((await this.host.verifyReferencedAssets(run)).errors || []),
            ];
            const shared = {
                run,
                projectRoot,
                projectType,
                stack,
                initialErrors,
                additionalErrors: async () => (await this.host.verifyReferencedAssets(run)).errors,
            };
            const fixResult = run._aetherAgent
                ? await run._aetherAgent.fix(shared)
                : await autoFixer.fix({
                    ...shared,
                    executor: (steps, opts) => this.host.executeSteps(run, steps, 0, opts),
                    onEvent: (type, data) => systemCore.dispatchEvent(type, data),
                });
            run.autoFixResult = fixResult;
            this.metrics.autoFixRuns++;
            if (fixResult.ok) this.metrics.autoFixSucceeded++;
            else this.metrics.autoFixFailed++;
            log(fixResult.ok ? 'info' : 'warn',
                `run ${run.id}: auto-fix ${fixResult.ok ? 'OK' : 'NO resolvió'} ` +
                `(${fixResult.reason}) · ${fixResult.iterations} iteraciones` +
                (fixResult.remainingErrors?.length > 0
                    ? ` · ${fixResult.remainingErrors.length} error(es) persistente(s)`
                    : '')
            );
            return fixResult;
        } catch (fixErr) {
            log('warn', `run ${run.id}: autoFixer throw: ${fixErr.message}`);
            run.autoFixResult = { ok: false, reason: 'throw', error: fixErr.message };
            this.metrics.autoFixRuns++;
            this.metrics.autoFixFailed++;
            return run.autoFixResult;
        }
    }

    async runFinalVerification(run) {
        const { blackboard, editVerifier, log, tuning } = this.services;
        const tVerify0 = Date.now();
        let finalVerif = { ok: false, summary: 'sin verificación (default)', tests: null, linter: null };
        try {
            finalVerif = await this.host.runVerifyAllWithAutoFix(run);
        } catch (verErr) {
            log('warn', `run ${run.id}: verifyAll throw: ${verErr.message}`);
            finalVerif = {
                ok: false, error: verErr.message,
                summary: `verifyAll threw: ${verErr.message}`,
                tests: null, linter: null,
            };
        }
        run.timings.verify = Date.now() - tVerify0;
        run.finalVerification = finalVerif;
        try { blackboard.write('verification', 'final', finalVerif, 'CodingLoop'); } catch (_) {}

        const tRuntime0 = Date.now();
        let runtimeVerif = { ok: false, skipped: false, error: 'init', errors: [] };
        try {
            runtimeVerif = await this.host.runRuntimeVerificationWithAutoFix(run);
        } catch (rtErr) {
            log('warn', `run ${run.id}: runtime verify throw: ${rtErr.message}`);
            runtimeVerif = {
                ok: false, skipped: false, wasFixed: false,
                errors: [{ type: 'verify_runtime_throw', message: rtErr.message }],
                warnings: [],
                checks: { visual: { screenshots: [] } },
                durationMs: 0,
            };
        }
        run.timings.runtime = Date.now() - tRuntime0;
        run.runtimeVerification = runtimeVerif;

        if (runtimeVerif && runtimeVerif.wasFixed && !runtimeVerif.skipped) {
            try {
                const reverification = await editVerifier.verifyAll();
                if (!reverification.ok) {
                    finalVerif = reverification;
                    log('warn',
                        `run ${run.id}: verifyAll falla TRAS runtime auto-fix → degradando status`
                    );
                }
            } catch (_) {}
        }

        try {
            const mediaChecks = await this.host.verifyReferencedAssets(run);
            const assetErrors = Array.isArray(mediaChecks.errors) ? mediaChecks.errors : [];
            const assetWarnings = Array.isArray(mediaChecks.warnings) ? mediaChecks.warnings : [];
            const strict = tuning('verifier.assets.strict', true);
            const blocking = assetErrors.filter(error => error.code === 'ASSET_MISSING');
            const nonBlocking = [
                ...assetErrors.filter(error => error.code !== 'ASSET_MISSING'),
                ...assetWarnings,
            ];
            run.assetCheck = mediaChecks;

            if (blocking.length > 0 && strict) {
                finalVerif = {
                    ...finalVerif,
                    ok: false,
                    summary: `${finalVerif.summary || 'verificación final'} · ` +
                        `${blocking.length} asset(s) faltante(s)` +
                        (mediaChecks.truncated ? ' (lista truncada)' : ''),
                    errors: [...(finalVerif.errors || []), ...blocking],
                    warnings: [...(finalVerif.warnings || []), ...nonBlocking],
                };
                run.diagnosis = [
                    ...(Array.isArray(run.diagnosis) ? run.diagnosis : []),
                    ...blocking,
                ];
                run.finalVerification = finalVerif;
            } else if (assetErrors.length > 0 || assetWarnings.length > 0) {
                finalVerif = {
                    ...finalVerif,
                    warnings: [
                        ...(finalVerif.warnings || []),
                        ...(strict ? nonBlocking : assetErrors.concat(assetWarnings)),
                    ],
                };
                run.finalVerification = finalVerif;
            }
            try {
                blackboard.write('verification', 'assets', {
                    checked: mediaChecks.checked || 0,
                    missing: blocking.length,
                    warnings: assetErrors.length + assetWarnings.length,
                    truncated: mediaChecks.truncated === true,
                }, 'CodingLoop');
                blackboard.write('verification', 'final', finalVerif, 'CodingLoop');
            } catch (_) {}
        } catch (assetErr) {
            log('warn', `run ${run.id}: asset verify throw: ${assetErr.message}`);
        }

        return { finalVerif, runtimeVerif };
    }

    async _verificationPhase(run, options = {}) {
        const verify = typeof options.verification === 'function'
            ? options.verification
            : () => this.runFinalVerification(run);
        const out = await verify();
        if (!out || !out.finalVerif) {
            this.services.log('warn',
                `run ${run.id}: verification provider no devolvió finalVerif; ` +
                'se usa la verificación propia'
            );
            return this.runFinalVerification(run);
        }
        return out;
    }

    buildResolution(run, {
        status,
        finalVerif = null,
        runtimeVerif = null,
        failureExplanation = null,
        existingResolution = null,
        mode = run.mode,
        abortedEarly = false,
        abortReason = null,
        abortFatalCode = null,
        abortFatalCategory = null,
        message = null,
        extra = {},
    }) {
        const verification = finalVerif ? {
            ok: finalVerif.ok,
            summary: finalVerif.summary,
            errorsCount: (finalVerif.errors || []).length,
            errorCount: finalVerif.errorCount ?? (finalVerif.errors || []).length,
            errorCodes: finalVerif.errorCodes || [],
            errors: (finalVerif.errors || []).slice(0, 10).map(error => ({
                type: error.type || null,
                file: error.file || null,
                line: error.line ?? null,
                code: error.code || null,
                name: error.name || null,
                message: String(error.message || '').substring(0, 500),
            })),
            tests: finalVerif.testsSummary || null,
            rawExcerpt: finalVerif.rawExcerpt || null,
            regression: finalVerif.regression || null,
            noConvergence: finalVerif.noConvergence === true,
            wasFixed: finalVerif.wasFixed === true,
            skipped: finalVerif.skipped === true,
            syntaxErrors: finalVerif.syntax?.syntaxErrors ?? null,
            typeErrors: finalVerif.syntax?.typeErrors ?? null,
            syntaxCheck: finalVerif.syntax || null,
        } : null;
        const runtimeVerification = !runtimeVerif || runtimeVerif.skipped ? null : {
            ok: runtimeVerif.ok,
            wasFixed: !!runtimeVerif.wasFixed,
            skipped: runtimeVerif.skipped === true,
            errorsCount: (runtimeVerif.errors || []).length,
            httpChecks: runtimeVerif.checks?.http?.checks?.length || 0,
            errors: (runtimeVerif.errors || []).slice(0, 5).map(error => ({
                type: error.type,
                message: String(error.message || '').substring(0, 400),
            })),
            repairCycle: runtimeVerif.repairCycle || null,
            perspectivesTried: runtimeVerif.repairCycle?.history
                ?.map(item => item.perspectiveLevel) || [],
            lastError: runtimeVerif.repairCycle?.lastError || null,
            explanation: runtimeVerif.explanation || null,
            screenshots: runtimeVerif.checks?.visual?.screenshots || [],
            durationMs: runtimeVerif.durationMs || 0,
        };
        const resolutionMessage = message || [
            existingResolution?.message || finalVerif?.summary || 'sin verificación',
            ...((finalVerif?.errors || []).slice(0, 3).map(error =>
                `· ${error.code || 'ERROR'}` +
                `${error.file ? ` ${error.file}${error.line ? `:${error.line}` : ''}` : ''}` +
                ` — ${String(error.message || '').substring(0, 160)}`
            )),
        ].join('\n');
        const repairContract = run.repairContract || run.autoFixResult?.repairContract || null;
        const hypotheses = repairContract?.reasoning?.hypotheses || [];
        const confirmations = repairContract?.reasoning?.confirmations || [];
        const regressionCount = (repairContract?.verification?.regressions || []).length
            + (run.impactComparison?.unpredictedChanges || []).length;
        const repairMetrics = {
            tasksCompletedOk: status === 'success' || status === 'success_with_warnings' ? 1 : 0,
            rootCauseFixed: repairContract?.verification?.finalState === 'verified',
            regressionsIntroduced: regressionCount,
            diagnosisPrecision: hypotheses.length > 0
                ? confirmations.length / hypotheses.length
                : 0,
            unnecessaryEdits: Number(run.unnecessaryEdits) || 0,
            repairAttempts: (Number(run.autoFixResult?.iterations) || 0)
                + (Number(finalVerif?.investigation?.attempts) || 0)
                + (Number(runtimeVerif?.repairCycle?.attempts) || 0),
            repeatedOps: Number(run.repeatedOps) || 0,
            tokensUsed: Number(run.tokensUsed || run.usage?.totalTokens) || 0,
            durationMs: Number(run.durationMs)
                || (run.startedAt ? Math.max(0, Date.now() - run.startedAt) : 0),
            evidenceBackedResults: (Array.isArray(repairContract?.problem?.evidence)
                ? repairContract.problem.evidence.length : 0)
                + (Array.isArray(repairContract?.reasoning?.evidence)
                    ? repairContract.reasoning.evidence.length : 0),
        };
        run.resolution = {
            status,
            message: resolutionMessage,
            filesChanged: [...new Set((run.editsApplied || [])
                .map(edit => edit.path).filter(Boolean))],
            testsRun: !!finalVerif?.tests,
            testsPassed: !!finalVerif?.tests?.passed,
            nextSteps: existingResolution?.nextSteps?.length
                ? existingResolution.nextSteps
                : (failureExplanation?.nextSteps || []),
            explanation: failureExplanation,
            mode,
            abortedEarly,
            abortReason: abortReason || run.abortReason || null,
            ...(abortFatalCode !== null ? { abortFatalCode } : {}),
            ...(abortFatalCategory !== null ? { abortFatalCategory } : {}),
            verification,
            autoFixResult: run.autoFixResult ? {
                ok: run.autoFixResult.ok,
                reason: run.autoFixResult.reason,
                error: run.autoFixResult.error,
            } : null,
            autoFixRuns: run.autoFixResult ? 1 : 0,
            autoFixSucceeded: run.autoFixResult?.ok ? 1 : 0,
            autoFixFailed: run.autoFixResult && !run.autoFixResult.ok ? 1 : 0,
            rescuedSteps: run.rescuedSteps || [],
            prerequisitesCreated: run.prerequisitesCreated || [],
            scopeViolations: run.scopeViolations || [],
            declaredFiles: run.declaredFiles || null,
            repairMetrics,
            warnings: (run.errors || [])
                .filter(error => error.step === 'proposedFix')
                .map(error => ({ path: error.path, reason: error.error })),
            proposedFixesDropped: (run.errors || [])
                .filter(error => error.step === 'proposedFix')
                .map(error => ({ path: error.path, reason: error.error })),
            // FIX-REJECTED-REPORT: qué pasos se rechazaron y por qué.
            rejectedSteps: (run.errors || [])
                .filter(error => /user_rejected|rejected|scope|not_found/.test(String(error.error || '')))
                .map(error => ({
                    stepIndex: error.stepIndex ?? null,
                    path: error.path || null,
                    reason: String(error.error || '').substring(0, 300),
                })),
            rejectedCount: (run.errors || []).filter(error =>
                /user_rejected|rejected/.test(String(error.error || ''))
            ).length,
            errors: [
                ...(run.errors || []).slice(0, 5).map(error => ({
                    source: 'run',
                    step: error.step || null,
                    stepIndex: error.stepIndex ?? null,
                    error: String(error.error || '').substring(0, 500),
                })),
                ...((finalVerif?.errors || []).slice(0, 10).map(error => ({
                    source: 'verification',
                    type: error.type || null,
                    file: error.file || null,
                    line: error.line ?? null,
                    code: error.code || null,
                    name: error.name || null,
                    error: String(error.message || '').substring(0, 500),
                }))),
            ].slice(0, 15),
            failedSteps: (run.failedSteps || []).slice(0, 8).map(step => ({
                stepIndex: step.stepIndex,
                kind: step.kind,
                path: step.path,
                command: step.command,
                error: String(step.error || '').substring(0, 400),
            })),
            timings: run.timings,
            runtimeVerification,
            ...extra,
        };
        return run.resolution;
    }

    async finalizeArchitectRun(run, blueprint, options = {}) {
        const { log } = this.services;
        if (run.abortedEarly) {
            run.phase = 'done';
            const total = blueprint.parts.length;
            const completed = run.partsCompleted || 0;
            const filesChanged = this.host.countFilesChanged(run);
            const failureExplanation = this.host.buildFailureExplanation(
                run, run.finalVerification, run.runtimeVerification,
            );

            this.buildResolution(run, {
                status: 'failed',
                finalVerif: run.finalVerification || null,
                runtimeVerif: run.runtimeVerification || null,
                failureExplanation,
                mode: run.mode,
                abortedEarly: true,
                abortReason: run.abortReason,
                abortFatalCode: run.abortFatalCode || null,
                abortFatalCategory: run.abortFatalCategory || null,
                message:
                    `Run abortado: ${run.abortReason || 'error de entorno'}. ` +
                    `${completed}/${total} partes completadas antes del abort.`,
                extra: {
                    partsTotal: total,
                    partsCompleted: completed,
                    partsFailed: (run.partsFailed || []).map(part => ({
                        id: part.id, name: part.name, reason: part.reason,
                    })),
                    truncatedParts: run.truncatedParts || [],
                    blueprintId: blueprint.id,
                    partsAutoCompleted: run.partsAutoCompleted || [],
                    errors: (run.errors || []).slice(0, 5),
                    filesChangedCount: filesChanged,
                },
            });
            this.metrics.runsFailed++;
            log('warn', `run ${run.id}: finalizado (aborted) · ${completed}/${total} partes`);
            return this.finalize(run);
        }

        await this.prepareVerificationPhase(run);
        await this.maybeRunAutoFix(run);
        const { finalVerif, runtimeVerif } = await this._verificationPhase(run, options);

        const total = blueprint.parts.length;
        const completed = run.partsCompleted || 0;
        const failedCount = (run.partsFailed || []).length;
        const truncatedCount = (run.truncatedParts || []).length;
        const autoCompletedCount = (run.partsAutoCompleted || []).length;
        const filesChanged = this.host.countFilesChanged(run);

        run.phase = 'done';
        let status;
        if (completed === 0) status = 'failed';
        else if (failedCount > 0) status = 'partial';
        else if (truncatedCount > 0) status = 'partial_truncated';
        else if (filesChanged === 0) status = 'success_no_changes';
        else if (!finalVerif.ok) status = filesChanged > 0 ? 'partial' : 'failed';
        else status = 'success';

        if (!runtimeVerif.skipped) {
            if (runtimeVerif.ok) {
                this.metrics.runtimeVerified++;
                if (runtimeVerif.wasFixed && status === 'success') status = 'success_with_warnings';
            } else {
                this.metrics.runtimeFailed++;
                if (this.host.runtimeHasHardFailure(runtimeVerif) && status === 'success') {
                    status = 'partial';
                } else if (status === 'success') status = 'success_with_warnings';
                else if (status === 'success_with_warnings') status = 'partial';
                else if (status === 'success_no_changes') status = 'partial';
                log('warn',
                    `run ${run.id}: runtime falla tras auto-fix ` +
                    `(${(runtimeVerif.errors || []).length} errores) → status="${status}"`
                );
            }
        }

        status = this._recordImpactExperience(run, status, filesChanged, log);
        const projectNow = this.host.currentProjectId();
        const projectChanged = projectNow !== run.projectId;
        if (projectChanged) {
            this.metrics.projectChangedMidRun++;
            log('warn',
                `run ${run.id}: proyecto cambió durante el run: ${run.projectId} → ${projectNow}`
            );
        }

        const partsBits = [`${completed}/${total} partes completadas`];
        if (failedCount > 0) partsBits.push(`${failedCount} fallidas`);
        if (autoCompletedCount > 0) partsBits.push(`${autoCompletedCount} auto-completadas`);
        if (truncatedCount > 0) partsBits.push(`${truncatedCount} truncadas por presupuesto`);
        if (filesChanged === 0) partsBits.push('0 archivos modificados');
        if (run.rescuedSteps && run.rescuedSteps.length > 0) {
            partsBits.push(`${run.rescuedSteps.length} steps rescatados`);
        }
        if (run.prerequisitesCreated && run.prerequisitesCreated.length > 0) {
            partsBits.push(`${run.prerequisitesCreated.length} prereqs auto-creados`);
        }
        if (!runtimeVerif.skipped) {
            if (runtimeVerif.ok) {
                partsBits.push(runtimeVerif.wasFixed ? 'runtime OK (auto-fixed)' : 'runtime OK');
                if (runtimeVerif.checks?.visual?.screenshots?.length > 0) {
                    partsBits.push(
                        `${runtimeVerif.checks.visual.screenshots.filter(s => !s.error).length} screenshots`
                    );
                }
            } else {
                partsBits.push('runtime FALLA');
            }
        }
        if (run.mode !== 'create') partsBits.unshift(`modo=${run.mode}`);

        let diagnosticMsg = '';
        if (status === 'failed' && run.errors.length > 0) {
            const firstErr = run.errors[0];
            diagnosticMsg = ` · primer error: ${String(firstErr.error || firstErr).substring(0, 150)}`;
        }
        const failureExplanation = status === 'failed' || status === 'partial'
            ? this.host.buildFailureExplanation(run, finalVerif, runtimeVerif)
            : null;
        this.buildResolution(run, {
            status,
            finalVerif,
            runtimeVerif,
            failureExplanation,
            mode: run.mode,
            message: partsBits.join(', ')
                + ` · ${finalVerif.summary || 'sin verificación'}`
                + diagnosticMsg,
            extra: {
                partsTotal: total,
                partsCompleted: completed,
                partsFailed: (run.partsFailed || []).map(part => ({
                    id: part.id, name: part.name, reason: part.reason,
                })),
                truncatedParts: run.truncatedParts || [],
                blueprintId: blueprint.id,
                projectChanged,
                noChanges: status === 'success_no_changes',
                partsAutoCompleted: run.partsAutoCompleted || [],
                errors: (run.errors || []).slice(0, 5),
                filesChangedCount: filesChanged,
            },
        });

        this._recordStatusMetric(status);
        log('info',
            `run ${run.id}: finalizado (${status}) · ${completed}/${total} partes · ` +
            `${filesChanged} archivos`
        );
        return this.finalize(run);
    }

    async finalizeStandardRun(run, options = {}) {
        const { log } = this.services;
        const existingResolution = run.resolution || null;
        await this.prepareVerificationPhase(run);
        await this.maybeRunAutoFix(run);
        const { finalVerif, runtimeVerif } = await this._verificationPhase(run, options);
        const filesChanged = this.host.countFilesChanged(run);

        let status;
        if (existingResolution?.status === 'success' && finalVerif.ok) status = 'success';
        else if (existingResolution?.status === 'success' && !finalVerif.ok) {
            status = filesChanged > 0 ? 'partial' : 'failed';
        } else if (finalVerif.ok && filesChanged > 0) status = 'success';
        else if (finalVerif.ok && filesChanged === 0) status = 'success_no_changes';
        else status = filesChanged > 0 ? 'partial' : 'failed';

        if (existingResolution?.status === 'no_plan' && finalVerif.ok && filesChanged === 0) {
            status = 'no_plan';
        }

        if (!runtimeVerif.skipped) {
            if (runtimeVerif.ok) {
                this.metrics.runtimeVerified++;
                if (runtimeVerif.wasFixed && status === 'success') status = 'success_with_warnings';
            } else {
                this.metrics.runtimeFailed++;
                if (this.host.runtimeHasHardFailure(runtimeVerif) && status === 'success') {
                    status = 'partial';
                } else if (status === 'success') status = 'success_with_warnings';
                else if (status === 'success_with_warnings') status = 'partial';
                else if (status === 'success_no_changes') status = 'partial';
                log('warn',
                    `run ${run.id}: runtime falla (${(runtimeVerif.errors || []).length} errores) ` +
                    `→ status="${status}"`
                );
            }
        }

        const hadDiagnosis = Array.isArray(run.diagnosis) && run.diagnosis.length > 0;
        if (hadDiagnosis && filesChanged === 0
            && (status === 'success' || status === 'success_no_changes')) {
            status = 'failed';
            log('warn',
                `run ${run.id}: FIX-T: ${run.diagnosis.length} diagnosis errors pero 0 archivos modificados -> failed`
            );
        }

        status = this._recordImpactExperience(run, status, filesChanged, log);
        const failureExplanation = status === 'failed' || status === 'partial'
            ? this.host.buildFailureExplanation(run, finalVerif, runtimeVerif)
            : null;
        this.buildResolution(run, {
            status,
            finalVerif,
            runtimeVerif,
            failureExplanation,
            existingResolution,
            mode: run.mode,
            abortedEarly: false,
            extra: { noChanges: status === 'success_no_changes' },
        });
        run.phase = 'done';
        this._recordStatusMetric(status);
        log('info', `run ${run.id}: finalizado (${status}) · ${filesChanged} archivos`);
        return this.finalize(run);
    }

    async finalizeSyntaxRun(run, verification) {
        const status = verification.ok
            ? verification.skipped ? 'success_with_warnings' : 'success'
            : 'failed';
        this.buildResolution(run, {
            status,
            finalVerif: verification,
            runtimeVerif: { skipped: true },
            mode: 'syntax',
            message: verification.summary,
            extra: {
                syntaxCheck: verification.syntax || null,
                verificationSkipped: verification.skipped === true,
            },
        });
        run.phase = 'done';
        this._recordStatusMetric(status);
        return this.finalize(run);
    }

    _recordStatusMetric(status) {
        if (status === 'success' || status === 'success_with_warnings') {
            this.metrics.runsCompleted++;
        } else if (status === 'success_no_changes') {
            this.metrics.runsNoChanges++;
        } else if (status === 'partial' || status === 'partial_truncated') {
            this.metrics.runsPartial++;
        } else {
            this.metrics.runsFailed++;
        }
    }

    finalize(run) {
        const { blackboard, log, projectMemory, reasoningTrace, systemCore } = this.services;
        if (run._strategy && run.resolution) {
            run.resolution._strategy = run._strategy.id || null;
            run.resolution._strategyReason = run._strategy.reason || null;
        }
        if (run.resolution && run.traceId) run.resolution.traceId = run.traceId;
        run.completedAt = Date.now();
        run.durationMs = run.completedAt - run.startedAt;

        try {
            if (run.traceId) {
                const badStatuses = ['error', 'failed', 'partial', 'partial_truncated', 'aborted'];
                if (badStatuses.includes(run.resolution?.status)) {
                    reasoningTrace.failTrace(run.traceId, run.resolution?.message || 'error');
                } else {
                    reasoningTrace.concludeTrace(run.traceId, {
                        conclusion: run.resolution?.message || run.resolution?.status || 'done',
                        confidence: run.resolution?.status === 'success' ? 0.85 : 0.5,
                        metadata: { filesChanged: this.host.countFilesChanged(run) },
                    });
                }
            }
        } catch (_) {}

        try {
            blackboard.write('result', 'resolution', run.resolution, 'CodingLoop');
            blackboard.write('result', 'durationMs', run.durationMs, 'CodingLoop');
            if (run.blueprintId) {
                blackboard.write('result', 'blueprintId', run.blueprintId, 'CodingLoop');
            }
            if (run.abortedEarly) {
                blackboard.write('result', 'abortedEarly', {
                    reason: run.abortReason, code: run.abortFatalCode,
                }, 'CodingLoop');
            }
            blackboard.closeScope(false);
        } catch (_) {}

        projectMemory.addRun(run);
        systemCore.systemState.lastRunAt = run.completedAt;
        if (run.mode !== 'syntax') {
            this.host.updateManifestAfterRun(run).catch(() => {});
        }
        systemCore.dispatchEvent('coding_run_completed', {
            runId: run.id,
            projectId: run.projectId || null,
            status: run.resolution?.status,
            mode: run.mode,
            durationMs: run.durationMs,
            filesChanged: this.host.countFilesChanged(run),
            strategy: run._strategy?.id || null,
            strategyReason: run._strategy?.reason || null,
            partsTotal: run.partsTotal || 0,
            partsCompleted: run.partsCompleted || 0,
            partsFailed: (run.partsFailed || []).length,
            truncatedParts: (run.truncatedParts || []).length,
            rescuedSteps: (run.rescuedSteps || []).length,
            prerequisitesCreated: (run.prerequisitesCreated || []).length,
            partsAutoCompleted: (run.partsAutoCompleted || []).length,
            abortedEarly: !!run.abortedEarly,
            abortReason: run.abortReason || null,
            abortFatalCode: run.abortFatalCode || null,
            runtimeVerification: run.resolution?.runtimeVerification || null,
            warnings: run.resolution?.warnings || [],
        });
        return run;
    }
}
