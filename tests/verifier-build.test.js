import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runtimeVerifier } from '../src/coding/RuntimeVerifier.js';

test('verify registra build_timeout como error de verificación', async () => {
    const projectRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aether-build-timeout-'));
    const originalVerifyImports = runtimeVerifier._verifyImports;
    const originalExec = runtimeVerifier._exec;

    try {
        await fs.mkdir(path.join(projectRoot, 'node_modules', 'typescript', 'bin'), { recursive: true });
        await fs.writeFile(path.join(projectRoot, 'package.json'), JSON.stringify({
            devDependencies: { typescript: '^5.0.0' },
        }));
        await fs.writeFile(path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '');

        runtimeVerifier._verifyImports = () => ({ ok: true, missing: [] });
        runtimeVerifier._exec = async () => ({
            ok: false,
            exitCode: null,
            timedOut: true,
            stdout: '',
            stderr: '',
        });

        const result = await runtimeVerifier.verify({
            projectRoot,
            projectType: 'web_app',
            runId: 'test-build-timeout',
            skipInstall: true,
            skipVisual: true,
        });

        assert.equal(result.errors[0]?.type, 'build_timeout');
        assert.equal(result.ok, false);
    } finally {
        runtimeVerifier._verifyImports = originalVerifyImports;
        runtimeVerifier._exec = originalExec;
        await fs.rm(projectRoot, { recursive: true, force: true });
    }
});
