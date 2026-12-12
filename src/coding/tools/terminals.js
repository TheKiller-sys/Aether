import { tuning } from '../../config/tuning.js';
import { projectManager } from '../../core/ProjectManager.js';
import { truncateTail } from './output.js';

export function regTerminalSpawn(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_spawn',
        category: 'exec',
        write: true,
        description: 'Abre un shell persistente en un directorio del proyecto activo.',
        parameters: {
            type: 'object',
            properties: {
                projectId: { type: 'string' },
                cwd: { type: 'string', default: '.' },
                shell: { type: 'string', description: 'Comando de shell permitido; por defecto usa el shell del sistema.' },
            },
        },
        handler: async ({ projectId, cwd = '.', shell }) => {
            const { terminalManager } = await import('../../core/TerminalManager.js');
            return { ok: true, data: await terminalManager.spawn({ projectId, cwd, shell }) };
        },
    });
}

export function regTerminalWrite(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_write',
        category: 'exec',
        write: true,
        description: 'Escribe texto o comandos en un terminal persistente.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                data: { type: 'string', description: 'Texto que se enviará al proceso (incluye newline para ejecutar un comando).' },
            },
            required: ['id', 'data'],
        },
        handler: async ({ id, data }) => {
            const { terminalManager } = await import('../../core/TerminalManager.js');
            return { ok: true, data: await terminalManager.write(id, data) };
        },
    });
}

export function regTerminalRead(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_read',
        category: 'read',
        write: false,
        description: 'Lee solo la salida nueva del terminal desde el cursor indicado.',
        parameters: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                since: { type: 'integer', minimum: 0, default: 0 },
            },
            required: ['id'],
        },
        handler: async ({ id, since = 0 }) => {
            const { terminalManager } = await import('../../core/TerminalManager.js');
            return { ok: true, data: terminalManager.read(id, { since }) };
        },
    });
}

export function regTerminalKill(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_kill',
        category: 'exec',
        write: true,
        description: 'Cierra un terminal persistente y sus procesos hijos.',
        parameters: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
        },
        handler: async ({ id }) => {
            const { terminalManager } = await import('../../core/TerminalManager.js');
            return { ok: true, data: await terminalManager.kill(id) };
        },
    });
}

export function regTerminalList(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_list',
        category: 'read',
        write: false,
        description: 'Lista los terminales de un proyecto (por defecto, el activo).',
        parameters: {
            type: 'object',
            properties: { projectId: { type: 'string' } },
        },
        handler: async ({ projectId } = {}) => {
            const { terminalManager } = await import('../../core/TerminalManager.js');
            const activeProjectId = projectManager.isInitialized?.()
                ? projectManager.getActiveId()
                : null;
            if (projectId && !projectManager.get(projectId)) {
                return {
                    ok: false,
                    error: `proyecto no encontrado: ${projectId}`,
                    data: { activeProjectId, terminals: [] },
                };
            }
            const terminals = terminalManager.list(projectId || activeProjectId);
            return {
                ok: true,
                data: {
                    terminals,
                    count: terminals.length,
                    activeProjectId,
                    hint: terminals.length === 0
                        ? 'No hay sesiones abiertas. Usa terminal_spawn (o terminal_run) para abrir una.'
                        : null,
                },
            };
        },
    });
}

