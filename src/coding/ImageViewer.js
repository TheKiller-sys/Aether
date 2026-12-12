import { tuning } from '../config/tuning.js';
import { resolvePath } from './sandbox.js';
import * as cv from './OpenCvClient.js';

function _sharpnessVerdict(info, orb) {
    const keypoints = Number(orb?.data?.results?.keypoints || 0);
    const megapixels = Math.max(1, (info.width * info.height) / 1_000_000);
    const density = keypoints / megapixels;
    if (density < 8) return { level: 'borrosa_o_plana', density };
    if (density < 25) return { level: 'nitidez_media', density };
    return { level: 'nitida', density };
}

function _geometryVerdict(contours, lines, circles) {
    return {
        shapes: Number(contours?.data?.results?.contours?.length || contours?.data?.results?.length || 0),
        lines: Number(lines?.data?.results?.lines?.length || 0),
        circles: Number(circles?.data?.results?.circles?.length || 0),
    };
}

export async function describeImage({ path: inputPath, question = '' }) {
    if (tuning('imageApi.enabled', false) !== true) {
        return { ok: false, code: 'image_api_disabled', error: 'visor local deshabilitado (AGENT_IMAGE_API_ENABLED=false)' };
    }
    const resolved = resolvePath(inputPath);
    const opened = await cv.open(resolved.abs);
    if (!opened.ok) return opened;
    const info = opened.data.info;
    const [orb, contours, lines, circles, ocr, orientation] = await Promise.all([
        cv.analyze(resolved.abs, 'orb', { maxFeatures: 500 }),
        cv.analyze(resolved.abs, 'contours', { min_area: 120 }),
        cv.analyze(resolved.abs, 'hough_lines', {}),
        cv.analyze(resolved.abs, 'hough_circles', {}),
        cv.ocr(resolved.abs, { lang: 'eng', psm: 3 }),
        cv.orientation(resolved.abs),
    ]);
    const sharpness = _sharpnessVerdict(info, orb);
    const geometry = _geometryVerdict(contours, lines, circles);
    const text = ocr.ok ? String(ocr.data?.results?.text || '').trim().slice(0, 500) : '';
    const parts = [
        `Imagen ${info.width}x${info.height} ${info.format}${info.has_alpha ? ' con alfa' : ''}.`,
        `Nitidez: ${sharpness.level} (densidad de keypoints ${sharpness.density.toFixed(1)}/MP).`,
        `Figuras detectadas: ${geometry.shapes} contornos, ${geometry.lines} líneas, ${geometry.circles} círculos.`,
    ];
    if (text) parts.push(`Texto visible: "${text}".`);
    if (orientation.ok && Number(orientation.data?.rotate)) parts.push(`Rotación sugerida: ${orientation.data.rotate}°.`);
    if (question) parts.push(`Pregunta: ${String(question).slice(0, 300)}.`);
    return {
        ok: true,
        path: resolved.rel,
        info,
        metrics: { sharpness, geometry, text, orientation: orientation.ok ? orientation.data : null },
        description: parts.join(' '),
    };
}

export const imageViewer = { describeImage };
