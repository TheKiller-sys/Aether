import {
    capWorkPlan,
    hasSyntaxOnlySteps,
    hasMutatingStep,
    normalizeWorkMode,
    validateStepShapes,
} from '../../conversation/WorkPlanValidator.js';
import { autonomyEnabled } from '../../coding/AutonomyPolicy.js';

export function registerWorkRoute(app, dependencies) {
    const {
        _logHttp, aetherAgent, codingLoop, databaseManager, heavyLimiter,
        projectContextLoader, projectManager, systemCore, tuning,
    } = dependencies;

    app.post('/api/work', heavyLimiter, async (req, res) => {
        try {
            const {
                task, steps, projectId: requestedProjectId, wait,
            } = req.body || {};
            let normalizedMode;
            try {
                normalizedMode = normalizeWorkMode(req.body?.mode);
            } catch (error) {
                return res.status(400).json({ ok: false, error: error.message });
            }
            const maxLen = tuning('security.maxTaskLength', 10000);

            if (!task || typeof task !== 'string') {
                return res.status(400).json({ ok: false, error: 'task requerida (string)' });
            }
            if (task.length > maxLen) {
                return res.status(400).json({
                    ok: false,
                    error: `task excede ${maxLen} caracteres`,
                });
            }

            const shape = validateStepShapes(steps);
            if (!shape.ok) {
                return res.status(400).json({ ok: false, error: shape.error });
            }
            if (normalizedMode === 'syntax' && !hasSyntaxOnlySteps(steps)) {
                return res.status(400).json({
                    ok: false,
                    error: 'mode syntax requiere únicamente pasos verify con what:"syntax"',
                });
            }
            if (normalizedMode !== 'syntax' && !hasMutatingStep(steps)) {
                return res.status(400).json({
                    ok: false,
                    error: 'steps debe incluir al menos un paso que modifique el proyecto',
                });
            }

            const { limit, count, exceeded } = capWorkPlan(steps);
            if (exceeded) {
                return res.status(400).json({
                    ok: false,
                    error: `steps excede el límite de ${limit} pasos para Modo Trabajo (recibidos ${count})`,
                });
            }

            const activeProjectId = projectManager.getActiveId?.() || null;
            if (!activeProjectId) {
                return res.status(400).json({ ok: false, error: 'no hay proyecto activo' });
            }
            if (requestedProjectId && requestedProjectId !== activeProjectId) {
                return res.status(400).json({
                    ok: false,
                    error: 'projectId debe corresponder al proyecto activo',
                });
            }
            if (codingLoop.isBusy()) {
                return res.status(409).json({
                    ok: false,
                    error: 'busy',
                    message: 'hay otro run en curso',
                });
            }

            const activeProjectRoot = projectManager.getActiveRoot?.() || null;
            let projectContext = null;
            if (activeProjectRoot) {
                try {
                    projectContext = await projectContextLoader.load(activeProjectId, activeProjectRoot);
                } catch (err) {
                    _logHttp('warn', `POST /api/work: no se pudo cargar el contexto: ${err.message}`);
                }
            }

            const runId = `work_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
            const confirmationRequired = !autonomyEnabled()
                && normalizedMode !== 'syntax'
                && Boolean(tuning('coding.requireUserConfirmationForWrites', false));
            const warnings = normalizedMode !== 'syntax' && steps.some((step) => step.kind === 'edit')
                ? ['Los pasos edit requieren que old coincida exactamente con el archivo.']
                : [];
            _logHttp('info', `POST /api/work → ${runId} (mode=${normalizedMode}, steps=${steps.length})`);

            const runPromise = aetherAgent.run(task, {
                runId,
                mode: normalizedMode,
                projectId: activeProjectId,
                projectContext,
                proposedFixes: steps,
                skipArchitect: true,
                hasPlan: true,
                sessionId: null,
                source: 'work_mode',
            });

            if (wait === true || wait === 'true') {
                let result;
                try {
                    result = await runPromise;
                } catch (err) {
                    return res.status(500).json({ ok: false, error: err.message, runId });
                }
                const status = result?.resolution?.status || 'unknown';
                if (status === 'busy') {
                    return res.status(409).json({
                        ok: false,
                        error: 'busy',
                        runId,
                        message: result.resolution.message,
                    });
                }
                await databaseManager.saveRun(result);
                return res.json({
                    ok: ['success', 'success_with_warnings', 'success_no_changes'].includes(status),
                    message: `Run de trabajo completado (${normalizedMode})`,
                    runId: result.id,
                    status,
                    mode: normalizedMode,
                    projectId: activeProjectId,
                    confirmationRequired,
                    warnings,
                    timestamp: Date.now(),
                });
            }

            runPromise
                .then(async (result) => {
                    await databaseManager.saveRun(result);
                    systemCore.dispatchEvent('task_run_finished', {
                        runId: result.id,
                        status: result?.resolution?.status || 'unknown',
                    });
                })
                .catch((err) => {
                    systemCore.logSystem(`❌ /api/work run ${runId}: ${err.message}`, 'error');
                    systemCore.dispatchEvent('task_run_failed', { runId, error: err.message });
                });

            return res.status(202).json({
                ok: true,
                accepted: true,
                runId,
                status: 'running',
                mode: normalizedMode,
                projectId: activeProjectId,
                confirmationRequired,
                warnings,
                poll: `/api/runs/${runId}`,
                timestamp: Date.now(),
            });
        } catch (err) {
            if (!res.headersSent) res.status(500).json({ ok: false, error: err.message });
        }
    });
}
