// src/coding/Blueprint.js
// V1.2 — Esquema, validación y contabilidad del ProjectArchitect.
//
// CAMBIOS V1.2 (respecto a V1.1):
//   · [FIX CRÍTICO] `validateThinking()` ahora TRUNCA `partsBreakdown`
//     si excede `maxParts`, en lugar de rechazar todo el thinking.
//     Antes: si el LLM generaba 6 partes con maxParts=4, se lanzaba
//     `partsBreakdown excede maxParts (6 > 4)` → `ok:false` → architect
//     devolvía null → fallback a standard plan → run fallaba sin
//     explicación. Ahora:
//       1. Se ordenan las partes por importance DESC.
//       2. Se conservan las top `maxParts`.
//       3. Las descartadas se exponen en `normalized.truncatedParts[]`.
//       4. Se emite un warning (no error) — el architect sigue.
//     El orden original del array se preserva en las partes conservadas
//     (no se reordena por importancia) para mantener el orden de
//     implementación sugerido por el LLM.
//   · [NEW] `validateThinking()` retorna `warnings[]` (no bloqueantes).
//     Distingue errores fatales de avisos cosméticos.
//   · [NEW] `validateThinking()` acepta `options.truncate` (default true).
//     Con `truncate=false` se recupera el comportamiento V1.1 (rechazar).
//   · [NEW] Partes individuales inválidas (sin name) se SALTAN con
//     warning en lugar de matar todo el thinking. Un `name` vacío en
//     una parte no debe invalidar las otras 5 válidas.
//   · [NEW] `narrative` vacío → error. `narrative` < 50 chars → warning
//     y se usa tal cual (antes era error y mataba el thinking).
//   · [NEW] `validatePart()` no exige `acceptanceCriteria`. Si está
//     vacío → warning. La parte puede ejecutarse igual; el criterio es
//     cosmético comparado con `files` o `tech.language`.
//   · [NEW] `validateBlueprint()` retorna también `warnings[]`.
//   · [NEW] `truncateToBudget()` incluye `droppedParts[]` con
//     `{ id, name, importance, reason }` (ya estaba, se mantiene).
//   · Conservado: `createEmptyBlueprint`, `sizeOf`, `recomputeChars`,
//     `estimatePartChars`, `allocateCharsPerPart`, `normalizeAesthetics`,
//     `serialize`, `deserialize`, `summarize`, `formatPartForPrompt`,
//     `clamp01`, `slugify`, `__testing`.
//
// Módulo PURO: no toca red, ni FS, ni LLM. Solo estructura.

import { toPublicUrl } from './MediaUrls.js';

const BLUEPRINT_VERSION = '1.2.0';

// ─────────────────────────────────────────────────────────────
// CREACIÓN
// ─────────────────────────────────────────────────────────────

