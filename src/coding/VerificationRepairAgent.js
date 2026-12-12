import { tuning } from '../config/tuning.js';
import { systemCore } from '../core/AgentCore.js';
import { editPlanner } from './EditPlanner.js';
import { readFileSafe, getProjectRoot } from './sandbox.js';
import { buildFailureExplanation, nextPerspective } from './RepairPerspectives.js';
import { reasoningTrace, STEP_TYPES } from '../core/ReasoningTrace.js';
import { blackboard } from '../core/Blackboard.js';
import { createRepairContract, REPAIR_STATES } from './RepairContract.js';

class VerificationRepairAgent {
    constructor() {
        this.metrics = {
            investigations: 0,
            fixed: 0,
            failed: 0,
            iterations: 0,
            commandsRun: 0,
        };
    }

    _readStep(step, projectRoot) {
        try {
            return readFileSafe(step.path, { maxBytes: 200000, root: projectRoot });
        } catch (error) {
            if (error?.code !== 'invalid_root') throw error;
            // El run apunta a otro proyecto que el activo: no es "no existe".
            return readFileSafe(step.path, { maxBytes: 200000 });
        }
    }

    _trace(run, type, label, input, output, confidence = null) {
        if (!run?.traceId) return;
        try {
            reasoningTrace.beginStep(run.traceId, { type, label, input });
            reasoningTrace.endStep(run.traceId, { output, confidence });
        } catch (_) {}
    }

