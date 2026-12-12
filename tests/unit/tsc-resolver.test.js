import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveTsc, tscCommand, isTscUnavailable } from '../../src/coding/runtime/tscResolver.js';

function tmpProject(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-tsc-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    return root;
}

test('encuentra tsc en node_modules del propio root', (t) => {
    const root = tmpProject(t);
    const bin = path.join(root, 'node_modules', 'typescript', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'tsc'), '// stub');
    const r = resolveTsc(root);
    assert.equal(r.kind, 'local');
    assert.equal(r.bin, path.join(bin, 'tsc'));
    assert.deepEqual(tscCommand(r).args, [r.bin, '--noEmit']);
});

test('sube a node_modules ancestro (monorepo/hoisting)', (t) => {
    const root = tmpProject(t);
    const bin = path.join(root, 'node_modules', 'typescript', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'tsc'), '// stub');
    const nested = path.join(root, 'apps', 'web');
    fs.mkdirSync(nested, { recursive: true });
    const r = resolveTsc(nested);
    assert.equal(r.kind, 'local');
});

test('sin binario cae a npx y reporta lo probado', (t) => {
    const root = tmpProject(t);
    const r = resolveTsc(root);
    assert.equal(r.kind, 'npx');
    assert.ok(r.probed.length >= 1);
});

test('distingue "no hay tsc" de "tsc encontró errores"', () => {
    assert.equal(isTscUnavailable({ exitCode: 127, stderr: 'sh: tsc: not found' }), true);
    assert.equal(isTscUnavailable({ exitCode: 2, stderr: 'a.ts(1,1): error TS2322: x' }), false);
});
