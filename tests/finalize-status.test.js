import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codingLoop } from '../src/coding/CodingLoop.js';

function makeRun() {
    const filePath = 'src/repeated-edit.js';
    return {
        id: `test-${Date.now()}-${Math.random()}`,
        projectId: codingLoop._currentProjectId(),
        mode: 'create',
        phase: 'executing',
        startedAt: Date.now(),
        editsApplied: [{ path: filePath }, { path: filePath }],
        diagnosis: [],
        autoFixResult: { ok: true },
        errors: [],
        partsCompleted: 1,
        partsFailed: [],
        truncatedParts: [],
        partsAutoCompleted: [],
        rescuedSteps: [],
        prerequisitesCreated: [],
        timings: {},
    };
}

test('flujos standard y architect alinean status partial y deduplican archivos', async () => {
    const originalRunVerification = codingLoop._runFinalVerification;
    const originalFinalize = codingLoop._finalize;
    const originalCurrentProjectId = codingLoop._currentProjectId;
    const verification = {
        finalVerif: {
            ok: false,
            summary: 'falló la verificación',
            errors: [{ message: 'error de prueba' }],
            tests: null,
        },
        runtimeVerif: { skipped: true, ok: false, errors: [] },
    };
    codingLoop._runFinalVerification = async () => verification;
    codingLoop._finalize = run => run;
    codingLoop._currentProjectId = () => 'test-project';

    try {
        const standardRun = makeRun();
        standardRun.projectId = 'test-project';
        await codingLoop._finalizeStandardRun(standardRun);

        const architectRun = makeRun();
        architectRun.projectId = 'test-project';
        architectRun.blueprint = { parts: [{ id: 'part-1', name: 'Test' }] };
        architectRun.partsTotal = 1;
        await codingLoop._finalizeArchitectRun(architectRun, architectRun.blueprint);

        for (const run of [standardRun, architectRun]) {
            assert.equal(run.resolution.status, 'partial');
            assert.deepEqual(run.resolution.filesChanged, ['src/repeated-edit.js']);
        }
    } finally {
        codingLoop._runFinalVerification = originalRunVerification;
        codingLoop._finalize = originalFinalize;
        codingLoop._currentProjectId = originalCurrentProjectId;
    }
});
