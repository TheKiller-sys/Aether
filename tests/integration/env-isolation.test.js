import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSandboxEnv } from '../../src/coding/sandbox.js';

test('sandbox environment excludes inherited credentials', t => {
    const previousKey = process.env.AETHER_TEST_API_KEY;
    process.env.AETHER_TEST_API_KEY = 'synthetic-test-secret';
    t.after(() => {
        if (previousKey === undefined) delete process.env.AETHER_TEST_API_KEY;
        else process.env.AETHER_TEST_API_KEY = previousKey;
    });

    const env = buildSandboxEnv();
    assert.equal(env.AETHER_TEST_API_KEY, undefined);
    assert.equal(env.CI, '1');
});
