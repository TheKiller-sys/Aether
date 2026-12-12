import { tuning } from '../../config/tuning.js';
import { runShellSafe, detectTestRunner, detectLinter, getProjectRoot } from '../sandbox.js';
import { projectManager } from '../../core/ProjectManager.js';
import { truncateTail } from './output.js';

function _formatShellError(result) {
    if (!result || result.ok) return null;
    if (result.spawnError) {
        const code = result.spawnError.code || 'UNKNOWN';
        const msg = result.spawnError.message || '';
        const category = _categorizeSpawnCode(code);
        return `spawn_${code}: ${category}: ${msg}`;
    }
    if (result.timedOut) {
        return `timeout: proceso superó el límite`;
    }
    return `exit_${result.exitCode}: proceso falló`;
}

function _categorizeSpawnCode(code) {
    switch (code) {
        case 'ENOENT':    return 'binario no encontrado';
        case 'EACCES':    return 'permiso denegado';
        case 'ENOMEM':    return 'memoria insuficiente';
        case 'ENOSPC':    return 'disco lleno';
        case 'EMFILE':    return 'demasiados archivos abiertos';
        case 'E2BIG':     return 'argumentos demasiado largos';
        case 'ENOEXEC':   return 'binario no ejecutable';
        case 'CWD_INVALID':return 'cwd inválido';
        default:          return 'error de spawn';
    }
}

export function regRunShell(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'run_shell',
        category: 'exec',
        write: true,
        description:
            'Ejecuta comando en el sandbox (cwd = proyecto activo). ' +
            'Solo binarios de la allowlist. Timeout configurable vía ' +
            'params.timeoutMs (default 120s, max 300s).',
        parameters: {
            type: 'object',
            properties: {
                command:   { type: 'string' },
                cwd:       { type: 'string', default: '.' },
                projectId: {
                    type: 'string',
                    description: 'Opcional: ejecuta en otro proyecto sin cambiar el activo. ' +
                                 'Usa el id de list_projects (ej: "nexus-315ca3").',
                },
                timeoutMs: {
                    type: 'number',
                    default: 120000,
                    description: 'Timeout del proceso (1000-300000ms). ' +
                                 'Para npm install / npx prisma / pip install ' +
                                 'usa 240000-300000 (120s NO alcanza).',
                },
            },
            required: ['command'],
        },
        handler: async ({ command, cwd = '.', projectId = null, timeoutMs = 120000 }) => {
            const result = await runShellSafe(command, { cwd, timeoutMs, projectId });

            if (result.spawnError) metrics.spawnErrors++;
            if (result.timedOut) metrics.timeoutErrors++;

            const executed = !result.spawnError && !result.timedOut && result.exitCode !== null;
            const hasIssues = executed && result.exitCode !== 0;

            return {
                ok: executed,
                data: {
                    exitCode: result.exitCode,
                    hasIssues,
                    stdout: truncateTail(result.stdout, 50000),
                    stderr: truncateTail(result.stderr, 20000),
                    timedOut: result.timedOut,
                    truncated: result.truncated,
                    stdoutTruncated: result.stdoutTruncated === true,
                    stderrTruncated: result.stderrTruncated === true,
                    durationMs: result.durationMs,
                    spawnError: result.spawnError || null,
                },
                error: executed ? null : _formatShellError(result),
            };
        },
    });
}

