import test from 'node:test';
import assert from 'node:assert/strict';
import { regRunShell } from '../../src/coding/tools/shell.js';
import { truncateOutput, truncateTail } from '../../src/coding/tools/output.js';
import * as customTools from '../../src/coding/tools/customTools.js';
import * as files from '../../src/coding/tools/files.js';
import * as media from '../../src/coding/tools/media.js';
import * as projects from '../../src/coding/tools/projects.js';
import * as secrets from '../../src/coding/tools/secrets.js';
import * as shell from '../../src/coding/tools/shell.js';
import * as terminals from '../../src/coding/tools/terminals.js';

test('truncateOutput respeta maxBytes y no parte multibyte', () => {
    assert.equal(truncateOutput('abc', 10), 'abc');
    assert.equal(truncateOutput(undefined, 10), '');
    const big = 'á'.repeat(100);
    const out = truncateOutput(big, 51);
    assert.ok(Buffer.byteLength(out, 'utf8') <= 51);
    assert.match(out, /truncado/);
});

test('truncateTail conserva el final (el error) y respeta maxBytes', () => {
    const value = 'inicio-' + 'x'.repeat(500) + '-ERROR_FINAL';
    const out = truncateTail(value, 120);
    assert.ok(Buffer.byteLength(out, 'utf8') <= 120);
    assert.match(out, /^inicio-/);
    assert.match(out, /ERROR_FINAL$/);
    assert.match(out, /omitidos/);
});

test('stderr sobrevive cuando stdout desborda el límite', async () => {
    const { runShellSafe } = await import('../../src/coding/sandbox.js');
    const r = await runShellSafe(
        `node -e "process.stdout.write('a'.repeat(300000)); process.stderr.write('ERR_VISIBLE')"`,
        { timeoutMs: 15000, maxOutputBytes: 4096 }
    );
    assert.equal(r.stdoutTruncated, true);
    assert.match(r.stderr, /ERR_VISIBLE/);
});

test('run_shell no lanza ReferenceError al construir la respuesta', async () => {
    const tools = {};
    regRunShell({ registerTool: (def) => { tools[def.name] = def; }, metrics: {} });
    assert.ok(tools.run_shell, 'run_shell debe registrarse');
    const r = await tools.run_shell.handler({ command: 'node --version', timeoutMs: 5000 });
    assert.ok(r && typeof r === 'object');
    assert.ok(!String(r.error || '').startsWith('exception:'),
        `el handler no debe lanzar: ${r.error}`);
    assert.equal(typeof (r.data?.stdout ?? ''), 'string');
});

test('list_secrets no lanza ReferenceError (tuning/fs/path importados)', async () => {
    const tools = {};
    secrets.regListSecrets({ registerTool: def => { tools[def.name] = def; }, metrics: {} });
    assert.ok(tools.list_secrets, 'list_secrets debe registrarse');
    const res = await tools.list_secrets.handler({ maxFiles: 5 });
    const dump = JSON.stringify(res ?? {});
    assert.ok(!/is not defined/.test(dump), `handler con identificador libre: ${dump.slice(0, 300)}`);
});

test('registradores y handlers seguros no usan identificadores inexistentes', async () => {
    const tools = {};
    const deps = { registerTool: def => { tools[def.name] = def; }, metrics: {} };
    for (const module of [customTools, files, media, projects, secrets, shell, terminals]) {
        for (const [name, register] of Object.entries(module)) {
            if (name.startsWith('reg') && typeof register === 'function') register(deps);
        }
    }
    const samples = [
        ['create_tool', {}],
        ['read_recent_files', {}],
        ['read_url', {}],
        ['ask_user', { question: 'test' }],
        ['terminal_run', {}],
    ];
    for (const [name, input] of samples) {
        assert.ok(tools[name], `${name} debe registrarse`);
        const result = await tools[name].handler(input);
        const dump = JSON.stringify(result ?? {});
        assert.doesNotMatch(dump, /is not defined/, name);
    }
});
