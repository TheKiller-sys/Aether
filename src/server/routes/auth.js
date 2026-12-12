export function registerAuthRoute(app, dependencies, routeIndex) {
    const {
        APP_VERSION, SSE_TICKET_TTL_MS, _issueSseTicket, generalLimiter,
        projectManager, tuning,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/api/aether/whoami', (req, res) => {
                    try {
                        const activeId = projectManager.getActiveId?.() || null;
                        const activeProject = projectManager.getActiveProject?.() || null;
                        const projectsCount = (projectManager.list?.() || []).length;
            
                        res.json({
                            ok: true,
                            agent: {
                                name: 'Aether',
                                role: 'agente de programación autónomo',
                                version: APP_VERSION,
                            },
                            workspace: {
                                projectsCount,
                                activeProjectId: activeId,
                                activeProjectName: activeProject?.name || null,
                            },
                            capabilities: [
                                'crear proyectos desde cero',
                                'editar proyectos existentes',
                                'analizar código y estructura',
                                'explicar de qué trata un proyecto',
                                'listar tus proyectos y su estado',
                                'leer archivos que ya escribió (memoria de escritura)',
                                'verificar que el proyecto arranca y renderiza',
                                'tomar screenshots del proyecto generado',
                                'conversar y responder preguntas técnicas',
                            ],
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 1: {
            app.post('/api/auth/sse-ticket', generalLimiter, (req, res) => {
                    const token = tuning('security.authToken', null);
                    if (!token) return res.json({ ok: true, required: false, ticket: null, ttlMs: 0 });
                    return res.json({
                        ok: true,
                        required: true,
                        ticket: _issueSseTicket(req.ip),
                        ttlMs: SSE_TICKET_TTL_MS,
                    });
                });
            break;
        }
        default:
            throw new RangeError('Unknown auth route index: ' + routeIndex);
    }
}