export function regTerminalRun(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'terminal_run',
        category: 'exec',
        write: true,
        description:
            'Ejecuta un comando en una terminal del proyecto y devuelve stdout y stderr separados, ' +
            'más exitCode. Cierra la sesión al terminar. Timeout por timeoutMs (default 15000, ' +
            'máximo sandbox.maxShellTimeoutMs).',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Comando a ejecutar.' },
                projectId: { type: 'string', description: 'Proyecto destino; por defecto el activo.' },
                cwd: { type: 'string', default: '.', description: 'Directorio dentro del proyecto.' },
                shell: { type: 'string', description: 'Shell permitido; por defecto el del sistema.' },
                timeoutMs: { type: 'number', default: 15000, description: 'Espera máxima en ms.' },
                pollMs: { type: 'number', default: 200, description: 'Intervalo de sondeo en ms.' },
            },
            required: ['command'],
        },
        handler: async ({
            command,
            projectId,
            cwd = '.',
            shell,
            timeoutMs = 15000,
            pollMs = 200,
        }) => {
            if (typeof command !== 'string' || !command.trim()) {
                return { ok: false, error: 'command requerido' };
            }
            const id = projectId || projectManager.getActiveId();
            if (!id) return { ok: false, error: 'projectId requerido: no hay proyecto activo' };
            if (!projectManager.get(id)) {
                return { ok: false, error: `proyecto no encontrado: ${id}` };
            }

            const maxTimeout = Math.min(
                Math.max(Number(tuning('sandbox.maxShellTimeoutMs', 300000)) || 300000, 1000),
                300000
            );
            const requestedTimeout = Number(timeoutMs);
            const budget = Math.min(
                Math.max(Number.isFinite(requestedTimeout) ? requestedTimeout : 15000, 1000),
                maxTimeout
            );
            const requestedPoll = Number(pollMs);
            const interval = Math.min(
                Math.max(Number.isFinite(requestedPoll) ? requestedPoll : 200, 50),
                1000
            );

            const { terminalManager } = await import('../../core/TerminalManager.js');
            const terminal = await terminalManager.spawn({ projectId: id, cwd, shell });
            let stdout = '';
            let stderr = '';
            let outSince = 0;
            let errSince = 0;
            let timedOut = false;
            let outputDropped = false;

            try {
                const exitCommand = process.platform === 'win32'
                    ? 'exit /b %errorlevel%'
                    : 'exit';
                await terminalManager.write(
                    terminal.id,
                    `${command}${command.endsWith('\n') ? '' : '\n'}${exitCommand}\n`
                );

                const deadline = Date.now() + budget;
                while (Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, interval));
                    const chunk = terminalManager.read(terminal.id, {
                        since: outSince,
                        stderrSince: errSince,
                    });
                    stdout += chunk.output;
                    stderr += chunk.stderr;
                    outputDropped = outputDropped || chunk.truncated === true || chunk.stderrTruncated === true;
                    outSince = chunk.next;
                    errSince = chunk.stderrNext;
                    if (chunk.status !== 'running') break;
                }

                timedOut = terminalManager.get(terminal.id)?.status === 'running';
            } finally {
                if (terminalManager.get(terminal.id)?.status === 'running') {
                    await terminalManager.kill(terminal.id);
                }
            }

            let snapshot = terminalManager.get(terminal.id);
            if (snapshot?.exitCode == null) {
                await new Promise(resolve => setTimeout(resolve, 50));
                snapshot = terminalManager.get(terminal.id);
            }
            const tail = terminalManager.read(terminal.id, {
                since: outSince,
                stderrSince: errSince,
            });
            stdout += tail.output;
            stderr += tail.stderr;
            outputDropped = outputDropped || tail.truncated === true || tail.stderrTruncated === true;
            const succeeded = !timedOut && snapshot?.exitCode === 0;
            return {
                ok: succeeded,
                ...(!succeeded
                    ? {
                        error: timedOut
                            ? `terminal_run_timeout: superó ${budget}ms`
                            : `terminal_run_failed: exitCode=${snapshot?.exitCode ?? 'unknown'}`,
                    }
                    : {}),
                data: {
                    command,
                    cwd: terminal.cwd,
                    projectId: id,
                    stdout: truncateTail(stdout, 50000),
                    stderr: truncateTail(stderr, 20000),
                    outputDropped,
                    hint: outputDropped
                        ? 'Salida parcial: el buffer del terminal (200 KiB) descartó bytes. Redirige a archivo y lee con read_file.'
                        : null,
                    exitCode: snapshot?.exitCode ?? null,
                    timedOut,
                    lastError: snapshot?.lastError ?? null,
                },
            };
        },
    });
}
