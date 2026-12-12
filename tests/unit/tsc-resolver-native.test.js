import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveTsc, tscCommand } from '../../src/coding/runtime/tscResolver.js';

const TRIPLE = `${process.platform}-${process.arch}`;

test('encuentra el entrypoint en @typescript/typescript-<triple> (layout TS 7)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tsc-native-'));
    const nativeDir = path.join(root, 'node_modules', '@typescript', `typescript-${TRIPLE}`, 'lib');
    fs.mkdirSync(nativeDir, { recursive: true });
    const bin = path.join(nativeDir, 'tsc.js');
    fs.writeFileSync(bin, '// stub\n');

    const r = resolveTsc(root);
    assert.equal(r.kind, 'local');
    assert.equal(path.basename(r.bin), 'tsc.js');

    const cmd = tscCommand(r, ['--noEmit']);
    assert.equal(cmd.cmd, process.execPath);
    assert.deepEqual(cmd.args, [r.bin, '--noEmit']);
    fs.rmSync(root, { recursive: true, force: true });
});
