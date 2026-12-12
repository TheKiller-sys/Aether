export function registerSessionsRoute(app, dependencies, routeIndex) {
    const { aetherPersona, chatSessionManager, projectManager } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/sessions', async (req, res) => {
                    try {
                        const all = req.query.all === 'true';
                        const projectId = req.query.projectId;
                        const limit = Math.min(500, Number(req.query.limit) || 100);
                        const sessions = await chatSessionManager.listSessions({
                            projectId: projectId !== undefined ? projectId : undefined,
                            limit, all,
                        });
                        res.json({
                            ok: true,
                            sessions,
                            activeProjectId: projectManager.getActiveId?.(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.post('/api/sessions', async (req, res) => {
                    try {
                        const { name, projectId } = req.body || {};
                        const session = await chatSessionManager.createSession({ name, projectId });
                        if (!session) {
                            return res.status(500).json({
                                ok: false, error: 'no pude crear la sesión (DB no disponible?)',
                            });
                        }
                        res.json({ ok: true, session, timestamp: Date.now() });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.get('/api/sessions/:id', async (req, res) => {
                    try {
                        const session = await chatSessionManager.getSession(req.params.id);
                        if (!session) {
                            return res.status(404).json({ ok: false, error: 'sesión no encontrada' });
                        }
                        const limit = Math.min(2000, Number(req.query.limit) || 500);
                        const messages = await chatSessionManager.getMessages(req.params.id, { limit });
                        res.json({ ok: true, session, messages, timestamp: Date.now() });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.patch('/api/sessions/:id', async (req, res) => {
                    try {
                        const { name } = req.body || {};
                        if (!name) return res.status(400).json({ ok: false, error: 'name requerido' });
                        const session = await chatSessionManager.renameSession(req.params.id, name);
                        if (!session) {
                            return res.status(404).json({ ok: false, error: 'sesión no encontrada' });
                        }
                        res.json({ ok: true, session, timestamp: Date.now() });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 4: {
            app.delete('/api/sessions/:id', async (req, res) => {
                    try {
                        const ok = await chatSessionManager.deleteSession(req.params.id);
                        if (!ok) {
                            return res.status(404).json({ ok: false, error: 'sesión no encontrada' });
                        }
                        try { aetherPersona.clearHistory(req.params.id); } catch (_) {}
                        res.json({ ok, timestamp: Date.now() });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 5: {
            app.post('/api/sessions/:id/clear', async (req, res) => {
                    try {
                        const ok = await chatSessionManager.clearMessages(req.params.id);
                        try { aetherPersona.clearHistory(req.params.id); } catch (_) {}
                        res.json({ ok, timestamp: Date.now() });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown sessions route index: ' + routeIndex);
    }
}
