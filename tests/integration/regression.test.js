import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunFinalizer } from '../../src/coding/RunFinalizer.js';

test('unverified repair contract prevents successful run status', () => {
    const finalizer = createRunFinalizer({}, {});
    const status = finalizer._applyRepairContractGate({
        id: 'regression-run',
        repairContract: {
            verification: { finalState: 'in_progress', regressions: [] },
        },
    }, 'success', 2, () => {});
    assert.equal(status, 'partial');
});
