import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVerification, parseTestOutput } from '../../src/coding/VerificationDiagnostics.js';

test('parseTestOutput extrae fallos de node:test y jest', () => {
    const out = 'not ok 3 - contracts › rejects invalid\nok 4 - other\n● Palette › renders';
    const fails = parseTestOutput(out, '');
    assert.equal(fails.length, 2);
    assert.match(fails[0].name, /contracts/);
});

test('normalizeVerification sintetiza errors cuando tests fallan sin parser', () => {
    const r = normalizeVerification({
        ok: false,
        linter: { ok: true, skipped: true, errors: [] },
        tests: { passed: false, skipped: false, exitCode: 1, stdout: '', stderr: 'boom' },
        summary: 'linter omitido · tests fallando',
    });
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].code, 'TEST_FAILURE');
    assert.deepEqual(r.errorCodes, ['TEST_FAILURE']);
    assert.equal(r.errorCount, 1);
    assert.match(r.rawExcerpt, /boom/);
});

test('normalizeVerification no duplica si ya viene normalizado', () => {
    const once = normalizeVerification({
        ok: false, linter: null,
        tests: { passed: false, exitCode: 2, stderr: 'x' },
    });
    const twice = normalizeVerification(once);
    assert.equal(twice.errors.length, once.errors.length);
});
