import test from 'node:test';
import assert from 'node:assert/strict';
import { detectImageExt, createImageGeneratorService } from '../../src/coding/ImageGeneratorService.js';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const JPEG_HEADER = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]);
const WEBP_HEADER = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00,
    0x57, 0x45, 0x42, 0x50,
]);

function fakePng(width = 512, height = 512) {
    const buf = Buffer.alloc(33);
    PNG_HEADER.copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write('IHDR', 12, 'ascii');
    buf.writeUInt32BE(width, 16);
    buf.writeUInt32BE(height, 20);
    return buf;
}

function stubClient(overrides = {}) {
    return {
        createGeneration: async () => ({ ok: true, json: { jobId: 'job-1' } }),
        waitForGeneration: async () => ({ ok: true, job: { status: 'done' }, elapsedMs: 1234 }),
        downloadGeneration: async () => ({ ok: true, buffer: fakePng(256, 256) }),
        ...overrides,
    };
}

const ENABLED = Object.freeze({
    enabled: true,
    baseUrl: 'http://127.0.0.1:3001',
    destDir: 'public/assets/media',
    size: '512x512',
});

test('detectImageExt reconoce PNG, JPEG y WebP', () => {
    assert.equal(detectImageExt(fakePng()), 'png');
    assert.equal(detectImageExt(JPEG_HEADER), 'jpg');
    assert.equal(detectImageExt(WEBP_HEADER), 'webp');
});

test('detectImageExt devuelve null con bytes desconocidos o vacíos', () => {
    assert.equal(detectImageExt(Buffer.from('GIF89a........')), null);
    assert.equal(detectImageExt(Buffer.alloc(0)), null);
    assert.equal(detectImageExt(null), null);
    assert.equal(detectImageExt(Buffer.from([0xFF, 0xD8])), null);
});

test('generate falla si el generador está deshabilitado', async () => {
    const svc = createImageGeneratorService({
        client: stubClient(),
        config: { ...ENABLED, enabled: false },
    });
    const res = await svc.generate({ prompt: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'image_generator_disabled');
});

test('generate rechaza destPath con ..', async () => {
    const svc = createImageGeneratorService({ client: stubClient(), config: ENABLED });
    const res = await svc.generate({ prompt: 'x', destPath: '../fuera' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'image_generator_dest_invalido');
});

test('generate rechaza prompt vacío', async () => {
    const svc = createImageGeneratorService({ client: stubClient(), config: ENABLED });
    const res = await svc.generate({ prompt: '   ' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'image_generator_prompt_requerido');
});

test('generate propaga offline del cliente con hint de arranque', async () => {
    const svc = createImageGeneratorService({
        config: ENABLED,
        client: stubClient({
            createGeneration: async () => ({ ok: false, kind: 'offline', error: 'ECONNREFUSED' }),
        }),
    });
    const res = await svc.generate({ prompt: 'un gato' });
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'offline');
    assert.match(res.hint, /generador-de-imagenes/);
});

test('generate propaga error del job', async () => {
    const svc = createImageGeneratorService({
        config: ENABLED,
        client: stubClient({
            waitForGeneration: async () => ({
                ok: false, kind: 'http', error: 'sd-server offline', job: { status: 'error' },
            }),
        }),
    });
    const res = await svc.generate({ prompt: 'un gato' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'sd-server offline');
    assert.equal(res.jobId, 'job-1');
});

test('generate detecta formato desconocido en los bytes descargados', async () => {
    const svc = createImageGeneratorService({
        config: ENABLED,
        client: stubClient({
            downloadGeneration: async () => ({ ok: true, buffer: Buffer.from('no soy imagen') }),
        }),
    });
    const res = await svc.generate({ prompt: 'un gato' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'image_generator_formato_desconocido');
});

test('generate propaga fallo de descarga', async () => {
    const svc = createImageGeneratorService({
        config: ENABLED,
        client: stubClient({
            downloadGeneration: async () => ({ ok: false, kind: 'http', error: 'HTTP 410' }),
        }),
    });
    const res = await svc.generate({ prompt: 'un gato' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'HTTP 410');
});
