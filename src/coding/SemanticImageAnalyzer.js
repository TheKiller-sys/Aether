import { tuning } from '../config/tuning.js';
import { envBool } from '../config/tuning/env.js';
import { isSafeUrlAsync } from './sandbox.js';
import sharp from 'sharp';

async function _geometricSignals(imageBytes) {
    const metadata = await sharp(imageBytes, { animated: false }).metadata();
    const stats = await sharp(imageBytes, { animated: false }).stats();
    const channels = stats.channels || [];
    const saturation = channels.length >= 3
        ? channels.slice(0, 3).reduce((sum, channel) => sum + (channel.stdev || 0), 0) / 3
        : 0;
    const entropy = channels.length
        ? channels.reduce((sum, channel) => sum + (channel.entropy || 0), 0) / channels.length
        : 0;
    const imageType = saturation < 8 && entropy < 2
        ? 'background'
        : entropy > 6
            ? 'illustration'
            : 'photo';
    const width = Number(metadata.width) || 0;
    const height = Number(metadata.height) || 0;
    const megapixels = Math.max(1, (width * height) / 1_000_000);
    const hasAlpha = metadata.hasAlpha === true;
    const flatness = entropy < 2 ? 'plana' : entropy > 6 ? 'detallada' : 'media';
    const colorfulness = saturation < 8 ? 'monocroma' : saturation > 45 ? 'muy_saturada' : 'natural';
    const confidence = Math.min(0.85, 0.45 + Math.min(0.25, entropy / 20) + Math.min(0.15, saturation / 200));
    return {
        ok: true,
        data: {
            mainSubject: '',
            scene: '',
            objects: [],
            forbiddenPresent: [],
            imageType,
            logoOrText: false,
            confidence: Number(confidence.toFixed(2)),
            signals: {
                width,
                height,
                megapixels: Number(megapixels.toFixed(2)),
                entropy: Number(entropy.toFixed(2)),
                saturation: Number(saturation.toFixed(2)),
                hasAlpha,
                flatness,
                colorfulness,
            },
        },
    };
}

export async function fetchImageBufferSafe(url) {
    if (!url) return { ok: false, error: 'no_url' };
    const safe = await isSafeUrlAsync(url);
    if (!safe.ok) return { ok: false, error: `ssrf_blocked: ${safe.reason}` };
    const controller = new AbortController();
    const timer = setTimeout(
        () => controller.abort(),
        Number(tuning('imageDecode.semantic.fetchTimeoutMs', 15000))
    );
    try {
        const response = await fetch(url, { signal: controller.signal, redirect: 'error' });
        if (!response.ok) return { ok: false, error: `http_${response.status}` };
        const bytes = Buffer.from(await response.arrayBuffer());
        return { ok: true, bytes };
    } finally {
        clearTimeout(timer);
    }
}

export async function analyzeImageSemantics({ imageUrl, imageBytes = null, requirement } = {}) {
    const enabled = envBool(
        'AGENT_IMAGE_DECODE_SEMANTIC',
        tuning('imageDecode.semantic.enabled', false)
    );
    if (!enabled) {
        return { ok: false, code: 'semantic_disabled', error: 'semantic analysis disabled' };
    }
    let bytes = imageBytes;
    if (!bytes && imageUrl) {
        const fetched = await fetchImageBufferSafe(imageUrl);
        if (!fetched.ok) return { ok: false, code: 'no_image', error: fetched.error };
        bytes = fetched.bytes;
    }
    if (!bytes) return { ok: false, code: 'no_image', error: 'sin bytes de imagen' };

    const apiEnabled = tuning('imageApi.enabled', false) === true;
    const evaluateWithViewer = tuning('imageApi.evaluateWithViewer', true) === true;
    const wantsSemantic = Boolean(requirement?.subject) || Boolean(requirement?.requiredElements?.length);

    if (apiEnabled && evaluateWithViewer) {
        const geometric = await _geometricSignals(bytes).catch(error => ({
            ok: false,
            code: 'geometric_failed',
            error: String(error.message || error),
        }));
        if (geometric.ok) {
            geometric.data.source = 'viewer';
            geometric.data.semanticGap = wantsSemantic;
            return geometric;
        }
        if (!tuning('imageApi.fallbackToVision', true)) return geometric;
    }

    if (!tuning('imageApi.fallbackToVision', true)) {
        return {
            ok: false,
            code: 'semantic_unavailable',
            error: 'OpenCV no puede responder sujetos semánticos y el fallback a visión está desactivado',
        };
    }

    const { llmBridge } = await import('../conversation/LLMBridge.js');
    const mime = bytes[0] === 0xff ? 'image/jpeg' : 'image/png';
    const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    const prompt = [
        'Analiza esta imagen y devuelve SOLO JSON:',
        '{"mainSubject":"string","scene":"string","objects":["string"],',
        '"forbiddenPresent":["string"],"imageType":"photo|illustration|background|icon",',
        '"logoOrText":true|false,"confidence":0..1}',
        `Requisito esperado: ${JSON.stringify({
            subject: requirement?.subject,
            context: requirement?.context,
            requiredElements: requirement?.requiredElements,
            forbiddenElements: requirement?.forbiddenElements,
        })}`,
    ].join('\n');

    const response = await llmBridge.call({
        role: 'vision',
        vision: true,
        jsonMode: true,
        maxTokens: 600,
        messages: [{
            role: 'user',
            content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: dataUrl } },
            ],
        }],
    });
    if (!response?.ok || !response.text) {
        return { ok: false, code: 'vision_call_failed', error: response?.error || 'sin texto' };
    }
    try {
        const parsed = JSON.parse(response.text);
        parsed.source = 'vision';
        return { ok: true, data: parsed };
    } catch (_) {
        return { ok: false, code: 'vision_json', error: 'respuesta no JSON' };
    }
}

export const semanticImageAnalyzer = { analyzeImageSemantics, fetchImageBufferSafe };
