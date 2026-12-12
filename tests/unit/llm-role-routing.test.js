import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMBridge } from '../../src/conversation/LLMBridge.js';

function fakeEndpoint(name, roles, { ok = true, available = true } = {}) {
    return {
        name, provider: 'stub', model: name, baseUrl: 'http://stub', apiKey: 'k',
        isCloud: false, roles: new Set(roles), timeoutMs: null,
        servesRole(r) { return !r || this.roles.has('*') || this.roles.has(r); },
        get rolesList() { return [...this.roles].sort(); },
        hasCredentials: () => true,
        isAvailable: () => available,
        recordSuccess() {}, recordFailure() {},
        _ok: ok,
    };
}

function bridgeWith(endpoints, callImpl) {
    const b = new LLMBridge();
    b.endpoints = endpoints;
    b._currentIndex = 0;
    b._roleCurrent = new Map();
    b.isConfigured = () => true;
    b._callEndpoint = async (ep) => {
        if (callImpl) return callImpl(ep);
        if (ep._ok === false) throw Object.assign(new Error('boom'), { _transient: false });
        return { text: 'ok', toolCalls: null, finishReason: 'stop' };
    };
    return b;
}

test('_selectEndpointOrder filtra por rol', () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst', 'chat']),
        fakeEndpoint('luna', ['executor']),
    ]);
    assert.deepEqual(b._selectEndpointOrder('executor').map(e => e.name), ['luna']);
    assert.deepEqual(b._selectEndpointOrder('analyst').map(e => e.name), ['flash']);
    assert.deepEqual(b._selectEndpointOrder(null).map(e => e.name).sort(), ['flash', 'luna']);
});

test('call({role}) acierta el endpoint y lo reporta', async () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst', 'chat']),
        fakeEndpoint('luna', ['executor']),
    ]);
    const r = await b.call({ role: 'executor', messages: [{ role: 'user', content: 'x' }] });
    assert.equal(r.ok, true);
    assert.equal(r.endpointName, 'luna');
    assert.equal(r.role, 'executor');
    assert.equal(r.roleFallback, false);
});

test('el sticky es por rol: dos roles no se pisan', async () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst', 'chat']),
        fakeEndpoint('luna', ['executor']),
    ]);
    await b.call({ role: 'executor', messages: [] });
    await b.call({ role: 'analyst', messages: [] });
    assert.equal(b._roleCurrent.get('executor'), 'luna');
    assert.equal(b._roleCurrent.get('analyst'), 'flash');
});

test('failover cruzado se marca como roleFallback', async () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst', 'chat']),
        fakeEndpoint('luna', ['executor'], { ok: false }),
    ]);
    const r = await b.call({ role: 'executor', messages: [] });
    assert.equal(r.ok, true);
    assert.equal(r.endpointName, 'flash');
    assert.equal(r.roleFallback, true);
});

test('strict mode no permite fallback cruzado', async () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst']),
        fakeEndpoint('luna', ['executor'], { ok: false }),
    ]);
    const r = await b.call({ role: 'executor', strictRole: true, messages: [] });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'role_unavailable:executor');
});

test('endpoint sin roles sirve a todos (compatibilidad)', () => {
    const ep = fakeEndpoint('solo', ['*']);
    assert.equal(ep.servesRole('analyst'), true);
    assert.equal(ep.servesRole('executor'), true);
});

test('getRoleStatus reporta asignación y fallback', () => {
    const b = bridgeWith([
        fakeEndpoint('flash', ['analyst', 'chat']),
        fakeEndpoint('luna', ['executor']),
    ]);
    const st = b.getRoleStatus();
    assert.deepEqual(st.executor.assigned, ['luna']);
    assert.equal(st.executor.available, true);
    assert.equal(st.analyst.fallbackTo, null);
});
