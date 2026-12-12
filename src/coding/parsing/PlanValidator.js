// Plan validation helpers. State and services are injected by EditPlanner.

export function _normalizePathInput(p) {
    if (!p || typeof p !== 'string') return '';
    let s = p;
    try { s = s.normalize('NFKC'); } catch (_) {}
    // Decode percent-encoding UNA vez (evita double-decode attacks)
    try {
        s = decodeURIComponent(s);
    } catch (_) {
        // Malformed percent-encoding → dejas pasar tal cual
    }
    return s;
}

/**
 * Rechaza paths que claramente escapan del proyecto. La validación
 * dura (symlinks, realpath) está en `sandbox.resolvePath()` en el
 * momento de ejecución. Esta capa evita meter steps basura al plan.
 *
 * Reglas:
 *   · Rechaza vacíos, null, non-string.
 *   · Rechaza > 500 chars.
 *   · Rechaza control chars (\x00-\x1f, \x7f).
 *   · Rechaza rutas absolutas Unix (/, \) y Windows (C:\, C:/).
 *   · Rechaza home (~) y parent (..).
 *   · Rechaza CUALQUIER segmento ".." tras normalizar separadores.
 *   · Aplica Unicode NFKC + percent-decode antes de validar.
 */
export function _isPathSafe(p) {
    if (!p || typeof p !== 'string') return false;
    const normalized = _normalizePathInput(p);
    if (normalized.length > 500) return false;
    if (normalized.length === 0) return false;

    // Control chars
    if (/[\x00-\x1f\x7f]/.test(normalized)) return false;

    // Absolute unix
    if (normalized.startsWith('/') || normalized.startsWith('\\')) return false;

    // Home
    if (normalized.startsWith('~')) return false;

    // Windows drive letters (C:\, c:/, etc.)
    if (/^[a-zA-Z]:/.test(normalized)) return false;

    // Parent segments — normalize separators first
    const parts = normalized.replace(/\\/g, '/').split('/');
    for (const seg of parts) {
        if (seg === '..') return false;
    }

    return true;
}

// ═══════════════════════════════════════════════════════════════
// CONFIGURACIÓN DE VALIDACIÓN POR KIND
// ═══════════════════════════════════════════════════════════════

export const WRITE_KINDS = new Set([
    'fix_bug',
    'add_feature',
    'refactor',
    'write_test',   // V2.5
    'docs',         // V2.5
    'perf',         // V2.5
]);
export const WRITE_STEPS = new Set(['write', 'edit', 'edit_by_range', 'delete']);
export const MUTATING_STEPS = new Set(['write', 'edit', 'edit_by_range', 'delete', 'shell']);

export function _validateStepsHaveWrites(steps, kinds = WRITE_STEPS) {
    return steps.some(s => kinds.has(s.kind));
}