export function regRunTests(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'run_tests',
        category: 'exec',
        write: false,
        description:
            'Ejecuta la suite de tests. Detecta runner (vitest, jest, pytest, cargo, go, npm, bun, deno).',
        parameters: {
            type: 'object',
            properties: {
                filter: { type: 'string', default: null },
            },
            required: [],
        },
        handler: async ({ filter = null }) => {
            const runner = detectTestRunner();
            if (!runner) {
                return {
                    ok: true,
                    data: { skipped: true, reason: 'no_test_runner' },
                };
            }

            let cmd = runner.cmd;
            let filterApplied = false;
            const warnings = [];

            if (filter) {
                if (runner.kind === 'vitest') { cmd += ` ${filter}`; filterApplied = true; }
                else if (runner.kind === 'jest') { cmd += ` -t "${filter}"`; filterApplied = true; }
                else if (runner.kind === 'pytest') { cmd += ` -k "${filter}"`; filterApplied = true; }
                else if (runner.kind === 'cargo-test') { cmd += ` ${filter}`; filterApplied = true; }
                else if (runner.kind === 'go-test') { cmd += ` -run "${filter}"`; filterApplied = true; }
                else if (runner.kind === 'bun-test') { cmd += ` --filter "${filter}"`; filterApplied = true; }
                else if (runner.kind === 'deno-test') { cmd += ` --filter "${filter}"`; filterApplied = true; }
                else warnings.push(`Filtro ignorado: runner "${runner.kind}" no soporta filter por arg.`);
            }

            const timeout = tuning('verifier.testTimeoutMs', 300000);
            const result = await runShellSafe(cmd, { timeoutMs: timeout });

            if (result.spawnError) metrics.spawnErrors++;
            if (result.timedOut) metrics.timeoutErrors++;

            const error = _formatShellError(result);

            return {
                ok: result.ok,
                data: {
                    kind: runner.kind, cmd,
                    filterRequested: filter || null,
                    filterApplied,
                    filterIgnored: !!filter && !filterApplied,
                    warnings,
                    exitCode: result.exitCode,
                    timedOut: result.timedOut,
                    stdout: truncateTail(result.stdout, 40000),
                    stderr: truncateTail(result.stderr, 20000),
                    durationMs: result.durationMs,
                    passed: result.ok,
                    spawnError: result.spawnError || null,
                },
                error,
            };
        },
    });
}

export function regShellProbe(deps) {
    const { registerTool, metrics = {} } = deps;

    registerTool({
        name: 'shell_probe',
        category: 'read',
        write: false,
        description: 'Ejecuta un comando de SOLO LECTURA (node --version, npx tsc --version, ' +
            'git status, ls). No modifica archivos. No requiere confirmación.',
        parameters: {
            type: 'object', required: ['command'],
            properties: {
                command: { type: 'string', description: 'Comando de solo lectura' },
                cwd: { type: 'string' },
                timeoutMs: { type: 'number' },
            },
        },
        handler: async ({ command, cwd, timeoutMs }) => {
            const result = await runShellSafe(command, { cwd, timeoutMs: timeoutMs || 30000 });
            if (result.spawnError) metrics.spawnErrors = (metrics.spawnErrors || 0) + 1;
            return {
                ok: result.ok,
                data: {
                    exitCode: result.exitCode,
                    stdout: truncateTail(result.stdout, 30000),
                    stderr: truncateTail(result.stderr, 12000),
                    timedOut: result.timedOut,
                    spawnError: result.spawnError || null,
                },
            };
        },
    });
}

export function regRunLinter(deps) {
    const { registerTool, metrics = {}, invalidateProjectCaches } = deps;

    registerTool({
        name: 'run_linter',
        category: 'exec',
        write: false,
        description:
            'Ejecuta linter/typechecker. Detecta: tsc, eslint, biome, mypy, compileall, cargo check, go vet, deno lint.',
        parameters: { type: 'object', properties: {}, required: [] },
        handler: async () => {
            const linter = detectLinter();
            if (!linter) return { ok: true, data: { skipped: true, reason: 'no_linter_detected' } };
            const timeout = tuning('verifier.linterTimeoutMs', 120000);
            const result = await runShellSafe(linter.cmd, { timeoutMs: timeout });

            if (result.spawnError) metrics.spawnErrors++;

            return {
                ok: true,
                data: {
                    kind: linter.kind, cmd: linter.cmd,
                    exitCode: result.exitCode,
                    hasIssues: !result.ok,
                    stdout: truncateTail(result.stdout, 30000),
                    stderr: truncateTail(result.stderr, 10000),
                    durationMs: result.durationMs,
                    spawnError: result.spawnError || null,
                },
            };
        },
    });
}
