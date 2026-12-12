import test from 'node:test';
import assert from 'node:assert/strict';

test('CodingLoop inicializa _pausedRuns y getState() no lanza', async () => {
    const { codingLoop } = await import('../../src/coding/CodingLoop.js');
    assert.equal(typeof codingLoop.getState, 'function');
    const state = codingLoop.getState();
    assert.ok(Array.isArray(state.pausedRuns));
    assert.equal(codingLoop.findPausedRunByActionId('no-existe'), null);
});
