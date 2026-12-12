// src/coding/EditPlanner.js
// V2.6 — Production hardening: path safety + cwd validation + retry.
//
// CAMBIOS V2.6 (respecto a V2.5):
//   · [SECURITY] `_isPathSafe()` endurecido:
//       - Normaliza Unicode NFKC (bloquea "..∕.." con slash fullwidth).
//       - Decodifica percent-encoding una vez (bloquea "%2e%2e%2f").
//       - Rechaza caracteres de control (\x00-\x1f, \x7f).
//       - Rechaza letras de unidad Windows ("C:\", "C:/", "c:").
//       - Rechaza CUALQUIER segmento ".." tras normalizar separadores.
//     Antes: "..∕..", "%2e%2e%2f", "C:\Windows" pasaban el check.
//   · [SECURITY] `_validateStep()` valida `step.cwd` en `kind === 'shell'`
//     con `_isPathSafe()`. Antes el LLM podía proponer `cwd: "../../../etc"`
//     y consumir iteraciones hasta que `sandbox.resolvePath` lo rechazara
//     en ejecución. Ahora se filtra en el plan.
//   · [NEW] `_normalizePathInput(p)` — Unicode NFKC + decodeURIComponent
//     + normalización de separadores. Exportado en `__testing`.
//   · [FIX] `_callLLMForPlan()` retry con double-tokens: si el intento 1
//     terminó truncado (`finishReason === 'length'`), el retry duplica
//     `maxTokens` Y sube `timeoutMs` × 1.5. Antes con mismo timeout
//     volvía a truncar.
//   · [NEW] `lastBadResponse.finishReason` — registra por qué falló el
//     intento 1 (length/timeout/parse).
//   · [NEW] Logging estructurado con prefijo `[planner]` en:
//     plan_created, part_plan_created, replan_created, rejection.
//   · [NEW] `__testing` export con helpers para tests.
//   · Conservado V2.5: WRITE_KINDS (write_test, docs, perf), projectContext,
//     file-listing, edit-rescue, path-validation en read/edit/write/delete,
//     context injection.

import fs from 'fs';
import path from 'path';
import { systemCore } from '../core/AgentCore.js';
import { projectManager } from '../core/ProjectManager.js';
import { tuning } from '../config/tuning.js';
import { llmBridge } from '../conversation/LLMBridge.js';
import { contextWindow } from './ContextWindow.js';
import { projectMemory } from './ProjectMemory.js';
import { formatPartForPrompt } from './Blueprint.js';
import { createSystemPrompts, MAX_FILES_IN_PROMPT } from './prompting/SystemPrompts.js';
import { parseJSONAggressive as _parseJSONAggressive, _extractJSONCandidate, _repairCommonJSONIssues } from './parsing/PlanParser.js';
import {
    validatePlan, validateStep, _validateStepsHaveWrites,
    _isPathSafe, _normalizePathInput, WRITE_KINDS, WRITE_STEPS, MUTATING_STEPS,
} from './parsing/PlanValidator.js';
import { toPublicUrl } from './MediaUrls.js';
import { readFileSafe, statFile } from './sandbox.js';  // FIX-W
import { detectLanguageProfiles } from './LanguageProfiles.js';
import { buildPerspectiveBlock } from './RepairPerspectives.js';
import { projectManifest } from './ProjectManifest.js';
import { proactiveCritic } from './ProactiveCritic.js';
import { predictImpact } from './ChangeImpactPredictor.js';
import { createRepairContract } from './RepairContract.js';

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    try {
        systemCore.logSystem(`[planner] ${msg}`, level);
    } catch (_) {}
}

