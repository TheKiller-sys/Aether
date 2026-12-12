const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PHASE_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_PHASE_RUNS = 8;
const _store = new Map();
const _phaseStore = new Map();

function _prune() {
    const now = Date.now();
    for (const [key, record] of _store) {
        if (!record || record.exp <= now) _store.delete(key);
    }
}

export function savePendingRun(sessionId, action, {
    projectId = null,
    ttlMs = DEFAULT_TTL_MS,
} = {}) {
    if (!sessionId || !action || typeof action.task !== 'string' || !action.task.trim()) {
        return false;
    }
    _prune();
    const pid = action.projectId || projectId || null;
    const now = Date.now();
    _phaseStore.delete(String(sessionId));
    _store.set(String(sessionId), {
        action: {
            task: action.task,
            mode: action.mode || 'edit',
            projectId: pid,
            diagnosis: Array.isArray(action.diagnosis) ? action.diagnosis : null,
            source: action.source || null,
            proposedFixes: Array.isArray(action.proposedFixes) ? action.proposedFixes : null,
        },
        projectId: pid,
        exp: now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS),
    });
    return true;
}

export function peekPendingRun(sessionId, { projectId = null } = {}) {
    if (!sessionId) return null;
    _prune();
    const record = _store.get(String(sessionId));
    if (!record) return null;
    if (projectId && record.projectId && record.projectId !== projectId) return null;
    return record.action;
}

export function consumePendingRun(sessionId, { projectId = null } = {}) {
    if (!sessionId) return null;
    _prune();
    const key = String(sessionId);
    const record = _store.get(key);
    if (!record) return null;
    if (projectId && record.projectId && record.projectId !== projectId) {
        _store.delete(key);
        return null;
    }
    _store.delete(key);
    return record.action;
}

export function clearPendingRun(sessionId) {
    if (!sessionId) return false;
    return _store.delete(String(sessionId));
}

function _prunePhases() {
    const now = Date.now();
    for (const [key, phase] of _phaseStore) {
        if (!phase || phase.exp <= now) _phaseStore.delete(key);
    }
}

export function savePendingPhase(sessionId, phase, { ttlMs = DEFAULT_PHASE_TTL_MS } = {}) {
    if (!sessionId || !phase || !Array.isArray(phase.runs) ||
        phase.runs.length === 0 || phase.runs.length > MAX_PHASE_RUNS) {
        return false;
    }
    _prunePhases();
    const runs = phase.runs.map(run => ({
        task: run.task || phase.task,
        mode: run.mode || phase.mode || 'edit',
        diagnosis: Array.isArray(run.diagnosis) ? run.diagnosis : (phase.diagnosis || null),
        proposedFixes: Array.isArray(run.proposedFixes) ? run.proposedFixes : [],
    }));
    if (runs.some(run => !run.task || run.proposedFixes.length === 0)) return false;
    const now = Date.now();
    _store.delete(String(sessionId));
    _phaseStore.set(String(sessionId), {
        phaseId: phase.phaseId || `phase_${now}_${Math.random().toString(36).slice(2, 6)}`,
        task: phase.task,
        mode: phase.mode || 'edit',
        projectId: phase.projectId || null,
        diagnosis: Array.isArray(phase.diagnosis) ? phase.diagnosis : null,
        runs,
        nextRunIndex: 0,
        results: [],
        ttlMs: Math.max(1000, Number(ttlMs) || DEFAULT_PHASE_TTL_MS),
        exp: now + Math.max(1000, Number(ttlMs) || DEFAULT_PHASE_TTL_MS),
    });
    return true;
}

export function peekPendingPhase(sessionId, { projectId = null } = {}) {
    if (!sessionId) return null;
    _prunePhases();
    const phase = _phaseStore.get(String(sessionId));
    if (!phase) return null;
    if (projectId && phase.projectId && phase.projectId !== projectId) return null;
    return {
        phaseId: phase.phaseId,
        task: phase.task,
        mode: phase.mode,
        projectId: phase.projectId,
        diagnosis: phase.diagnosis,
        totalRuns: phase.runs.length,
        nextRunIndex: phase.nextRunIndex,
        remaining: phase.runs.length - phase.nextRunIndex,
        started: phase.nextRunIndex > 0,
        results: phase.results.filter(Boolean),
    };
}

export function consumeNextPhaseRun(sessionId, { projectId = null } = {}) {
    if (!sessionId) return null;
    _prunePhases();
    const key = String(sessionId);
    const phase = _phaseStore.get(key);
    if (!phase) return null;
    if (projectId && phase.projectId && phase.projectId !== projectId) {
        _phaseStore.delete(key);
        return null;
    }
    if (phase.nextRunIndex >= phase.runs.length) return null;
    const runIndex = phase.nextRunIndex++;
    phase.exp = Date.now() + phase.ttlMs;
    return {
        phaseId: phase.phaseId,
        runIndex,
        isLast: phase.nextRunIndex >= phase.runs.length,
        totalRuns: phase.runs.length,
        run: phase.runs[runIndex],
    };
}

export function recordPhaseRunResult(sessionId, runIndex, runId, resolution) {
    if (!sessionId || !Number.isInteger(runIndex) || runIndex < 0) return null;
    const phase = _phaseStore.get(String(sessionId));
    if (!phase || runIndex >= phase.runs.length || phase.results[runIndex]) return null;
    phase.results[runIndex] = {
        runIndex,
        runId,
        status: resolution?.status || 'error',
        message: resolution?.message || '',
        filesChanged: resolution?.filesChangedCount ?? null,
    };
    phase.exp = Date.now() + phase.ttlMs;
    const results = phase.results.filter(Boolean);
    const completed = results.length;
    const done = completed >= phase.runs.length;
    const anySuccess = results.some(result =>
        ['success', 'success_with_warnings', 'success_no_changes', 'partial'].includes(result.status)
    );
    const allSuccess = done && phase.results.every(result =>
        result && ['success', 'success_with_warnings', 'success_no_changes'].includes(result.status)
    );
    return {
        done,
        completed,
        total: phase.runs.length,
        anySuccess,
        allSuccess,
        aggregate: { status: allSuccess ? 'success' : (anySuccess ? 'partial' : 'failed') },
        results,
    };
}

export function clearPendingPhase(sessionId) {
    if (!sessionId) return false;
    return _phaseStore.delete(String(sessionId));
}
