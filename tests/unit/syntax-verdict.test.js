import test from 'node:test';
import assert from 'node:assert/strict';
import { runSyntaxCheck } from '../../src/coding/runtime/syntax.js';
import fs from 'fs';
import os from 'os';
import path from 'path';

function deps(exec, tuningOverrides = {}) {
    return {
        fs, path,
        tuning: (key, def) => (key in tuningOverrides ? tuningOverrides[key] : def),
        exec,
    };
}

function tmpProject(t, prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('sin tsconfig y sin tsc: no inventa errores ni falla', async (t) => {
    const root = tmpProject(t, 'aether-syn-');
    fs.writeFileSync(path.join(root, 'a.ts'), 'const x: number = 1;\n');
    const calls = [];
    const r = await runSyntaxCheck(root, deps(async (...a) => { calls.push(a); return { exitCode: 1, stderr: 'sh: tsc: not found', stdout: '' }; }));
    assert.equal(r.errors.length, 0);
    assert.equal(r.verdict, 'unverifiable');
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true);
    assert.ok(r.checks.tsc.probed.length >= 1);
});

test('proyecto TS no ejecuta node --check sobre .js', async (t) => {
    const root = tmpProject(t, 'aether-syn2-');
    fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(root, 'app.js'), 'export default <div/>;\n');
    const bin = path.join(root, 'node_modules', 'typescript', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'tsc'), '// stub');
    const invoked = [];
    const r = await runSyntaxCheck(root, deps(async (cmd, args) => {
        invoked.push(args.join(' '));
        return { exitCode: 0, stdout: '', stderr: '' };
    }));
    assert.equal(r.checks.js, null);
    assert.ok(!invoked.some(a => a.includes('--check')));
});