class EditPlanner {
    constructor() {
        this.metrics = {
            plansRequested: 0,
            plansValid: 0,
            plansRejected: 0,
            replansRequested: 0,
            parseErrors: 0,
            parseRetriesSucceeded: 0,
            parseRetriesWithDoubleTokens: 0,
            truncatedResponses: 0,
            partPlansRequested: 0,
            partPlansValid: 0,
            partPlansRejected: 0,
            partPlansNoWriteRejected: 0,
            replansNoWriteRejected: 0,
            plansRejectedByKind: {},
            stepsSkipped: 0,
            stepsSkippedUnsafePath: 0,
            stepsSkippedUnsafeCwd: 0,   // V2.6
            stepsRescued: 0,
            contextInjections: 0,
            lastBadResponse: null,
        };
        this._initialized = false;
        this.systemPrompts = createSystemPrompts({
            tuning, contextWindow, projectMemory, projectManager, readFileSafe, statFile,
            formatPartForPrompt, toPublicUrl, detectLanguageProfiles,
            getProjectRootSafe: () => getProjectRootSafe(),
            getContract: () => this._activeContract || null,
        });
    }

    setActiveContract(contract) {
        this._activeContract = contract || null;
    }

    async initialize() {
        this._initialized = true;
        _log('info',
            `EditPlanner V2.6 inicializado · ` +
            `maxPlanTokens=${tuning('planner.maxPlanTokens', 40000)} · ` +
            `edit-rescue=ON · file-listing=ON · parse-retry=ON · ` +
            `path-validation=ON (hardened) · cwd-validation=ON · ` +
            `write-test-aware=ON`
        );
    }

    _parsePlan(text) {
        return _parseJSONAggressive(text);
    }

    _validatePlan(parsed, classification = {}, options = {}) {
        return validatePlan(parsed, classification, options, { metrics: this.metrics, tuning, log: _log });
    }

    _validateStep(step, index) {
        return validateStep(step, index, { metrics: this.metrics });
    }

