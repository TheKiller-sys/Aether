import test from 'node:test';
import assert from 'node:assert/strict';

process.env.AGENT_IMAGE_DECODE_SEMANTIC = 'true';
process.env.AGENT_IMAGE_MIN_CONFIDENCE = '0.5';

const { normalizeMediaRequirement } = await import('../../src/coding/MediaRequirement.js');
const { mediaEvaluator, evaluateSemantic, evaluateVisual } = await import('../../src/coding/MediaEvaluator.js');
const { semanticImageAnalyzer } = await import('../../src/coding/SemanticImageAnalyzer.js');
const { mediaAgent } = await import('../../src/coding/MediaAgent.js');

test('rechaza sujeto incorrecto', async () => {
    const original = semanticImageAnalyzer.analyzeImageSemantics;
    semanticImageAnalyzer.analyzeImageSemantics = async () => ({
        ok: true,
        data: { mainSubject: 'lemur', objects: ['lemur'], forbiddenPresent: [], confidence: 0.9 },
    });
    try {
        const result = await mediaEvaluator.evaluateCandidates({
            requirement: normalizeMediaRequirement({ subject: 'pizzeria pizza', minWidth: 800 }),
            candidates: [{ id: 'lemur', downloadUrl: 'https://example.com/lemur.jpg', width: 1200, height: 800 }],
        });
        assert.equal(result.approved, null);
        assert.match(result.rejections[0].reason, /sujeto_incorrecto/);
    } finally {
        semanticImageAnalyzer.analyzeImageSemantics = original;
    }
});

test('rechaza elemento prohibido', async () => {
    const original = semanticImageAnalyzer.analyzeImageSemantics;
    semanticImageAnalyzer.analyzeImageSemantics = async () => ({
        ok: true,
        data: { mainSubject: 'pizza', objects: ['pizza'], forbiddenPresent: ['logo'], logoOrText: true, confidence: 0.9 },
    });
    try {
        const result = await mediaEvaluator.evaluateCandidates({
            requirement: normalizeMediaRequirement({
                subject: 'pizza',
                forbiddenElements: ['logo'],
                minWidth: 800,
            }),
            candidates: [{ id: 'logo-pizza', downloadUrl: 'https://example.com/pizza.jpg', width: 1200, height: 800 }],
        });
        assert.equal(result.approved, null);
        assert.match(result.rejections[0].reason, /elementos_prohibidos|logo_or_text/);
    } finally {
        semanticImageAnalyzer.analyzeImageSemantics = original;
    }
});

test('no descarga candidato rechazado y acepta candidato correcto una vez', async () => {
    const originalAnalyze = semanticImageAnalyzer.analyzeImageSemantics;
    const originalSearch = mediaAgent.search;
    const originalDownload = mediaAgent.download;
    let downloadCalls = 0;

    mediaAgent.download = async candidate => {
        downloadCalls++;
        return { ok: true, path: candidate.id + '.jpg', bytes: 1, reused: false, source: 'test' };
    };

    try {
        mediaAgent.search = async () => ({
            items: [{ id: 'lemur', downloadUrl: 'https://example.com/lemur.jpg', width: 1200, height: 800 }],
        });
        semanticImageAnalyzer.analyzeImageSemantics = async () => ({
            ok: true,
            data: { mainSubject: 'lemur', objects: ['lemur'], forbiddenPresent: [], confidence: 0.9 },
        });
        await mediaAgent.runPlan({
            queries: ['pizzeria pizza'],
            requirements: [normalizeMediaRequirement({ subject: 'pizzeria pizza', minWidth: 800 })],
            destDir: '.',
            limit: 1,
        });
        assert.equal(downloadCalls, 0);

        mediaAgent.search = async () => ({
            items: [{ id: 'pizza', downloadUrl: 'https://example.com/pizza.jpg', width: 1200, height: 800 }],
        });
        semanticImageAnalyzer.analyzeImageSemantics = async () => ({
            ok: true,
            data: { mainSubject: 'pizza', objects: ['pizza', 'tomato'], forbiddenPresent: [], confidence: 0.95 },
        });
        await mediaAgent.runPlan({
            queries: ['pizzeria pizza'],
            requirements: [normalizeMediaRequirement({ subject: 'pizza', minWidth: 800 })],
            destDir: '.',
            limit: 1,
        });
        assert.equal(downloadCalls, 1);
    } finally {
        semanticImageAnalyzer.analyzeImageSemantics = originalAnalyze;
        mediaAgent.search = originalSearch;
        mediaAgent.download = originalDownload;
    }
});