export function validatePlan(parsed, classification = {}, options = {}, dependencies = {}) {
    const { metrics, tuning, log = () => {} } = dependencies;
        const { skipWriteRequirement = false, requireMutation = false, contextLabel = 'plan' } = options;

        if (!parsed || typeof parsed !== 'object') {
            return { ok: false, error: 'parsed no es objeto', warnings: [], skipped: [] };
        }
        const stepsRaw = parsed.steps;
        if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) {
            return { ok: false, error: 'steps vacío', warnings: [], skipped: [] };
        }

        const maxSteps = tuning('planner.maxStepsPerPlan', 50);
        const steps = [];
        const warnings = [];
        const skipped = [];

        for (let i = 0; i < stepsRaw.length && steps.length < maxSteps; i++) {
            const s = stepsRaw[i];
            const v = validateStep(s, i, dependencies);

            if (!v.ok) {
                if (v.skipStep) {
                    skipped.push({ index: i, reason: v.error });
                    warnings.push(`step[${i}] skipeado: ${v.error}`);
                    metrics.stepsSkipped++;
                    continue;
                }
                return {
                    ok: false,
                    error: `step[${i}]: ${v.error}`,
                    warnings,
                    skipped,
                };
            }

            if (Array.isArray(v.warnings) && v.warnings.length > 0) {
                for (const w of v.warnings) {
                    warnings.push(w);
                    if (w.includes('convertido')) {
                        metrics.stepsRescued++;
                    }
                }
            }

            steps.push(v.step);
        }

        if (steps.length === 0) {
            return {
                ok: false,
                error: `ningún step válido (todos skipeados: ${skipped.length})`,
                warnings,
                skipped,
            };
        }

        if (requireMutation && !_validateStepsHaveWrites(steps, MUTATING_STEPS)) {
            return {
                ok: false,
                error: 'plan requiere al menos un step write/edit/edit_by_range/delete/shell',
                code: 'mutation_required',
                warnings,
                skipped,
            };
        }

        if (!skipWriteRequirement) {
            const kind = classification?.kind || 'unknown';
            const hasWrite = _validateStepsHaveWrites(steps, WRITE_STEPS);

            if (WRITE_KINDS.has(kind) && !hasWrite) {
                return {
                    ok: false,
                    error: `kind="${kind}" requiere al menos un step write/edit/edit_by_range/delete`,
                    warnings,
                    skipped,
                };
            }

            const hasTaskDone = steps.some(s => s.kind === 'task_done');
            const hasMutation = _validateStepsHaveWrites(steps, MUTATING_STEPS);
            if (!hasMutation && !hasTaskDone) {
                return {
                    ok: false,
                    error: 'plan sin write/edit/shell/task_done',
                    warnings,
                    skipped,
                };
            }
        }

        const confidence = Number(parsed.confidence);
        const conf = Number.isFinite(confidence)
            ? Math.max(0, Math.min(1, confidence))
            : 0.5;

        if (skipped.length > 0) {
            log('warn',
                `${contextLabel}: ${skipped.length} step(s) skipeados · ` +
                `quedan ${steps.length} válidos`
            );
        }

        return {
            ok: true,
            steps,
            confidence: conf,
            reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
            warnings,
            skipped,
        };
    }

