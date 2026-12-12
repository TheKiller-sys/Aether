export function registerRunsRoute(app, dependencies, routeIndex) {
    const {
        _safeRunId, _sanitizeVerification, _traceIdFromRun, codingLoop,
        databaseManager, editVerifier, fs, path, projectManager, projectMemory,
        reasoningTrace,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/runs/active', (req, res) => {
                    try {
                        const loopState = codingLoop.getState();
                        const currentRun = codingLoop.getCurrentRunSummary();
                        res.json({
                            ok: true,
                            busy: loopState.busy,
                            currentRun,
                            traceId: currentRun?.traceId || null,
                            pausedRuns: loopState.pausedRuns,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.get('/api/runs/awaiting', (req, res) => {
                    try {
                        const loopState = codingLoop.getState();
                        res.json({
                            ok: true,
                            awaiting: loopState.pausedRuns || [],
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.get('/api/runs/:id', async (req, res) => {
                    try {
                        const id = req.params.id;
                        if (!_safeRunId(id)) {
                            return res.status(400).json({ ok: false, error: 'runId inválido' });
                        }
                        const fromMemory = projectMemory.getRecentRuns(200).find(r => r.id === id) || null;
                        const fromDb = await databaseManager.getRun(id);
                        const loopState = codingLoop.getState();
                        const currentRun = codingLoop.getCurrentRunSummary();
                        const live = loopState.currentRunId === id
                            ? { phase: loopState.currentPhase, mode: loopState.currentMode, isLive: true }
                            : null;
                        const paused = (loopState.pausedRuns || []).find(p => p.runId === id) || null;
            
                        let blueprint = null;
                        if (fromDb?.blueprint) {
                            try { blueprint = JSON.parse(fromDb.blueprint); } catch (_) {}
                        }
            
                        const rawVerif = editVerifier.getVerification(id);
                        const runtimeVerification = _sanitizeVerification(rawVerif, id);
                        let runResolution = fromMemory?.resolution || null;
                        if (fromDb?.resolution) {
                            try {
                                runResolution = typeof fromDb.resolution === 'string'
                                    ? JSON.parse(fromDb.resolution)
                                    : fromDb.resolution;
                            } catch (_) {}
                        }
                        const explanation = runResolution?.explanation || runtimeVerification?.explanation || null;
                        const perspectivesTried = runResolution?.runtimeVerification?.perspectivesTried
                            || explanation?.perspectivesTried
                            || runtimeVerification?.repairCycle?.history?.map(item => item.perspectiveLevel)
                            || [];
                        const traceId = fromMemory?.traceId
                            || runResolution?.traceId
                            || (currentRun?.id === id ? currentRun.traceId : null)
                            || paused?.traceId
                            || null;
            
                        res.json({
                            ok: true,
                            runId: id,
                            traceId,
                            rejectedCount: runResolution?.rejectedCount ?? 0,
                            rejectedSteps: runResolution?.rejectedSteps || [],
                            failedSteps: runResolution?.failedSteps || [],
                            warnings: runResolution?.warnings || [],
                            inMemory: fromMemory,
                            inDatabase: fromDb,
                            blueprint,
                            live,
                            awaiting: paused
                                ? { kind: paused.kind, question: paused.question, remainingSteps: paused.remainingSteps }
                                : null,
                            runtimeVerification,
                            explanation,
                            perspectivesTried,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.get('/api/runs/:id/trace', async (req, res) => {
                    try {
                        const id = req.params.id;
                        if (!_safeRunId(id)) {
                            return res.status(400).json({ ok: false, error: 'runId inválido' });
                        }
                        const currentRun = codingLoop.getCurrentRunSummary();
                        const paused = codingLoop.getState().pausedRuns
                            ?.find(run => run.runId === id);
                        const run = projectMemory.getRecentRuns(200).find(item => item.id === id);
                        const dbRun = run ? null : await databaseManager.getRun(id);
                        const traceId = run?.traceId
                            || _traceIdFromRun(dbRun)
                            || (currentRun?.id === id ? currentRun.traceId : null)
                            || paused?.traceId;
                        if (!traceId) {
                            return res.status(404).json({ ok: false, error: 'sin traza', runId: id });
                        }
                        const trace = reasoningTrace.getTraceJSON(traceId);
                        if (!trace) {
                            return res.status(404).json({ ok: false, error: 'sin traza', runId: id });
                        }
                        res.json({
                            ok: true,
                            runId: id,
                            trace,
                            reconstructed: reasoningTrace.reconstruct(traceId),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 4: {
            app.get('/api/runs/:id/verification', async (req, res) => {
                    try {
                        const runId = req.params.id;
                        if (!_safeRunId(runId)) {
                            return res.status(400).json({ ok: false, error: 'runId inválido' });
                        }
                        let raw = editVerifier.getVerification(runId);
                        let resolution = null;
                        const dbRun = await databaseManager.getRun(runId);
                        if (dbRun?.resolution) {
                            resolution = typeof dbRun.resolution === 'string'
                                ? JSON.parse(dbRun.resolution)
                                : dbRun.resolution;
                        }
                        if (!raw && resolution?.runtimeVerification) {
                            raw = resolution.runtimeVerification;
                        }
                        if (!raw) {
                            return res.status(404).json({
                                ok: false,
                                error: 'sin verificación runtime para este run',
                                runId,
                            });
                        }
                        const verification = _sanitizeVerification(raw, runId);
                        const repairCycle = verification.repairCycle
                            || resolution?.runtimeVerification?.repairCycle
                            || null;
                        const explanation = verification.explanation
                            || resolution?.runtimeVerification?.explanation
                            || resolution?.explanation
                            || null;
                        res.json({
                            ok: true,
                            verification,
                            repairCycle,
                            explanation,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 5: {
            app.get('/api/runs/:id/screenshots', (req, res) => {
                    try {
                        const runId = req.params.id;
                        if (!_safeRunId(runId)) {
                            return res.status(400).json({ ok: false, error: 'runId inválido' });
                        }
            
                        const verification = editVerifier.getVerification(runId);
                        const cached = (verification?.checks?.visual?.screenshots || [])
                            .filter(s => s && s.file && !s.error)
                            .map(s => ({
                                route: s.route || '/',
                                file: s.file,
                                bytes: s.bytes || 0,
                                url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(s.file)}`,
                            }));
            
                        if (cached.length > 0) {
                            return res.json({ ok: true, runId, screenshots: cached, source: 'cache' });
                        }
            
                        const shotMap = new Map();
                        try {
                            const activeRoot = projectManager.isInitialized?.() ? projectManager.getActiveRoot() : null;
                            const candidates = [];
                            if (activeRoot) candidates.push(activeRoot);
                            for (const p of (projectManager.list?.() || [])) {
                                if (!candidates.includes(p.path)) candidates.push(p.path);
                            }
                            for (const root of candidates) {
                                const dir = path.join(root, '.aether', 'screenshots', runId);
                                if (!fs.existsSync(dir)) continue;
                                let entries;
                                try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
                                catch (_) { continue; }
                                for (const entry of entries) {
                                    if (!entry.isFile()) continue;
                                    if (!entry.name.toLowerCase().endsWith('.png')) continue;
                                    if (shotMap.has(entry.name)) continue;
                                    const filePath = path.join(dir, entry.name);
                                    let bytes = 0;
                                    try { bytes = fs.statSync(filePath).size; } catch (_) {}
                                    const route = entry.name === 'home.png'
                                        ? '/'
                                        : '/' + entry.name.replace(/\.png$/i, '').replace(/_/g, '/');
                                    shotMap.set(entry.name, {
                                        route,
                                        file: entry.name,
                                        bytes,
                                        url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(entry.name)}`,
                                    });
                                }
                            }
                        } catch (_) {}
            
                        const fromDisk = [...shotMap.values()];
                        res.json({
                            ok: true,
                            runId,
                            screenshots: fromDisk,
                            source: fromDisk.length > 0 ? 'disk' : 'none',
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 6: {
            app.get('/api/runs/:id/screenshots/:name', (req, res) => {
                    try {
                        const runId = req.params.id;
                        const name = req.params.name;
            
                        if (!_safeRunId(runId)) {
                            return res.status(400).json({ ok: false, error: 'runId inválido' });
                        }
                        if (!name || name.includes('/') || name.includes('\\') ||
                            name.includes('..') || name.includes('\0')) {
                            return res.status(400).json({ ok: false, error: 'nombre inválido' });
                        }
                        if (!name.toLowerCase().endsWith('.png')) {
                            return res.status(400).json({ ok: false, error: 'solo .png permitido' });
                        }
            
                        const verification = editVerifier.getVerification(runId);
                        const cachedShot = (verification?.checks?.visual?.screenshots || [])
                            .find(s => s.file === name && s.path);
                        if (cachedShot && fs.existsSync(cachedShot.path)) {
                            res.setHeader('Cache-Control', 'public, max-age=300');
                            return res.sendFile(path.resolve(cachedShot.path));
                        }
            
                        const activeRoot = projectManager.isInitialized?.() ? projectManager.getActiveRoot() : null;
                        if (activeRoot) {
                            const candidate = path.join(activeRoot, '.aether', 'screenshots', runId, name);
                            if (fs.existsSync(candidate)) {
                                res.setHeader('Cache-Control', 'public, max-age=300');
                                return res.sendFile(path.resolve(candidate));
                            }
                        }
            
                        try {
                            for (const p of (projectManager.list?.() || [])) {
                                const candidate = path.join(p.path, '.aether', 'screenshots', runId, name);
                                if (fs.existsSync(candidate)) {
                                    res.setHeader('Cache-Control', 'public, max-age=300');
                                    return res.sendFile(path.resolve(candidate));
                                }
                            }
                        } catch (_) {}
            
                        return res.status(404).json({ ok: false, error: 'screenshot no encontrado' });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 8: {
            app.get('/api/runs', async (req, res) => {
                try {
                    const limit = Math.min(200, Number(req.query.limit) || 50);
                    const includeBlueprint = req.query.includeBlueprint === 'true';
                    const fromMemory = projectMemory.getRecentRuns(limit);
                    const traceIdsByRunId = new Map(
                        fromMemory.filter(run => run.traceId).map(run => [run.id, run.traceId])
                    );
                    const dbRuns = await databaseManager.getRuns(limit, { includeBlueprint });
                    const fromDb = dbRuns.map(run => ({
                        ...run,
                        traceId: _traceIdFromRun(run) || traceIdsByRunId.get(run.run_id) || null,
                    }));
                    res.json({
                        ok: true,
                        inMemory: fromMemory,
                        inDatabase: fromDb,
                        timestamp: Date.now(),
                    });
                } catch (err) {
                    res.status(500).json({ ok: false, error: err.message });
                }
            });
            break;
        }
        default:
            throw new RangeError('Unknown runs route index: ' + routeIndex);
    }
}
