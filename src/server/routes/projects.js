import { detectWorkingFolders } from '../../coding/WorkingFolders.js';

export function registerProjectsRoute(app, dependencies, routeIndex) {
    const {
        _invalidateProjectCaches, _logHttp, aetherPersona, chatSessionManager,
        codingLoop, contextWindow, fs, getHostProjectPath, getWorkspaceRoot,
        path, projectContextLoader, projectManager, projectMemory, resolveWorkspacePath,
        systemCore, tuning, yoPersistence,
    } = dependencies;
    switch (routeIndex) {
        case 0: {
            app.get('/workspace', (req, res) => {
                    res.type('html').send(`<!doctype html>
            <html lang="es">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <title>Workspace · Aether</title>
            <style>
              body { font: 14px/1.5 system-ui, sans-serif; background:#0d1117; color:#e6edf3; margin:0; padding:24px; }
              h1 { font-size:20px; margin:0 0 4px; }
              .root { color:#8b949e; font-size:12px; margin-bottom:16px; }
              .crumbs { display:flex; gap:6px; flex-wrap:wrap; margin-bottom:12px; }
              button { background:#21262d; color:#e6edf3; border:1px solid #30363d; border-radius:6px; padding:6px 10px; cursor:pointer; }
              button:hover { border-color:#8b949e; }
              .row { display:flex; align-items:center; gap:10px; padding:8px; border-bottom:1px solid #21262d; }
              .row .name { flex:1; cursor:pointer; color:#58a6ff; }
              .badge { font-size:11px; color:#7ee787; border:1px solid #238636; border-radius:10px; padding:1px 8px; }
              .err { color:#f85149; margin-top:12px; }
            </style>
            </head>
            <body>
              <h1>Workspace</h1>
              <div class="root" id="root"></div>
              <nav class="crumbs" id="crumbs"></nav>
              <div id="list"></div>
              <div class="err" id="err" role="alert"></div>
            <script>
            let currentPath = '';
            const root = document.getElementById('root');
            const crumbs = document.getElementById('crumbs');
            const list = document.getElementById('list');
            const err = document.getElementById('err');
            
            async function load(rel) {
              err.textContent = '';
              list.textContent = 'Cargando…';
              try {
                const response = await fetch('/api/workspace/browse?path=' + encodeURIComponent(rel || '.'));
                const data = await response.json();
                if (!response.ok || !data.ok) throw new Error(data.error || 'No se pudo leer el workspace');
                currentPath = data.path || '';
                root.textContent = 'Raíz: ' + (data.hostWorkspaceRoot || data.workspaceRoot || '');
                crumbs.replaceChildren();
                const parts = currentPath.split('/').filter(Boolean);
                let accumulated = '';
                const addCrumb = (label, target) => {
                  const button = document.createElement('button');
                  button.textContent = label;
                  button.disabled = target === currentPath;
                  button.addEventListener('click', () => load(target));
                  crumbs.append(button);
                };
                addCrumb('⬆ raíz', '');
                for (const part of parts) {
                  accumulated = accumulated ? accumulated + '/' + part : part;
                  addCrumb(part, accumulated);
                }
            
                list.replaceChildren();
                for (const dir of data.dirs || []) {
                  const row = document.createElement('div');
                  row.className = 'row';
                  const name = document.createElement('span');
                  name.className = 'name';
                  name.textContent = '📁 ' + dir.name;
                  name.addEventListener('click', () => load(dir.rel));
                  const action = document.createElement('button');
                  action.className = 'badge';
                  action.textContent = dir.isProject ? 'activar' : 'adoptar';
                  action.addEventListener('click', async () => {
                    action.disabled = true;
                    try {
                      const result = dir.isProject && dir.projectId
                        ? await fetch('/api/projects/' + encodeURIComponent(dir.projectId) + '/activate', { method: 'POST' })
                        : await fetch('/api/projects/adopt', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ folderPath: dir.rel, activate: true })
                          });
                      const body = await result.json();
                      if (!result.ok || !body.ok) throw new Error(body.error || 'No se pudo activar/adoptar el proyecto');
                      await load(currentPath);
                    } catch (error) {
                      err.textContent = error.message;
                      action.disabled = false;
                    }
                  });
                  row.append(name, action);
                  list.append(row);
                }
                if (!(data.dirs || []).length && !(data.files || []).length) {
                  list.textContent = 'Carpeta vacía';
                } else if (!(data.dirs || []).length) {
                  list.textContent = (data.files || []).length + ' archivo(s) en esta carpeta';
                }
              } catch (error) {
                list.replaceChildren();
                err.textContent = error.message;
              }
            }
            load('');
            </script>
            </body>
            </html>`);
                });
            break;
        }
        case 1: {
            app.get('/api/workspace/browse', (req, res) => {
                    try {
                        const requestedPath = typeof req.query.path === 'string' ? req.query.path : '.';
                        const { abs, rel } = resolveWorkspacePath(requestedPath);
                        if (!fs.statSync(abs).isDirectory()) {
                            return res.status(400).json({ ok: false, error: 'workspace_path_not_directory' });
                        }
                        const entries = fs.readdirSync(abs, { withFileTypes: true })
                            .filter(entry => !entry.name.startsWith('.'))
                            .sort((a, b) => a.name.localeCompare(b.name));
                        const visible = entries.slice(0, 200);
                        const knownProjects = projectManager.list();
                        res.json({
                            ok: true,
                            workspaceRoot: getWorkspaceRoot(),
                            hostWorkspaceRoot: getHostProjectPath(getWorkspaceRoot()),
                            path: rel.replace(/\\/g, '/'),
                            hostPath: getHostProjectPath(abs),
                            dirs: visible.filter(entry => entry.isDirectory()).map(entry => {
                                const dirAbs = path.resolve(abs, entry.name);
                                const known = knownProjects.find(project =>
                                    path.resolve(project.path) === dirAbs
                                );
                                return {
                                    name: entry.name,
                                    rel: [rel, entry.name].filter(Boolean).join('/').replace(/\\/g, '/'),
                                    isProject: !!known,
                                    projectId: known?.id || null,
                                    isAdopted: !!known?.isAdopted,
                                };
                            }),
                            files: visible.filter(entry => entry.isFile()).map(entry => entry.name),
                            total: entries.length,
                            truncated: entries.length > visible.length,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 2: {
            app.post('/api/projects/adopt', async (req, res) => {
                    try {
                        const { folderPath, name, description = '', activate = false } = req.body || {};
                        if (!folderPath || typeof folderPath !== 'string') {
                            return res.status(400).json({ ok: false, error: 'folderPath requerido' });
                        }
                        if (activate && codingLoop.isBusy()) {
                            return res.status(409).json({
                                ok: false, error: 'hay un run activo; espera antes de cambiar de proyecto',
                            });
                        }
                        const project = await projectManager.adoptFolder({
                            folderPath, name, description, activate: !!activate,
                        });
                        await _invalidateProjectCaches('http_project_adopt');
                        res.status(201).json({
                            ok: true,
                            project,
                            activeId: projectManager.getActiveId(),
                            activePath: projectManager.getActiveRoot(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 3: {
            app.get('/api/projects/:id/working-paths', (req, res) => {
                    try {
                        const { id } = req.params;
                        const known = projectManager.list().find(project => project.id === id);
                        if (!known) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
                        res.json({
                            ok: true,
                            id,
                            workingPaths: projectManager.getWorkingPaths(id),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 4: {
            app.get('/api/projects/:id/working-paths/suggest', async (req, res) => {
                    try {
                        const { id } = req.params;
                        const known = projectManager.list().find(project => project.id === id);
                        if (!known) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
                        res.json({
                            ok: true,
                            id,
                            folders: detectWorkingFolders(known.path),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 5: {
            app.put('/api/projects/:id/working-paths', async (req, res) => {
                    try {
                        const { id } = req.params;
                        const { paths: workingPaths } = req.body || {};
                        if (!Array.isArray(workingPaths)) {
                            return res.status(400).json({ ok: false, error: 'paths debe ser un array' });
                        }
                        const normalized = await projectManager.setWorkingPaths(id, workingPaths);
                        await _invalidateProjectCaches('http_set_working_paths');
                        res.json({
                            ok: true,
                            id,
                            workingPaths: normalized,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 6: {
            app.get('/api/projects', (req, res) => {
                    try {
                        res.json({
                            ok: true,
                            mode: projectManager.getMode(),
                            workspaceRoot: getWorkspaceRoot(),
                            activeId: projectManager.getActiveId(),
                            projects: projectManager.list(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 7: {
            app.get('/api/projects/summaries', async (req, res) => {
                    try {
                        const activeId = projectManager.getActiveId?.() || null;
                        const projects = await projectManager.listWithSummaries();
                        res.json({
                            ok: true,
                            activeId,
                            projects,
                            count: projects.length,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 8: {
            app.get('/api/projects/:id/context', async (req, res) => {
                    try {
                        const { id } = req.params;
                        const project = projectManager.get?.(id);
                        if (!project) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
                        const context = await projectContextLoader.load(id, project.path);
                        res.json({
                            ok: true,
                            projectId: id,
                            projectRoot: project.path,
                            manifest: context.manifest,
                            stack: context.stack,
                            filesCount: (context.files || []).length,
                            features: context.manifest?.features || [],
                            conventions: context.conventions,
                            entryPoints: context.entryPoints,
                            summaryText: context.summaryText,
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 9: {
            app.get('/api/projects/:id/start-command', (req, res) => {
                    try {
                        const { id } = req.params;
                        const project = projectManager.get?.(id);
                        if (!project) {
                            return res.status(404).json({ ok: false, error: 'proyecto no encontrado' });
                        }
            
                        const root = project.path;
                        const has = (file) => fs.existsSync(path.join(root, file));
                        let packageManagerName = 'npm';
                        if (has('pnpm-lock.yaml')) packageManagerName = 'pnpm';
                        else if (has('yarn.lock')) packageManagerName = 'yarn';
                        else if (has('bun.lockb') || has('bun.lock')) packageManagerName = 'bun';
            
                        let framework = null;
                        try {
                            const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
                            const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
                            if (deps.next) framework = 'nextjs';
                            else if (deps.vite) framework = 'vite';
                            else if (deps['@sveltejs/kit']) framework = 'sveltekit';
                            else if (deps.nuxt) framework = 'nuxt';
                            else if (deps.astro) framework = 'astro';
                        } catch (_) {}
            
                        const portStart = tuning('sandbox.projectPortRangeStart', 3001);
                        const portEnd = tuning('sandbox.projectPortRangeEnd', 3006);
                        const altPorts = [];
                        for (let port = portStart; port <= portEnd; port++) altPorts.push(port);
            
                        const installCommand = packageManagerName === 'npm' ? 'npm install'
                            : packageManagerName === 'pnpm' ? 'pnpm install'
                                : packageManagerName === 'yarn' ? 'yarn install'
                                    : 'bun install';
                        const devCommand = packageManagerName === 'npm' ? 'npm run dev'
                            : packageManagerName === 'pnpm' ? 'pnpm dev'
                                : packageManagerName === 'yarn' ? 'yarn dev'
                                    : 'bun run dev';
                        const hostPath = getHostProjectPath(project.path);
                        const changeDirectory = process.platform === 'win32'
                            ? `cd /d "${hostPath}"`
                            : `cd "${hostPath}"`;
            
                        res.json({
                            ok: true,
                            projectId: id,
                            projectRoot: hostPath,
                            packageManager: packageManagerName,
                            framework,
                            port: portStart,
                            altPorts,
                            steps: [
                                { step: 1, description: 'Entra al proyecto', command: changeDirectory },
                                {
                                    step: 2,
                                    description: 'Instala dependencias (en el host, no en el contenedor)',
                                    command: installCommand,
                                },
                                {
                                    step: 3,
                                    description: `Arranca el servidor de desarrollo (puerto ${portStart})`,
                                    command: devCommand,
                                },
                                {
                                    step: 4,
                                    description: 'Abre en el navegador',
                                    command: `http://localhost:${portStart}`,
                                },
                            ],
                            oneLiner: `${changeDirectory} && ${installCommand} && ${devCommand}`,
                            note: `El puerto ${portStart} es del host; Aether no lo ocupa. ` +
                                `Si está ocupado, usa un puerto alternativo entre ${portStart}-${portEnd}; ` +
                                (framework === 'nextjs'
                                    ? `${packageManagerName === 'npm' ? 'npm run dev -- -p 3002' : `${devCommand} -p 3002`}`
                                    : `${packageManagerName === 'npm' ? 'npm run dev -- --port 3002' : `${devCommand} --port 3002`}`),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 10: {
            app.get('/api/projects/active', (req, res) => {
                    try {
                        const active = projectManager.getActiveProject();
                        const pm = projectMemory.getState?.() || {};
                        res.json({
                            ok: true,
                            project: active,
                            path: projectManager.getActiveRoot(),
                            state: { indexedFiles: pm.indexedFiles || 0, isIndexing: pm.isIndexing || false },
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        res.status(500).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 11: {
            app.post('/api/projects', async (req, res) => {
                    try {
                        const { name, description, activate } = req.body || {};
                        if (projectManager.getMode() === 'single') {
                            return res.status(400).json({
                                ok: false, error: 'multi-project deshabilitado (modo single)',
                            });
                        }
            
                        // FIX-E1: no permitir create+activate con run activo.
                        if (activate && codingLoop.isBusy()) {
                            return res.status(409).json({
                                ok: false,
                                error: 'hay un run activo; espera antes de crear+activar un proyecto',
                            });
                        }
            
                        const project = await projectManager.create({
                            name, description: description || '', activate: !!activate,
                        });
            
                        // FIX-E2: limpiar estado y cargar contexto cuando se crea y activa un proyecto.
                        if (activate) {
                            await _invalidateProjectCaches('http_project_activate');
                            try { await yoPersistence.restoreForProject?.(project.id); } catch (_) {}
                            try {
                                const projSession = await chatSessionManager.getOrCreateSessionForProject(project.id);
                                if (projSession && projSession.id) {
                                    _logHttp('info', 'proyecto nuevo activado: sesión = ' + projSession.id);
                                }
                            } catch (_) {}
                            try {
                                await projectContextLoader.load(project.id, project.path);
                            } catch (_) {}
                            try {
                                const hydrated = await projectMemory.hydrateFromDatabase(project.id);
                                _logHttp(
                                    'info',
                                    `memoria de proyecto ${project.id}: ${hydrated.decisions} decisiones, ${hydrated.traces} trazas`
                                );
                            } catch (error) {
                                _logHttp('warn', `no pude hidratar memoria de ${project.id}: ${error.message}`);
                            }
                        }
            
                        systemCore.logSystem(`📦 Proyecto creado: ${project.id}`);
                        _logHttp('info', `POST /api/projects → ${project.id}`);
                        res.json({ ok: true, project, timestamp: Date.now() });
                    } catch (err) {
                        _logHttp('warn', `POST /api/projects: ${err.message}`);
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 12: {
            app.post('/api/projects/:id/activate', async (req, res) => {
                    try {
                        const { id } = req.params;
                        if (codingLoop.isBusy()) {
                            return res.status(409).json({
                                ok: false, error: 'hay un run activo; espera antes de cambiar de proyecto',
                            });
                        }
                        const project = await projectManager.activate(id);
            
                        try { projectMemory.resetForProject?.() || projectMemory.reset(); } catch (_) {}
                        try { contextWindow.clear(); } catch (_) {}
                        try { projectMemory.reindex().catch(() => {}); } catch (_) {}
                        try { await yoPersistence.restoreForProject?.(id); } catch (_) {}
            
                        // Al cambiar proyecto: cambiar a la sesión del proyecto (o crear una)
                        try {
                            const projSession = await chatSessionManager.getOrCreateSessionForProject(id);
                            if (projSession && projSession.id) {
                                const _prevSessionId = req.body?.previousSessionId || null;
                                if (_prevSessionId && _prevSessionId !== projSession.id) {
                                    try { aetherPersona.resetSession(_prevSessionId); } catch (_) {}
                                    _logHttp('info', 'persona reset: sesión previa=' + _prevSessionId);
                                }
                                _logHttp('info', 'proyecto activado: sesión del proyecto = ' + projSession.id);
                            }
                        } catch (sessErr) {
                            _logHttp('warn', 'no pude cambiar sesión al activar proyecto: ' + sessErr.message);
                        }
            
                        try {
                            await projectContextLoader.load(id, project.path);
                        } catch (_) {}
                        try {
                            const hydrated = await projectMemory.hydrateFromDatabase(id);
                            _logHttp(
                                'info',
                                `memoria de proyecto ${id}: ${hydrated.decisions} decisiones, ${hydrated.traces} trazas`
                            );
                        } catch (error) {
                            _logHttp('warn', `no pude hidratar memoria de ${id}: ${error.message}`);
                        }
            
                        _logHttp('info', `POST /api/projects/${id}/activate OK`);
                        res.json({
                            ok: true,
                            project,
                            path: projectManager.getActiveRoot(),
                            timestamp: Date.now(),
                        });
                    } catch (err) {
                        _logHttp('warn', `POST /api/projects/${req.params.id}/activate: ${err.message}`);
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 13: {
            app.patch('/api/projects/:id', async (req, res) => {
                    try {
                        const { id } = req.params;
                        const { name } = req.body || {};
                        if (!name) return res.status(400).json({ ok: false, error: 'name requerido' });
                        const project = await projectManager.rename(id, name);
                        res.json({ ok: true, project, timestamp: Date.now() });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        case 14: {
            app.delete('/api/projects/:id', async (req, res) => {
                    try {
                        const { id } = req.params;
                        const force = req.query.force === 'true';
                        if (codingLoop.isBusy()) {
                            return res.status(409).json({
                                ok: false, error: 'hay un run activo; no se puede borrar ahora',
                            });
                        }
                        const result = await projectManager.delete(id, { force });
                        _logHttp('info', `DELETE /api/projects/${id} → soft=${result.soft}`);
                        res.json({ ok: true, ...result, timestamp: Date.now() });
                    } catch (err) {
                        res.status(400).json({ ok: false, error: err.message });
                    }
                });
            break;
        }
        default:
            throw new RangeError('Unknown projects route index: ' + routeIndex);
    }
}