export function validateStep(step, index, dependencies = {}) {
    const { metrics } = dependencies;
        const warnings = [];

        if (!step || typeof step !== 'object') {
            return { ok: false, error: 'step no es objeto' };
        }

        const kind = String(step.kind || '').toLowerCase();
        const allowedKinds = [
            'read', 'edit', 'edit_by_range', 'write', 'delete', 'shell', 'verify',
            'ask', 'note', 'task_done',
        ];
        if (!allowedKinds.includes(kind)) {
            return {
                ok: false,
                error: `kind desconocido: "${kind}"`,
                skipStep: true,
            };
        }

        const out = {
            kind,
            reason: typeof step.reason === 'string' ? step.reason : '',
        };

        // Validar path en operaciones de archivo.
        if (kind === 'read' || kind === 'edit' || kind === 'edit_by_range' ||
            kind === 'write' || kind === 'delete') {
            if (!step.path) {
                return { ok: false, error: `${kind} sin path`, skipStep: true };
            }
            if (!_isPathSafe(String(step.path))) {
                metrics.stepsSkippedUnsafePath++;
                return {
                    ok: false,
                    error: `${kind} con path inseguro: "${String(step.path).substring(0, 100)}"`,
                    skipStep: true,
                };
            }
        }

        if (kind === 'read') {
            out.path = String(step.path);
            out.limit = Number(step.limit) || 1000;
        } else if (kind === 'edit') {
            out.path = String(step.path);

            const oldStr = typeof step.old === 'string' ? step.old : '';
            const newStr = typeof step.new === 'string' ? step.new : null;
            const contentStr = typeof step.content === 'string' ? step.content : '';
            const hasOld = oldStr.length > 0;
            const hasNew = newStr !== null;
            const hasContent = contentStr.length > 0;

            if (hasOld && hasNew && newStr.length > 0) {
                out.old = oldStr;
                out.new = newStr;
            } else if (hasOld && hasNew && newStr.length === 0) {
                out.kind = 'delete';
                warnings.push(
                    `step[${index}] edit con new="" convertido a delete (path=${out.path})`
                );
            } else if (!hasOld && hasContent) {
                out.kind = 'write';
                out.content = contentStr;
                warnings.push(
                    `step[${index}] edit sin old convertido a write (path=${out.path})`
                );
            } else if (hasOld && !hasNew && hasContent) {
                const looksComplete = contentStr.length > 200
                    || contentStr.split('\n').length > 5;
                if (!looksComplete) {
                    return {
                        ok: false,
                        error: 'edit sin "new" y con "content" que parece snippet, no archivo completo',
                        skipStep: true,
                    };
                }
                out.kind = 'write';
                out.content = contentStr;
                warnings.push(
                    `step[${index}] edit sin new convertido a write ` +
                    `(parece completo: ${contentStr.length} chars)`
                );
            } else {
                return {
                    ok: false,
                    error: 'edit sin old, new ni content (irrecuperable)',
                    skipStep: true,
                };
            }
        } else if (kind === 'edit_by_range') {
            if (typeof step.fromLine !== 'number' || typeof step.toLine !== 'number') {
                return { ok: false, error: 'edit_by_range sin fromLine/toLine', skipStep: true };
            }
            if (typeof step.newContent !== 'string') {
                return { ok: false, error: 'edit_by_range sin newContent', skipStep: true };
            }
            out.path = String(step.path);
            out.fromLine = step.fromLine;
            out.toLine = step.toLine;
            out.newContent = step.newContent;
        } else if (kind === 'write') {
            if (typeof step.content !== 'string') {
                return { ok: false, error: 'write sin content', skipStep: true };
            }
            out.path = String(step.path);
            out.content = step.content;
            if (step.overwrite === true) out.overwrite = true;
        } else if (kind === 'delete') {
            out.path = String(step.path);
        } else if (kind === 'shell') {
            if (!step.command) {
                return { ok: false, error: 'shell sin command', skipStep: true };
            }
            out.command = String(step.command);
            out.cwd = step.cwd ? String(step.cwd) : '.';
            out.timeoutMs = Number(step.timeoutMs) || 120000;

            // V2.6: validar cwd. Solo '.' y paths relativos seguros
            // pasan. Previene que el LLM proponga cwd fuera del
            // proyecto y consuma iteraciones hasta que sandbox lo
            // rechace en ejecución.
            if (out.cwd !== '.' && !_isPathSafe(out.cwd)) {
                metrics.stepsSkippedUnsafeCwd++;
                return {
                    ok: false,
                    error: `shell con cwd inseguro: "${out.cwd.substring(0, 100)}"`,
                    skipStep: true,
                };
            }
        } else if (kind === 'verify') {
            out.what = ['syntax', 'tests', 'linter', 'both'].includes(step.what)
                ? step.what : 'both';
        } else if (kind === 'ask') {
            if (!step.question) {
                return { ok: false, error: 'ask sin question', skipStep: true };
            }
            out.question = String(step.question);
            out.options = Array.isArray(step.options)
                ? step.options.filter(o => typeof o === 'string').slice(0, 6)
                : null;
        } else if (kind === 'note') {
            out.note = String(step.note || step.reason || '');
        } else if (kind === 'task_done') {
            out.summary = String(step.summary || 'Tarea completada');
            out.filesChanged = Array.isArray(step.filesChanged)
                ? step.filesChanged.filter(s => typeof s === 'string').slice(0, 50)
                : [];
            out.testsRun = step.testsRun === true;
            out.testsPassed = step.testsPassed === true;
            out.nextSteps = Array.isArray(step.nextSteps)
                ? step.nextSteps.filter(s => typeof s === 'string').slice(0, 10)
                : [];
        }

        return { ok: true, step: out, warnings };
    }

    // ═══════════════════════════════════════════════════════════
