import fs from 'fs';
import path from 'path';
import { tuning } from '../../config/tuning.js';
import { projectManager } from '../../core/ProjectManager.js';
import { getWorkspaceRoot } from '../sandbox.js';

export function regAskUser(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'ask_user',
        category: 'meta',
        write: false,
        description:
            'Pide aclaración al usuario. PAUSA el bucle hasta que responda.',
        parameters: {
            type: 'object',
            properties: {
                question: { type: 'string' },
                options:  { type: 'array', items: { type: 'string' }, default: null },
            },
            required: ['question'],
        },
        handler: ({ question, options = null }) => {
            return { ok: true, data: { question, options, awaitingUser: true } };
        },
    });
}

export function regTaskDone(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'task_done',
        category: 'meta',
        write: false,
        description: 'Declara la tarea completa. Llamar al final.',
        parameters: {
            type: 'object',
            properties: {
                summary:      { type: 'string' },
                filesChanged: { type: 'array', items: { type: 'string' } },
                testsRun:     { type: 'boolean' },
                testsPassed:  { type: 'boolean' },
                nextSteps:    { type: 'array', items: { type: 'string' }, default: [] },
            },
            required: ['summary'],
        },
        handler: ({ summary, filesChanged = [], testsRun = false, testsPassed = false, nextSteps = [] }) => {
            return {
                ok: true,
                data: { summary, filesChanged, testsRun, testsPassed, nextSteps, taskComplete: true },
            };
        },
    });
}

export function regListProjects(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'list_projects',
        category: 'project',
        write: false,
        description: 'Lista todos los proyectos del workspace, con cuál está activo.',
        parameters: { type: 'object', properties: {}, required: [] },
        handler: () => {
            if (!projectManager.isInitialized()) {
                return { ok: false, error: 'projectManager no inicializado' };
            }
            return {
                ok: true,
                data: {
                    mode: projectManager.getMode(),
                    activeId: projectManager.getActiveId(),
                    activePath: projectManager.getActiveRoot(),
                    workspaceRoot: getWorkspaceRoot(),
                    projects: projectManager.list(),
                },
            };
        },
    });
}

export function regGetActiveProject(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'get_active_project',
        category: 'project',
        write: false,
        description: 'Devuelve el proyecto activo (id, nombre, path).',
        parameters: { type: 'object', properties: {}, required: [] },
        handler: () => {
            if (!projectManager.isInitialized()) {
                return { ok: false, error: 'projectManager no inicializado' };
            }
            return {
                ok: true,
                data: {
                    project: projectManager.getActiveProject(),
                    path: projectManager.getActiveRoot(),
                },
            };
        },
    });
}

export function regCreateProject(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'create_project',
        category: 'project',
        write: false,
        description: 'Crea un proyecto NUEVO en workspace/projects/<id>/.',
        parameters: {
            type: 'object',
            properties: {
                name:        { type: 'string' },
                description: { type: 'string', default: '' },
                activate:    { type: 'boolean', default: false },
            },
            required: ['name'],
        },
        handler: async ({ name, description = '', activate = false }) => {
            if (projectManager.getMode() === 'single') {
                return { ok: false, error: 'multi-project deshabilitado (modo single)' };
            }
            const project = await projectManager.create({
                name, description, activate,
            });
            if (activate) {
                await invalidateProjectCaches('create_project');
            }
            return {
                ok: true,
                data: {
                    project,
                    activePath: projectManager.getActiveRoot(),
                },
            };
        },
    });
}

export function regSwitchProject(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'switch_project',
        category: 'project',
        write: true,
        description: 'Cambia el proyecto activo. Requiere confirmación.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string', description: 'ID del proyecto a activar' },
            },
            required: ['id'],
        },
        handler: async ({ id }) => {
            if (projectManager.getMode() === 'single') {
                return { ok: false, error: 'multi-project deshabilitado (modo single)' };
            }
            const { codingLoop } = await import('../CodingLoop.js');
            if (codingLoop.isBusy()) {
                return { ok: false, error: 'hay un run activo; espera a que termine' };
            }
            const project = await projectManager.activate(id);
            await invalidateProjectCaches('switch_project');
            return {
                ok: true,
                data: {
                    project,
                    activePath: projectManager.getActiveRoot(),
                },
            };
        },
    });
}

export function regSearchProjectKnowledge(deps) {
    const { registerTool } = deps;

    registerTool({
        name: 'search_project_knowledge',
        category: 'read',
        write: false,
        description:
            'Busca decisiones y conclusiones históricas del agente en todos los proyectos. ' +
            'Devuelve contexto; no modifica archivos.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Términos a buscar (ej. "auth", "carrito")' },
                projectId: { type: 'string', description: 'Opcional: limitar a un proyecto' },
                limit: { type: 'number', default: 10 },
            },
            required: ['query'],
        },
        handler: async ({ query, projectId = null, limit = 10 }) => {
            const { systemCore } = await import('../../core/AgentCore.js');
            const rows = await systemCore.database.searchDecisions(
                query,
                Math.min(50, Math.max(1, Number(limit) || 10)),
                projectId
            );
            return {
                ok: true,
                data: rows.map(row => ({
                    projectId: row.project_id,
                    kind: row.decision_type,
                    task: row.task,
                    description: row.description,
                    at: row.timestamp,
                })),
            };
        },
    });
}

