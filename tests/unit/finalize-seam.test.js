import test from 'node:test';
import assert from 'node:assert/strict';
import { codingLoop } from '../../src/coding/CodingLoop.js';

test('_finalizeStandardRun usa el proveedor de verificación inyectado', async (t) => {
    t.mock.method(codingLoop._runFinalizer, 'runFinalVerification', async () => {
        throw new Error('no debe llamarse: el host inyecta la verificación');
    });
    t.mock.method(codingLoop._runFinalizer, 'finalize', run => run);
    t.mock.method(codingLoop._runFinalizer, 'prepareVerificationPhase', async () => {});
    t.mock.method(codingLoop._runFinalizer, 'maybeRunAutoFix', async () => {});

    let called = 0;
    const original = codingLoop._runFinalVerification;
    codingLoop._runFinalVerification = async () => {
        called++;
        return {
            finalVerif: { ok: false, summary: 'falló', errors: [{ message: 'x' }], tests: null },
            runtimeVerif: { skipped: true, ok: false, errors: [] },
        };
    };
    try {
        const run = {
            id: 'seam-1', projectId: codingLoop._currentProjectId(), mode: 'edit',
            phase: 'executing', startedAt: Date.now(),
            editsApplied: [{ path: 'src/a.js' }, { path: 'src/a.js' }],
            diagnosis: [], autoFixResult: { ok: true }, errors: [],
            partsCompleted: 0, partsFailed: [], truncatedParts: [],
            partsAutoCompleted: [], rescuedSteps: [], prerequisitesCreated: [],
            timings: {},
        };
        await codingLoop._finalizeStandardRun(run);
        assert.equal(called, 1, 'el host debe proveer la verificación exactamente una vez');
        assert.equal(run.resolution.status, 'partial');
        assert.deepEqual(run.resolution.filesChanged, ['src/a.js']);
    } finally {
        codingLoop._runFinalVerification = original;
    }
});

test('una verificación inyectada inválida usa el proveedor propio', async (t) => {
    const expected = { finalVerif: { ok: true }, runtimeVerif: { skipped: true } };
    const verify = t.mock.method(codingLoop._runFinalizer, 'runFinalVerification', async () => expected);
    const result = await codingLoop._runFinalizer._verificationPhase(
        { id: 'seam-invalid' }, { verification: async () => null }
    );
    assert.equal(result, expected);
    assert.equal(verify.mock.calls.length, 1);
});
