import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.AGENT_INCREMENTAL_TSC_TIMEOUT_MS = '50';
const { codingLoop } = await import('../src/coding/CodingLoop.js');

test('el timeout de tsc incremental devuelve ok false y TSC_TIMEOUT', async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-tsc-timeout-'));
    try {
        const tscPath = path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
        await fs.mkdir(path.dirname(tscPath), { recursive: true });
        await fs.writeFile(tscPath, 'setInterval(() => {}, 1000);\n');

        const result = await codingLoop._incrementalTscCheck({ id: 'test-tsc-timeout' }, projectRoot);
        assert.equal(result.ok, false);
        assert.equal(result.timedOut, true);
        assert.equal(result.errors[0]?.code, 'TSC_TIMEOUT');
    } finally {
        await fs.rm(projectRoot, { recursive: true, force: true });
    }
});
