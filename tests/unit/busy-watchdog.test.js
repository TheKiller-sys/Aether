import test from 'node:test';
import assert from 'node:assert/strict';
import { codingLoop } from '../../src/coding/CodingLoop.js';

test('el watchdog libera un lock _busy retenido demasiado tiempo', () => {
    assert.equal(codingLoop._acquireBusy('r1'), true);
    codingLoop._busySince = Date.now() - 10 * 60 * 60 * 1000;
    assert.equal(codingLoop.isBusy(), false);
    assert.equal(codingLoop._acquireBusy('r2'), true);
    codingLoop._releaseBusy('r2');
});
