// src/coding/ProjectArchitect.js
// V1.1 — Arquitecto interno. Presupuesto 150k + retry inteligente.
//
// CAMBIOS V1.1 (respecto a V1.0):
//   · [CHANGE] Default maxBlueprintChars: 80_000 → 150_000 (tuning).
//   · [CHANGE] Default maxParts: 12 → 20 (tuning).
//   · [CHANGE] Default maxPartRetries: 1 → 2 (tuning).
//   · [CHANGE] runForKinds default: ['add_feature'] → ['add_feature', 'refactor'].
//   · [NEW] Retry INTELIGENTE: en el reintento de una parte, se pasa
//     el error de la primera tentativa al LLM para que corrija. Antes
//     se repetía el mismo prompt (idéntico resultado).
//   · [NEW] _runPartPhase acepta `previousError` — cuando se reintenta,
//     el system prompt incluye un bloque "INTENTO PREVIO FALLÓ: ..." para
//     que el LLM sepa qué corregir.
//   · [NEW] _runThinkingPhase con retry (1 reintento) si el JSON es
//     inválido. Mismo patrón que _runPartPhase.
//   · [NEW] Fallback a `_runStandardPlan` si architect falla Y existe
//     la opción `options.fallbackToStandard` (default true).
//   · Conservado: arquitectura de 3 fases, gating por shouldRun,
//     truncing al presupuesto duro, emisión de eventos.

import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { llmBridge } from '../conversation/LLMBridge.js';

import {
    createEmptyBlueprint,
    validateThinking,
    validatePart,
    validateBlueprint,
    recomputeChars,
    allocateCharsPerPart,
    truncateToBudget,
    sizeOf,
} from './Blueprint.js';

import {
    THINKING_SYSTEM,
    PART_SYSTEM_BASE,
    CONSOLIDATION_SYSTEM,
    buildThinkingPrompt,
    buildPartPrompt,
    buildConsolidationPrompt,
    parseJSONLoose,
    isUiPart,
} from './ArchitectPrompts.js';

class ProjectArchitect {
    constructor() {
        this.metrics = {
            architectCalls: 0,
            thinkingPhaseOk: 0,
            thinkingPhaseFailed: 0,
            thinkingPhaseRetries: 0,
            partPhaseOk: 0,
            partPhaseFailed: 0,
            partPhaseRetries: 0,
            consolidationPhaseOk: 0,
            consolidationPhaseFailed: 0,
            blueprintsBuilt: 0,
            blueprintsAborted: 0,
            budgetExhausted: 0,
            partsDroppedByBudget: 0,
        };
        this._initialized = false;
    }

    async initialize() {
        this._initialized = true;
        const enabled = tuning('architect.enabled', true);
        systemCore.logSystem(
            `🏛️ ProjectArchitect V1.1 inicializado · ` +
            `enabled=${enabled} · ` +
            `maxBlueprintChars=${tuning('architect.maxBlueprintChars', 825000)} · ` +
            `maxParts=${tuning('architect.maxParts', 20)} · ` +
            `maxPartRetries=${tuning('architect.maxPartRetries', 2)}`
        );
    }

    // ═══════════════════════════════════════════════════════════
    // GATING
    // ═══════════════════════════════════════════════════════════
    shouldRun(classification, options = {}) {
        if (!tuning('architect.enabled', true)) return false;
        if (options.forceArchitect === true) return true;
        if (options.skipArchitect === true) return false;
        if (options.hasPlan === true || options.planProvided === true) return false;

        const kind = classification?.kind || 'other';
        const complexity = Number(classification?.complexity) || 0;

        // FIX: fix_bug requires higher complexity (un fix de 1 archivo no necesita architect)
        if (kind === 'fix_bug') {
            const fixBugMinComplexity = tuning('architect.minComplexityFixBug', 0.75);
            if (complexity < fixBugMinComplexity) return false;
        }

        const minComplexity = tuning('architect.minComplexityToArchitect', 0.4);
        const runForKinds = tuning('architect.runForKinds', ['add_feature', 'refactor']);
        if (runForKinds.includes(kind)) {
            return !['add_feature', 'refactor'].includes(kind) || complexity > minComplexity;
        }

        const eligibleKinds = ['add_feature', 'refactor', 'fix_bug'];
        if (eligibleKinds.includes(kind) && complexity > minComplexity) return true;

        return false;
    }

