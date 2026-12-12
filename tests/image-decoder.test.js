import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { __testing } from '../src/coding/ImageDecoder.js';

async function _fixture(format, rgb) {
    const buffer = await sharp({
        create: {
            width: 24,
            height: 24,
            channels: 3,
            background: { r: rgb[0], g: rgb[1], b: rgb[2] },
        },
    })[format]().toBuffer();
    return buffer;
}

test('decodifica PNG con color dominante conocido', async () => {
    const result = await __testing._decodeBuffer(await _fixture('png', [220, 40, 30]));
    assert.equal(result.technical.format, 'png');
    assert.equal(result.technical.mime, 'image/png');
    assert.deepEqual(result.colors.dominant[0].rgb, { r: 220, g: 40, b: 30 });
});

test('decodifica JPEG con color dominante conocido', async () => {
    const result = await __testing._decodeBuffer(await _fixture('jpeg', [30, 80, 210]));
    assert.equal(result.technical.format, 'jpeg');
    assert.equal(result.technical.mime, 'image/jpeg');
    assert.ok(Math.abs(result.colors.dominant[0].rgb.b - 210) <= 8);
});

test('rechaza extensión de formato discrepante con magic bytes', async () => {
    const png = await _fixture('png', [10, 20, 30]);
    const jpegHeader = Buffer.from([0xff, 0xd8, 0xff]);
    await assert.rejects(
        __testing._decodeBuffer(Buffer.concat([jpegHeader, png])),
        /Formato de imagen inválido/
    );
});
