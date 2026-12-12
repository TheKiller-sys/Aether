import path from 'path';
import { tuning } from '../config/tuning.js';
import { systemCore } from '../core/AgentCore.js';
import { mediaAgent } from './MediaAgent.js';
import { toPublicUrl } from './MediaUrls.js';
import { deleteFileSafe } from './sandbox.js';
import { mediaEvaluator } from './MediaEvaluator.js';
import { normalizeMediaRequirement } from './MediaRequirement.js';

function _orientationFrom(group) {
    for (const need of group) {
        const match = String(need.item.size || '').match(/(\d+)\s*x\s*(\d+)/i);
        if (!match) continue;
        const width = Number(match[1]);
        const height = Number(match[2]);
        if (width > height) return 'landscape';
        if (height > width) return 'portrait';
        return 'square';
    }
    return 'any';
}

function _partKey(part) {
    return String(part.id || part.name || 'unknown');
}

function _normalizeTerms(value) {
    return String(value || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
}

const STOP_WORDS = new Set([
    'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in',
    'is', 'it', 'of', 'on', 'or', 'the', 'to', 'with',
    'al', 'como', 'con', 'de', 'del', 'el', 'en', 'es', 'la', 'las', 'los',
    'o', 'para', 'por', 'que', 'un', 'una', 'unos', 'unas', 'y',
]);

function _tokens(value) {
    return _normalizeTerms(value)
        .split(/[^a-z0-9]+/)
        .filter(token => token.length > 1 && !STOP_WORDS.has(token));
}

function _relevanceVerdict(blueprint, need, chosen, task) {
    const context = _normalizeTerms([
        task,
        blueprint?.task,
        blueprint?.thinking?.projectType,
        need.part?.name,
        need.part?.purpose,
        need.query,
    ].join(' '));
    const alt = _normalizeTerms(chosen?.alt || chosen?.description);
    if (!alt) return null;

    const forbidden = /\b(?:animal|animals|wildlife|lemur|monkey|primate|zoo|pet|pets)\b/i;
    const expectsFoodOrHospitality =
        /\b(?:pizzer|pizza|restaurant|restaurante|food|comida|dish|plato|cafe|coffee|cafeteria|bakery|panaderia)\w*\b/i
            .test(context);
    if (forbidden.test(alt) && expectsFoodOrHospitality) {
        return {
            probable: true,
            reason: 'El resultado contiene términos incompatibles con el tema alimentario/hospitalidad.',
            evidence: String(chosen.alt || chosen.description).slice(0, 120),
            semanticVerification: 'alt_hard_block',
        };
    }

    const terms = [...new Set(_tokens([
        need.query,
        need.part?.name,
        need.part?.purpose,
    ].join(' ')))];
    const altTokens = new Set(_tokens(alt));
    if (terms.length === 0) return null;
    const matches = terms.filter(term => altTokens.has(term));
    const score = matches.length / terms.length;
    const minRelevance = Math.max(0, Math.min(1, Number(
        tuning('media.resolver.minRelevance', 0.34)
    ) || 0.34));
    if (score >= minRelevance) return null;
    return {
        probable: true,
        reason: `Relevancia textual baja (${score.toFixed(2)} < ${minRelevance.toFixed(2)}).`,
        evidence: String(chosen.alt || chosen.description).slice(0, 120),
        score,
    };
}

function _deriveQuery(item, part) {
    const role = String(item.role || '').trim();
    const purpose = String(part?.purpose || '').trim();
    const synthetic = [...new Set(_tokens(`${role} ${purpose}`))].join(' ');
    return synthetic.slice(0, 100);
}

function _setPending(need, stats) {
    need.item.mediaPending = true;
    stats.failed++;
    const part = stats.byPart[_partKey(need.part)];
    part.failed++;
}

async function _mapLimit(items, limit, handler) {
    let cursor = 0;
    const workers = Array.from(
        { length: Math.min(items.length, limit) },
        async () => {
            while (cursor < items.length) {
                const index = cursor++;
                await handler(items[index], index);
            }
        }
    );
    await Promise.all(workers);
}

export async function resolveBlueprintMedia({ run, blueprint, destDir }) {
    const stats = {
        searched: 0,
        downloaded: 0,
        failed: 0,
        reused: 0,
        skipped: 0,
        byPart: {},
        errors: [],
    };
    const resolver = tuning('media.resolver', {});
    const maxAssets = Math.max(0, Number(resolver.maxAssetsPerRun) || 0);
    const maxQueries = Math.max(0, Number(resolver.maxQueriesPerRun) || 0);
    const configuredResults = Math.max(1, Number(resolver.perQueryResults) || 20);
    const concurrency = Math.max(1, Number(resolver.concurrency) || 1);
    const queryIndex = new Map();
    let assetCount = 0;

    const addNeed = (part, item, ref, index, kind) => {
        const source = String(item.source || '').toLowerCase();
        if (!['pixabay', 'pexels'].includes(source)) return;
        const rawQuery = String(item.searchQuery || '').trim();
        const querySynthetic = !rawQuery;
        const query = (rawQuery || _deriveQuery(item, part) || String(item.description || ''))
            .trim().slice(0, 100);
        if (!query) return;

        const key = _partKey(part);
        if (!stats.byPart[key]) {
            stats.byPart[key] = { searched: 0, downloaded: 0, failed: 0, reused: 0, skipped: 0 };
        }
        const need = {
            kind, query, querySynthetic,
            norm: query.toLowerCase().replace(/\s+/g, ' '),
            part, ref, index, item,
        };
        if (querySynthetic) {
            stats.errors.push({ code: 'query_synthetic', query, querySynthetic: true });
        }
        if (assetCount >= maxAssets) {
            item.mediaPending = true;
            stats.skipped++;
            stats.byPart[key].skipped++;
            return;
        }
        assetCount++;
        const queryKey = `${kind}|${need.norm}`;
        if (!queryIndex.has(queryKey)) queryIndex.set(queryKey, []);
        queryIndex.get(queryKey).push(need);
    };

    for (const part of blueprint.parts || []) {
        const aesthetics = part.aesthetics;
        if (!aesthetics) continue;
        for (const [index, item] of (aesthetics.images || []).entries()) {
            addNeed(part, item, 'images', index, 'image');
        }
        for (const [index, item] of (aesthetics.videos || []).entries()) {
            addNeed(part, item, 'videos', index, 'video');
        }
    }

    const groups = [...queryIndex.values()];
    const searchable = groups.slice(0, maxQueries);
    for (const group of groups.slice(maxQueries)) {
        for (const need of group) {
            need.item.mediaPending = true;
            stats.skipped++;
            stats.byPart[_partKey(need.part)].skipped++;
        }
    }

    await _mapLimit(searchable, concurrency, async (group) => {
        const { kind, query } = group[0];
        const orientation = _orientationFrom(group);
        stats.searched++;
        for (const need of group) stats.byPart[_partKey(need.part)].searched++;
        try {
            const result = await mediaAgent.search({
                query,
                kind,
                perPage: configuredResults,
                page: 1,
                orientation,
                minWidth: Math.max(0, Number(resolver.minWidth) || 0),
            });
            const used = new Set();
            const usable = result.items.filter(item =>
                item?.downloadUrl && !item.hlsOnly
            );
            const assignedIds = new Set();
            for (const [index, need] of group.entries()) {
                const usablePool = usable.filter(item => !used.has(String(item.id)));
                const fallbackPool = result.items.filter(item => !used.has(String(item.id)));
                const pool = usablePool.length > 0 ? usablePool : fallbackPool;
                need.candidates = pool.length > 0
                    ? pool.slice()
                    : result.items.filter(item => item?.downloadUrl && !item.hlsOnly);
                need.chosen = need.candidates[0] || result.items[index] || result.items[0] || null;
                if (need.chosen?.id != null) {
                    used.add(String(need.chosen.id));
                    assignedIds.add(String(need.chosen.id));
                }
                need.provider = result.provider || need.chosen?.source;
            }
            for (const need of group) {
                const first = need.chosen;
                need.candidates = [
                    ...(first ? [first] : []),
                    ...(need.candidates || []).filter(item =>
                        !first || String(item.id) !== String(first.id)
                    ).filter(item => !assignedIds.has(String(item.id))),
                ];
            }
        } catch (error) {
            stats.errors.push({ query, message: String(error.message || error).slice(0, 300) });
            for (const need of group) _setPending(need, stats);
        }
    });

    const downloads = searchable.flatMap(group => group);
    await _mapLimit(downloads, concurrency, async (need) => {
        if (need.item.mediaPending) return;
        let lastError = null;
        for (const candidate of need.candidates || []) {
            if (!candidate?.downloadUrl || candidate.hlsOnly) continue;
            const requirement = normalizeMediaRequirement({
                query: need.query,
                subject: need.item.description || need.query,
                context: need.part?.purpose || '',
                orientation: need.item.size ? 'any' : 'landscape',
                minWidth: Math.max(0, Number(resolver.minWidth) || 0),
            });
            const evaluated = await mediaEvaluator.evaluateCandidates({
                requirement,
                candidates: [candidate],
                evaluateTop: 1,
            });
            if (!evaluated.approved) {
                const verdict = evaluated.evaluation;
                stats.rejections ||= [];
                stats.rejections.push({
                    query: need.query,
                    candidateId: candidate.id,
                    ...(verdict || { reason: 'sin veredicto' }),
                });
                lastError = new Error(`media_semantic_reject: ${verdict?.reason || 'no apta'}`);
                continue;
            }
            let saved = null;
            try {
                const provider = candidate.source || need.provider;
                saved = await mediaAgent.download({ ...candidate, source: provider }, destDir);
                if (!saved?.ok || !saved?.path) {
                    throw new Error(saved?.message || 'download_media no devolvió una ruta');
                }
                const mismatch = need.kind === 'image'
                    ? _relevanceVerdict(blueprint, need, candidate, run?.task)
                    : null;
                if (mismatch) {
                    try {
                        deleteFileSafe(saved.path);
                    } catch (error) {
                        systemCore.logSystem(
                            `No se pudo borrar medio rechazado ${saved.path}: ${error.message}`,
                            'error'
                        );
                        throw new Error(`media_theme_mismatch; cleanup failed: ${error.message}`);
                    }
                    need.item.assetPath = '';
                    need.item.publicUrl = '';
                    need.item.url = '';
                    need.item.credit = null;
                    need.item.format = '';
                    delete need.item.imageFingerprint;
                    delete need.item.source;
                    need.item.mediaPending = true;
                    stats.errors.push({
                        code: 'media_theme_mismatch',
                        query: need.query,
                        path: saved.path,
                        ...mismatch,
                    });
                    lastError = new Error(mismatch.reason);
                    continue;
                }

                if (need.kind === 'image') {
                    const { imageDecoder } = await import('./ImageDecoder.js');
                    const decoded = await imageDecoder.decodeImage(saved.path, { mode: 'full' });
                    need.item.imageFingerprint = {
                        dominant: decoded.data.colors?.dominant || [],
                        temperature: decoded.data.design?.style?.colorTemperature || null,
                        saturation: decoded.data.design?.style?.saturation ?? null,
                        texture: decoded.data.design?.edges?.textureVariance ?? null,
                        objects: evaluated.evaluation?.semanticVerdict?.subject
                            ? [evaluated.evaluation.semanticVerdict.subject]
                            : null,
                        semanticReason: evaluated.evaluation?.reason || 'approved',
                    };
                }
                need.item.assetPath = String(saved.path).replace(/\\/g, '/');
                need.item.publicUrl = toPublicUrl(need.item.assetPath, {
                    framework: blueprint?.thinking?.framework,
                    projectType: blueprint?.thinking?.projectType,
                });
                need.item.url = candidate.pageUrl || '';
                need.item.format = path.extname(need.item.assetPath).slice(1);
                need.item.credit = candidate.credit || null;
                need.item.source = candidate.source || need.provider;
                need.item.mediaPending = false;
                const partStats = stats.byPart[_partKey(need.part)];
                if (saved.reused) {
                    stats.reused++;
                    partStats.reused++;
                } else {
                    stats.downloaded++;
                    partStats.downloaded++;
                }
                return;
            } catch (error) {
                lastError = error;
                stats.errors.push({
                    query: need.query,
                    path: candidate.downloadUrl,
                    message: String(error.message || error).slice(0, 300),
                });
                if (saved?.path && error.message?.startsWith('media_theme_mismatch')) {
                    try {
                        deleteFileSafe(saved.path);
                    } catch (cleanupError) {
                        systemCore.logSystem(
                            `No se pudo limpiar candidato rechazado ${saved.path}: ${cleanupError.message}`,
                            'error'
                        );
                    }
                }
            }
        }
        if (lastError) {
            _setPending(need, stats);
            stats.errors.push({
                query: need.query,
                message: String(lastError.message || lastError).slice(0, 300),
            });
        } else {
            _setPending(need, stats);
            stats.errors.push({
                query: need.query,
                message: need.chosen?.hlsOnly
                    ? 'hls_not_supported'
                    : 'El resultado no tiene URL de descarga compatible.',
            });
        }
    });

    if (run) run.mediaStats = stats;
    return stats;
}
