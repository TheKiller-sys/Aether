import { tuning } from '../config/tuning.js';

export const PLAN_STEP_KINDS = Object.freeze([
    'write', 'edit', 'edit_by_range', 'delete', 'shell', 'verify', 'task_done',
]);
export const VERIFY_WHAT = Object.freeze(['syntax', 'tests', 'linter', 'both']);
export const WORK_MODES = Object.freeze(['create', 'edit', 'syntax']);

export function normalizeWorkMode(mode) {
    if (mode === undefined || mode === null || mode === '') return 'edit';
    const value = String(mode).trim().toLowerCase();
    if (!WORK_MODES.includes(value)) {
        const error = new Error(`mode inválido: "${mode}" (válidos: ${WORK_MODES.join(', ')})`);
        error.code = 'INVALID_WORK_MODE';
        throw error;
    }
    return value;
}

export function hasSyntaxOnlySteps(steps) {
    return Array.isArray(steps)
        && steps.length > 0
        && steps.every(step => step?.kind === 'verify' && step.what === 'syntax');
}

export function collectDeclaredPaths(steps) {
    const out = new Set();
    for (const step of Array.isArray(steps) ? steps : []) {
        if (!step || !['write', 'edit', 'edit_by_range', 'delete'].includes(step.kind)) continue;
        const path = String(step.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
        if (path) out.add(path);
    }
    return out;
}

export function maxFixesPerRun() {
    return Math.max(1, Math.min(20000, Number(tuning('persona.maxFixesPerRun', 15)) || 15));
}

export function maxPhaseRunsPerPhase() {
    return Math.max(1, Math.min(50, Number(tuning('persona.maxPhaseRuns', 8)) || 8));
}

export function splitFixesIntoRuns(fixes, perRun) {
    const groups = [];
    const byPath = new Map();
    const pathGroup = (fix) => {
        const key = fix.path ? String(fix.path).replace(/\\/g, '/') : `__step_${groups.length}`;
        let group = byPath.get(key);
        if (!group) {
            group = [];
            byPath.set(key, group);
            groups.push(group);
        }
        return group;
    };

    for (const fix of fixes) {
        if (!fix || typeof fix !== 'object') continue;
        if (fix.kind === 'shell' || fix.kind === 'verify' || fix.kind === 'task_done') {
            groups.push([fix]);
            continue;
        }
        pathGroup(fix).push(fix);
    }

    const runs = [];
    let current = [];
    for (const group of groups) {
        if (group.length > perRun) {
            if (current.length) runs.push(current);
            current = [];
            for (let i = 0; i < group.length; i += perRun) {
                runs.push(group.slice(i, i + perRun));
            }
        } else if (current.length + group.length <= perRun) {
            current.push(...group);
        } else {
            runs.push(current);
            current = group.slice();
        }
    }
    if (current.length) runs.push(current);
    return runs;
}

export function validateStepShapes(steps) {
    if (!Array.isArray(steps) || steps.length === 0) {
        return { ok: false, error: 'steps requerido y no puede estar vacío' };
    }

    const allowed = new Set(PLAN_STEP_KINDS);
    const invalidFix = steps.some((step) => {
        if (!step || typeof step !== 'object' || !allowed.has(step.kind)) return true;
        if (['edit', 'edit_by_range', 'write', 'delete'].includes(step.kind)
            && (typeof step.path !== 'string' || !step.path.trim())) return true;
        if (step.kind === 'edit') {
            return typeof step.old !== 'string' || step.old.trim().length < 5
                || typeof step.new !== 'string';
        }
        if (step.kind === 'edit_by_range') {
            return !Number.isInteger(step.fromLine) || step.fromLine < 1
                || !Number.isInteger(step.toLine) || step.toLine < step.fromLine
                || typeof step.newContent !== 'string';
        }
        if (step.kind === 'write') return typeof step.content !== 'string';
        if (step.kind === 'shell') {
            return typeof step.command !== 'string' || !step.command.trim();
        }
        if (step.kind === 'verify') {
            return step.what != null && !VERIFY_WHAT.includes(step.what);
        }
        return false;
    });

    if (invalidFix) {
        return { ok: false, error: 'steps contiene un paso incompleto o inválido' };
    }
    return { ok: true };
}

export function hasMutatingStep(steps) {
    return steps.some((step) => ['write', 'edit', 'edit_by_range', 'delete', 'shell'].includes(step.kind));
}

export function capPlan(steps) {
    const limit = maxFixesPerRun();
    const runs = splitFixesIntoRuns(steps, limit);
    return { limit, runs, exceeded: steps.length > limit * maxPhaseRunsPerPhase() };
}

export function maxWorkPlanSteps() {
    const value = Number(tuning('persona.maxWorkPlanSteps', 200));
    return Number.isFinite(value) && value > 0 ? Math.min(20000, Math.floor(value)) : 200;
}

export function capWorkPlan(steps) {
    const limit = maxWorkPlanSteps();
    const count = Array.isArray(steps) ? steps.length : 0;
    return { limit, count, exceeded: count > limit };
}
