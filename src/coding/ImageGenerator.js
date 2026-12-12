import zlib from 'zlib';
import crypto from 'crypto';
import path from 'path';
import { writeFileSafeBinary } from './sandbox.js';

function _crc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let k = 0; k < 8; k++) {
            crc = (crc & 1) ? 0xEDB88320 ^ (crc >>> 1) : crc >>> 1;
        }
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function _chunk(type, data) {
    const typeBuffer = Buffer.from(type, 'ascii');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(_crc32(Buffer.concat([typeBuffer, data])), 0);
    return Buffer.concat([length, typeBuffer, data, crc]);
}

function _encodePng(width, height, pixels) {
    const signature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 2;

    const stride = width * 3;
    const raw = Buffer.alloc(height * (stride + 1));
    for (let y = 0; y < height; y++) {
        pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    return Buffer.concat([
        signature,
        _chunk('IHDR', header),
        _chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
        _chunk('IEND', Buffer.alloc(0)),
    ]);
}

export function generateImage({ prompt = '', size = '512x512', destPath = 'public/assets/media' } = {}) {
    const [requestedWidth, requestedHeight] = String(size).split('x').map(Number);
    const width = Math.floor(Math.min(1024, Math.max(64, requestedWidth || 512)));
    const height = Math.floor(Math.min(1024, Math.max(64, requestedHeight || 512)));
    const seed = crypto.createHash('sha256').update(String(prompt)).digest();
    const pixels = Buffer.alloc(width * height * 3);
    const colors = [seed[0], seed[1], seed[2], seed[3], seed[4], seed[5]];
    const centerX = 0.35 + (seed[6] / 255) * 0.3;
    const centerY = 0.35 + (seed[7] / 255) * 0.3;
    const radius = 0.18 + (seed[8] / 255) * 0.2;
    let offset = 0;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const nx = x / Math.max(1, width - 1);
            const ny = y / Math.max(1, height - 1);
            const gradient = (nx * 0.55 + ny * 0.45);
            const distance = Math.hypot(nx - centerX, ny - centerY);
            const glow = Math.max(0, 1 - distance / radius);
            const noise = ((seed[(x * 7 + y * 13) % seed.length] + x * 17 + y * 29) & 31) - 15;
            for (let channel = 0; channel < 3; channel++) {
                const start = colors[channel];
                const end = colors[channel + 3];
                const value = start * (1 - gradient) + end * gradient;
                const accent = colors[(channel + 3) % 6] * glow * 0.55;
                pixels[offset++] = Math.max(0, Math.min(255, Math.round(value + accent + noise)));
            }
        }
    }

    const safePrompt = String(prompt || 'img')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .slice(0, 60) || 'img';
    const relativePath = path.join(
        String(destPath || 'public/assets/media'),
        `gen-${safePrompt}-${width}x${height}.png`
    );
    const written = writeFileSafeBinary(
        relativePath,
        _encodePng(width, height, pixels),
        { overwrite: true }
    );
    return {
        ok: true,
        data: {
            path: written.rel.replace(/\\/g, '/'),
            width,
            height,
            procedural: true,
        },
    };
}

export const imageGenerator = { generateImage };
export const __testing = { _crc32, _encodePng };
