import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runShellSafe } from '../src/coding/sandbox.js';

test('runShellSafe rechaza binarios fuera de la allowlist sin ejecutarlos', async () => {
    const result = await runShellSafe('aether-test-binary-not-allowed');
    assert.equal(result.ok, false);
    assert.equal(result.spawnError?.code, 'not_allowed');
    assert.match(result.stderr, /no está en la allowlist/);
});