export function regBrowseWorkspace(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'browse_workspace',
        category: 'read',
        write: false,
        description:
            'Navega por el workspace raíz. Devuelve directorios y archivos de una ruta relativa al workspace.',
        parameters: {
            type: 'object',
            properties: {
                path: { type: 'string', default: '', description: 'Ruta relativa al workspace (vacío = raíz)' },
            },
            required: [],
        },
        handler: async ({ path: relPath = '' }) => {
            try {
                const { resolveWorkspacePath } = await import('../sandbox.js');
                const { abs, rel } = resolveWorkspacePath(relPath || '.');
                const info = fs.statSync(abs);
                if (!info.isDirectory()) {
                    return { ok: false, error: 'workspace_browse_error: no es directorio' };
                }
                const entries = fs.readdirSync(abs, { withFileTypes: true })
                    .filter(entry => !entry.name.startsWith('.'))
                    .sort((a, b) => a.name.localeCompare(b.name));
                const visible = entries.slice(0, 200);
                return {
                    ok: true,
                    data: {
                        path: rel.replace(/\\/g, '/'),
                        dirs: visible.filter(entry => entry.isDirectory()).map(entry => ({
                            name: entry.name,
                            rel: [rel, entry.name].filter(Boolean).join('/').replace(/\\/g, '/'),
                            isProject: [...projectManager.projects.values()].some(
                                project => path.resolve(project.path)
                                    === path.resolve(abs, entry.name)
                            ),
                        })),
                        files: visible.filter(entry => entry.isFile()).map(entry => entry.name),
                        truncated: entries.length > 200,
                        total: entries.length,
                    },
                };
            } catch (error) {
                return { ok: false, error: `workspace_browse_error: ${error.message}` };
            }
        },
    });
}

export function regAdoptProject(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'adopt_project',
        category: 'write',
        write: true,
        description:
            'Registra una carpeta existente del workspace como proyecto de trabajo sin moverla.',
        parameters: {
            type: 'object',
            properties: {
                folderPath: { type: 'string', description: 'Ruta relativa al workspace (ej. MiApp)' },
                name: { type: 'string', description: 'Nombre visible (opcional)' },
                description: { type: 'string', description: 'Descripción (opcional)' },
                activate: { type: 'boolean', default: false },
            },
            required: ['folderPath'],
        },
        handler: async ({ folderPath, name = null, description = '', activate = false }) => {
            try {
                if (activate) {
                    const { codingLoop } = await import('../CodingLoop.js');
                    if (codingLoop.isBusy()) {
                        return { ok: false, error: 'hay un run activo; espera antes de cambiar de proyecto' };
                    }
                }
                const project = await projectManager.adoptFolder({
                    folderPath, name, description, activate: !!activate,
                });
                if (activate) await invalidateProjectCaches('adopt_project');
                return { ok: true, data: project };
            } catch (error) {
                return { ok: false, error: `adopt_project_error: ${error.message}` };
            }
        },
    });
}

export function regDetectWorkingFolders(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'detect_working_folders',
        category: 'read',
        write: false,
        description:
            'Analiza el proyecto activo y sugiere subcarpetas de trabajo con su razón. No modifica nada.',
        parameters: { type: 'object', properties: {}, required: [] },
        handler: async () => {
            try {
                const root = projectManager.getActiveRoot();
                const { detectWorkingFolders } = await import('../WorkingFolders.js');
                return { ok: true, data: { folders: detectWorkingFolders(root) } };
            } catch (error) {
                return { ok: false, error: `detect_working_folders_error: ${error.message}` };
            }
        },
    });
}

export function regSetWorkingPaths(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'set_working_paths',
        category: 'write',
        write: true,
        description:
            'Define las subcarpetas de trabajo del proyecto activo. Pasa [] para limpiar el alcance.',
        parameters: {
            type: 'object',
            properties: {
                paths: { type: 'array', items: { type: 'string' } },
            },
            required: ['paths'],
        },
        handler: async ({ paths: workingPaths = [] }) => {
            try {
                const id = projectManager.getActiveId();
                const normalized = await projectManager.setWorkingPaths(id, workingPaths);
                await invalidateProjectCaches('set_working_paths');
                return { ok: true, data: { workingPaths: normalized } };
            } catch (error) {
                return { ok: false, error: `set_working_paths_error: ${error.message}` };
            }
        },
    });
}
