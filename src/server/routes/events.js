export function registerEventsRoute(app, dependencies, routeIndex) {
    const { APP_VERSION, codingLoop, codingToolRegistry, projectManager, systemCore, tuning } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/events', (req, res) => {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache, no-transform');
                    res.setHeader('Connection', 'keep-alive');
                    res.setHeader('X-Accel-Buffering', 'no');
                    res.flushHeaders?.();
            
                    let closed = false;
                    const send = (event, data) => {
                        if (closed) return;
                        try {
                            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
                        } catch (_) {}
                    };
            
                    try {
                        const pendings = codingToolRegistry.listPendingActions();
                        send('connected', {
                            ts: Date.now(),
                            pendingCount: pendings.length,
                            activeProjectId: projectManager.getActiveId?.() || null,
                            authEnabled: !!tuning('security.authToken', null),
                            version: APP_VERSION,
                        });
                        if (pendings.length > 0) send('pending_snapshot', { pending: pendings });
                        const loopState = codingLoop.getState();
                        if (loopState.pausedRuns && loopState.pausedRuns.length > 0) {
                            send('awaiting_state', { awaiting: loopState.pausedRuns });
                        }
                    } catch (_) {}
            
                    let subId = null;
                    try { subId = systemCore.onEvent((evt) => send(evt.type, evt.data)); } catch (_) {}
            
                    const heartbeat = setInterval(() => {
                        if (!closed) try { res.write(': heartbeat\n\n'); } catch (_) {}
                    }, 25000);
                    heartbeat.unref?.();
            
                    req.on('close', () => {
                        closed = true;
                        clearInterval(heartbeat);
                        try { if (subId != null) systemCore.offEvent?.(subId); } catch (_) {}
                    });
                });
            break;
        }
        case 1: {
            app.get('/api/events/history', (req, res) => {
                    try {
                        const limit = Math.min(500, Number(req.query.limit) || 200);
                        const typeFilter = req.query.type ? String(req.query.type) : null;
                        const typePrefix = req.query.typePrefix ? String(req.query.typePrefix) : null;
            
                        let history = systemCore.eventHistory || [];
                        if (typeFilter) {
                            history = history.filter(e => e.type === typeFilter);
                        } else if (typePrefix) {
                            history = history.filter(e => typeof e.type === 'string' && e.type.startsWith(typePrefix));
                        }
                        history = history.slice(-limit);
            
                        res.json({
                            ok: true,
                            events: history,
                            count: history.length,
                            filter: typeFilter ? { type: typeFilter } : (typePrefix ? { typePrefix } : null),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown events route index: ' + routeIndex);
    }
}
