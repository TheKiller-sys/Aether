export function registerSystemRoute(app, dependencies, routeIndex) {
    const { APP_VERSION, getProjectRoot, getWorkspaceRoot, os, projectManager } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/system/info', (req, res) => {
                    try {
                        const mem = process.memoryUsage();
                        res.json({
                            ok: true,
                            version: APP_VERSION,
                            node: process.version,
                            platform: process.platform,
                            arch: process.arch,
                            pid: process.pid,
                            uptimeMs: process.uptime() * 1000,
                            memory: {
                                rss: mem.rss, heapTotal: mem.heapTotal,
                                heapUsed: mem.heapUsed, external: mem.external,
                            },
                            cpu: { count: os.cpus().length, model: os.cpus()[0]?.model },
                            loadAvg: os.loadavg(),
                            workspaceRoot: getWorkspaceRoot(),
                            projectRoot: getProjectRoot(),
                            activeProject: projectManager.getActiveProject(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown system route index: ' + routeIndex);
    }
}
