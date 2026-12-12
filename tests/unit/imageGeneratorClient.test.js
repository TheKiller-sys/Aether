import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createImageGeneratorClient } from '../../src/coding/ImageGeneratorClient.js';

function startServer(handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            resolve({ server, port, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

function stopServer(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}

test('createGeneration rechaza prompt vacío sin tocar la red', async () => {
    const client = createImageGeneratorClient({ baseUrl: 'http://127.0.0.1:1' });
    const res = await client.createGeneration({ prompt: '   ' });
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'invalid');
});

test('generatorStatus parsea JSON del generador', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ up: true, busy: false, active: null, jobs: [] }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.generatorStatus();
    assert.equal(res.ok, true);
    assert.equal(res.json.up, true);
    assert.deepEqual(res.json.jobs, []);
});

test('createGeneration envía POST con body y devuelve jobId', async (t) => {
    let captured = null;
    const { server, baseUrl } = await startServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            captured = { method: req.method, url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
            res.writeHead(202, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jobId: 'job-42' }));
        });
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl, steps: 4, cfgScale: 7, size: '512x512' });
    const res = await client.createGeneration({ prompt: 'un gato' });
    assert.equal(res.ok, true);
    assert.equal(res.json.jobId, 'job-42');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.url, '/api/generate-image');
    assert.equal(captured.body.prompt, 'un gato');
    assert.equal(captured.body.steps, 4);
});

test('clasifica ECONNREFUSED como offline', async () => {
    const client = createImageGeneratorClient({ baseUrl: 'http://127.0.0.1:1', requestTimeoutMs: 2000 });
    const res = await client.generatorStatus();
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'offline');
});

test('clasifica ECONNRESET como busy', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        req.socket.destroy();
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.generatorStatus();
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'busy');
});

test('clasifica timeout de conexión', async () => {
    // IP no enrutable: el connect nunca completa dentro del timeout.
    const client = createImageGeneratorClient({ baseUrl: 'http://10.255.255.1:9', requestTimeoutMs: 150 });
    const res = await client.generatorStatus();
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'timeout');
});

test('respuesta no-JSON se clasifica como parse', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>no soy json</html>');
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.generatorStatus();
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'parse');
});

test('downloadGeneration resuelve publicPath y devuelve Buffer con PNG', async (t) => {
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]);
    const seen = [];
    const { server, baseUrl } = await startServer((req, res) => {
        seen.push(req.url);
        if (req.url.startsWith('/generated/')) {
            res.writeHead(200, { 'Content-Type': 'image/png' });
            return res.end(png);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'job-1', status: 'done', publicPath: '/generated/job-1.png' }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.downloadGeneration('job-1');
    assert.equal(res.ok, true);
    assert.ok(Buffer.isBuffer(res.buffer));
    assert.equal(res.buffer.length, png.length);
    assert.ok(seen.some((u) => u.startsWith('/generated/job-1.png')), 'debe pedir el publicPath');
});

test('downloadGeneration acepta publicPath explicito y evita la peticion de estado', async (t) => {
    const png = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]);
    const seen = [];
    const { server, baseUrl } = await startServer((req, res) => {
        seen.push(req.url);
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(png);
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.downloadGeneration('job-1', { publicPath: '/generated/job-1.png' });
    assert.equal(res.ok, true);
    assert.equal(res.buffer.length, png.length);
    assert.equal(seen.length, 1, 'solo debe hacer una peticion');
    assert.ok(seen[0].startsWith('/generated/job-1.png'));
});

test('downloadGeneration falla si el job no tiene publicPath', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'job-1', status: 'running', publicPath: null }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.downloadGeneration('job-1');
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'invalid');
});

test('waitForGeneration sondea y llama onProgress hasta done', async (t) => {
    let calls = 0;
    const { server, baseUrl } = await startServer((req, res) => {
        calls += 1;
        const status = calls < 3 ? 'running' : 'done';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status, steps: calls, publicPath: '/x.png' }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const seen = [];
    const res = await client.waitForGeneration('job-9', {
        intervalMs: 20,
        timeoutMs: 5000,
        onProgress: (job) => seen.push(job.status),
    });
    assert.equal(res.ok, true);
    assert.equal(res.job.status, 'done');
    assert.deepEqual(seen, ['running', 'running', 'done']);
});

test('waitForGeneration devuelve error si el job falla', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', error: 'sd-server offline' }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.waitForGeneration('job-err', { intervalMs: 10, timeoutMs: 2000 });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'sd-server offline');
});

test('waitForGeneration respeta el timeout', async (t) => {
    const { server, baseUrl } = await startServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'running' }));
    });
    t.after(() => stopServer(server));

    const client = createImageGeneratorClient({ baseUrl });
    const res = await client.waitForGeneration('job-slow', { intervalMs: 10, timeoutMs: 120 });
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'timeout');
});