    async investigate(options = {}) {
        const {
            run,
            projectRoot,
            scope = 'both',
            initialOutput = '',
            recheck,
            executor,
            onEvent = () => {},
        } = options;
        const maxAttempts = Math.max(
            1,
            Math.floor(Number(options.maxAttempts ?? tuning('verifier.investigation.maxAttempts', 6)) || 6)
        );
        const perspectiveLadder = options.perspectiveLadder ??
            tuning('verifier.investigation.perspectiveLadder', true);
        const maxPerspectiveLevel = Math.max(
            0,
            Math.floor(Number(
                options.maxPerspectiveLevel ??
                tuning('verifier.investigation.maxPerspectiveLevel', 5)
            ) || 0)
        );

        if (!run || !projectRoot || typeof recheck !== 'function' || typeof executor !== 'function') {
            return { ok: false, reason: 'invalid_args', attempts: 0, history: [], wasFixed: false };
        }

        const repairContract = run.repairContract || createRepairContract({
            description: run.task || '',
            files: (run.editsApplied || []).map(edit => edit.path).filter(Boolean),
            createdBy: 'VerificationRepairAgent',
        });
        run.repairContract = repairContract;
        repairContract.reasoning.evidence.push({
            source: 'initial_verification',
            text: String(initialOutput || '').substring(0, 2000),
            at: Date.now(),
        });
        this.metrics.investigations++;
        const history = [];
        const readHistory = [];
        let lastOutput = String(initialOutput || '');
        let lastSignature = this._signature({ output: lastOutput });
        let stuckCount = 0;
        let emptyPlanStreak = 0;
        const maxEmptyPlans = 2;
        let perspectiveLevel = 0;
        let noConvergence = false;
        let stopReason = null;

        onEvent('run_investigating', {
            runId: run.id,
            scope,
            label: `Investigando ${scope}`,
            at: Date.now(),
        });

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            this.metrics.iterations++;
            const perspective = perspectiveLadder
                ? nextPerspective({
                    level: perspectiveLevel,
                    history,
                    maxLevel: maxPerspectiveLevel,
                })
                : null;
            if (perspective) perspectiveLevel = perspective.level;

            let plan;
            try {
                plan = await editPlanner.planFromPrompt({
                    system: this._systemPrompt(scope),
                    user: this._buildPrompt({
                        run, scope, output: lastOutput, readHistory, history, perspective,
                    }),
                    label: `investigate:${scope}:it${attempt}`,
                    mode: 'edit',
                });
            } catch (error) {
                history.push({
                    attempt,
                    perspectiveLevel: perspective?.level ?? 0,
                    plan: 'throw',
                    error: error.message,
                    delta: 'same',
                    ok: false,
                });
                continue;
            }

            const executableKinds = new Set(['read', 'edit', 'write', 'edit_by_range', 'shell']);
            const steps = Array.isArray(plan?.steps)
                ? plan.steps.filter(step => executableKinds.has(step.kind)).slice(0, 8)
                : [];
            const rootCauseText = String(
                plan?.reasoning || steps.map(step => step.reason || step.kind).join('; ')
            );
            const hypothesis = {
                text: rootCauseText.substring(0, 1000),
                confidence: Number(plan?.confidence) || 0.5,
                state: 'hypothesis',
                provenance: 'VerificationRepairAgent',
            };
            blackboard.write('diagnosis', 'rootCause', hypothesis, 'VerificationRepairAgent');
            repairContract.reasoning.hypotheses.push(hypothesis);
            this._trace(
                run,
                STEP_TYPES.HYPOTHESIS,
                `Hipótesis de reparación ${scope} #${attempt}`,
                { output: lastOutput.substring(0, 1000), steps },
                rootCauseText,
                plan?.confidence ?? null
            );
            if (steps.length === 0) {
                emptyPlanStreak++;
                history.push({
                    attempt,
                    perspectiveLevel: perspective?.level ?? 0,
                    steps: 0,
                    delta: 'same',
                    ok: false,
                    reason: 'empty_plan',
                });
                if (emptyPlanStreak >= maxEmptyPlans) {
                    noConvergence = false;
                    stopReason = 'no_plan';
                    break;
                }
                continue;
            }
            emptyPlanStreak = 0;

            let execResult;
            try {
                execResult = await executor(steps, { isInvestigation: true });
            } catch (error) {
                history.push({
                    attempt,
                    perspectiveLevel: perspective?.level ?? 0,
                    steps: steps.length,
                    exec: 'throw',
                    error: error.message,
                    delta: 'same',
                    ok: false,
                });
                continue;
            }
            if (execResult?.paused) {
                return {
                    ok: false,
                    reason: 'paused',
                    attempts: attempt,
                    history,
                    wasFixed: false,
                };
            }

            for (const step of steps) {
                if (step.kind !== 'read' || !step.path) continue;
                try {
                    const read = this._readStep(step, projectRoot);
                    if (!read?.content) continue;
                    const existing = readHistory.findIndex(item => item.path === step.path);
                    const entry = { path: step.path, content: read.content };
                    if (existing >= 0) readHistory.splice(existing, 1);
                    readHistory.push(entry);
                } catch (error) {
                    systemCore.logSystem(
                        `VerificationRepairAgent: no se pudo releer ${step.path}: ${error.message}` +
                        ` (root=${projectRoot}, activo=${getProjectRoot()})`,
                        'warn'
                    );
                }
            }
            if (readHistory.length > 5) readHistory.splice(0, readHistory.length - 5);

            this.metrics.commandsRun++;
            let check;
            try {
                check = await recheck();
            } catch (error) {
                check = { ok: false, output: `recheck_throw: ${error.message}` };
            }
            const output = String(check?.output || '');
            if (check?.ok) {
                this.metrics.fixed++;
                blackboard.write('diagnosis', 'rootCause', {
                    ...hypothesis,
                    state: 'confirmed',
                    confidence: 1,
                }, 'VerificationRepairAgent');
                repairContract.reasoning.confirmations.push({
                    ...hypothesis,
                    state: 'confirmed',
                    at: Date.now(),
                });
                repairContract.reasoning.rootCause = {
                    ...hypothesis,
                    state: 'confirmed',
                    confidence: 1,
                };
                repairContract.verification.finalState = REPAIR_STATES.VERIFIED;
                repairContract.provenance.updatedAt = Date.now();
                this._trace(
                    run,
                    STEP_TYPES.CONFIRMATION,
                    `Confirmación de reparación ${scope}`,
                    { attempts: attempt },
                    output || 'La verificación terminó correctamente.',
                    1
                );
                onEvent('run_investigation_fixed', {
                    runId: run.id,
                    scope,
                    attempts: attempt,
                    label: `Investigación OK (${attempt} intento(s))`,
                });
                return { ok: true, reason: 'fixed', attempts: attempt, history, wasFixed: true };
            }

            const signature = this._signature({ output });
            blackboard.write('diagnosis', 'rootCause', {
                ...hypothesis,
                state: 'refuted',
            }, 'VerificationRepairAgent');
            repairContract.reasoning.refutations.push({
                ...hypothesis,
                state: 'refuted',
                at: Date.now(),
            });
            repairContract.reasoning.rootCause = {
                ...hypothesis,
                state: 'refuted',
            };
            this._trace(
                run,
                STEP_TYPES.REFUTATION,
                `Hipótesis de reparación refutada ${scope}`,
                { attempt, signature },
                output.substring(0, 1000),
                0
            );
            const delta = signature === lastSignature
                ? 'same'
                : output.length < lastOutput.length ? 'improved' : 'changed';
            if (delta === 'same') {
                stuckCount++;
                if (stuckCount >= 2) {
                    noConvergence = true;
                    onEvent('run_investigation_no_convergence', {
                        runId: run.id,
                        scope,
                        attempts: attempt,
                        label: `Investigación sin convergencia (${scope})`,
                    });
                }
            } else {
                stuckCount = 0;
            }
            history.push({
                attempt,
                perspectiveLevel: perspective?.level ?? 0,
                steps: steps.length,
                signature,
                delta,
                ok: false,
            });
            lastOutput = output;
            lastSignature = signature;
            if (noConvergence) break;
        }

