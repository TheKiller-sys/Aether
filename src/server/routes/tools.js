import { blackboard } from '../../core/Blackboard.js';

export function registerToolsRoute(app, dependencies, routeIndex) {
    const { codingLoop, codingToolRegistry, systemCore } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/tools', (req, res) => {
                    try {
                        res.json({
                            ok: true,
                            tools: codingToolRegistry.listAvailableTools(),
                            schemas: codingToolRegistry.getToolSchemas(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.get('/api/tools/pending', (req, res) => {
                    try {
                        res.json({
                            ok: true,
                            pending: codingToolRegistry.listPendingActions(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.post('/api/tools/confirm/:id', async (req, res) => {
                    try {
                        const actionId = req.params.id;
                        const result = await codingToolRegistry.confirmAction(actionId);
            
                        if (!res.headersSent) {
                            res.json({ ok: result.ok, result, timestamp: Date.now() });
                        }
            
                        const runId = codingLoop.findPausedRunByActionId(actionId);
                        if (runId) {
                            const toolResult = result.ok
                                ? (result.result && typeof result.result.ok === 'boolean'
                                    ? result.result
                                    : { ok: true })
                                : { ok: false, error: result.error || 'confirm_failed' };
            
                            setImmediate(() => {
                                codingLoop.injectConfirmationResult(runId, actionId, toolResult)
                                    .catch(err => {
                                        systemCore.logSystem(
                                            `injectConfirmationResult error (confirm): ${err.message}`,
                                            'error'
                                        );
                                    });
                            });
                        } else {
                            const rawData = result?.result?.data || result?.result || null;
                            const orphan = {
                                actionId,
                                tool: result?.tool || null,
                                result: rawData && typeof rawData === 'object'
                                    ? {
                                        ok: result?.result?.ok ?? null,
                                        stdout: String(rawData.stdout || rawData.output || '').slice(0, 1500),
                                        stderr: String(rawData.stderr || '').slice(0, 1000),
                                        exitCode: rawData.exitCode ?? rawData.code ?? null,
                                        error: rawData.error
                                            ? String(rawData.error).slice(0, 500)
                                            : null,
                                    }
                                    : rawData == null ? null : String(rawData).slice(0, 2000),
                                at: Date.now(),
                            };
                            try {
                                systemCore.dispatchEvent('confirmation_orphan_result', orphan);
                            } catch (eventError) {
                                systemCore.logSystem(
                                    `confirm ${actionId}: no se pudo emitir evento de resultado huérfano: ${eventError.message}`,
                                    'warning'
                                );
                            }
                            const previous = blackboard.read('notes', 'confirmation_orphan_results', []);
                            const history = Array.isArray(previous) ? previous : [];
                            const stored = blackboard.write(
                                'notes',
                                'confirmation_orphan_results',
                                [...history.filter(item => item?.actionId !== actionId), orphan].slice(-10),
                                'toolsRoute'
                            );
                            if (!stored) {
                                systemCore.logSystem(
                                    `confirm ${actionId}: resultado huérfano no pudo persistirse en blackboard`,
                                    'warning'
                                );
                            }
                            let orphanData = '';
                            if (orphan.result && typeof orphan.result === 'object') {
                                orphanData = ` exit=${orphan.result.exitCode}\n[stdout]\n${orphan.result.stdout}\n[stderr]\n${orphan.result.stderr}`;
                            }
                            systemCore.logSystem(
                                `confirm ${actionId}: sin pausedRun asociado (guardado para el chat)` +
                                orphanData,
                                'warning'
                            );
                        }
                    } catch (err) {
                        if (!res.headersSent) {
                            res.status(500).json({ ok: false, error: err.message });
                        }
                    }
                });
            break;
        }
        case 3: {
            app.post('/api/tools/reject/:id', (req, res) => {
                    try {
                        const actionId = req.params.id;
                        const reason = req.body?.reason || 'user_rejected';
                        const result = codingToolRegistry.rejectAction(actionId, reason);
            
                        if (!res.headersSent) {
                            res.json({ ok: result.ok, result, timestamp: Date.now() });
                        }
            
                        const runId = codingLoop.findPausedRunByActionId(actionId);
                        if (runId) {
                            setImmediate(() => {
                                codingLoop.injectConfirmationResult(runId, actionId, {
                                    ok: false,
                                    error: `user_rejected: ${reason}`,
                                }).catch(err => {
                                    systemCore.logSystem(
                                        `injectConfirmationResult error (reject): ${err.message}`,
                                        'error'
                                    );
                                });
                            });
                        }
                    } catch (err) {
                        if (!res.headersSent) {
                            res.status(500).json({ ok: false, error: err.message });
                        }
                    }
                });
            break;
        }
        case 4: {
                app.get('/api/tools/dynamic', async (req, res) => {
                    try {
                        const rows = await systemCore.database?.getTools?.() || [];
                        res.json({
                            ok: true,
                            tools: rows.map(r => ({
                                name: r.name,
                                targetTool: (() => { try { return JSON.parse(r.handler_spec || '{}').targetTool; } catch (_) { return null; } })(),
                                specVersion: r.spec_version || 1,
                                createdAt: r.created_at,
                            })),
                        });
                    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
                });
                break;
        }
        case 5: {
                app.delete('/api/tools/dynamic/:name', async (req, res) => {
                    try {
                        const result = await codingToolRegistry.unregisterDynamicTool(req.params.name);
                        res.json({ ok: true, result });
                    } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
                });
                break;
        }
        default:
            throw new RangeError('Unknown tools route index: ' + routeIndex);
    }
}
