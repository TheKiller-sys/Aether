import test from 'node:test';
import assert from 'node:assert/strict';
import { createRepairContract, REPAIR_STATES } from '../../src/coding/RepairContract.js';

test('unavailable provider cannot imply a confirmed repair', () => {
    const contract = createRepairContract({ createdBy: 'provider-down' });
    assert.equal(contract.verification.finalState, REPAIR_STATES.OPEN);
    assert.equal(contract.reasoning.confirmations.length, 0);
});
