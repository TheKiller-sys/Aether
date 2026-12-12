import { normalizeMediaRequirement } from './MediaRequirement.js';
import { semanticImageAnalyzer } from './SemanticImageAnalyzer.js';
import { tuning } from '../config/tuning.js';

function _subjectMatch(semantic, requirement) {
    const expected = [requirement.subject, ...requirement.requiredElements]
        .filter(Boolean).map(s => s.toLowerCase());
    const found = [semantic.mainSubject, semantic.scene, ...(semantic.objects || [])]
        .filter(Boolean).map(s => s.toLowerCase()).join(' ');
    if (expected.length === 0) return { ok: true, score: 1 };
    const hits = expected.filter(term => found.includes(term));
    return { ok: hits.length > 0, score: hits.length / expected.length };
}

function _forbiddenMatch(semantic, requirement) {
    const found = new Set([
        ...(semantic.forbiddenPresent || []).map(s => s.toLowerCase()),
        ...(semantic.objects || []).map(s => s.toLowerCase()),
    ]);
    const hits = requirement.forbiddenElements.filter(term => found.has(term));
    return { hits, ok: hits.length === 0 };
}

function _typeMatch(semantic, requirement) {
    if (!requirement.imageType || requirement.imageType === 'photo') return { ok: true };
    return { ok: semantic.imageType === requirement.imageType };
}

function _geometricMatch(semanticData, requirement) {
    const minConfidence = Number(tuning('media.evaluator.minGeometricConfidence', 0.35));
    const confidence = Number(semanticData.confidence) || 0;
    const type = _typeMatch(semanticData, requirement);
    const forbidden = _forbiddenMatch(semanticData, requirement);
    const ok = confidence >= minConfidence && type.ok && forbidden.ok;
    return {
        ok,
        score: Number(confidence.toFixed(2)),
        subject: { ok: true, score: 1, mode: 'geometric' },
        forbidden,
        type,
        reason: ok ? null : [
            confidence < minConfidence && `confianza_geometrica_baja:${confidence}`,
            !type.ok && 'tipo_de_imagen_incorrecto',
            !forbidden.ok && `elementos_prohibidos:${forbidden.hits.join(',')}`,
        ].filter(Boolean).join('; '),
    };
}

export function evaluateSemantic(semanticData, requirement) {
    const req = normalizeMediaRequirement(requirement);
    const subject = _subjectMatch(semanticData, req);
    const forbidden = _forbiddenMatch(semanticData, req);
    const type = _typeMatch(semanticData, req);
    const logo = req.forbiddenElements.includes('logo') && semanticData.logoOrText === true
        ? { ok: false, reason: 'logo_or_text' }
        : { ok: true };
    const confidence = Number(semanticData.confidence) || 0;
    const minConfidence = Number(tuning('imageDecode.semantic.minConfidence', 0.5));
    const ok = subject.ok && forbidden.ok && type.ok && logo.ok && confidence >= minConfidence;
    return {
        ok,
        score: subject.score,
        subject,
        forbidden,
        type,
        reason: ok ? null : [
            !subject.ok && 'sujeto_incorrecto',
            !forbidden.ok && `elementos_prohibidos:${forbidden.hits.join(',')}`,
            !type.ok && 'tipo_de_imagen_incorrecto',
            !logo.ok && logo.reason,
            confidence < minConfidence && `confianza_baja:${confidence}`,
        ].filter(Boolean).join('; '),
    };
}

export function evaluateVisual(candidate, requirement) {
    const req = normalizeMediaRequirement(requirement);
    const fails = [];
    const width = Number(candidate?.width) || 0;
    const height = Number(candidate?.height) || 0;
    if (req.minWidth && width < req.minWidth) fails.push(`minWidth:${width}<${req.minWidth}`);
    if (req.minHeight && height < req.minHeight) fails.push(`minHeight:${height}<${req.minHeight}`);
    return { ok: fails.length === 0, fails };
}

export async function evaluateCandidates({ requirement, candidates = [], evaluateTop = null } = {}) {
    if (!tuning('imageDecode.semantic.enabled', false)) {
        return { approved: candidates[0] || null, evaluation: null, rejections: [] };
    }
    const req = normalizeMediaRequirement(requirement);
    const pool = candidates.slice(0, evaluateTop || candidates.length);
    const rejections = [];
    for (const candidate of pool) {
        const imageUrl = candidate?.variants?.preview
            || candidate?.variants?.webformat
            || candidate?.downloadUrl;
        const visual = evaluateVisual(candidate, req);
        if (!visual.ok) {
            rejections.push({ candidateId: candidate?.id, reason: visual.fails.join(', '), semanticVerdict: null, visualScore: visual });
            continue;
        }
        const semanticResult = await semanticImageAnalyzer.analyzeImageSemantics({ imageUrl, requirement: req });
        if (!semanticResult.ok) {
            rejections.push({ candidateId: candidate?.id, reason: semanticResult.error, semanticVerdict: null, visualScore: visual });
            continue;
        }
        const mode = String(tuning('media.evaluator.mode', 'geometric') || 'geometric').toLowerCase();
        if (mode === 'off') {
            return { approved: candidate, evaluation: { candidateId: candidate?.id, reason: null, mode: 'off', visualScore: visual }, rejections };
        }
        const useGeometric = mode === 'geometric' && semanticResult.data?.source === 'viewer';
        const semantic = useGeometric
            ? _geometricMatch(semanticResult.data, req)
            : evaluateSemantic(semanticResult.data, req);
        const entry = {
            candidateId: candidate?.id,
            reason: semantic.reason,
            mode: useGeometric ? 'geometric' : 'vision',
            semanticVerdict: semantic,
            visualScore: visual,
        };
        if (semantic.ok) return { approved: candidate, evaluation: entry, rejections };
        rejections.push(entry);
    }
    return { approved: null, evaluation: null, rejections };
}

export const mediaEvaluator = { evaluateCandidates, evaluateSemantic, evaluateVisual };
