import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../../src/core/EventBus.js';

test('onPrefix matchea por segmento, no por texto', () => {
    const bus = new EventBus();
    const got = [];
    bus.onPrefix('run', (e) => got.push(e.type));
    bus.emit('run_started', {});
    bus.emit('runtime_error', {});
    bus.emit('runaway_thing', {});
    bus.emit('run', {});
    assert.deepEqual(got, ['run_started', 'run']);
});

test('onPrefix tolera la forma "x.*" y rechaza prefijos con comodín', () => {
    const bus = new EventBus();
    const got = [];
    bus.onPrefix('coding.*', (e) => got.push(e.type));
    bus.emit('coding_phase', {});
    assert.deepEqual(got, ['coding_phase']);
    assert.equal(bus.onPrefix('a*b', () => {}), null);
});
