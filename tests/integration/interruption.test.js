import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepairContract, REPAIR_STATES } from '../../src/coding/RepairContract.js';

test('interrupted repair stays open until verification completes', () => {
    const contract = createRepairContract({ createdBy: 'interruption' });
    contract.solution.applied.push({ path: 'src/partial.js' });
    assert.equal(contract.verification.finalState, REPAIR_STATES.OPEN);
    assert.deepEqual(contract.solution.applied.map(edit => edit.path), ['src/partial.js']);
});