test('gate semantico no compensable por estetica', () => {
    const requirement = normalizeMediaRequirement({ subject: 'pizza', minWidth: 800 });
    const visual = evaluateVisual({ width: 1200, height: 800 }, requirement);
    const semantic = evaluateSemantic({
        mainSubject: 'lemur',
        objects: ['lemur'],
        forbiddenPresent: [],
        confidence: 0.99,
    }, requirement);
    assert.equal(visual.ok, true);
    assert.equal(semantic.ok && visual.ok, false);
});

test('reintenta paginas y registra rechazos o no_suitable_candidates', async () => {
    const originalAnalyze = semanticImageAnalyzer.analyzeImageSemantics;
    const originalSearch = mediaAgent.search;
    const originalDownload = mediaAgent.download;
    let pages = [];

    mediaAgent.search = async ({ page }) => {
        pages.push(page);
        return {
            items: [{ id: `lemur-${page}`, downloadUrl: `https://example.com/${page}.jpg`, width: 1200, height: 800 }],
        };
    };
    mediaAgent.download = async () => ({ ok: true, path: 'unused.jpg', bytes: 1 });
    semanticImageAnalyzer.analyzeImageSemantics = async () => ({
        ok: true,
        data: { mainSubject: 'lemur', objects: ['lemur'], forbiddenPresent: [], confidence: 0.9 },
    });
    try {
        const result = await mediaAgent.runPlan({
            queries: ['pizzeria pizza'],
            requirements: [normalizeMediaRequirement({ subject: 'pizza', minWidth: 800 })],
            destDir: '.',
            limit: 1,
        });
        assert.ok(pages.length > 1);
        assert.ok(result.failed.some(item => item.code === 'no_suitable_candidates'));
        assert.ok(result.stats.rejections.length > 0);
        assert.ok(result.stats.rejections.every(item => item.candidateId && item.reason));
    } finally {
        semanticImageAnalyzer.analyzeImageSemantics = originalAnalyze;
        mediaAgent.search = originalSearch;
        mediaAgent.download = originalDownload;
    }
});

test('semantic disabled no lanza', async () => {
    process.env.AGENT_IMAGE_DECODE_SEMANTIC = 'false';
    const originalAnalyze = semanticImageAnalyzer.analyzeImageSemantics;
    const result = await originalAnalyze({ imageUrl: 'https://example.com/pizza.jpg' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'semantic_disabled');
});

test('LLMBridge vision filtra endpoints sin vision', async () => {
    const originalProviders = process.env.LLM_PROVIDERS;
    process.env.LLM_PROVIDERS = JSON.stringify([
        { name: 'text', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'test', roles: ['*'] },
        { name: 'vision', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'test', vision: true, roles: ['vision'] },
    ]);
    try {
        const { LLMBridge } = await import('../../src/conversation/LLMBridge.js');
        const bridge = new LLMBridge();
        const visionEndpoints = bridge.endpoints.filter(endpoint => endpoint.vision);
        assert.equal(visionEndpoints.length, 1);
        assert.equal(visionEndpoints[0].name, 'vision');
    } finally {
        if (originalProviders === undefined) delete process.env.LLM_PROVIDERS;
        else process.env.LLM_PROVIDERS = originalProviders;
    }
});
