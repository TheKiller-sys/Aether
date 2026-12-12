export function registerTerminalsRoute(app, dependencies, routeIndex) {
    const { _safeRunId, projectManager, terminalManager } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.post('/api/terminals', async (req, res) => {
                    try {
                        const projectId = req.body?.projectId || projectManager.getActiveId?.();
                        if (!projectId || !projectManager.get(projectId)) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
                        const terminal = await terminalManager.spawn({
                            projectId,
                            cwd: req.body?.cwd || '.',
                            shell: req.body?.shell,
                        });
                        return res.status(201).json({ ok: true, terminal, timestamp: Date.now() });
                    } catch (err) {
                        const status = err.code === 'ENOENT' ? 500 : 400;
                        return res.status(status).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.get('/api/terminals', (req, res) => {
                    try {
                        const projectId = req.query.projectId || projectManager.getActiveId?.();
                        if (!projectId || !projectManager.get(projectId)) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
                        return res.json({
                            ok: true,
                            terminals: terminalManager.list(projectId),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        return res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.post('/api/terminals/:id/write', async (req, res) => {
                    try {
                        if (!_safeRunId(req.params.id)) {
                            return res.status(400).json({ ok: false, error: 'terminalId inválido' });
                        }
                        const result = await terminalManager.write(req.params.id, req.body?.data);
                        return res.json({ ok: true, ...result, timestamp: Date.now() });
                    } catch (err) {
                        return res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.get('/api/terminals/:id/output', (req, res) => {
                    try {
                        if (!_safeRunId(req.params.id)) {
                            return res.status(400).json({ ok: false, error: 'terminalId inválido' });
                        }
                        const rawSince = req.query.since;
                        const since = rawSince === undefined ? 0 : Number(rawSince);
                        if (!Number.isSafeInteger(since) || since < 0) {
                            return res.status(400).json({ ok: false, error: 'since debe ser un entero no negativo' });
                        }
                        return res.json({
                            ok: true,
                            terminal: terminalManager.read(req.params.id, { since }),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        return res.status(404).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 4: {
            app.delete('/api/terminals/:id', async (req, res) => {
                    try {
                        if (!_safeRunId(req.params.id)) {
                            return res.status(400).json({ ok: false, error: 'terminalId inválido' });
                        }
                        const terminal = await terminalManager.kill(req.params.id);
                        return res.json({ ok: true, terminal, timestamp: Date.now() });
                    } catch (err) {
                        const status = /no encontrado/.test(err.message) ? 404 : 500;
                        return res.status(status).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown terminals route index: ' + routeIndex);
    }
}
