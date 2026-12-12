import { newRunId } from '../../core/ids.js';
import {
    capWorkPlan,
    hasMutatingStep,
    hasSyntaxOnlySteps,
    normalizeWorkMode,
    validateStepShapes,
} from '../../conversation/WorkPlanValidator.js';
import { claimsRunLaunch, isRunConfirmation, stripConfirmTokens, userOrderedExecution } from '../../conversation/WorkspaceIntent.js';
import { savePendingRun } from '../../conversation/PendingRunStore.js';
import { saveChatAttachments } from '../../coding/ChatAttachment.js';

function guardLaunchClaim(text, modelText, launched) {
    if (launched || (!claimsRunLaunch(text) && !claimsRunLaunch(modelText))) {
        return { text, systemNotice: null };
    }
    const systemNotice = {
        kind: 'hallucinated_launch',
        text: '⚠️ El orquestador NO lanzó ningún run. La afirmación de lanzamiento es incorrecta; ' +
            'el contenido que sigue se conserva sin verificar.',
    };
    const body = text === modelText ? text : `${text}\n\n${modelText}`;
    return { text: `[SISTEMA] ${systemNotice.text}\n\n---\n\n${body}`, systemNotice };
}

export function registerTaskRoute(app, dependencies, routeIndex) {
    const {
        _checkModuleMethods, _launchNextPhaseRun, _logHttp, aetherAgent,
        aetherPersona, chatSessionManager, clearPendingPhase, clearPendingRun,
        codingLoop, consumePendingRun, conversationalOrchestrator, databaseManager,
        editPlanner, heavyLimiter, llmBridge, peekPendingPhase, peekPendingRun,
        projectContextLoader, projectManager, projectManifest, projectMemory,
        systemCore, taskClassifier, tuning,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.post('/api/task', heavyLimiter, async (req, res) => {
                    try {
                        const task = req.body?.task;
                        const maxLen = tuning('security.maxTaskLength', 10000);
                        if (!task || typeof task !== 'string') {
                            return res.status(400).json({ ok: false, error: 'task requerida (string)' });
                        }
                        if (task.length > maxLen) {
                            return res.status(400).json({
                                ok: false, error: `task excede ${maxLen} caracteres`,
                            });
                        }
                        if (!llmBridge.isConfigured()) {
                            return res.status(503).json({ ok: false, error: 'LLM no configurado' });
                        }
                        if (codingLoop.isBusy()) {
                            return res.status(409).json({
                                ok: false,
                                error: 'busy',
                                message: 'hay otro run en curso; reintenta cuando termine',
                                activeRunId: systemCore.systemState?.currentRunId || null,
                            });
                        }
                        const plannerCheck = _checkModuleMethods('editPlanner', editPlanner);
                        if (!plannerCheck.ok) {
                            return res.status(500).json({
                                ok: false,
                                error: `EditPlanner incompleto: faltan ${plannerCheck.missing.join(', ')}`,
                            });
                        }
            
                        const activeProjectId = projectManager.getActiveId?.() || null;
                        const activeProjectRoot = projectManager.getActiveRoot?.() || null;
                        const hasActiveProject = !!activeProjectId;
                        if (hasActiveProject) {
                            try {
                                await projectMemory.ensureIndexed(tuning('coding.exploreIndexWaitMs', 15000));
                            } catch (err) {
                                _logHttp('warn', `POST /api/task: no se pudo esperar el índice del proyecto: ${err.message}`);
                            }
                        }
                        const hasIndexedFiles = (projectMemory.getAllFiles?.() || []).length > 0;
            
                        let mode = 'create';
                        let projectContext = null;
                        if (hasActiveProject && hasIndexedFiles) {
                            mode = 'edit';
                            try {
                                projectContext = await projectContextLoader.load(
                                    activeProjectId, activeProjectRoot
                                );
                            } catch (_) {
                                projectContext = null;
                            }
                        }
            
                        const runId = newRunId();
                        _logHttp('info', `POST /api/task → ${runId} (mode=${mode})`);
                        const loopState = codingLoop.getState();
                        if (loopState?.busy || loopState?.currentRunId) {
                            return res.status(409).json({
                                ok: false,
                                error: 'busy',
                                runId,
                                message: 'hay otro run en curso',
                            });
                        }
            
                        const runPromise = aetherAgent.run(task, {
                            runId,
                            mode,
                            projectId: hasActiveProject ? activeProjectId : undefined,
                            projectContext,
                        });
                        if (req.query.wait === 'true') {
                            let result;
                            try {
                                result = await runPromise;
                            } catch (err) {
                                systemCore.logSystem(`❌ /api/task run ${runId}: ${err.message}`, 'error');
                                return res.status(500).json({ ok: false, error: err.message, runId });
                            }
            
                            const status = result?.resolution?.status || 'unknown';
                            if (status === 'busy') {
                                return res.status(409).json({
                                    ok: false,
                                    error: 'busy',
                                    runId,
                                    message: result.resolution.message || 'hay otro run en curso',
                                });
                            }
                            if (!result || !result.id) {
                                return res.status(500).json({
                                    ok: false,
                                    error: result?.resolution?.message || 'run_no_iniciado',
                                    runId,
                                    status,
                                });
                            }
            
                            await databaseManager.saveRun(result);
                            return res.json({
                                ok: ['success', 'success_with_warnings', 'success_no_changes'].includes(status),
                                message: `Run completado (${mode})`,
                                runId: result.id,
                                status,
                                resolution: result.resolution || null,
                                mode,
                                projectId: hasActiveProject ? activeProjectId : null,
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
                                systemCore.logSystem(`❌ /api/task run ${runId}: ${err.message}`, 'error');
                                systemCore.dispatchEvent('task_run_failed', { runId, error: err.message });
                            });
            
                        return res.status(202).json({
                            ok: true,
                            accepted: true,
                            runId,
                            status: 'running',
                            mode,
                            projectId: hasActiveProject ? activeProjectId : null,
                            poll: `/api/runs/${runId}`,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        if (!res.headersSent) {
                            res.status(500).json({ ok: false, error: err.message });
                        }
                    }
                });
            break;
        }
        case 1: {
            app.post('/api/chat', heavyLimiter, async (req, res) => {
                    try {
                        const {
                            message: rawMessage,
                            sessionId: incomingSessionId,
                            sessionName,
                            attachments: rawAttachments,
                        } = req.body || {};
                        const maxLen = tuning('security.maxChatLength', 20000);
                        if (rawAttachments !== undefined && rawAttachments !== null
                            && !Array.isArray(rawAttachments)) {
                            return res.status(400).json({ ok: false, error: 'attachments debe ser un array' });
                        }
                        const _hasAttachments = Array.isArray(rawAttachments) && rawAttachments.length > 0;
                        const message = (typeof rawMessage === 'string' && rawMessage.trim())
                            ? rawMessage.trim()
                            : (_hasAttachments ? 'He adjuntado esta imagen para el proyecto.' : null);
            
                        if (!message || typeof message !== 'string') {
                            return res.status(400).json({ ok: false, error: 'message requerido (string)' });
                        }
                        if (message.length > maxLen) {
                            return res.status(400).json({
                                ok: false, error: `message excede ${maxLen} caracteres`,
                            });
                        }
                        if (incomingSessionId !== undefined && incomingSessionId !== null &&
                            typeof incomingSessionId !== 'string') {
                            return res.status(400).json({
                                ok: false, error: 'sessionId debe ser string o null',
                            });
                        }
            
                        let session = null;
                        if (incomingSessionId) {
                            session = await chatSessionManager.getSession(incomingSessionId);
                        }
                        if (!session) {
                            session = await chatSessionManager.createSession({
                                name: sessionName || null,
                            });
                        }
                        if (!session) {
                            return res.status(500).json({
                                ok: false, error: 'no pude crear sesión de chat (DB no disponible)',
                            });
                        }
            
                        try {
                            await aetherPersona.ensureHistory(session.id, async () => {
                                return await chatSessionManager.getPersonaHistory(session.id, { limit: 60 });
                            });
                        } catch (hydErr) {
                            _logHttp('warn', `persona ensureHistory: ${hydErr.message}`);
                        }
            
                        const activeProjectId = projectManager.getActiveId?.() || null;
                        const activeProject = projectManager.getActiveProject?.() || null;
                        const activeProjectRoot = projectManager.getActiveRoot?.() || null;
                        const hasActiveProject = !!activeProjectId;

                        let savedAttachments = [];
                        if (_hasAttachments) {
                            if (!hasActiveProject || !activeProjectRoot) {
                                return res.status(400).json({
                                    ok: false,
                                    code: 'NO_ACTIVE_PROJECT',
                                    error: 'Necesitas un proyecto activo para adjuntar imágenes.',
                                });
                            }
                            try {
                                const saved = saveChatAttachments({ attachments: rawAttachments });
                                if (saved.saved.length === 0) {
                                    return res.status(400).json({
                                        ok: false,
                                        code: 'ATTACH_SAVE_FAILED',
                                        error: saved.errors?.[0]?.error || 'no pude guardar los adjuntos',
                                        details: saved.errors || [],
                                    });
                                }
                                savedAttachments = saved.saved;
                            } catch (err) {
                                return res.status(400).json({
                                    ok: false,
                                    code: 'ATTACH_INVALID',
                                    error: err.message,
                                });
                            }
                        }

                        // Capture the count before appendMessage mutates the cached session.
                        const _isFirstUserMessage = (session.messageCount || 0) === 0
                            && !(session.name && !/^Conversaci[oó]n/i.test(session.name));
                        await chatSessionManager.appendMessage(session.id, {
                            role: 'user',
                            content: message,
                            metadata: { source: 'chat' },
                        });
                        if (_isFirstUserMessage) {
                            chatSessionManager.autoNameSession(session.id, message).catch(() => {});
                        }
            
                        let projectContext = null;
                        if (hasActiveProject && activeProjectRoot) {
                            try {
                                projectContext = await projectContextLoader.load(
                                    activeProjectId,
                                    activeProjectRoot
                                );
                            } catch (_) {
                                projectContext = null;
                            }
                        }
            
                        const projectsList = (projectManager.list?.() || []).map(p => {
                            const manifest = projectManifest.load(p.id, p.path);
                            return {
                                id: p.id,
                                name: p.name,
                                path: p.path,
                                isActive: p.id === activeProjectId,
                                oneLiner: manifest
                                    ? projectManifest.oneLiner(manifest)
                                    : '(sin manifest)',
                            };
                        });
            
                        const sessionHistory = await chatSessionManager.getPersonaHistory(
                            session.id, { limit: 60 }
                        );
            
                        const route = await conversationalOrchestrator.route({
                            message,
                            sessionId: session.id,
                            activeProjectId,
                            hasActiveProject,
                            projectContext,
                            history: sessionHistory,
                        });
            
                        _logHttp('info',
                            `POST /api/chat · session=${session.id} · route=${route.type} ` +
                            `(reason=${route.reason})`
                        );
            
                        // FIX-CONFIRM: clíticos ("lanzalas") reconocidos vía WorkspaceIntent.
                        const _afterConfirm = stripConfirmTokens(message);
                        const _isRunConfirmation = isRunConfirmation(message);
                        if (!_isRunConfirmation && message.trim().length <= 40) {
                            const _probe = peekPendingRun(session.id, { projectId: activeProjectId });
                            if (_probe) {
                                _logHttp('warn',
                                    `POST /api/chat: confirmación NO reconocida con plan pendiente ` +
                                    `(msg="${message.trim().slice(0, 40)}" residual="${_afterConfirm.slice(0, 40)}")`
                                );
                            }
                        }
                        const _pendingRunPlan = _isRunConfirmation
                            ? peekPendingRun(session.id, { projectId: activeProjectId })
                            : null;
                        const phasePlan = _isRunConfirmation && !_pendingRunPlan
                            ? peekPendingPhase(session.id, { projectId: activeProjectId })
                            : null;
                        const _pendingPhasePlan = phasePlan?.remaining > 0 ? phasePlan : null;
                        // FIX-CONFIRM: solo destruir el plan si el mensaje es claramente una tarea nueva.
                        const _looksLikeNewTask =
                            /\.(tsx?|jsx?|py|rs|go|java|rb|php|vue|svelte|json|ya?ml|md|css|html)\b/i.test(message)
                            || /^\s*(crea|crear|añade|anade|agrega|agregar|implementa|implementar|refactoriza|refactorizar|elimina|eliminar|borra|borrar|mueve|renombra|convierte|migra|construye|genera un proyecto|analiza|diagnostica|revisa)\b/i.test(message)
                            || message.trim().length > 120;
                        if (!_isRunConfirmation && _looksLikeNewTask) {
                            clearPendingRun(session.id);
                            const pendingPhase = peekPendingPhase(session.id);
                            if (pendingPhase && !pendingPhase.started) clearPendingPhase(session.id);
                            _logHttp('info',
                                `POST /api/chat: plan pendiente descartado por nueva tarea ` +
                                `(session=${session.id}, len=${message.trim().length})`
                            );
                        }
                        const _confirmationWithoutPlan =
                            _isRunConfirmation && !_pendingRunPlan && !_pendingPhasePlan;
                        let _inlinePlan = null;
                        let _inlineMode = 'edit';
                        let _inlineTask = null;
                        const _fence = /```(?:work-plan|json)?\s*([\s\S]*?)```/i.exec(message);
                        if (_fence) {
                            try {
                                const _obj = JSON.parse(_fence[1].trim());
                                const _steps = Array.isArray(_obj) ? _obj : _obj?.steps;
                                if (Array.isArray(_steps) && _steps.length > 0) {
                                    _inlinePlan = _steps;
                                    _inlineTask = typeof _obj?.task === 'string' ? _obj.task : null;
                                    _inlineMode = normalizeWorkMode(_obj?.mode);
                                }
                            } catch (parseError) {
                                if (parseError.code === 'INVALID_WORK_MODE') {
                                    return res.status(400).json({
                                        ok: false,
                                        error: parseError.message,
                                        sessionId: session.id,
                                    });
                                }
                                // Other fenced blocks remain ordinary chat content.
                            }
                        }
                        if (!_inlinePlan && _fence && userOrderedExecution(message)) {
                            _logHttp('warn', 'POST /api/chat: bloque presente sin steps JSON válidos; se delega al chat');
                        }
                        if (_inlinePlan) {
                            const shape = validateStepShapes(_inlinePlan);
                            const validModeSteps = _inlineMode === 'syntax'
                                ? hasSyntaxOnlySteps(_inlinePlan)
                                : hasMutatingStep(_inlinePlan);
                            if (!shape.ok || !validModeSteps) {
                                return res.status(400).json({
                                    ok: false,
                                    error: shape.error || (_inlineMode === 'syntax'
                                        ? 'mode syntax requiere únicamente pasos verify con what:"syntax"'
                                        : 'el plan debe incluir un paso que modifique el proyecto'),
                                    sessionId: session.id,
                                });
                            }
                            const { limit, exceeded } = capWorkPlan(_inlinePlan);
                            if (exceeded) {
                                return res.status(400).json({
                                    ok: false,
                                    error: `el plan excede el límite de ${limit} pasos`,
                                    sessionId: session.id,
                                });
                            }
                            if (hasActiveProject && codingLoop.isBusy()) {
                                const saved = savePendingRun(session.id, {
                                    task: _inlineTask?.trim() || message,
                                    mode: _inlineMode,
                                    projectId: activeProjectId,
                                    source: 'work_mode',
                                    proposedFixes: _inlinePlan,
                                }, { projectId: activeProjectId, ttlMs: tuning('persona.pendingRunTtlMs', 1800000) });
                                if (!saved) {
                                    return res.status(500).json({ ok: false, error: 'no pude guardar el plan', sessionId: session.id });
                                }
                                return res.status(409).json({
                                    ok: false, error: 'busy',
                                    message: 'El plan queda guardado. Di "reintenta" cuando termine el run.',
                                    sessionId: session.id,
                                });
                            }
                        }
                        const _dispatchRouteType = _inlinePlan && _inlineMode === 'syntax'
                            ? 'work_syntax'
                            : _inlinePlan
                            ? (_inlineMode === 'create' || !hasActiveProject ? 'task_create' : 'task_edit')
                            : _pendingRunPlan || _pendingPhasePlan
                            ? (_pendingRunPlan?.mode === 'syntax'
                                ? 'work_syntax'
                                : (_pendingRunPlan?.mode || _pendingPhasePlan?.mode) === 'create'
                                ? 'task_create'
                                : 'task_edit')
                            : (_confirmationWithoutPlan ? 'chat' : route.type);
            
                        switch (_dispatchRouteType) {
            
                            case 'work_syntax': {
                                if (!hasActiveProject) {
                                    const errText = 'No hay proyecto activo. Actívalo y vuelve a pedir la comprobación de sintaxis.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'no_active_project', route: 'work_syntax' },
                                    });
                                    return res.status(400).json({
                                        ok: false, error: 'no hay proyecto activo',
                                        text: errText, sessionId: session.id,
                                    });
                                }
                                if (codingLoop.isBusy()) {
                                    const errText =
                                        '⚠️ Hay un run en curso. El plan de sintaxis queda guardado; ' +
                                        'di **"reintenta"** cuando termine.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'busy', route: 'work_syntax' },
                                    });
                                    return res.status(409).json({
                                        ok: false, error: 'busy',
                                        text: errText, sessionId: session.id,
                                    });
                                }

                                const runId = newRunId();
                                const syntaxTask = (
                                    _inlineTask || _pendingRunPlan?.task || 'Comprobar sintaxis del proyecto'
                                ).trim();

                                // BUG6: garantizar pasos de solo sintaxis antes de lanzar.
                                const _syntaxSteps = _inlinePlan
                                    || _pendingRunPlan?.proposedFixes
                                    || [{ kind: 'verify', what: 'syntax' }];
                                if (!hasSyntaxOnlySteps(_syntaxSteps)) {
                                    const errText =
                                        'El plan no es de solo sintaxis: debe ser ' +
                                        '[{kind:"verify",what:"syntax"}]. No se lanzó ningún run.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'invalid_syntax_plan', route: 'work_syntax' },
                                    });
                                    return res.status(400).json({
                                        ok: false, error: 'invalid_syntax_plan',
                                        text: errText, sessionId: session.id,
                                    });
                                }

                                chatSessionManager.associateRun(runId, session.id);
                                const launchMsg =
                                    `🔍 **Run de sintaxis lanzado:** \`${runId}\`\n\n` +
                                    `Modo solo sintaxis. No modificaré archivos; ` +
                                    `el resultado aparecerá al finalizar.`;

                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: launchMsg,
                                    metadata: {
                                        runId,
                                        type: 'run_launched',
                                        route: 'work_syntax',
                                        mode: 'syntax',
                                    },
                                });

                                try {
                                    systemCore.dispatchEvent('chat_thinking_start', { sessionId: session.id });
                                } catch (_) {}

                                try {
                                    systemCore.dispatchEvent('chat_thinking_step', {
                                        sessionId: session.id,
                                        step: 'launch',
                                        status: 'ok',
                                        label: 'Run de sintaxis lanzado: ' + runId,
                                    });
                                } catch (_) {}

                                res.json({
                                    ok: true,
                                    text: launchMsg,
                                    runId,
                                    status: 'running',
                                    mode: 'syntax',
                                    sessionId: session.id,
                                    route: 'work_syntax',
                                    timestamp: Date.now(),
                                });

                                // BUG6: consumir el plan SOLO si el run arrancó de verdad.
                                aetherAgent.run(syntaxTask, {
                                    runId,
                                    sessionId: session.id,
                                    mode: 'syntax',
                                    projectId: activeProjectId,
                                    projectContext,
                                    proposedFixes: _syntaxSteps,
                                    source: 'work_mode',
                                    skipArchitect: true,
                                    hasPlan: true,
                                }).then(async result => {
                                    if (!result?.id) {
                                        const _st = result?.resolution?.status || 'sin_resolution';
                                        await chatSessionManager.appendMessage(session.id, {
                                            role: 'assistant',
                                            content:
                                                `⚠️ **El run de sintaxis \`${runId}\` no arrancó** (${_st}).\n\n` +
                                                'El plan sigue guardado. Di **"reintenta"** para volver a lanzarlo.',
                                            metadata: {
                                                runId, type: 'run_not_started',
                                                status: _st, route: 'work_syntax',
                                            },
                                        }).catch(() => {});
                                        try { systemCore.dispatchEvent('run_launch_failed', { runId, status: _st }); } catch (_) {}
                                        try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                        return;
                                    }
                                    if (_pendingRunPlan) consumePendingRun(session.id, { projectId: activeProjectId });
                                    await databaseManager.saveRun(result).catch(() => {});
                                }).catch(error => {
                                    systemCore.logSystem(`Error en syntax run ${runId}: ${error.message}`, 'error');
                                    try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                });
                                return;
                            }

                            case 'chat': {
                                const reply = await aetherPersona.reply({
                                    message,
                                    sessionId: session.id,
                                    projectContext,
                                    allProjects: projectsList,
                                    canLaunchRun: !codingLoop.isBusy(),
                                    runConfirmation: _confirmationWithoutPlan,
                                    attachments: savedAttachments,
                                });
            
                                // FIX-W: launch atómico. Determinar outcome antes de guardar el mensaje.
                                let _finalText = reply.text;
                                let launchedRun = null;
                                let launchError = null;
            
                                const _isPhaseChat = !!reply.pendingRunAction &&
                                    Array.isArray(reply.pendingRunAction.runs) &&
                                    reply.pendingRunAction.runs.length > 1;
                                if (_isPhaseChat) {
                                    const validatedProjectId = reply.pendingRunAction.projectId;
                                    const activeProjectIdAtLaunch = projectManager.getActiveId?.() || null;
                                    if (validatedProjectId && validatedProjectId !== activeProjectIdAtLaunch) {
                                        launchError = 'project_changed_mid_flight';
                                        _finalText = '⚠️ El proyecto cambió durante la ejecución. Vuelve a pedirlo.';
                                    } else if (codingLoop.isBusy()) {
                                        launchError = 'hay un run en curso';
                                        _finalText = '⚠️ Hay un run en curso. El plan queda guardado; di "reintenta" cuando termine.';
                                    } else {
                                        launchedRun = {
                                            phaseId: reply.pendingRunAction.phaseId,
                                            totalRuns: reply.pendingRunAction.totalRuns,
                                            mode: reply.pendingRunAction.mode,
                                        };
                                        _finalText =
                                            `⏳ **Fase encolada:** \`${reply.pendingRunAction.phaseId}\` ` +
                                            `(${reply.pendingRunAction.totalRuns} runs)\n\n` +
                                            'No reportaré éxito/error hasta que terminen todos.';
                                        _logHttp('info',
                                            'POST /api/chat: fase encolada ' + reply.pendingRunAction.phaseId
                                        );
                                        _launchNextPhaseRun({
                                            session,
                                            activeProjectId: activeProjectIdAtLaunch,
                                            projectContext,
                                            phaseId: reply.pendingRunAction.phaseId,
                                        }).then(() => clearPendingRun(session.id)).catch(error => systemCore.logSystem(
                                            `No se pudo iniciar fase ${reply.pendingRunAction.phaseId}: ${error.message}`,
                                            'error'
                                        ));
                                    }
                                }
            
                                if (reply.pendingRunAction && reply.pendingRunAction.task && !_isPhaseChat) {
                                    const validatedProjectId = reply.pendingRunAction.projectId;
                                    const activeProjectIdAtLaunch = projectManager.getActiveId?.() || null;
                                    if (validatedProjectId && validatedProjectId !== activeProjectIdAtLaunch) {
                                        launchError = 'project_changed_mid_flight';
                                        _finalText = '⚠️ El proyecto cambió durante la ejecución. Vuelve a pedirlo.';
                                        _logHttp(
                                            'warn',
                                            `POST /api/chat: run bloqueado porque cambió el proyecto ` +
                                            `(${validatedProjectId} -> ${activeProjectIdAtLaunch || 'none'})`
                                        );
                                    } else if (codingLoop.isBusy()) {
                                        launchError = 'hay un run en curso';
                                        _finalText =
                                            `⚠️ **No puedo lanzar el run ahora:** hay otro run en curso.\n\n` +
                                            `El plan queda guardado. Cuando termine, dime **"reintenta"** y lo lanzo.`;
                                        _logHttp('warn',
                                            `POST /api/chat: launch bloqueado, codingLoop.isBusy()=true ` +
                                            `(busyOwner=${codingLoop.getState?.().busyOwner || '?'})`
                                        );
                                    } else {
                                        const runId = newRunId();
                                        launchedRun = { runId, mode: reply.pendingRunAction.mode };
                                        // Solo está ENCOLADO hasta que aetherAgent.run devuelva un id real.
                                        _finalText =
                                            `⏳ **Run encolado:** \`${runId}\` (modo ${reply.pendingRunAction.mode}).\n\n` +
                                            `Arrancará en un instante; verás el resultado en el panel de actividad.`;
                                        chatSessionManager.associateRun(runId, session.id);
                                        _logHttp('info', 'POST /api/chat pendingRunAction encolado: ' + runId);

                                        // FIX-ASYNC-LAUNCH: no borrar el plan pendiente hasta que el run arranque
                                        // realmente; así no se pierde si falla la adquisición del lock.
                                        aetherAgent.run(reply.pendingRunAction.task, {
                                            runId,
                                            sessionId: session.id,
                                            mode: reply.pendingRunAction.mode,
                                            projectId: validatedProjectId || activeProjectIdAtLaunch,
                                            projectContext,
                                            diagnosis: reply.pendingRunAction.diagnosis || null,
                                            proposedFixes: reply.pendingRunAction.proposedFixes || null,
                                            source: reply.pendingRunAction.source || null,
                                            skipArchitect: Array.isArray(reply.pendingRunAction.proposedFixes)
                                                && reply.pendingRunAction.proposedFixes.length > 0,
                                            hasPlan: Array.isArray(reply.pendingRunAction.proposedFixes)
                                                && reply.pendingRunAction.proposedFixes.length > 0,
                                        }).then(async (runResult) => {
                                            if (runResult?.id) {
                                                clearPendingRun(session.id);
                                                await chatSessionManager.appendMessage(session.id, {
                                                    role: 'assistant',
                                                    content: `🚀 **Run lanzado:** \`${runId}\` (modo ${reply.pendingRunAction.mode})`,
                                                    metadata: { runId, type: 'run_launched', route: 'chat_pending_launch' },
                                                }).catch(() => {});
                                                await databaseManager.saveRun(runResult).catch(() => {});
                                                const aid = projectManager.getActiveId?.();
                                                if (aid) projectContextLoader.invalidate(aid);
                                            } else {
                                                const _st = runResult?.resolution?.status || 'sin_resolution';
                                                await chatSessionManager.appendMessage(session.id, {
                                                    role: 'assistant',
                                                    content:
                                                        `⚠️ **El run \`${runId}\` no arrancó** (${_st}).\n\n` +
                                                        `El plan sigue guardado. Di **"reintenta"** cuando puedas.`,
                                                    metadata: {
                                                        runId,
                                                        type: 'run_not_started',
                                                        status: _st,
                                                        route: 'chat_pending_launch',
                                                    },
                                                }).catch(() => {});
                                                try {
                                                    systemCore.dispatchEvent('run_launch_failed', { runId, status: _st });
                                                } catch (_) {}
                                            }
                                        }).catch(err => {
                                            systemCore.logSystem('Error en run (pendingRunAction): ' + err.message, 'error');
                                            try {
                                                systemCore.dispatchEvent('run_launch_failed', { runId, status: 'exception' });
                                            } catch (_) {}
                                        });
                                    }
                                }
            
                                const guarded = guardLaunchClaim(_finalText, reply.text, launchedRun);
                                _finalText = guarded.text;
                                if (guarded.systemNotice) {
                                    _logHttp('warn', 'POST /api/chat: HALLUCINATED run launch blocked at save time');
                                    aetherPersona.replaceLatestAssistantReply?.(session.id, reply.text, _finalText);
                                }
            
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: _finalText,
                                    metadata: {
                                        source: reply.source,
                                        route: 'chat',
                                        _hallucinationBlocked: !!guarded.systemNotice,
                                        systemNotice: guarded.systemNotice,
                                        launchedRun: launchedRun?.runId || null,
                                        phaseId: launchedRun?.phaseId || null,
                                        launchError: launchError || null,
                                        generatedImages: Array.isArray(reply.generatedImages) ? reply.generatedImages : [],
                                    },

                                });

                                // BUG5: cerrar el stream de pensamiento.
                                try {
                                    systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id });
                                } catch (_) {}

                                if (launchedRun?.runId) {
                                    chatSessionManager.associateRun(launchedRun.runId, session.id);
                                }
            
                                return res.json({
                                    ok: true,
                                    text: _finalText,
                                    source: reply.source,
                                    sessionId: session.id,
                                    route: 'chat',
                                    launchedRun,
                                    launchError: launchError || null,
                                    toolCalls: reply.toolCalls || [],
                                    timestamp: Date.now(),
                                });
                            }
            
                            case 'aether_info': {
                                const reply = await aetherPersona.reply({
                                    message,
                                    sessionId: session.id,
                                    projectContext,
                                    allProjects: projectsList,
                                });
            
                                const _infoGuard = guardLaunchClaim(reply.text, reply.text, false);
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: _infoGuard.text,
                                    metadata: {
                                        source: reply.source,
                                        route: 'aether_info',
                                        _hallucinationBlocked: !!_infoGuard.systemNotice,
                                        systemNotice: _infoGuard.systemNotice,
                                    },
                                });
                                if (_infoGuard.systemNotice) {
                                    _logHttp('warn', 'POST /api/chat: HALLUCINATED run launch blocked (aether_info)');
                                }
            
                                return res.json({
                                    ok: true,
                                    text: _infoGuard.text,
                                    source: reply.source,
                                    sessionId: session.id,
                                    route: 'aether_info',
                                    _hallucinationBlocked: !!_infoGuard.systemNotice,
                                    timestamp: Date.now(),
                                });
                            }
            
                            case 'list_projects': {
                                const reply = await aetherPersona.listProjects({
                                    sessionId: session.id,
                                    projects: projectManager.list?.() || [],
                                    activeId: activeProjectId,
                                });
            
                                const _listGuard = guardLaunchClaim(reply.text, reply.text, false);
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: _listGuard.text,
                                    metadata: {
                                        source: 'deterministic',
                                        route: 'list_projects',
                                        _hallucinationBlocked: !!_listGuard.systemNotice,
                                    },
                                });
            
                                return res.json({
                                    ok: true,
                                    text: _listGuard.text,
                                    source: 'deterministic',
                                    sessionId: session.id,
                                    route: 'list_projects',
                                    timestamp: Date.now(),
                                });
                            }
            
                            case 'query_active': {
                                if (!projectContext) {
                                    const errText = 'No hay proyecto activo. ¿Quieres que te liste los que tienes?';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: errText,
                                        metadata: { source: 'no_context', route: 'query_active' },
                                    });
                                    return res.json({
                                        ok: true,
                                        text: errText,
                                        source: 'no_context',
                                        sessionId: session.id,
                                        route: 'query_active',
                                        timestamp: Date.now(),
                                    });
                                }
            
                                // FIX-QUERY-1: si la pregunta es sobre estado/compilación/errores,
                                // re-rutear a 'chat' (que ejecuta verify_project_now + procesa pendingRunAction)
                                const _isVerifyQuestion =
                                    /\b(compil[ae]|compilaci[oó]n|build|arranc[ae]|funciona|error(es)?|fall[aoó]|fall[oó]|roto|estado.*(proyecto|build)|(el|este|mi)\s+proyecto\s+(compila|build|arranca|funciona|falla|tiene))/i
                                        .test(message);
            
                                if (_isVerifyQuestion) {
                                    _logHttp('info', 'FIX-QUERY-1: query_active detectó verify → re-route a chat');
                                    const _reply = await aetherPersona.reply({
                                        message,
                                        sessionId: session.id,
                                        projectContext,
                                        allProjects: projectsList,
                                        canLaunchRun: !codingLoop.isBusy(),
                                        attachments: savedAttachments,
                                    });
            
                                    // FIX-QUERY-2: reutilizar la lógica de pendingRunAction del case 'chat'
                                    let _finalText = _reply.text;
                                    const validatedProjectId = _reply.pendingRunAction?.projectId;
                                    const activeProjectIdAtLaunch = projectManager.getActiveId?.() || null;
                                    const projectChangedDuringValidation = !!validatedProjectId
                                        && validatedProjectId !== activeProjectIdAtLaunch;
                                    if (projectChangedDuringValidation) {
                                        _finalText = '⚠️ El proyecto cambió durante la ejecución. Vuelve a pedirlo.';
                                        _logHttp(
                                            'warn',
                                            `FIX-QUERY-2: run bloqueado porque cambió el proyecto ` +
                                            `(${validatedProjectId} -> ${activeProjectIdAtLaunch || 'none'})`
                                        );
                                    }
            
                                    let _launchedRun = null;
                                    const _isPhaseReply = !!_reply.pendingRunAction &&
                                        Array.isArray(_reply.pendingRunAction.runs) &&
                                        _reply.pendingRunAction.runs.length > 1;
                                    if (_isPhaseReply && !projectChangedDuringValidation) {
                                        if (codingLoop.isBusy()) {
                                            _finalText = '⚠️ Hay un run en curso. El plan queda guardado; di "reintenta" cuando termine.';
                                        } else {
                                            _launchedRun = {
                                                phaseId: _reply.pendingRunAction.phaseId,
                                                totalRuns: _reply.pendingRunAction.totalRuns,
                                                mode: _reply.pendingRunAction.mode,
                                            };
                                            _finalText =
                                                `🚀 **Fase lanzada:** \`${_reply.pendingRunAction.phaseId}\` ` +
                                                `(${_reply.pendingRunAction.totalRuns} runs)\n\n` +
                                                'No reportaré éxito/error hasta que terminen todos.';
                                            _launchNextPhaseRun({
                                                session,
                                                activeProjectId: validatedProjectId || activeProjectIdAtLaunch,
                                                projectContext,
                                                phaseId: _reply.pendingRunAction.phaseId,
                                            }).catch(error => systemCore.logSystem(
                                                `No se pudo iniciar fase ${_reply.pendingRunAction.phaseId}: ${error.message}`,
                                                'error'
                                            ));
                                        }
                                    }
                                    if (_reply.pendingRunAction && _reply.pendingRunAction.task
                                        && !_isPhaseReply && _reply.source !== 'max_iterations' &&
                                        !projectChangedDuringValidation) {
                                        try {
                                            if (codingLoop.isBusy()) {
                                                _finalText = '⚠️ Ya hay un run en curso. El plan queda guardado; di "reintenta" cuando termine.';
                                            } else {
                                                const _runId = newRunId();
                                                const _runPromise = aetherAgent.run(_reply.pendingRunAction.task, {
                                                    runId: _runId, sessionId: session.id,
                                                    mode: _reply.pendingRunAction.mode,
                                                    projectId: validatedProjectId || activeProjectIdAtLaunch,
                                                    projectContext,
                                                    diagnosis: _reply.pendingRunAction.diagnosis || null,
                                                    proposedFixes: _reply.pendingRunAction.proposedFixes || null,
                                                    source: _reply.pendingRunAction.source || null,
                                                    skipArchitect: Array.isArray(_reply.pendingRunAction.proposedFixes)
                                                        && _reply.pendingRunAction.proposedFixes.length > 0,
                                                    hasPlan: Array.isArray(_reply.pendingRunAction.proposedFixes)
                                                        && _reply.pendingRunAction.proposedFixes.length > 0,
                                                });
            
                                                if ((codingLoop.getState?.().busyOwner || null) === _runId) {
                                                    _finalText = `🚀 Run lanzado: ${_runId} (modo ${_reply.pendingRunAction.mode})`;
                                                    _launchedRun = { runId: _runId, mode: _reply.pendingRunAction.mode };
                                                    clearPendingRun(session.id);
                                                    chatSessionManager.associateRun(_runId, session.id);
                                                    _runPromise.then(async (run) => {
                                                        await databaseManager.saveRun(run).catch(() => {});
                                                        try {
                                                            const aid = projectManager.getActiveId?.();
                                                            if (aid) projectContextLoader.invalidate(aid);
                                                        } catch (_) {}
                                                    }).catch(err => {
                                                        systemCore.logSystem('Error en run (query_active_propose_fix): ' + err.message, 'error');
                                                    });
                                                    _logHttp('info', 'FIX-QUERY-2: pendingRunAction lanzado: ' + _runId);
                                                } else {
                                                    _finalText = '⚠️ No pude lanzar el run (loop no disponible).';
                                                    _logHttp('warn', 'FIX-QUERY-2: aetherAgent.run retornó sin busy=true');
                                                }
                                            }
                                        } catch (e) {
                                            _finalText = '⚠️ No pude lanzar el run (loop no disponible).';
                                            _logHttp('warn', 'FIX-QUERY-2: launch error: ' + e.message);
                                        }
                                    }
            
                                    const guarded = guardLaunchClaim(_finalText, _reply.text, _launchedRun);
                                    _finalText = guarded.text;
                                    if (guarded.systemNotice) {
                                        _logHttp('warn', 'FIX-QUERY-2: hallucinated run blocked (query_active)');
                                        aetherPersona.replaceLatestAssistantReply?.(session.id, _reply.text, _finalText);
                                    }
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: _finalText,
                                        metadata: {
                                            source: _reply.source,
                                            route: 'chat_via_query_active',
                                            _hallucinationBlocked: !!guarded.systemNotice,
                                            systemNotice: guarded.systemNotice,
                                            launchedRun: _launchedRun?.runId || null,
                                            phaseId: _launchedRun?.phaseId || null,
                                        },
                                    });
            
                                    return res.json({
                                        ok: true,
                                        text: _finalText,
                                        source: _reply.source,
                                        sessionId: session.id,
                                        route: 'chat_via_query_active',
                                        launchedRun: _launchedRun,
                                        timestamp: Date.now(),
                                    });
                                }
            
                                // Fallback normal
                                const reply = await aetherPersona.aboutProject({
                                    message,
                                    sessionId: session.id,
                                    projectContext,
                                });
            
                                const _aboutGuard = guardLaunchClaim(reply.text, reply.text, false);
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: _aboutGuard.text,
                                    metadata: {
                                        source: reply.source,
                                        route: 'query_active',
                                        _hallucinationBlocked: !!_aboutGuard.systemNotice,
                                        systemNotice: _aboutGuard.systemNotice,
                                    },
                                });
            
                                return res.json({
                                    ok: true,
                                    text: _aboutGuard.text,
                                    source: reply.source,
                                    sessionId: session.id,
                                    route: 'query_active',
                                    timestamp: Date.now(),
                                });
                            }
            
                            case 'task_create': {
                                if (!llmBridge.isConfigured()) {
                                    const errText = 'LLM no configurado. Configura LLM_PROVIDER y LLM_API_KEY.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'llm_not_configured' },
                                    });
                                    return res.status(503).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
                                if (codingLoop.isBusy()) {
                                    const errText = 'Ya hay un run en curso. Espera a que termine.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'busy' },
                                    });
                                    return res.status(429).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
            
                                if (_isRunConfirmation && !_pendingRunPlan && !_pendingPhasePlan) {
                                    const errText =
                                        '⚠️ No tengo un plan validado que lanzar. ' +
                                        'No voy a iniciar un run de creación a ciegas; pide primero que proponga el plan.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: errText,
                                        metadata: { source: 'pending_plan_missing', route: 'task_create' },
                                    });
                                    return res.json({
                                        ok: true,
                                        text: errText,
                                        source: 'pending_plan_missing',
                                        sessionId: session.id,
                                        route: 'task_create',
                                        timestamp: Date.now(),
                                    });
                                }
            
                                const _currentCreatePhase = _isRunConfirmation && !_pendingRunPlan
                                    ? peekPendingPhase(session.id, { projectId: activeProjectId })
                                    : null;
                                if (_isRunConfirmation && !_pendingRunPlan && _pendingPhasePlan &&
                                    !_currentCreatePhase?.remaining) {
                                    const doneText = 'La fase ya está ejecutándose o terminó; no iniciaré otro run.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: doneText,
                                        metadata: { phaseId: _pendingPhasePlan.phaseId, type: 'phase_already_running' },
                                    });
                                    return res.json({
                                        ok: true,
                                        text: doneText,
                                        phaseId: _pendingPhasePlan.phaseId,
                                        sessionId: session.id,
                                        route: 'task_create',
                                        timestamp: Date.now(),
                                    });
                                }
                                if (_currentCreatePhase?.remaining > 0) {
                                    const phaseMessage =
                                        `🚀 **Fase lanzada:** \`${_currentCreatePhase.phaseId}\`\n\n` +
                                        `Fase de ${_currentCreatePhase.totalRuns} run(s). ` +
                                        'No reportaré éxito/error hasta que terminen todos.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: phaseMessage,
                                        metadata: {
                                            phaseId: _currentCreatePhase.phaseId,
                                            type: 'phase_launched',
                                            route: 'task_create',
                                        },
                                    });
                                    res.json({
                                        ok: true,
                                        message: 'Fase lanzada (create)',
                                        runId: null,
                                        phaseId: _currentCreatePhase.phaseId,
                                        sessionId: session.id,
                                        route: 'task_create',
                                        timestamp: Date.now(),
                                    });
                                    systemCore.dispatchEvent('chat_thinking_start', { sessionId: session.id });
                                    _launchNextPhaseRun({
                                        session,
                                        activeProjectId,
                                        projectContext,
                                        phaseId: _currentCreatePhase.phaseId,
                                    }).catch(error => systemCore.logSystem(
                                        `No se pudo iniciar fase ${_currentCreatePhase.phaseId}: ${error.message}`,
                                        'error'
                                    ));
                                    return;
                                }
            
                                const plannerCheck = _checkModuleMethods('editPlanner', editPlanner);
                                if (!plannerCheck.ok) {
                                    const errText = `EditPlanner incompleto: faltan ${plannerCheck.missing.join(', ')}`;
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'editplanner_incomplete' },
                                    });
                                    return res.status(500).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
            
                                const _pendingCreate = _isRunConfirmation
                                    ? peekPendingRun(session.id, { projectId: activeProjectId })
                                    : null;
                                const _createTask = _pendingCreate?.task || _inlineTask || message;
                                const _createMode = _pendingCreate?.mode || (_inlinePlan ? _inlineMode : 'create');
                                const _createFixes = _inlinePlan || _pendingCreate?.proposedFixes || null;
                                const runId = newRunId();
            
                                if (hasActiveProject && activeProjectRoot) {
                                    try {
                                        projectManifest.update(
                                            activeProjectId,
                                            activeProjectRoot,
                                            (m) => {
                                                if (!m.userTask) {
                                                    m.userTask = _createTask.substring(0, 2000);
                                                }
                                            },
                                            {
                                                projectId: activeProjectId,
                                                projectRoot: activeProjectRoot,
                                                userTask: _createTask,
                                            }
                                        );
                                    } catch (_) {}
                                }
            
                                const launchMsg = `🚀 Run lanzado: **${runId}**\n\n` +
                                    `Tipo: ${_createMode === 'create' ? 'crear proyecto' : 'continuar el plan aprobado'}\n\n` +
                                    (_createFixes?.length
                                        ? `Plan del chat reutilizado: ${_createFixes.length} cambio(s) precalculado(s)\n\n`
                                        : '') +
                                    `Sigue el progreso en el panel de actividad. Al terminar, el resultado aparecerá aquí.`;
            
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: launchMsg,
                                    metadata: { runId, type: 'run_launched', route: 'task_create' },
                                });
            
                                chatSessionManager.associateRun(runId, session.id);
            
                                res.json({
                                    ok: true,
                                    message: 'Run lanzado (create)',
                                    runId,
                                    sessionId: session.id,
                                    route: 'task_create',
                                    timestamp: Date.now(),
                                });
            
                                // FIX-N: thinking in task_create
                                try { systemCore.dispatchEvent('chat_thinking_start', { sessionId: session.id }); } catch (_) {}
                                try { systemCore.dispatchEvent('chat_thinking_step', { sessionId: session.id, step: 'launch', status: 'ok', label: 'Run lanzado: ' + runId }); } catch (_) {}
            
                                aetherAgent.run(_createTask, {
                                    runId,
                                    sessionId: session.id,
                                    mode: _createMode,
                                    projectId: activeProjectId,
                                    diagnosis: _pendingCreate?.diagnosis || null,
                                    proposedFixes: _createFixes,
                                    source: _inlinePlan ? 'work_mode' : _pendingCreate?.source || null,
                                    skipArchitect: Array.isArray(_createFixes) && _createFixes.length > 0,
                                    hasPlan: Array.isArray(_createFixes) && _createFixes.length > 0,
                                })
                                    .then(async (run) => {
                                        if (!run?.id) {
                                            const _st = run?.resolution?.status || 'sin_resolution';
                                            await chatSessionManager.appendMessage(session.id, {
                                                role: 'assistant',
                                                content:
                                                    `⚠️ **El run \`${runId}\` no arrancó** (${_st}).\n\n` +
                                                    'No se modificó ningún archivo. Di **"reintenta"** y lo vuelvo a lanzar.',
                                                metadata: {
                                                    runId, type: 'run_not_started',
                                                    status: _st, route: 'task_create',
                                                },
                                            }).catch(() => {});
                                            try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                            return;
                                        }
                                        if (_isRunConfirmation) {
                                            consumePendingRun(session.id, { projectId: activeProjectId });
                                        }
                                        await databaseManager.saveRun(run).catch(() => {});
                                        projectContextLoader.invalidate(activeProjectId);
                                    })
                                    .catch(err => {
                                        systemCore.logSystem(`Error en run create: ${err.message}`, 'error');
                                        try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                    });
                                return;
                            }
            
                            case 'task_edit': {
                                if (!hasActiveProject) {
                                    const errText = 'No hay proyecto activo. Crea uno primero o activa uno existente.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'no_active_project' },
                                    });
                                    return res.status(400).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
                                if (!llmBridge.isConfigured()) {
                                    const errText = 'LLM no configurado. Configura LLM_PROVIDER y LLM_API_KEY.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'llm_not_configured' },
                                    });
                                    return res.status(503).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
                                if (codingLoop.isBusy()) {
                                    const errText = 'Ya hay un run en curso. Espera a que termine.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'busy' },
                                    });
                                    return res.status(429).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
            
                                if (_isRunConfirmation && !_pendingRunPlan && !_pendingPhasePlan) {
                                    const errText =
                                        '⚠️ No tengo un plan validado que lanzar para este proyecto. ' +
                                        'No voy a iniciar un run a ciegas. Pídeme que analice y proponga el fix, ' +
                                        'o indica los archivos y cambios concretos.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: errText,
                                        metadata: { source: 'pending_plan_missing', route: 'task_edit' },
                                    });
                                    return res.json({
                                        ok: true,
                                        text: errText,
                                        source: 'pending_plan_missing',
                                        sessionId: session.id,
                                        route: 'task_edit',
                                        timestamp: Date.now(),
                                    });
                                }
            
                                const plannerCheck = _checkModuleMethods('editPlanner', editPlanner);
                                if (!plannerCheck.ok) {
                                    const errText = `EditPlanner incompleto: faltan ${plannerCheck.missing.join(', ')}`;
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant', content: errText,
                                        metadata: { error: 'editplanner_incomplete' },
                                    });
                                    return res.status(500).json({
                                        ok: false, error: errText, sessionId: session.id,
                                    });
                                }
            
                                const runId = newRunId();
                                const _pendingPlan = _isRunConfirmation
                                    // BUG7: peek (no consume) para no perder el plan si el run devuelve busy/error.
                                    ? peekPendingRun(session.id, { projectId: activeProjectId })
                                    : null;
                                const _pendingPhase = _isRunConfirmation && !_pendingPlan
                                    ? peekPendingPhase(session.id, { projectId: activeProjectId })
                                    : null;
                                if (_isRunConfirmation && !_pendingPlan && _pendingPhasePlan &&
                                    !_pendingPhase?.remaining) {
                                    const doneText = 'La fase ya está ejecutándose o terminó; no iniciaré otro run.';
                                    await chatSessionManager.appendMessage(session.id, {
                                        role: 'assistant',
                                        content: doneText,
                                        metadata: {
                                            phaseId: _pendingPhasePlan.phaseId,
                                            type: 'phase_already_running',
                                            route: 'task_edit',
                                        },
                                    });
                                    return res.json({
                                        ok: true,
                                        text: doneText,
                                        phaseId: _pendingPhasePlan.phaseId,
                                        sessionId: session.id,
                                        route: 'task_edit',
                                        timestamp: Date.now(),
                                    });
                                }
                                const _isPhase = !!_pendingPhase && _pendingPhase.remaining > 0;
                                const _editFixes = _inlinePlan || _pendingPlan?.proposedFixes || null;
                                const _planSteps = _editFixes?.length || 0;
                                const _planErrors = _pendingPlan?.diagnosis?.length || 0;
                                const _runTask = _pendingPlan?.task || _pendingPhase?.task || _inlineTask || message;
                                _logHttp('info',
                                    `POST /api/chat: dispatch=${_dispatchRouteType} confirmation=${_isRunConfirmation} ` +
                                    `planSteps=${_planSteps} diag=${_planErrors} phase=${_isPhase ? _pendingPhase.phaseId : '-'}`
                                );
            
                                const launchMsg = _isPhase
                                    ? `🚀 **Fase lanzada:** \`${_pendingPhase.phaseId}\`\n\n` +
                                      `Tipo: editar proyecto **${activeProjectId}**\n\n` +
                                      `Fase de ${_pendingPhase.totalRuns} run(s). ` +
                                      'No reportaré éxito/error hasta que terminen todos.\n\n' +
                                      'Sigue el progreso en el panel de actividad.'
                                    : `🚀 Run lanzado: **${runId}**\n\n` +
                                      `Tipo: editar proyecto **${activeProjectId}**\n\n` +
                                      (_planSteps > 0
                                          ? `Plan del chat reutilizado: ${_planSteps} cambio(s) precalculado(s)` +
                                            (_planErrors > 0 ? `, ${_planErrors} error(es) diagnosticados` : '') + `\n\n`
                                          : '') +
                                      `Sigue el progreso en el panel de actividad.`;
            
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: launchMsg,
                                    metadata: _isPhase
                                        ? { phaseId: _pendingPhase.phaseId, type: 'phase_launched', route: 'task_edit' }
                                        : { runId, type: 'run_launched', route: 'task_edit' },
                                });
            
                                if (!_isPhase) chatSessionManager.associateRun(runId, session.id);
            
                                res.json({
                                    ok: true,
                                    message: _isPhase ? 'Fase lanzada (edit)' : 'Run lanzado (edit)',
                                    runId: _isPhase ? null : runId,
                                    phaseId: _isPhase ? _pendingPhase.phaseId : null,
                                    sessionId: session.id,
                                    route: 'task_edit',
                                    projectId: activeProjectId,
                                    timestamp: Date.now(),
                                });
            
                                // FIX-N: thinking in task_edit
                                try { systemCore.dispatchEvent('chat_thinking_start', { sessionId: session.id }); } catch (_) {}
                                try {
                                    systemCore.dispatchEvent('chat_thinking_step', {
                                        sessionId: session.id,
                                        step: 'launch',
                                        status: 'ok',
                                        label: _isPhase
                                            ? 'Fase lanzada: ' + _pendingPhase.phaseId
                                            : 'Run lanzado: ' + runId,
                                    });
                                } catch (_) {}
            
                                if (_isPhase) {
                                    _launchNextPhaseRun({
                                        session,
                                        activeProjectId,
                                        projectContext,
                                        phaseId: _pendingPhase.phaseId,
                                    }).catch(error => systemCore.logSystem(
                                        `No se pudo iniciar fase ${_pendingPhase.phaseId}: ${error.message}`,
                                        'error'
                                    ));
                                    return;
                                }
            
                                let _taskDiagnosis = null;
                                if (!_inlinePlan && !_pendingPlan?.source?.startsWith('work_mode')) try {
                                    const _ctExtra = await import('../../conversation/ChatToolsExtra.js');
                                    const _v = await _ctExtra.extraTools.verify_project_now.execute({});
                                    if (_v && _v.ok && Array.isArray(_v.errors) && _v.errors.length > 0) {
                                        _taskDiagnosis = _v.errors;
                                        _logHttp('info', 'F3 task_edit: auto-injected ' + _taskDiagnosis.length + ' diagnosis errors');
                                    } else if (_v && _v.ok && _v.errorsCount === 0) {
                                        _logHttp('info', 'F3 task_edit: verify_project_now = 0 errors');
                                    } else if (_v && _v.ok === false) {
                                        const _real = Array.isArray(_v.errors) ? _v.errors : [];
                                        if (_real.length > 0) {
                                            _taskDiagnosis = _real.slice(0, 30).map(e => ({
                                                type: e.type || 'verify_failed',
                                                file: e.file || null,
                                                line: e.line || null,
                                                column: e.column || null,
                                                code: e.code || null,
                                                message: String(e.message || '').substring(0, 400),
                                            }));
                                            _logHttp(
                                                'warn',
                                                'F3 task_edit: verify_project_now ok:false con ' +
                                                _taskDiagnosis.length + ' errores (' +
                                                _taskDiagnosis.filter(e => e.file).length + ' con archivo)'
                                            );
                                        } else {
                                            _taskDiagnosis = [{
                                                type: 'verify_failed',
                                                file: _v.tscOk === false ? 'tsconfig.json' : null,
                                                line: null,
                                                column: null,
                                                code: _v.tscOk === false ? 'TSC_FAILED' : 'VERIFY_FAILED',
                                                message: String(
                                                    _v.error || 'verify_project_now ok:false sin errors[]'
                                                ).substring(0, 300),
                                            }];
                                            _logHttp('warn', 'F3 task_edit: ok:false sin errors[] -> ' +
                                                _taskDiagnosis[0].message);
                                        }
                                    }
                                } catch (_dErr) {
                                    _logHttp('warn', 'F3 task_edit: verify_project_now failed: ' + _dErr.message);
                                }
            
                                let _taskClassification = null;
                                if (!_inlinePlan && _pendingPlan?.source !== 'work_mode') try {
                                    _taskClassification = await taskClassifier.classify(_runTask);
                                } catch (_) {}
            
                                aetherAgent.run(_runTask, {
                                    runId,
                                    sessionId: session.id,
                                    mode: _pendingPlan?.mode || 'edit',
                                    projectId: activeProjectId,
                                    projectContext,
                                    diagnosis: _pendingPlan?.diagnosis?.length
                                        ? _pendingPlan.diagnosis
                                        : _taskDiagnosis,
                                    proposedFixes: _editFixes,
                                    source: _inlinePlan ? 'work_mode' : _pendingPlan?.source || null,
                                    skipArchitect: Array.isArray(_editFixes) && _editFixes.length > 0,
                                    hasPlan: Array.isArray(_editFixes) && _editFixes.length > 0,
                                    classification: _taskClassification,
                                })
                                    .then(async (run) => {
                                        const _st = run?.resolution?.status || null;
                                        const _notStarted = !run?.id || _st === 'busy' || _st === 'error';
                                        if (_notStarted) {
                                            const _failText =
                                                `⚠️ **El run \`${runId}\` no llegó a ejecutarse** ` +
                                                `(${_st || 'sin_resolution'}).\n\n` +
                                                'No se modificó ningún archivo. Di **"reintenta"** y lo vuelvo a lanzar.';
                                            await chatSessionManager.appendMessage(session.id, {
                                                role: 'assistant',
                                                content: _failText,
                                                metadata: {
                                                    runId,
                                                    type: 'run_not_started',
                                                    status: _st,
                                                    route: 'task_edit',
                                                },
                                            }).catch(() => {});
                                            try { systemCore.dispatchEvent('run_launch_failed', { runId, status: _st }); } catch (_) {}
                                            try { systemCore.dispatchEvent('chat_thinking_step', { sessionId: session.id, step: 'run', status: 'error', label: 'Run no iniciado: ' + (_st || '?') }); } catch (_) {}
                                            try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                            _logHttp('warn', `task_edit: run ${runId} NO iniciado (${_st || 'no_id'})`);
                                            return;
                                        }
                                        // BUG7: el run arrancó → ahora sí se consume el plan.
                                        if (_isRunConfirmation) {
                                            consumePendingRun(session.id, { projectId: activeProjectId });
                                        }
                                        await databaseManager.saveRun(run).catch(() => {});
                                        projectContextLoader.invalidate(activeProjectId);
                                        // FIX-N
                                        if (_st === 'awaiting_confirmation' || _st === 'awaiting_user') {
                                            // El run sigue vivo, pausado: no cerrar el panel de actividad.
                                            try {
                                                systemCore.dispatchEvent('chat_thinking_step', {
                                                    sessionId: session.id,
                                                    step: 'run',
                                                    status: 'wait',
                                                    label: _st === 'awaiting_confirmation'
                                                        ? 'Run pausado: esperando confirmación'
                                                        : 'Run pausado: esperando respuesta',
                                                });
                                            } catch (_) {}
                                        } else {
                                            const okStatus = _st === 'success' || _st === 'success_with_warnings';
                                            try {
                                                systemCore.dispatchEvent('chat_thinking_step', {
                                                    sessionId: session.id,
                                                    step: 'run',
                                                    status: okStatus ? 'ok' : 'warn',
                                                    label: 'Run terminó: ' + (_st || '?'),
                                                });
                                            } catch (_) {}
                                            try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                        }
                                    })
                                    .catch(err => {
                                        systemCore.logSystem(`Error en run edit: ${err.message}`, 'error');
                                        // FIX-N
                                        try { systemCore.dispatchEvent('chat_thinking_step', { sessionId: session.id, step: 'run', status: 'error', label: 'Run falló: ' + String(err.message).substring(0, 120) }); } catch (_) {}
                                        try { systemCore.dispatchEvent('chat_thinking_end', { sessionId: session.id }); } catch (_) {}
                                    });
                                return;
                            }
            
                            case 'clarify':
                            default: {
                                const question = route.question || '¿Puedes aclarar qué quieres que haga?';
                                await chatSessionManager.appendMessage(session.id, {
                                    role: 'assistant',
                                    content: question,
                                    metadata: { source: 'clarify', route: 'clarify' },
                                });
                                return res.json({
                                    ok: true,
                                    text: question,
                                    source: 'clarify',
                                    sessionId: session.id,
                                    route: 'clarify',
                                    timestamp: Date.now(),
                                });
                            }
                        }
                    } catch (err) {
                        systemCore.logSystem(`/api/chat error: ${err.message}`, 'error');
                        _logHttp('error', `POST /api/chat: ${err.message}`);
            
                        try {
                            const { sessionId } = req.body || {};
                            if (sessionId) {
                                await chatSessionManager.appendMessage(sessionId, {
                                    role: 'assistant',
                                    content: /* âš ï¸*/ `⚠️ Error interno: ${err.message}`,
                                });
                            }
                        } catch (_) {}
            
                        if (!res.headersSent) {
                            res.status(500).json({ ok: false, error: err.message });
                        }
                    }
                });
            break;
        }
        case 2: {
            app.post('/api/answer/:runId', async (req, res) => {
                    try {
                        const { answer } = req.body || {};
                        const maxLen = tuning('security.maxAnswerLength', 5000);
                        if (!answer) return res.status(400).json({ ok: false, error: 'answer requerido' });
                        if (String(answer).length > maxLen) {
                            return res.status(400).json({
                                ok: false, error: `answer excede ${maxLen} caracteres`,
                            });
                        }
                        const r = await codingLoop.injectUserAnswer(req.params.runId, answer);
                        if (!r.ok) {
                            let hint = '';
                            if (r.error === 'run_no_espera_respuesta_de_usuario') {
                                hint = 'Este run está esperando CONFIRMACIÓN, no respuesta. Usa el panel de confirmaciones.';
                            } else if (r.error === 'run_not_paused_or_expired') {
                                hint = 'El run ya no está pausado. Probablemente terminó o expiró.';
                            }
                            return res.status(409).json({
                                ok: false,
                                error: r.error,
                                hint,
                                timestamp: Date.now(),
                            });
                        }
                        res.json({
                            ok: true,
                            message: 'Respuesta recibida. El agente continuará.',
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown task route index: ' + routeIndex);
    }
}