    _reviewPlan(task, steps, projectContext = null) {
        const projectRoot = projectContext?.projectRoot
            || (projectManager.isInitialized?.() ? projectManager.getActiveRoot?.() : null)
            || null;
        const projectId = projectManager.isInitialized?.()
            ? projectManager.getActiveId?.()
            : null;
        let critic = { blocked: [], warnings: [] };
        try {
            critic = proactiveCritic.reviewPlan?.({ task, steps, projectRoot })
                || { blocked: [], warnings: [] };
        } catch (error) {
            _log('warn', `_reviewPlan: crítico proactivo falló (${error.message}); se continúa`);
            critic = { blocked: [], warnings: [`crítico no disponible: ${error.message}`] };
        }
        if (critic.blocked?.length) {
            return { ok: false, error: 'plan bloqueado por crítico', blocked: critic.blocked, warnings: critic.warnings || [] };
        }

        let contracts = null;
        try {
            contracts = projectManifest.getContracts?.(projectId, projectRoot);
        } catch (error) {
            _log('warn', `_reviewPlan: contratos no disponibles (${error.message})`);
        }
        const contractCheck = { ok: true, violations: [], contractsAvailable: Boolean(contracts) };
        if (contracts?.forbiddenDeps?.length) {
            for (const step of steps) {
                const content = String(step.content || step.code || '');
                const forbidden = contracts.forbiddenDeps.filter(dep => content.includes(dep));
                if (forbidden.length) {
                    contractCheck.ok = false;
                    contractCheck.violations.push({
                        path: step.path || null,
                        dependencies: forbidden,
                    });
                }
            }
        }
        let files = [];
        try {
            files = [...new Set(steps
                .filter(step => MUTATING_STEPS.has(step.kind))
                .map(step => step.path)
                .filter(Boolean))];
        } catch (error) {
            _log('warn', `_reviewPlan: no se pudo derivar la lista de archivos (${error.message})`);
        }

        let impact = [];
        try {
            impact = projectRoot ? predictImpact(projectRoot, files) : [];
        } catch (error) {
            _log('warn', `_reviewPlan: predictor de impacto falló (${error.message})`);
        }
        const repairContract = createRepairContract({
            description: task,
            files,
            createdBy: 'EditPlanner',
        });
        repairContract.solution.proposed = steps;
        repairContract.solution.contractCheck = contractCheck;
        return {
            ok: true,
            warnings: critic.warnings || [],
            impact,
            contractCheck,
            repairContract,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // LLAMADA LLM CON RETRY Y DOUBLE-TOKENS
    // ═══════════════════════════════════════════════════════════

    async _callLLMForPlan({
        system, user, label = 'plan', maxTokens = null, timeoutMs = null, mode = 'create',
    }) {
        const PLAN_ROLE = 'analyst';
        if (PLAN_ROLE === 'executor') {
            _log('error', `EditPlanner: role de planificación incorrecto (executor) en "${label}"`);
        }
        const maxTokensFinal = maxTokens || tuning('planner.maxPlanTokens', 40000);
        const timeoutFinal = timeoutMs || tuning('llm.timeoutMs', 90000);

        const tryOnce = async (attempt, overrideMaxTokens = null, overrideTimeoutMs = null) => {
            const effectiveMaxTokens = overrideMaxTokens || maxTokensFinal;
            const effectiveTimeoutMs = overrideTimeoutMs || timeoutFinal;

            const baseSystem = system;
            const systemPrompt = attempt === 0
                ? baseSystem
                : `${baseSystem}\n\n⚠️ ATENCIÓN: el intento anterior NO devolvió JSON válido. ` +
                  `Esta vez DEVUELVE EXCLUSIVAMENTE el objeto JSON completo. Sin markdown, ` +
                  `sin \`\`\`, sin texto antes ni después. Asegúrate de que TODAS las comillas ` +
                  `y llaves estén correctamente cerradas.`;

            const temperature = attempt === 0
                ? (mode === 'edit'
                    ? tuning('llm.temperatureEdit', 0.2)
                    : tuning('llm.temperaturePlan', 0.3))
                : 0.1;

            let r = null;
            try {
                // FIX-ROLES: la planificación NO es ejecución; la hace el analista.
                r = await llmBridge.call({
                    role: PLAN_ROLE,
                    system: systemPrompt,
                    messages: [{ role: 'user', content: user }],
                    temperature,
                    maxTokens: effectiveMaxTokens,
                    jsonMode: true,
                    timeoutMs: effectiveTimeoutMs,
                });
            } catch (err) {
                return { ok: false, error: `LLM throw: ${err.message}`, attempt };
            }

            if (!r || !r.ok || !r.text) {
                return {
                    ok: false,
                    error: `LLM error: ${r?.error || 'no response'}`,
                    attempt,
                    finishReason: r?.finishReason || null,
                };
            }

            if (r.finishReason === 'length') {
                this.metrics.truncatedResponses++;
                _log('warn',
                    `${label}: respuesta truncada por maxTokens=${effectiveMaxTokens} ` +
                    `(intento ${attempt + 1})`
                );
            }

            const parsed = this._parsePlan(r.text);
            if (parsed.ok) {
                return { ok: true, parsed: parsed.data, llmResult: r, attempt };
            }

            this.metrics.parseErrors++;
            this.metrics.lastBadResponse = {
                label,
                at: Date.now(),
                finishReason: r.finishReason || null,
                textSnippet: String(r.text).substring(0, 500),
                parseStage: parsed.stage || null,
                parseError: parsed.error || null,
            };

            _log('warn',
                `${label}: JSON inválido (intento ${attempt + 1}, etapa=${parsed.stage}, ` +
                `error=${parsed.error}). Primeros 200: ${String(r.text).substring(0, 200)}`
            );

            return {
                ok: false,
                error: `JSON inválido (${parsed.stage}): ${parsed.error}`,
                attempt,
                finishReason: r.finishReason || null,
            };
        };

        const attempt1 = await tryOnce(0);
        if (attempt1.ok) {
            return { ...attempt1, retried: false };
        }

        // V2.6: si el intento 1 fue truncado por maxTokens, duplicar
        // budget Y subir timeout × 1.5 (respuestas truncadas suelen ser
        // largas → más tiempo de generación).
        const wasTruncated = attempt1.finishReason === 'length';
        const retryMaxTokens = wasTruncated
            ? Math.min(tuning('llm.maxResponseTokens', 100000), maxTokensFinal * 2)
            : maxTokensFinal;
        const retryTimeout = wasTruncated ? Math.floor(timeoutFinal * 1.5) : timeoutFinal;

        if (wasTruncated) {
            this.metrics.parseRetriesWithDoubleTokens++;
            _log('info',
                `${label}: retry con maxTokens×2 (${maxTokensFinal} → ${retryMaxTokens}) ` +
                `y timeout×1.5 (${timeoutFinal} → ${retryTimeout})`
            );
        }

        const attempt2 = await tryOnce(1, retryMaxTokens, retryTimeout);
        if (attempt2.ok) {
            this.metrics.parseRetriesSucceeded++;
            _log('info', `${label}: retry exitoso (JSON válido en intento 2)`);
            return { ...attempt2, retried: true };
        }

        return {
            ok: false,
            error: `2 intentos fallidos. Último: ${attempt2.error}`,
            retried: true,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // PLAN
    // ═══════════════════════════════════════════════════════════
    async plan({
        task, classification, exploration, projectContext = null,
        relevantFiles = null, mediaAssets = null, mode = 'create',
    }) {
        this.metrics.plansRequested++;

        if (!task || typeof task !== 'string') {
            this.metrics.plansRejected++;
            return { steps: [], confidence: 0, reasoning: 'task vacía' };
        }

        const systemPrompt = this._buildSystemPrompt(mode);
        // FIX-TDZ-FINAL: diagnosis ANTES de usar en _buildUserPrompt
        let diagnosis = null;
        try {
            const _diagProj = contextWindow.get('diagnosis:projectId');
            const _curProj = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            const _diagProjStr = _diagProj || null;
            const _curProjStr = String(_curProj || '_no_project_');
            const _sameProj = !_diagProjStr || _diagProjStr === _curProjStr;
            if (_sameProj) {
                const _d = contextWindow.get('diagnosis:latest');
                if (_d) diagnosis = typeof _d === 'string' ? JSON.parse(_d) : _d;
            } else {
                contextWindow.remove('diagnosis:latest');
                contextWindow.remove('diagnosis:projectId');
            }
        } catch (_) {}
        let userPrompt = this._buildUserPrompt({
            task, classification, exploration, diagnosis, mediaAssets,
            framework: projectContext?.manifest?.framework || exploration?.framework || '',
            projectType: projectContext?.manifest?.projectType || exploration?.projectType || '',
        });

        if (mode === 'edit' && projectContext) {
            const profileContext = this.systemPrompts.polyglotContext(projectContext);
            if (profileContext) userPrompt = `${profileContext}\n\n${userPrompt}`;
            try {
                const { projectContextLoader } = await import('./ProjectContextLoader.js');
                const contextBlock = projectContextLoader.formatContextBlock(projectContext, {
                    mode: 'edit',
                    relevantFiles: relevantFiles || null,
                    maxLength: 4000,
                });
                if (contextBlock && contextBlock.trim().length > 0) {
                    userPrompt = contextBlock + '\n\n' + userPrompt;
                    this.metrics.contextInjections++;
                }
            } catch (err) {
                _log('warn', `no pude formatear context block: ${err.message}`);
            }
        }


        const callResult = await this._callLLMForPlan({
            system: systemPrompt,
            user: userPrompt,
            label: mode === 'edit' ? 'plan(edit)' : 'plan',
            mode,
        });

        if (!callResult.ok) {
            this.metrics.plansRejected++;
            _log('warn', `plan rechazado: ${callResult.error}`);
            return {
                steps: [], confidence: 0,
                reasoning: callResult.error,
            };
        }

        const validated = this._validatePlan(callResult.parsed, classification || {}, {
            skipWriteRequirement: false,
            contextLabel: 'plan',
        });

        if (validated.warnings && validated.warnings.length > 0) {
            _log('warn',
                `plan: ${validated.warnings.length} warning(s) · ` +
                validated.warnings.slice(0, 5).join(' | ')
            );
        }

        if (!validated.ok) {
            this.metrics.plansRejected++;
            const kind = classification?.kind || 'unknown';
            this.metrics.plansRejectedByKind[kind] =
                (this.metrics.plansRejectedByKind[kind] || 0) + 1;
            _log('warn', `plan rechazado (kind=${kind}): ${validated.error}`);
            return { steps: [], confidence: 0, reasoning: `Plan inválido: ${validated.error}` };
        }

        const review = this._reviewPlan(task, validated.steps, projectContext);
        if (!review.ok) {
            this.metrics.plansRejected++;
            return { steps: [], confidence: 0, reasoning: review.error, blocked: review.blocked };
        }

        this.metrics.plansValid++;
        _log('info',
            `plan OK · ${validated.steps.length} steps · ` +
            `conf=${Number(validated.confidence || 0).toFixed(2)} · ` +
            `mode=${mode}`
        );

        // FIX-LOG-PLAN: loggear kinds del plan
        try {
            const _kinds = validated.steps.map(s => s.kind + (s.path ? ':' + s.path : ''));
            _log('info', '[FIX-LOG-PLAN] steps = [' + _kinds.join(', ') + ']');
        } catch (_) {}

        return {
            steps: validated.steps,
            confidence: validated.confidence,
            reasoning: validated.reasoning || '',
            warnings: [...(validated.warnings || []), ...(review.warnings || [])],
            skipped: validated.skipped || [],
            impact: review.impact,
            contractCheck: review.contractCheck,
            repairContract: review.repairContract,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // FIX-AUTOFIX: planFromPrompt — plan custom para AutoFixer.
    // ═══════════════════════════════════════════════════════════
    async planFromPrompt({ system, user, label = 'custom', mode = 'edit' }) {
        if (!user || typeof user !== 'string') {
            return { steps: [], confidence: 0, reasoning: 'user prompt vacío' };
        }
        const callResult = await this._callLLMForPlan({
            system: system || this._buildSystemPrompt(mode),
            user,
            label,
            mode,
        });
        if (!callResult.ok) {
            _log('warn', `${label}: ${callResult.error}`);
            return { steps: [], confidence: 0, reasoning: callResult.error };
        }
        const validated = this._validatePlan(callResult.parsed, { kind: 'fix_bug' }, {
            skipWriteRequirement: true,
            contextLabel: label,
        });
        if (!validated.ok) {
            _log('warn', `${label}: plan inválido (${validated.error})`);
            return {
                steps: [], confidence: 0,
                reasoning: validated.error,
                warnings: validated.warnings || [],
            };
        }
        const review = this._reviewPlan(user, validated.steps);
        if (!review.ok) {
            return { steps: [], confidence: 0, reasoning: review.error, blocked: review.blocked };
        }
        _log('info', `${label}: ${validated.steps.length} steps (conf=${Number(validated.confidence).toFixed(2)})`);
        return {
            steps: validated.steps,
            confidence: validated.confidence,
            reasoning: validated.reasoning || '',
            warnings: [...(validated.warnings || []), ...(review.warnings || [])],
            impact: review.impact,
            contractCheck: review.contractCheck,
            repairContract: review.repairContract,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // REPLAN
    // ═══════════════════════════════════════════════════════════
    async replan({
        task, failedStep, error, exploration,
        userAnswers = [], remainingSteps = null,
        isUserAnswerReplan = false,
        previousAttempts = [],
        perspective = null,
        mediaAssets = null,
    }) {
        this.metrics.replansRequested++;

        // FIX-REF: leer diagnosis del contextWindow antes de construir el prompt
        let diagnosis = null;
        try {
            const _diagProj = contextWindow.get('diagnosis:projectId');
            const _curProj = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            const _diagProjStr = _diagProj || null;
            const _curProjStr = String(_curProj || '_no_project_');
            const _sameProj = !_diagProjStr || _diagProjStr === _curProjStr;
            if (_sameProj) {
                const _d = contextWindow.get('diagnosis:latest');
                if (_d) diagnosis = typeof _d === 'string' ? JSON.parse(_d) : _d;
            } else {
                contextWindow.remove('diagnosis:latest');
                contextWindow.remove('diagnosis:projectId');
            }
        } catch (_) {}

        const systemPrompt = this._buildSystemPrompt('create');
        const userPrompt = this._buildReplanPrompt({
            task, failedStep, error, exploration,
            userAnswers, remainingSteps, isUserAnswerReplan,
            diagnosis,   // ← FIX-REF: pasar diagnosis
            previousAttempts,
            perspective,
            mediaAssets,
            framework: exploration?.framework || '',
            projectType: exploration?.projectType || '',
        });

        const callResult = await this._callLLMForPlan({
            system: systemPrompt,
            user: userPrompt,
            label: 'replan',
            mode: 'create',
        });

        if (!callResult.ok) {
            _log('warn', `replan rechazado: ${callResult.error}`);
            return { steps: [], confidence: 0, reasoning: callResult.error };
        }

        const validated = this._validatePlan(callResult.parsed, { kind: 'refactor' }, {
            skipWriteRequirement: true,
            requireMutation: true,
            contextLabel: 'replan',
        });

        if (validated.warnings && validated.warnings.length > 0) {
            _log('warn',
                `replan: ${validated.warnings.length} warning(s) · ` +
                validated.warnings.slice(0, 5).join(' | ')
            );
        }

        if (!validated.ok) {
            if (validated.code === 'mutation_required') {
                this.metrics.replansNoWriteRejected++;
                _log('warn',
                    `replan RECHAZADO: sin steps que modifiquen estado ` +
                    `(failedStep=${failedStep?.kind || '?'})`
                );
                return { steps: [], confidence: 0, reasoning: 'Replan sin steps de modificación' };
            }
            _log('warn', `replan inválido: ${validated.error}`);
            return { steps: [], confidence: 0, reasoning: `Replan inválido: ${validated.error}` };
        }

        if (!_validateStepsHaveWrites(validated.steps, MUTATING_STEPS)) {
            this.metrics.replansNoWriteRejected++;
            _log('warn',
                `replan RECHAZADO: sin steps que modifiquen estado ` +
                `(failedStep=${failedStep?.kind || '?'})`
            );
            return { steps: [], confidence: 0, reasoning: 'Replan sin steps de modificación' };
        }

        const review = this._reviewPlan(task, validated.steps);
        if (!review.ok) {
            return { steps: [], confidence: 0, reasoning: review.error, blocked: review.blocked };
        }

        _log('info',
            `replan OK · ${validated.steps.length} steps · ` +
            `trigger=${isUserAnswerReplan ? 'user_answer' : 'failure'}`
        );

        // FIX-LOG-PLAN: loggear kinds del plan
        try {
            const _kinds = validated.steps.map(s => s.kind + (s.path ? ':' + s.path : ''));
            _log('info', '[FIX-LOG-PLAN] steps = [' + _kinds.join(', ') + ']');
        } catch (_) {}

        let finalSteps = validated.steps;

        // FIX-REPLAN: segunda barrera contra task_done cuando hay pasos restantes.
        if (Array.isArray(remainingSteps) && remainingSteps.length > 0) {
            finalSteps = finalSteps.filter(step => step.kind !== 'task_done');
        }

        return {
            steps: finalSteps,
            confidence: validated.confidence,
            reasoning: validated.reasoning || '',
            warnings: [...(validated.warnings || []), ...(review.warnings || [])],
            skipped: validated.skipped || [],
            impact: review.impact,
            contractCheck: review.contractCheck,
            repairContract: review.repairContract,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // PLAN FOR PART
    // ═══════════════════════════════════════════════════════════
    async planForPart({
        part, blueprint, task, exploration, projectContext = null,
        mediaAssets = null, mode = 'create',
    }) {
        this.metrics.partPlansRequested++;

        if (!part || !blueprint) {
            this.metrics.partPlansRejected++;
            return { steps: [], confidence: 0, reasoning: 'part o blueprint faltante' };
        }

        // FIX-REF: leer diagnosis ANTES de construir el prompt (antes estaba después y no se usaba)
        let diagnosisForPart = null;
        try {
            const _diagProj = contextWindow.get('diagnosis:projectId');
            const _curProj = projectManager.isInitialized?.() ? projectManager.getActiveId() : null;
            const _diagProjStr = _diagProj || null;
            const _curProjStr = String(_curProj || '_no_project_');
            const _sameProj = !_diagProjStr || _diagProjStr === _curProjStr;
            if (_sameProj) {
                const rawDiag2 = contextWindow.get('diagnosis:latest');
                if (rawDiag2) diagnosisForPart = typeof rawDiag2 === 'string' ? JSON.parse(rawDiag2) : rawDiag2;
            } else {
                contextWindow.remove('diagnosis:latest');
                contextWindow.remove('diagnosis:projectId');
            }
        } catch (_) { diagnosisForPart = null; }

        const systemPrompt = this._buildPartSystemPrompt(part, mode);
        let userPrompt = this._buildPartUserPrompt({
            part, blueprint, task, exploration,
            diagnosis: diagnosisForPart,   // ← FIX-REF: pasar diagnosis
            mediaAssets,
        });

        if (mode === 'edit' && projectContext) {
            const profileContext = this.systemPrompts.polyglotContext(projectContext);
            if (profileContext) userPrompt = `${profileContext}\n\n${userPrompt}`;
            try {
                const { projectContextLoader } = await import('./ProjectContextLoader.js');
                const relevantFiles = projectContextLoader.findRelevantFiles(
                    projectContext,
                    `${part.name || ''} ${part.purpose || ''}`,
                    { max: 20 }
                );
                const contextBlock = projectContextLoader.formatContextBlock(projectContext, {
                    mode: 'edit',
                    relevantFiles,
                    maxLength: 4000,
                });
                if (contextBlock && contextBlock.trim().length > 0) {
                    userPrompt = contextBlock + '\n\n' + userPrompt;
                    this.metrics.contextInjections++;
                }
            } catch (err) {
                _log('warn', `no pude formatear context block (part): ${err.message}`);
            }
        }

        const callResult = await this._callLLMForPlan({
            system: systemPrompt,
            user: userPrompt,
            label: `planForPart:${part.name}`,
            maxTokens: tuning('planner.maxPlanTokens', 40000),
            timeoutMs: tuning('llm.timeoutMs', 90000),
            mode,
        });

        if (!callResult.ok) {
            this.metrics.partPlansRejected++;
            _log('error', `planForPart "${part.name}": ${callResult.error}`);
            return {
                steps: [], confidence: 0,
                reasoning: callResult.error,
            };
        }

        const validated = this._validatePlan(callResult.parsed, { kind: 'add_feature' }, {
            skipWriteRequirement: false,
            contextLabel: `part:${part.name}`,
        });

        if (validated.warnings && validated.warnings.length > 0) {
            _log('warn',
                `planForPart "${part.name}": ${validated.warnings.length} ` +
                `warning(s) · ${validated.warnings.slice(0, 3).join(' | ')}`
            );
        }

        if (!validated.ok) {
            this.metrics.partPlansRejected++;
            _log('warn',
                `planForPart "${part.name}" inválido: ${validated.error}`
            );
            return {
                steps: [], confidence: 0,
                reasoning: `Plan inválido: ${validated.error}`,
            };
        }

        if (!_validateStepsHaveWrites(validated.steps, MUTATING_STEPS)) {
            this.metrics.partPlansNoWriteRejected++;
            _log('warn',
                `planForPart "${part.name}": sin steps de modificación (solo reads/task_done)`
            );
            return {
                steps: [], confidence: 0,
                reasoning: 'Parte sin steps de modificación (solo reads/task_done)',
            };
        }

        const review = this._reviewPlan(task || part.name, validated.steps, projectContext);
        if (!review.ok) {
            this.metrics.partPlansRejected++;
            return { steps: [], confidence: 0, reasoning: review.error, blocked: review.blocked };
        }

        this.metrics.partPlansValid++;
        _log('info',
            `planForPart OK · "${part.name}" · ${validated.steps.length} steps`
        );

        // FIX-LOG-PLAN: loggear kinds del plan
        try {
            const _kinds = validated.steps.map(s => s.kind + (s.path ? ':' + s.path : ''));
            _log('info', '[FIX-LOG-PLAN] steps = [' + _kinds.join(', ') + ']');
        } catch (_) {}

        return {
            steps: validated.steps,
            confidence: validated.confidence,
            reasoning: validated.reasoning || '',
            warnings: [...(validated.warnings || []), ...(review.warnings || [])],
            skipped: validated.skipped || [],
            impact: review.impact,
            contractCheck: review.contractCheck,
            repairContract: review.repairContract,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // VALIDADOR
    // ═══════════════════════════════════════════════════════════
    // PROMPTS
    _buildSystemPrompt(...args) { return this.systemPrompts._buildSystemPrompt(...args); }
    _buildUserPrompt(...args) { return this.systemPrompts._buildUserPrompt(...args); }
    _buildReplanPrompt(...args) { return this.systemPrompts._buildReplanPrompt(...args); }
    _buildPartSystemPrompt(...args) { return this.systemPrompts._buildPartSystemPrompt(...args); }
    _buildPartUserPrompt(...args) { return this.systemPrompts._buildPartUserPrompt(...args); }
    _getExistingFilesList(...args) { return this.systemPrompts._getExistingFilesList(...args); }

    // ═══════════════════════════════════════════════════════════
    // ESTADO
    // ═══════════════════════════════════════════════════════════
    getState() {
        return {
            initialized: this._initialized,
            config: {
                maxPlanTokens: tuning('planner.maxPlanTokens', 40000),
                maxStepsPerPlan: tuning('planner.maxStepsPerPlan', 50),
                editRescue: true,
                fileListing: true,
                parseRetry: true,
                contextInjection: true,
                pathValidation: 'hardened',
                cwdValidation: true,
                writeKindAware: true,
                maxFilesInPrompt: MAX_FILES_IN_PROMPT,
            },
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.metrics = {
            plansRequested: 0,
            plansValid: 0,
            plansRejected: 0,
            replansRequested: 0,
            parseErrors: 0,
            parseRetriesSucceeded: 0,
            parseRetriesWithDoubleTokens: 0,
            truncatedResponses: 0,
            partPlansRequested: 0,
            partPlansValid: 0,
            partPlansRejected: 0,
            partPlansNoWriteRejected: 0,
            replansNoWriteRejected: 0,
            plansRejectedByKind: {},
            stepsSkipped: 0,
            stepsSkippedUnsafePath: 0,
            stepsSkippedUnsafeCwd: 0,
            stepsRescued: 0,
            contextInjections: 0,
            lastBadResponse: null,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

function getProjectRootSafe() {
    try {
        if (projectManager?.isInitialized?.()) {
            const root = projectManager.getActiveRoot();
            if (root) return root;
        }
    } catch (err) {
        _log('warn', `no se pudo obtener el root del proyecto activo: ${err.message}`);
    }
    try {
        return path.resolve(process.cwd(), 'workspace');
    } catch (_) {
        return '(workspace)';
    }
}

export const editPlanner = new EditPlanner();

export const __testing = {
    _parseJSONAggressive,
    _extractJSONCandidate,
    _repairCommonJSONIssues,
    _isPathSafe,
    _normalizePathInput,
    _validateStepsHaveWrites,
    WRITE_KINDS,
    WRITE_STEPS,
    MUTATING_STEPS,
    MAX_FILES_IN_PROMPT,
};