export function createEmptyBlueprint(task) {
    return {
        version: BLUEPRINT_VERSION,
        id: `bp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        task: String(task || '').substring(0, 500),
        createdAt: Date.now(),
        completedAt: null,
        thinking: null,
        parts: [],
        crossPartNotes: null,
        totalChars: 0,
        truncated: false,
        truncatedParts: [],
        failures: [],
    };
}

// ─────────────────────────────────────────────────────────────
// CONTABILIDAD
// ─────────────────────────────────────────────────────────────

export function sizeOf(obj) {
    if (obj === null || obj === undefined) return 0;
    try {
        return JSON.stringify(obj).length;
    } catch (_) {
        return 0;
    }
}

export function recomputeChars(blueprint) {
    if (!blueprint) return 0;
    const clone = { ...blueprint, totalChars: 0 };
    const n = sizeOf(clone);
    blueprint.totalChars = n;
    return n;
}

export function estimatePartChars(partSkeleton) {
    const base = sizeOf(partSkeleton);
    return Math.max(4000, Math.min(40000, base * 4));
}

// ─────────────────────────────────────────────────────────────
// ASIGNACIÓN DE PRESUPUESTO
// ─────────────────────────────────────────────────────────────

export function allocateCharsPerPart(parts, config) {
    const {
        maxBlueprintChars = 825000,
        thinkingReserveChars = 10000,
        consolidationReserveChars = 15000,
        minPartChars = 4000,
        maxPartChars = 40000,
        maxParts = 20,
    } = config || {};

    const budget = Math.max(0, maxBlueprintChars
        - thinkingReserveChars
        - consolidationReserveChars);

    let working = Array.isArray(parts) ? parts.slice() : [];
    // Sort por importance DESC para descartar las menos importantes
    // primero cuando excedemos maxParts.
    working.sort((a, b) => (b.importance || 0) - (a.importance || 0));

    const dropped = working.length > maxParts
        ? working.splice(maxParts).map(p => ({
            id: p.id || p.name,
            name: p.name,
            importance: p.importance,
            reason: 'exceeds_max_parts',
        }))
        : [];

    if (working.length === 0) {
        return { perPart: [], totalAssigned: 0, dropped, budget };
    }

    const weights = working.map(p => {
        const imp = Number(p.importance);
        return Number.isFinite(imp) && imp > 0 ? imp : 1;
    });
    const weightSum = weights.reduce((s, w) => s + w, 0) || 1;

    let assigned = working.map((p, i) => {
        const raw = Math.floor((weights[i] / weightSum) * budget);
        const clamped = Math.max(minPartChars, Math.min(maxPartChars, raw));
        return { partId: p.id || p.name || `part_${i}`, chars: clamped };
    });

    let total = assigned.reduce((s, a) => s + a.chars, 0);
    if (total > budget) {
        const factor = budget / total;
        assigned = assigned.map(a => ({
            partId: a.partId,
            chars: Math.max(minPartChars, Math.floor(a.chars * factor)),
        }));
        total = assigned.reduce((s, a) => s + a.chars, 0);
    }

    return { perPart: assigned, totalAssigned: total, dropped, budget };
}

// ─────────────────────────────────────────────────────────────
// VALIDACIÓN — THINKING
// ─────────────────────────────────────────────────────────────

/**
 * Valida y normaliza la fase "thinking" del architect.
 *
 * V1.2: cuando `partsBreakdown` excede `maxParts`, se TRUNCA en lugar
 * de rechazar todo el thinking. Las partes descartadas se exponen en
 * `normalized.truncatedParts[]`. El architect puede continuar con las
 * restantes. Esto evita el fallo silencioso "architect_returned_null"
 * cuando el LLM genera 6-8 partes en un proyecto mediano.
 *
 * @param {Object} thinking  Objeto crudo del LLM
 * @param {Object} options
 *   - maxParts: number (default 20)
 *   - truncate: boolean (default true). Si false, se conserva el
 *               comportamiento estricto de V1.1 (rechazar).
 *
 * @returns { ok, errors, warnings, normalized, truncatedParts }
 */
export function validateThinking(thinking, options = {}) {
    const { maxParts = 20, truncate = true } = options;
    const errors = [];
    const warnings = [];

    if (!thinking || typeof thinking !== 'object') {
        return {
            ok: false,
            errors: ['thinking no es objeto'],
            warnings: [],
            normalized: null,
            truncatedParts: [],
        };
    }

    // ── narrative ──
    const narrative = typeof thinking.narrative === 'string'
        ? thinking.narrative.trim()
        : '';
    if (!narrative) {
        errors.push('narrative requerido (vacío)');
    } else if (narrative.length < 50) {
        warnings.push(`narrative corto (${narrative.length} chars < 50)`);
    }

    // ── projectType ──
    const projectType = typeof thinking.projectType === 'string'
        ? thinking.projectType.trim()
        : '';
    if (!projectType) errors.push('projectType requerido');

    // ── partsBreakdown ──
    const breakdown = Array.isArray(thinking.partsBreakdown)
        ? thinking.partsBreakdown
        : [];
    if (breakdown.length === 0) errors.push('partsBreakdown vacío');

    // Normalizar cada parte; saltar inválidas con warning (no matar
    // todo el thinking por una parte malformada).
    const normalizedParts = [];
    const invalidParts = [];
    for (let i = 0; i < breakdown.length; i++) {
        const p = breakdown[i];
        if (!p || typeof p !== 'object') {
            warnings.push(`partsBreakdown[${i}] no es objeto, ignorado`);
            invalidParts.push({ index: i, reason: 'not_object' });
            continue;
        }
        const name = typeof p.name === 'string' ? p.name.trim() : '';
        if (!name) {
            warnings.push(`partsBreakdown[${i}].name vacío, ignorado`);
            invalidParts.push({ index: i, reason: 'no_name' });
            continue;
        }
        const purpose = typeof p.purpose === 'string' ? p.purpose.trim() : '';
        const importance = Number(p.importance);
        const rationale = typeof p.rationale === 'string' ? p.rationale.trim() : '';

        normalizedParts.push({
            id: p.id || `part_${i}_${slugify(name)}`,
            name: name.substring(0, 80),
            purpose: purpose.substring(0, 500),
            importance: Number.isFinite(importance)
                ? Math.max(0, Math.min(1, importance))
                : 0.5,
            rationale: rationale.substring(0, 500),
            _originalIndex: i,
        });
    }

    // ── Truncado a maxParts ──
    let finalParts = normalizedParts;
    let truncatedParts = [];

    if (normalizedParts.length > maxParts) {
        if (truncate) {
            // Ordenar por importance DESC, conservar las top N.
            const ranked = normalizedParts
                .map((p, idx) => ({ idx, importance: p.importance }))
                .sort((a, b) => b.importance - a.importance);

            const keepIndices = new Set(
                ranked.slice(0, maxParts).map(r => r.idx)
            );

            // Reconstruir preservando el ORDEN ORIGINAL en las
            // conservadas (no reordenar por importance; el orden de
            // implementación sugerido por el LLM importa downstream).
            finalParts = [];
            truncatedParts = [];
            for (let idx = 0; idx < normalizedParts.length; idx++) {
                if (keepIndices.has(idx)) {
                    finalParts.push(normalizedParts[idx]);
                } else {
                    truncatedParts.push({
                        id: normalizedParts[idx].id,
                        name: normalizedParts[idx].name,
                        importance: normalizedParts[idx].importance,
                        reason: 'exceeds_max_parts',
                    });
                }
            }

            warnings.push(
                `partsBreakdown truncado: ${normalizedParts.length} → ${maxParts} ` +
                `(descartadas: ${truncatedParts.map(t => t.name).join(', ')})`
            );
        } else {
            // Comportamiento estricto V1.1: rechazar.
            errors.push(
                `partsBreakdown excede maxParts (${normalizedParts.length} > ${maxParts})`
            );
        }
    }

    if (finalParts.length === 0 && errors.length === 0) {
        errors.push('ninguna parte válida');
    }

    // ── Si hay errores fatales, no devolver normalized ──
    if (errors.length > 0) {
        return {
            ok: false,
            errors,
            warnings,
            normalized: null,
            truncatedParts,
            invalidParts,
        };
    }

    // ── Limpiar el campo interno _originalIndex ──
    const cleanParts = finalParts.map(p => {
        const { _originalIndex, ...rest } = p;
        return rest;
    });

    return {
        ok: true,
        errors: [],
        warnings,
        truncatedParts,
        invalidParts,
        normalized: {
            narrative: narrative.substring(0, 8000),
            projectType,
            language: typeof thinking.language === 'string'
                ? thinking.language.substring(0, 40) : null,
            framework: typeof thinking.framework === 'string'
                ? thinking.framework.substring(0, 40) : null,
            stack: thinking.stack && typeof thinking.stack === 'object'
                ? thinking.stack : null,
            partsBreakdown: cleanParts,
            risks: Array.isArray(thinking.risks)
                ? thinking.risks.filter(s => typeof s === 'string').slice(0, 20) : [],
            nonGoals: Array.isArray(thinking.nonGoals)
                ? thinking.nonGoals.filter(s => typeof s === 'string').slice(0, 20) : [],
            openQuestions: Array.isArray(thinking.openQuestions)
                ? thinking.openQuestions.filter(s => typeof s === 'string').slice(0, 20) : [],
            assumptions: Array.isArray(thinking.assumptions)
                ? thinking.assumptions.filter(s => typeof s === 'string').slice(0, 20) : [],
            truncatedParts,
            warnings,
        },
    };
}

// ─────────────────────────────────────────────────────────────
// VALIDACIÓN — PART
// ─────────────────────────────────────────────────────────────

export function validatePart(part, { index = 0, requireAesthetics = false } = {}) {
    const errors = [];
    const warnings = [];

    if (!part || typeof part !== 'object') {
        return {
            ok: false, errors: [`part[${index}] no es objeto`],
            warnings: [], normalized: null,
        };
    }

    const name = typeof part.name === 'string' ? part.name.trim() : '';
    if (!name) errors.push(`part[${index}].name requerido`);

    const purpose = typeof part.purpose === 'string' ? part.purpose.trim() : '';
    if (!purpose) errors.push(`part[${index}].purpose requerido`);

    const tech = part.tech || {};
    const language = typeof tech.language === 'string' ? tech.language.trim() : '';
    if (!language) errors.push(`part[${index}].tech.language requerido`);

    const files = Array.isArray(part.files) ? part.files : [];
    if (files.length === 0) errors.push(`part[${index}].files vacío`);

    const normalizedFiles = [];
    for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!f || typeof f !== 'object') {
            warnings.push(`part[${index}].files[${i}] no es objeto, ignorado`);
            continue;
        }
        const p = typeof f.path === 'string' ? f.path.trim() : '';
        if (!p) {
            warnings.push(`part[${index}].files[${i}].path vacío, ignorado`);
            continue;
        }
        normalizedFiles.push({
            path: p.substring(0, 300),
            purpose: typeof f.purpose === 'string' ? f.purpose.substring(0, 500) : '',
            contentSpec: typeof f.contentSpec === 'string'
                ? f.contentSpec.substring(0, 8000)
                : '',
            functions: Array.isArray(f.functions)
                ? f.functions.slice(0, 50).map(fn => ({
                    name: String(fn?.name || '').substring(0, 100),
                    signature: String(fn?.signature || '').substring(0, 500),
                    description: String(fn?.description || '').substring(0, 800),
                    params: Array.isArray(fn?.params) ? fn.params.slice(0, 25) : [],
                    returns: String(fn?.returns || '').substring(0, 200),
                    edgeCases: Array.isArray(fn?.edgeCases)
                        ? fn.edgeCases.filter(s => typeof s === 'string').slice(0, 15)
                        : [],
                }))
                : [],
            exports: Array.isArray(f.exports)
                ? f.exports.filter(s => typeof s === 'string').slice(0, 50)
                : [],
            imports: Array.isArray(f.imports)
                ? f.imports.filter(s => typeof s === 'string').slice(0, 50)
                : [],
            stateShape: f.stateShape && typeof f.stateShape === 'object'
                ? f.stateShape
                : null,
        });
    }

    if (normalizedFiles.length === 0 && files.length > 0) {
        errors.push(`part[${index}] sin files válidos`);
    }

    let aesthetics = null;
    if (part.aesthetics && typeof part.aesthetics === 'object') {
        const aes = normalizeAesthetics(part.aesthetics);
        if (requireAesthetics && !aes.ok) {
            errors.push(`part[${index}].aesthetics: ${aes.error}`);
        } else if (aes.ok) {
            aesthetics = aes.normalized;
        } else if (requireAesthetics === false && aes.error) {
            warnings.push(`part[${index}].aesthetics inválida (ignorada): ${aes.error}`);
        }
    } else if (requireAesthetics) {
        errors.push(`part[${index}].aesthetics requerido (es parte UI)`);
    }

    // V1.2: acceptanceCriteria ya NO es error. Es warning.
    // La parte puede ejecutarse igual; el criterio es cosmético
    // comparado con `files` o `tech.language`.
    const acceptanceCriteria = Array.isArray(part.acceptanceCriteria)
        ? part.acceptanceCriteria.filter(s => typeof s === 'string').slice(0, 30)
        : [];
    if (acceptanceCriteria.length === 0) {
        warnings.push(`part[${index}].acceptanceCriteria vacío (no bloqueante)`);
    }

    if (errors.length > 0) {
        return { ok: false, errors, warnings, normalized: null };
    }

    return {
        ok: true,
        errors: [],
        warnings,
        normalized: {
            id: part.id || `part_${index}_${slugify(name)}`,
            name: name.substring(0, 100),
            order: Number(part.order) || index,
            purpose: purpose.substring(0, 1500),
            importance: clamp01(Number(part.importance) || 0.5),
            tech: {
                language: language.substring(0, 40),
                framework: typeof tech.framework === 'string'
                    ? tech.framework.substring(0, 40) : null,
                libs: Array.isArray(tech.libs)
                    ? tech.libs.slice(0, 30).map(l => ({
                        name: String(l?.name || '').substring(0, 100),
                        version: String(l?.version || '').substring(0, 30),
                        why: String(l?.why || '').substring(0, 300),
                    }))
                    : [],
            },
            files: normalizedFiles,
            aesthetics,
            data: part.data && typeof part.data === 'object' ? {
                models: Array.isArray(part.data.models) ? part.data.models.slice(0, 30) : [],
                endpoints: Array.isArray(part.data.endpoints) ? part.data.endpoints.slice(0, 50) : [],
                stateShape: part.data.stateShape || null,
            } : null,
            tests: part.tests && typeof part.tests === 'object' ? {
                unit: Array.isArray(part.tests.unit) ? part.tests.unit.slice(0, 30) : [],
                integration: Array.isArray(part.tests.integration)
                    ? part.tests.integration.slice(0, 30) : [],
                e2e: Array.isArray(part.tests.e2e) ? part.tests.e2e.slice(0, 20) : [],
            } : null,
            acceptanceCriteria: acceptanceCriteria.map(s => s.substring(0, 500)),
            dependencies: Array.isArray(part.dependencies)
                ? part.dependencies.filter(s => typeof s === 'string').slice(0, 20)
                : [],
            estimatedSteps: Number(part.estimatedSteps) || 2,
            charBudgetUsed: 0,
        },
    };
}

function normalizeAesthetics(aes) {
    const errors = [];
    if (!aes || typeof aes !== 'object') {
        return { ok: false, error: 'aesthetics no es objeto' };
    }

    const style = typeof aes.style === 'string' ? aes.style.trim() : '';
    if (!style) errors.push('style requerido');

    const palette = aes.colorPalette || {};
    const primary = typeof palette.primary === 'string' ? palette.primary.trim() : '';
    const background = typeof palette.background === 'string' ? palette.background.trim() : '';
    const textPrimary = palette.text && typeof palette.text.primary === 'string'
        ? palette.text.primary.trim()
        : '';
    if (!primary) errors.push('colorPalette.primary requerido');
    if (!background) errors.push('colorPalette.background requerido');
    if (!textPrimary) errors.push('colorPalette.text.primary requerido');

    const typo = aes.typography || {};
    const fontBody = typo.fontFamily && typeof typo.fontFamily.body === 'string'
        ? typo.fontFamily.body.trim()
        : '';
    const fontHeading = typo.fontFamily && typeof typo.fontFamily.heading === 'string'
        ? typo.fontFamily.heading.trim()
        : '';
    if (!fontBody) errors.push('typography.fontFamily.body requerido');
    if (!fontHeading) errors.push('typography.fontFamily.heading requerido');

    if (errors.length > 0) {
        return { ok: false, error: errors.join('; ') };
    }

    return {
        ok: true,
        normalized: {
            style: style.substring(0, 40),
            mood: typeof aes.mood === 'string' ? aes.mood.substring(0, 200) : '',
            colorPalette: {
                primary: primary.substring(0, 15),
                secondary: typeof palette.secondary === 'string' ? palette.secondary : null,
                accent: typeof palette.accent === 'string' ? palette.accent : null,
                background: background.substring(0, 15),
                surface: typeof palette.surface === 'string' ? palette.surface : null,
                text: {
                    primary: textPrimary.substring(0, 15),
                    secondary: typeof palette.text?.secondary === 'string'
                        ? palette.text.secondary : null,
                    muted: typeof palette.text?.muted === 'string'
                        ? palette.text.muted : null,
                },
                semantic: palette.semantic || null,
                darkMode: palette.darkMode || null,
            },
            typography: {
                fontFamily: {
                    heading: fontHeading.substring(0, 200),
                    body: fontBody.substring(0, 200),
                    mono: typo.fontFamily?.mono || null,
                },
                sources: typo.sources || 'google_fonts',
                scale: typo.scale || { base: '16px', ratio: 1.25 },
                weights: typo.weights || { regular: 400, medium: 500, bold: 700 },
            },
            spacing: aes.spacing || {
                unit: '4px',
                scale: [0, 4, 8, 12, 16, 24, 32, 48, 64],
            },
            layout: aes.layout || {
                type: 'grid',
                container: { maxWidth: '1200px', padding: '24px' },
                breakpoints: { sm: 640, md: 768, lg: 1024, xl: 1280 },
                grid: { columns: 12, gap: '24px' },
            },
            images: Array.isArray(aes.images)
                ? aes.images.slice(0, 20).map(img => ({
                    role: String(img?.role || 'illustration').substring(0, 40),
                    description: String(img?.description || '').substring(0, 500),
                    format: String(img?.format || 'svg').substring(0, 10),
                    size: String(img?.size || '').substring(0, 40),
                    source: String(img?.source || 'lucide').substring(0, 40),
                    searchQuery: String(img?.searchQuery || '').substring(0, 300),
                    assetPath: String(img?.assetPath || '').substring(0, 300),
                    publicUrl: String(img?.publicUrl || '').substring(0, 500),
                    credit: img?.credit && typeof img.credit === 'object' ? {
                        author: String(img.credit.author || '').substring(0, 120),
                        url: String(img.credit.url || '').substring(0, 300),
                    } : null,
                    url: String(img?.url || '').substring(0, 500),
                    alt: String(img?.alt || '').substring(0, 300),
                    lazy: img?.lazy === true,
                    mediaPending: img?.mediaPending === true,
                }))
                : [],
            videos: Array.isArray(aes.videos)
                ? aes.videos.slice(0, 6).map(video => ({
                    role: String(video?.role || 'background').substring(0, 40),
                    source: String(video?.source || '').substring(0, 40),
                    searchQuery: String(video?.searchQuery || '').substring(0, 300),
                    assetPath: String(video?.assetPath || '').substring(0, 300),
                    publicUrl: String(video?.publicUrl || '').substring(0, 500),
                    format: String(video?.format || '').substring(0, 10),
                    url: String(video?.url || '').substring(0, 500),
                    poster: String(video?.poster || '').substring(0, 300),
                    credit: video?.credit && typeof video.credit === 'object' ? {
                        author: String(video.credit.author || '').substring(0, 120),
                        url: String(video.credit.url || '').substring(0, 300),
                    } : null,
                    muted: video?.muted !== false,
                    mediaPending: video?.mediaPending === true,
                }))
                : [],
            icons: aes.icons && typeof aes.icons === 'object' ? {
                library: String(aes.icons.library || 'lucide').substring(0, 40),
                style: String(aes.icons.style || 'outline').substring(0, 20),
                size: String(aes.icons.size || '20px').substring(0, 15),
                list: Array.isArray(aes.icons.list)
                    ? aes.icons.list.filter(s => typeof s === 'string').slice(0, 50)
                    : [],
            } : null,
            animations: Array.isArray(aes.animations)
                ? aes.animations.slice(0, 20).map(a => ({
                    name: String(a?.name || '').substring(0, 40),
                    trigger: String(a?.trigger || 'scroll').substring(0, 20),
                    duration: String(a?.duration || '300ms').substring(0, 15),
                    easing: String(a?.easing || 'ease-out').substring(0, 30),
                    delay: String(a?.delay || '0ms').substring(0, 15),
                    respectReducedMotion: a?.respectReducedMotion !== false,
                }))
                : [],
            accessibility: {
                contrast: aes.accessibility?.contrast || 'AA',
                aria: aes.accessibility?.aria !== false,
                keyboard: aes.accessibility?.keyboard !== false,
                focusVisible: aes.accessibility?.focusVisible !== false,
                screenReaderLabels: aes.accessibility?.screenReaderLabels !== false,
            },
            responsive: aes.responsive || {
                mobile: 'stacked',
                tablet: 'two-columns',
                desktop: 'grid',
                mobileFirst: true,
            },
        },
    };
}

// ─────────────────────────────────────────────────────────────
// VALIDACIÓN — BLUEPRINT COMPLETO
// ─────────────────────────────────────────────────────────────

export function validateBlueprint(bp, config = {}) {
    const errors = [];
    const warnings = [];

    if (!bp || typeof bp !== 'object') {
        return {
            ok: false, errors: ['blueprint no es objeto'],
            warnings: [], normalized: null,
        };
    }
    if (!bp.thinking) errors.push('blueprint.thinking ausente');
    if (!Array.isArray(bp.parts) || bp.parts.length === 0) {
        errors.push('blueprint.parts vacío');
    }

    const configMaxParts = config.maxParts || 20;
    if (Array.isArray(bp.parts) && bp.parts.length > configMaxParts) {
        // V1.2: warning + truncar no, aquí solo aviso. El truncado real
        // ocurre antes en validateThinking / truncateToBudget.
        warnings.push(
            `blueprint.parts excede maxParts (${bp.parts.length} > ${configMaxParts}); ` +
            `se recomienda truncateToBudget()`
        );
    }

    if (errors.length > 0) {
        return { ok: false, errors, warnings, normalized: null };
    }

    return { ok: true, errors: [], warnings, normalized: bp };
}

// ─────────────────────────────────────────────────────────────
// TRUNCADO
// ─────────────────────────────────────────────────────────────

export function truncateToBudget(blueprint, maxChars) {
    if (!blueprint) {
        return { removed: 0, finalChars: 0, droppedParts: [] };
    }
    recomputeChars(blueprint);
    if (blueprint.totalChars <= maxChars) {
        blueprint.truncated = false;
        blueprint.truncatedParts = [];
        return { removed: 0, finalChars: blueprint.totalChars, droppedParts: [] };
    }

    blueprint.parts.sort((a, b) => (b.importance || 0) - (a.importance || 0));

    const droppedParts = [];
    let removed = 0;
    while (blueprint.parts.length > 0 && recomputeChars(blueprint) > maxChars) {
        const dropped = blueprint.parts.pop();
        if (dropped) {
            droppedParts.push({
                id: dropped.id,
                name: dropped.name,
                importance: dropped.importance,
                reason: 'budget_exceeded',
            });
        }
        removed++;
    }

    if (recomputeChars(blueprint) > maxChars && blueprint.thinking) {
        const overflow = blueprint.totalChars - maxChars;
        const narr = blueprint.thinking.narrative || '';
        if (narr.length > overflow + 200) {
            blueprint.thinking.narrative =
                narr.substring(0, narr.length - overflow - 200) + '…';
        }
    }

    if (recomputeChars(blueprint) > maxChars) {
        for (const part of blueprint.parts) {
            if (part.aesthetics) {
                delete part.aesthetics;
                if (recomputeChars(blueprint) <= maxChars) break;
            }
        }
    }

    blueprint.truncated = true;
    blueprint.truncatedParts = droppedParts;
    recomputeChars(blueprint);
    return { removed, finalChars: blueprint.totalChars, droppedParts };
}

// ─────────────────────────────────────────────────────────────
// SERIALIZACIÓN
// ─────────────────────────────────────────────────────────────

export function serialize(blueprint) {
    if (!blueprint) return null;
    recomputeChars(blueprint);
    return JSON.stringify(blueprint);
}

export function deserialize(str) {
    if (!str) return null;
    try {
        const bp = typeof str === 'string' ? JSON.parse(str) : str;
        if (!bp || typeof bp !== 'object') return null;
        return bp;
    } catch (_) {
        return null;
    }
}

export function summarize(blueprint) {
    if (!blueprint) return null;
    return {
        id: blueprint.id,
        task: blueprint.task,
        projectType: blueprint.thinking?.projectType || null,
        language: blueprint.thinking?.language || null,
        framework: blueprint.thinking?.framework || null,
        partsCount: (blueprint.parts || []).length,
        parts: (blueprint.parts || []).map(p => ({
            id: p.id,
            name: p.name,
            order: p.order,
            purpose: p.purpose,
            filesCount: (p.files || []).length,
            hasAesthetics: !!p.aesthetics,
            importance: p.importance,
            estimatedSteps: p.estimatedSteps,
        })),
        totalChars: blueprint.totalChars,
        truncated: blueprint.truncated,
        truncatedParts: blueprint.truncatedParts || [],
        createdAt: blueprint.createdAt,
        completedAt: blueprint.completedAt,
        durationMs: blueprint.completedAt
            ? blueprint.completedAt - blueprint.createdAt
            : null,
    };
}

export function formatPartForPrompt(part, {
    maxChars = 20000,
    framework = part?.tech?.framework || '',
    projectType = '',
} = {}) {
    if (!part) return '';
    const lines = [];
    const mediaBlock = [];

    lines.push(`═══════════ PARTE: ${part.name} ═══════════`);
    lines.push(`Propósito: ${part.purpose}`);
    lines.push(`Lenguaje: ${part.tech?.language || '?'}${part.tech?.framework ? ` · Framework: ${part.tech.framework}` : ''}`);
    if (part.tech?.libs?.length > 0) {
        lines.push(`Librerías: ${part.tech.libs.map(l => `${l.name}@${l.version || '*'}`).join(', ')}`);
    }
    lines.push('');

    if (part.files?.length > 0) {
        lines.push('ARCHIVOS:');
        for (const f of part.files) {
            lines.push(`  · ${f.path}`);
            if (f.purpose) lines.push(`    propósito: ${f.purpose}`);
            if (f.contentSpec) lines.push(`    contenido: ${f.contentSpec}`);
            if (f.functions?.length > 0) {
                lines.push('    funciones:');
                for (const fn of f.functions) {
                    lines.push(`      - ${fn.signature || fn.name}`);
                    if (fn.description) lines.push(`        ${fn.description}`);
                    if (fn.edgeCases?.length > 0) {
                        lines.push(`        edge cases: ${fn.edgeCases.join('; ')}`);
                    }
                }
            }
            if (f.exports?.length > 0) lines.push(`    exports: ${f.exports.join(', ')}`);
            if (f.imports?.length > 0) lines.push(`    imports: ${f.imports.join(', ')}`);
        }
        lines.push('');
    }

    if (part.aesthetics) {
        const a = part.aesthetics;
        lines.push('ESTÉTICA:');
        lines.push(`  estilo: ${a.style}${a.mood ? ` · ${a.mood}` : ''}`);
        lines.push(`  colores: primary=${a.colorPalette.primary} bg=${a.colorPalette.background} text=${a.colorPalette.text.primary}`);
        if (a.colorPalette.accent) lines.push(`  accent: ${a.colorPalette.accent}`);
        if (a.colorPalette.darkMode) lines.push(`  darkMode: sí`);
        lines.push(`  tipografía: heading=${a.typography.fontFamily.heading} body=${a.typography.fontFamily.body}`);
        if (a.layout) {
            lines.push(`  layout: ${a.layout.type} · maxWidth=${a.layout.container?.maxWidth}`);
        }
        if (a.images?.length > 0) {
            lines.push('  imágenes:');
            for (const img of a.images) {
                lines.push(
                    `    - [${img.role}] ${img.description} ` +
                    `(${img.format}, ${img.source}${img.alt ? `, alt="${img.alt}"` : ''})`
                );
                if (img.searchQuery) lines.push(`      búsqueda: ${img.searchQuery}`);
                if (img.assetPath) {
                    lines.push(`      archivo: ${img.assetPath}`);
                    const publicUrl = img.publicUrl || toPublicUrl(img.assetPath, {
                        framework,
                        projectType,
                    });
                    lines.push(`      URL PÚBLICA (úsala tal cual en src/url()): ${publicUrl}`);
                    mediaBlock.push(`[${img.role}] ${img.searchQuery || img.description || ''} → ${publicUrl}`);
                }
                if (img.mediaPending) lines.push('      medio pendiente; usar placeholder o icono local');
                if (img.credit?.author) lines.push(`      crédito: ${img.credit.author}`);
            }
            lines.push(
                '  REGLA: si hay URL PÚBLICA, usa exactamente ese valor en src/url(); ' +
                'no inventes ni modifiques rutas.'
            );
        }
        if (a.videos?.length > 0) {
            lines.push('  videos:');
            for (const video of a.videos) {
                lines.push(
                    `    - [${video.role}] ${video.searchQuery || 'sin búsqueda'} ` +
                    `(${video.assetPath || 'pendiente de descarga'})`
                );
                if (video.assetPath) {
                    const publicUrl = video.publicUrl || toPublicUrl(video.assetPath, {
                        framework,
                        projectType,
                    });
                    lines.push(`      URL PÚBLICA (úsala tal cual en src/url()): ${publicUrl}`);
                    mediaBlock.push(`[video] ${video.searchQuery || ''} → ${publicUrl}`);
                }
                if (video.mediaPending) lines.push('      medio pendiente; usar placeholder o icono local');
                if (video.credit?.author) lines.push(`      crédito: ${video.credit.author}`);
            }
        }
        if (a.icons) lines.push(`  iconos: ${a.icons.library} · ${a.icons.style} · ${a.icons.size}`);
        if (a.animations?.length > 0) {
            lines.push(`  animaciones: ${a.animations.map(x => x.name).join(', ')}`);
        }
        if (a.accessibility) {
            lines.push(`  a11y: contrast=${a.accessibility.contrast} aria=${a.accessibility.aria}`);
        }
        if (a.responsive) {
            lines.push(`  responsive: mobile=${a.responsive.mobile} desktop=${a.responsive.desktop}`);
        }
        lines.push('');
    }

    if (part.data) {
        lines.push('DATOS:');
        if (part.data.models?.length > 0) {
            lines.push(`  modelos: ${JSON.stringify(part.data.models)}`);
        }
        if (part.data.endpoints?.length > 0) {
            lines.push(`  endpoints: ${JSON.stringify(part.data.endpoints)}`);
        }
        lines.push('');
    }

    if (part.tests) {
        lines.push('TESTS:');
        if (part.tests.unit?.length > 0) lines.push(`  unit: ${part.tests.unit.length}`);
        if (part.tests.integration?.length > 0) {
            lines.push(`  integration: ${part.tests.integration.length}`);
        }
        if (part.tests.e2e?.length > 0) lines.push(`  e2e: ${part.tests.e2e.length}`);
        lines.push('');
    }

    if (part.acceptanceCriteria?.length > 0) {
        lines.push('CRITERIOS DE ACEPTACIÓN:');
        for (const c of part.acceptanceCriteria) lines.push(`  ✓ ${c}`);
        lines.push('');
    }

    if (part.dependencies?.length > 0) {
        lines.push(`DEPENDE DE: ${part.dependencies.join(', ')}`);
    }

    const mediaText = mediaBlock.length > 0
        ? `═══════════ URL PÚBLICA DE MEDIOS (PRESERVAR) ═══════════\n${mediaBlock.join('\n')}`
        : '';
    const mediaReserve = mediaText ? `${mediaText}\n\n` : '';
    const bodyBudget = Math.max(0, maxChars - mediaReserve.length);
    let text = lines.join('\n');
    if (text.length > bodyBudget) {
        const marker = '\n…[spec truncada por presupuesto]';
        text = bodyBudget > marker.length
            ? text.substring(0, bodyBudget - marker.length) + marker
            : marker.substring(0, bodyBudget);
    }
    return mediaReserve + text;
}

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

function clamp01(n) {
    if (!Number.isFinite(n)) return 0.5;
    return Math.max(0, Math.min(1, n));
}

function slugify(s) {
    return String(s || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .substring(0, 40) || 'part';
}

export const __testing = {
    clamp01,
    slugify,
    normalizeAesthetics,
    BLUEPRINT_VERSION,
};