        this.metrics.failed++;
        if (repairContract.verification.finalState !== REPAIR_STATES.VERIFIED) {
            repairContract.verification.finalState = REPAIR_STATES.IN_PROGRESS;
            repairContract.provenance.updatedAt = Date.now();
        }
        const failureReason = stopReason
            || (noConvergence ? 'no_convergence' : 'investigation_exhausted');
        const explanation = buildFailureExplanation({
            lastError: failureReason,
            errors: [{
                type: scope,
                code: `${scope.toUpperCase()}_FAILURE`,
                message: lastOutput.substring(0, 1000),
            }],
            history,
            filesTouched: (run.editsApplied || []).map(edit => edit.path).filter(Boolean),
            attempts: history.length,
            projectRoot,
        });
        onEvent('run_investigation_failed', {
            runId: run.id,
            scope,
            attempts: history.length,
            explanation,
            label: failureReason === 'no_plan'
                ? `Investigación detenida sin plan (${scope})`
                : `Investigación agotada (${scope})`,
        });
        return {
            ok: false,
            reason: failureReason,
            stopReason,
            attempts: history.length,
            history,
            wasFixed: false,
            explanation,
        };
    }

    _signature(check) {
        return String(check?.output || '').replace(/\s+/g, ' ').trim().substring(0, 2000);
    }

    _systemPrompt(scope) {
        return `Eres un agente investigador de verificación. Un comando del proyecto ha fallado.
Tu objetivo es leer el output, trazar la causa raíz y ejecutar read/shell/edit hasta que
el comando vuelva a pasar.

ÁMBITO: ${scope === 'tests' ? 'tests' : scope === 'linter' ? 'linter' : 'tests y linter'}.

PROCESO:
1. Lee el output REAL del comando. No asumas: el fallo puede apuntar al síntoma.
2. Investiga con read steps (tsconfig, package.json, imports, tipos) antes de editar
   si no estás seguro.
3. Cuando sepas la causa, edita los archivos necesarios. Puedes editar varios.
4. Usa shell SOLO para comandos seguros de diagnóstico/instalación permitidos por el
   ejecutor. NUNCA comandos destructivos.
5. Cada edit lleva "reason" explicando la causa raíz.

GUARDRAILS:
- No edites package.json/server.js/next.config.js salvo que el error lo exija.
- No uses delete/ask/verify ni paths con ".." o absolutos.
- Máximo 8 pasos por iteración (read + shell + edit).
- Devuelve solo JSON con reasoning, confidence y steps.
- Cada step usa EXACTAMENTE uno de estos kind: "read", "edit",
  "edit_by_range", "write", "shell". No uses nombres de herramienta
  (read_file, run_shell, terminal_run) ni otros kind.
  · read: { kind:"read", path, limit? }
  · shell: { kind:"shell", command, cwd:".", timeoutMs? }
  · edit: { kind:"edit", path, old, new, reason }
  · write: { kind:"write", path, content, reason }`;
    }

    _buildPrompt({ run, scope, output, readHistory, history, perspective }) {
        const lines = [
            `═══════════ OUTPUT DEL COMANDO FALLIDO (${scope}) ═══════════`,
            '```',
            String(output).substring(0, 12000) || '(sin output)',
            '```',
            '',
            `Tarea principal (pausada): ${String(run.task || '').substring(0, 300)}`,
        ];
        if (perspective) {
            lines.push('', `Perspectiva actual: L${perspective.level} · ${perspective.id || ''}`);
        }
        if (readHistory.length > 0) {
            lines.push('', '═══════════ ARCHIVOS YA LEÍDOS ═══════════');
            for (const item of readHistory.slice(-5)) {
                lines.push(
                    '',
                    `──── ${item.path} ────`,
                    String(item.content).substring(0, 4000),
                    `──── FIN ${item.path} ────`
                );
            }
        }
        if (history.length > 0) {
            lines.push('', '═══════════ INTENTOS PREVIOS (NO REPETIR) ═══════════');
            for (const item of history.slice(-5)) {
                lines.push(
                    `- intento ${item.attempt}: steps=${item.steps ?? '?'} ` +
                    `delta=${item.delta || '?'} sig=${item.signature || item.plan || item.error || '?'}`
                );
            }
        }
        lines.push(
            '',
            'Reglas:',
            '1. Lee antes de editar si no sabes la causa.',
            '2. old del edit debe coincidir EXACTAMENTE con lo leído.',
            '3. No reimplementes features: solo arregla lo que falla.',
            '4. Devuelve solo JSON con reasoning, confidence y steps.'
        );
        return lines.join('\n');
    }

    getState() {
        return { metrics: { ...this.metrics } };
    }
}

export const verificationRepairAgent = new VerificationRepairAgent();
export const __testing = { VerificationRepairAgent };