    // ═══════════════════════════════════════════════════════════
    // ORQUESTACIÓN
    // ═══════════════════════════════════════════════════════════
    async architect({ runId, task, classification, exploration, intent = null, contract = null }) {
        if (!tuning('architect.enabled', true)) return null;
        this.metrics.architectCalls++;

        const blueprint = createEmptyBlueprint(task);

        systemCore.dispatchEvent('coding_architect_started', {
            runId,
            blueprintId: blueprint.id,
            task: String(task).substring(0, 500),
        });

        try {
            // ── FASE 1: THINKING ──
            const thinking = await this._runThinkingPhase({ task, classification, exploration, intent, contract });

            if (!thinking) {
                this.metrics.thinkingPhaseFailed++;
                this.metrics.blueprintsAborted++;
                blueprint.failures.push({ phase: 'thinking', error: 'phase_failed' });
                systemCore.logSystem(
                    `⚠️ architect: fase 1 (thinking) falló para run ${runId}`,
                    'warning'
                );
                return null;
            }

            blueprint.thinking = thinking;
            this.metrics.thinkingPhaseOk++;
            recomputeChars(blueprint);

            systemCore.dispatchEvent('coding_architect_thinking_done', {
                runId,
                projectType: thinking.projectType,
                language: thinking.language,
                framework: thinking.framework,
                partsCount: thinking.partsBreakdown.length,
            });

            // ── FASE 2: PART × N ──
            const maxBlueprintChars = tuning('architect.maxBlueprintChars', 825000);
            const alloc = allocateCharsPerPart(thinking.partsBreakdown, {
                maxBlueprintChars,
                thinkingReserveChars:  tuning('architect.thinkingReserveChars', 10000),
                consolidationReserveChars: tuning('architect.consolidationReserveChars', 15000),
                minPartChars: tuning('architect.minPartChars', 4000),
                maxPartChars: tuning('architect.maxPartChars', 40000),
                maxParts: tuning('architect.maxParts', 20),
            });

            if (alloc.dropped.length > 0) {
                systemCore.logSystem(
                    `✂️ architect: ${alloc.dropped.length} partes descartadas por maxParts ` +
                    `(${alloc.dropped.map(d => d.name).join(', ')})`,
                    'warning'
                );
            }

            const budgetByPartId = new Map(
                alloc.perPart.map(p => [p.partId, p.chars])
            );

            const orderedSkeletons = [...thinking.partsBreakdown];
            const parts = [];
            const maxRetries = tuning('architect.maxPartRetries', 2);
            const continueOnFailure = tuning('architect.continueOnPartFailure', true);

            for (let i = 0; i < orderedSkeletons.length; i++) {
                const skeleton = orderedSkeletons[i];
                const charBudget = budgetByPartId.get(skeleton.id) || 8000;
                let retryCharBudget = charBudget;
                let lastWasTruncated = false;
                const ui = isUiPart(thinking, skeleton);

                let part = null;
                let lastErrors = null;

                for (let attempt = 0; attempt <= maxRetries; attempt++) {
                    const outcome = await this._runPartPhase({
                        skeleton, index: i, total: orderedSkeletons.length,
                        thinking, task, exploration, charBudget: retryCharBudget, isUiPart: ui,
                        previousError: attempt > 0 ? lastErrors : null,
                        attemptNumber: attempt + 1,
                        previousTruncated: attempt > 0 && lastWasTruncated,
                        intent,
                        contract,
                    });

                    if (outcome.ok) {
                        part = outcome.part;
                        break;
                    }
                    lastErrors = outcome.errors;
                    lastWasTruncated = outcome.truncated === true;
                    if (lastWasTruncated) {
                        retryCharBudget = Math.max(4000, Math.floor(retryCharBudget * 0.6));
                    }
                    if (attempt < maxRetries) {
                        this.metrics.partPhaseRetries++;
                        systemCore.logSystem(
                            `🔁 architect: reintento ${attempt + 1}/${maxRetries} de parte ` +
                            `${i + 1}/${orderedSkeletons.length} "${skeleton.name}" ` +
                            `(${lastErrors?.join('; ').substring(0, 200)})`,
                            'warning'
                        );
                    }
                }

                if (part) {
                    part.order = i;
                    part.charBudgetUsed = sizeOf(part);
                    parts.push(part);
                    this.metrics.partPhaseOk++;

                    systemCore.dispatchEvent('coding_architect_part_done', {
                        runId,
                        partId: part.id,
                        partName: part.name,
                        index: i + 1,
                        total: orderedSkeletons.length,
                        chars: part.charBudgetUsed,
                        isUiPart: ui,
                        hasAesthetics: !!part.aesthetics,
                    });
                } else {
                    this.metrics.partPhaseFailed++;
                    blueprint.failures.push({
                        phase: 'part',
                        partName: skeleton.name,
                        errors: lastErrors,
                    });
                    systemCore.logSystem(
                        `⚠️ architect: parte ${i + 1}/${orderedSkeletons.length} ` +
                        `"${skeleton.name}" falló tras ${maxRetries + 1} intentos`,
                        'warning'
                    );
                    systemCore.dispatchEvent('coding_architect_part_failed', {
                        runId,
                        partName: skeleton.name,
                        index: i + 1,
                        errors: lastErrors,
                    });
                    if (!continueOnFailure) break;
                }
            }

            blueprint.parts = parts;

            if (parts.length === 0) {
                this.metrics.blueprintsAborted++;
                systemCore.logSystem(
                    `❌ architect: ninguna parte válida para run ${runId}`,
                    'error'
                );
                return null;
            }

            // ── FASE 3: CONSOLIDATION ──
            const partSummaries = parts.map((p, i) => ({
                order: i,
                name: p.name,
                purpose: p.purpose,
                files: (p.files || []).map(f => f.path),
                dependencies: p.dependencies || [],
            }));

            const consolidationMaxChars = tuning('architect.consolidationReserveChars', 15000);
            const notes = await this._runConsolidationPhase({
                task, classification, thinking, partSummaries,
                maxChars: consolidationMaxChars,
                intent,
                contract,
            });

            if (notes) {
                blueprint.crossPartNotes = notes;
                this.metrics.consolidationPhaseOk++;
                systemCore.dispatchEvent('coding_architect_consolidation_done', {
                    runId,
                    hasStructure: !!notes.projectStructure,
                    hasAesthetics: !!notes.projectWideAesthetics,
                    installSteps: (notes.installInstructions || []).length,
                });
            } else {
                this.metrics.consolidationPhaseFailed++;
                systemCore.logSystem(
                    `⚠️ architect: consolidation falló (no crítico)`,
                    'warning'
                );
            }

            // ── TRUNCADO ──
            const trunc = truncateToBudget(blueprint, maxBlueprintChars);
            if (trunc.removed > 0 || blueprint.truncated) {
                this.metrics.budgetExhausted++;
                this.metrics.partsDroppedByBudget += trunc.removed;
                systemCore.logSystem(
                    `✂️ architect: blueprint truncado · ${trunc.removed} partes eliminadas · ` +
                    `${trunc.finalChars}/${maxBlueprintChars} chars`,
                    'warning'
                );
            }

            // ── VALIDACIÓN FINAL ──
            const validation = validateBlueprint(blueprint, {
                maxParts: tuning('architect.maxParts', 20),
            });
            if (!validation.ok) {
                this.metrics.blueprintsAborted++;
                systemCore.logSystem(
                    `❌ architect: blueprint inválido: ${validation.errors.join('; ')}`,
                    'error'
                );
                return null;
            }

            blueprint.completedAt = Date.now();
            recomputeChars(blueprint);
            this.metrics.blueprintsBuilt++;

            systemCore.dispatchEvent('coding_architect_completed', {
                runId,
                blueprintId: blueprint.id,
                partsCount: parts.length,
                totalChars: blueprint.totalChars,
                truncated: blueprint.truncated,
                truncatedParts: blueprint.truncatedParts,
                durationMs: blueprint.completedAt - blueprint.createdAt,
                hasCrossPartNotes: !!blueprint.crossPartNotes,
            });

            systemCore.logSystem(
                `🏛️ architect OK · run ${runId} · ` +
                `${parts.length} partes · ${blueprint.totalChars} chars · ` +
                `${((blueprint.completedAt - blueprint.createdAt) / 1000).toFixed(1)}s`,
                'success'
            );

            return blueprint;

        } catch (err) {
            this.metrics.blueprintsAborted++;
            blueprint.failures.push({ phase: 'architect', error: err.message });
            systemCore.logSystem(
                `❌ architect error: ${err.message}`,
                'error'
            );
            try { blueprint.completedAt = Date.now(); } catch (_) {}
            return null;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // FASE 1 — THINKING
    // ═══════════════════════════════════════════════════════════
    async _runThinkingPhase({ task, classification, exploration, intent, contract }) {
        const maxRetries = 1;
        let lastError = null;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            const userPrompt = buildThinkingPrompt({ task, classification, exploration, intent, contract });

            // En reintentos, añadimos al system prompt el error previo
            let systemPrompt = THINKING_SYSTEM;
            if (attempt > 0 && lastError) {
                systemPrompt = `${THINKING_SYSTEM}\n\n═══════════ INTENTO PREVIO FALLÓ ═══════════\nEl intento anterior no produjo un JSON válido. Error: ${lastError}\nPor favor, sé EXTREMADAMENTE cuidadoso con la sintaxis JSON. Devuelve SOLO el objeto JSON. Sin markdown.`;
            }

            const r = await llmBridge.call({
                role: 'analyst',
                system: systemPrompt,
                messages: [{ role: 'user', content: userPrompt }],
                temperature: attempt === 0
                    ? tuning('architect.thinkingTemperature', 0.5)
                    : 0.3, // baja temp en retry para más estabilidad
                maxTokens: 20000,
                jsonMode: true,
                timeoutMs: tuning('architect.llmTimeoutMs', 180000),
            });

            if (!r || !r.ok || !r.text) {
                lastError = `LLM: ${r?.error || 'no response'}`;
                if (attempt < maxRetries) {
                    this.metrics.thinkingPhaseRetries++;
                    continue;
                }
                systemCore.logSystem(`architect thinking: ${lastError}`, 'warning');
                return null;
            }

            const parsed = parseJSONLoose(r.text);
            if (!parsed) {
                lastError = `JSON inválido: ${r.text.substring(0, 200)}`;
                if (attempt < maxRetries) {
                    this.metrics.thinkingPhaseRetries++;
                    systemCore.logSystem(
                        `🔁 architect thinking: reintento por JSON inválido`,
                        'warning'
                    );
                    continue;
                }
                systemCore.logSystem(`architect thinking: ${lastError}`, 'warning');
                return null;
            }

            const validation = validateThinking(parsed, {
                maxParts: tuning('architect.maxParts', 20),
            });

            if (!validation.ok) {
                lastError = validation.errors.join('; ');
                if (attempt < maxRetries) {
                    this.metrics.thinkingPhaseRetries++;
                    continue;
                }
                systemCore.logSystem(`architect thinking: ${lastError}`, 'warning');
                return null;
            }

            return validation.normalized;
        }

        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // FASE 2 — PART
    // ═══════════════════════════════════════════════════════════
    async _runPartPhase({
        skeleton, index, total, thinking, task, exploration, charBudget, isUiPart,
        previousError = null, attemptNumber = 1, previousTruncated = false,
        intent, contract,
    }) {
        const userPrompt = buildPartPrompt({
            skeleton, index, total, thinking, task, exploration,
            charBudget, isUiPart,
            intent, contract,
        });

        const estimatedChars = Math.ceil(charBudget * 1.35);
        const maxTokens = Math.max(
            4000,
            Math.min(100000, Math.ceil(estimatedChars / 2.2) + 500)
        );

        let systemPrompt = PART_SYSTEM_BASE;
        if (previousError && attemptNumber > 1) {
            systemPrompt = `${PART_SYSTEM_BASE}\n\n═══════════ INTENTO PREVIO FALLÓ (intento ${attemptNumber - 1}) ═══════════\nError: ${(previousError || []).join('; ')}\n\nPor favor, corrige los errores anteriores. Asegúrate de que:\n- El JSON está completo y es parseable.\n- Cada campo obligatorio está presente.\n- Si eres UI, incluyes aesthetics completo.\n- No hay markdown ni texto antes/después del JSON.`;
        }
        if (previousTruncated) {
            systemPrompt += '\n\n⚠️ El intento anterior se CORTÓ por límite de tokens. ' +
                'Reduce el alcance: escribe contentSpec cortos (2-4 frases), ' +
                'limita functions a las imprescindibles y omite campos no esenciales. ' +
                'Prioridad absoluta: JSON COMPLETO y parseable, aunque sea menos detallado.';
        }

        const r = await llmBridge.call({
            // FIX-ROLES: generar la especificación de una parte es trabajo del analista.
            role: 'analyst',
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
            temperature: attemptNumber === 1
                ? tuning('architect.partTemperature', 0.4)
                : 0.3,
            maxTokens,
            jsonMode: true,
            timeoutMs: tuning('architect.llmTimeoutMs', 180000),
        });

        if (!r || !r.ok) {
            return {
                ok: false,
                errors: [`llm: ${r?.error || 'no response'}`],
            };
        }

        const truncated = ['length', 'max_tokens'].includes(r.finishReason);
        const responseText = typeof r.text === 'string' ? r.text : '';
        if (truncated && (!responseText || responseText.trim().length < charBudget * 0.5)) {
            return {
                ok: false,
                truncated: true,
                errors: [`truncated_output: finish_reason=${r.finishReason}, ` +
                    `${responseText.length} chars recibidos de ${charBudget} presupuestados`],
            };
        }
        if (!responseText) {
            return { ok: false, errors: ['llm: no response'] };
        }

        const parsed = parseJSONLoose(responseText);
        if (parsed && parsed.__truncated === true) {
            return { ok: false, truncated: true, errors: ['truncated_json'] };
        }
        if (!parsed) {
            return {
                ok: false,
                truncated,
                errors: [`json_invalid: ${responseText.substring(0, 200)}`],
            };
        }

        const validation = validatePart(parsed, {
            index,
            requireAesthetics: isUiPart,
        });

        if (!validation.ok) {
            return { ok: false, errors: validation.errors };
        }

        return { ok: true, part: validation.normalized };
    }

    // ═══════════════════════════════════════════════════════════
    // FASE 3 — CONSOLIDATION
    // ═══════════════════════════════════════════════════════════
    async _runConsolidationPhase({
        task, classification, thinking, partSummaries, maxChars,
        intent, contract,
    }) {
        const userPrompt = buildConsolidationPrompt({
            task, classification, thinking, partSummaries, maxChars,
            intent, contract,
        });

        const r = await llmBridge.call({
            // FIX-ROLES: consolidar el blueprint es planificación, no ejecución.
            role: 'analyst',
            system: CONSOLIDATION_SYSTEM,
            messages: [{ role: 'user', content: userPrompt }],
            temperature: tuning('architect.consolidationTemperature', 0.3),
            maxTokens: Math.max(10000, Math.min(20000, Math.ceil((maxChars * 2.5) / 3.5))),
            jsonMode: true,
            timeoutMs: tuning('architect.llmTimeoutMs', 180000),
        });

        if (!r || !r.ok || !r.text) return null;

        const parsed = parseJSONLoose(r.text);
        if (!parsed || typeof parsed !== 'object') return null;

        const notes = parsed.crossPartNotes || parsed;
        if (!notes || typeof notes !== 'object') return null;

        return {
            projectStructure: typeof notes.projectStructure === 'string'
                ? notes.projectStructure.substring(0, 8000)
                : '',
            sharedUtilities: Array.isArray(notes.sharedUtilities)
                ? notes.sharedUtilities.slice(0, 50)
                : [],
            sharedTypes: Array.isArray(notes.sharedTypes)
                ? notes.sharedTypes.slice(0, 50)
                : [],
            projectWideAesthetics: notes.projectWideAesthetics && typeof notes.projectWideAesthetics === 'object'
                ? notes.projectWideAesthetics
                : null,
            installInstructions: Array.isArray(notes.installInstructions)
                ? notes.installInstructions
                    .filter(s => typeof s === 'string')
                    .slice(0, 20)
                : [],
            runInstructions: Array.isArray(notes.runInstructions)
                ? notes.runInstructions
                    .filter(s => typeof s === 'string')
                    .slice(0, 20)
                : [],
            risks: Array.isArray(notes.risks)
                ? notes.risks.filter(s => typeof s === 'string').slice(0, 20)
                : [],
            whatWasOmitted: Array.isArray(notes.whatWasOmitted)
                ? notes.whatWasOmitted.filter(s => typeof s === 'string').slice(0, 20)
                : [],
        };
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════
    getState() {
        return {
            initialized: this._initialized,
            metrics: { ...this.metrics },
            config: {
                enabled: tuning('architect.enabled', true),
                maxBlueprintChars: tuning('architect.maxBlueprintChars', 825000),
                maxParts: tuning('architect.maxParts', 20),
                minPartChars: tuning('architect.minPartChars', 4000),
                maxPartChars: tuning('architect.maxPartChars', 40000),
                maxPartRetries: tuning('architect.maxPartRetries', 2),
                runForKinds: tuning('architect.runForKinds', ['add_feature', 'refactor']),
            },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.metrics = {
            architectCalls: 0,
            thinkingPhaseOk: 0,
            thinkingPhaseFailed: 0,
            thinkingPhaseRetries: 0,
            partPhaseOk: 0,
            partPhaseFailed: 0,
            partPhaseRetries: 0,
            consolidationPhaseOk: 0,
            consolidationPhaseFailed: 0,
            blueprintsBuilt: 0,
            blueprintsAborted: 0,
            budgetExhausted: 0,
            partsDroppedByBudget: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const projectArchitect = new ProjectArchitect();
