import test from 'node:test';
import assert from 'node:assert/strict';
import { registerImageGeneratorRoute } from '../../src/server/routes/imageGenerator.js';

/** App Express mínima: registra handlers por método+path sin levantar servidor. */
function fakeApp() {
    const routes = [];
    return {
        routes,
        get(path, handler) { routes.push({ method: 'get', path, handler }); },
        delete(path, handler) { routes.push({ method: 'delete', path, handler }); },
    };
}

function fakeRes() {
    const res = {
        statusCode: 200,
        body: null,
        status(code) { res.statusCode = code; return res; },
        json(payload) { res.body = payload; return res; },
    };
    return res;
}

function deps(tuningOverrides = {}) {
    const cfg = {
        enabled: true,
        baseUrl: 'http://127.0.0.1:3001',
        ...tuningOverrides,
    };
    return { tuning: (path, fallback) => (path === 'imageGenerator' ? cfg : fallback) };
}

test('case 0 registra GET /api/image-generator/status', () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 0);
    assert.equal(app.routes.length, 1);
    assert.equal(app.routes[0].method, 'get');
    assert.equal(app.routes[0].path, '/api/image-generator/status');
});

test('case 1 registra GET /api/image-generator/jobs/:id', () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 1);
    assert.equal(app.routes[0].path, '/api/image-generator/jobs/:id');
});

test('case 2 registra DELETE /api/image-generator/jobs/:id', () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 2);
    assert.equal(app.routes[0].method, 'delete');
});

test('status devuelve enabled:false sin tocar la red si está deshabilitado', async () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps({ enabled: false }), 0);
    const res = fakeRes();
    await app.routes[0].handler({}, res);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.enabled, false);
    assert.equal(res.body.up, false);
});

test('jobs/:id devuelve 400 con id vacío', async () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 1);
    const res = fakeRes();
    await app.routes[0].handler({ params: { id: '  ' } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.ok, false);
});

test('jobs/:id devuelve 400 con id demasiado largo', async () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 1);
    const res = fakeRes();
    await app.routes[0].handler({ params: { id: 'x'.repeat(200) } }, res);
    assert.equal(res.statusCode, 400);
});

test('delete jobs/:id devuelve 400 con id vacío', async () => {
    const app = fakeApp();
    registerImageGeneratorRoute(app, deps(), 2);
    const res = fakeRes();
    await app.routes[0].handler({ params: { id: '' } }, res);
    assert.equal(res.statusCode, 400);
});
