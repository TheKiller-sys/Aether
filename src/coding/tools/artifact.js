import fs from 'fs';
import { resolvePath, getProjectRoot } from '../sandbox.js';

// PPM binario → descriptor textual: dimensiones, canal, valores extremos,
// histograma básico y muestra. Permite "ver" un render sin visión.
export function analyzePpm(buffer) {
    const head = buffer.subarray(0, 64).toString('ascii');
    if (!head.startsWith('P6') && !head.startsWith('P5')) {
        return { ok: false, error: 'solo se admiten PPM P5/P6 binarios' };
    }
    // Saltar comentarios y leer w/h/maxval
    let pos = 2;
    const tokens = [];
    while (tokens.length < 3 && pos < buffer.length) {
        while (pos < buffer.length && /\s/.test(String.fromCharCode(buffer[pos]))) pos++;
        if (buffer[pos] === 0x23) { while (pos < buffer.length && buffer[pos] !== 0x0A) pos++; continue; }
        let tok = '';
        while (pos < buffer.length && !/\s/.test(String.fromCharCode(buffer[pos]))) tok += String.fromCharCode(buffer[pos++]);
        if (tok) tokens.push(tok);
    }
    const w = Number(tokens[0]), h = Number(tokens[1]), max = Number(tokens[2]);
    // Un único byte de espacio separa el maxval de los píxeles.
    const pixelData = buffer.subarray(pos + 1);
    const channels = head.startsWith('P6') ? 3 : 1;
    const sampleCount = Math.min(20000, Math.floor(pixelData.length / channels));
    if (sampleCount <= 0) return { ok: false, error: 'PPM sin datos de píxeles' };
    const samples = [];
    let min = Infinity, maxV = -Infinity, sum = 0, bright = 0;
    for (let i = 0; i < sampleCount; i++) {
        const idx = Math.floor((i / sampleCount) * (pixelData.length / channels)) * channels;
        let v = 0;
        for (let c = 0; c < channels; c++) v += pixelData[idx + c];
        v /= channels;
        if (i < 8) samples.push(v);
        if (v < min) min = v;
        if (v > maxV) maxV = v;
        sum += v;
        if (v > max * 0.85) bright++;
    }
    return {
        ok: true, format: head.startsWith('P6') ? 'P6' : 'P5',
        width: w, height: h, maxval: max, channels,
        samples, min, max: maxV,
        mean: Math.round(sum / sampleCount),
        brightRatio: Number((bright / sampleCount).toFixed(3)),
        note: 'Descriptor estadístico; NO es una inspección visual real.',
    };
}

export function regAnalyzeArtifact(deps) {
    const { registerTool } = deps;
    registerTool({
        name: 'analyze_artifact',
        category: 'read',
        write: false,
        description: 'Analiza un artefacto generado (PPM/P6) y devuelve dimensiones, ' +
            'histograma y luminancia. No sustituye la visión: es análisis de bytes.',
        parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
        handler: ({ path: p }) => {
            try {
                const { abs, rel } = resolvePath(p, { root: getProjectRoot() });
                const buf = fs.readFileSync(abs);
                const result = analyzePpm(buf);
                if (result.ok) result.path = rel;
                return result;
            } catch (error) {
                return { ok: false, error: `no se pudo analizar ${p}: ${error.message}` };
            }
        },
    });
}
