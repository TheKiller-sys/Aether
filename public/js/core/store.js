const listeners = new Set();
const EMPTY_ARRAY = Object.freeze([]);
const initialState = {
  conn: { connected: false, retries: 0, lastEventAt: 0 },
  ui: { route: '/chat', theme: 'dark', density: 'normal', inspector: { tab: 'run', runId: null, filePath: null }, palette: false },
  projects: { list: [], activeId: null },
  sessions: { list: [], activeId: null, messages: [] },
  run: { current: null, activeId: null, phase: 'idle', pipeline: [], ledger: [], verification: null, repairCycle: null, explanation: null },
  thought: { active: false, steps: [], byRun: {} },
  pending: { actions: [] },
  stats: {}
};
let state = structuredClone(initialState);
let scheduled = false;
let modifiedCache = { ledger: null, length: -1, value: [] };
let newCache = { ledger: null, length: -1, value: [] };
let perspectivesCache = { history: null, tried: null, runId: null, value: [] };

function emit() {
  for (const listener of listeners) listener(state);
}

function scheduleEmit() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    emit();
  });
}

export function getState() {
  return state;
}

export function setState(updater) {
  state = typeof updater === 'function' ? updater(state) : updater;
  scheduleEmit();
  return state;
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function reduceEvent(type, evt = {}) {
  const data = evt.data && typeof evt.data === 'object' ? evt.data : evt;
  state = { ...state, conn: { ...state.conn, lastEventAt: Date.now() } };
  const runId = data.runId || state.run.activeId;
  if (data.runId) state.run = { ...state.run, activeId: data.runId };

  if (type === 'agent_phase_changed') {
    state.run = { ...state.run, phase: data.phase || state.run.phase };
    state.run.pipeline = [...state.run.pipeline, { phase: data.phase, at: Date.now(), runId }].slice(-100);
  }
  if (type === 'coding_task_started' || type === 'coding_task_classified'
      || type === 'coding_exploration_done' || type === 'coding_exploration_degraded'
      || type === 'coding_plan_created' || type === 'coding_replan_inserted'
      || type === 'coding_part_started' || type === 'coding_part_completed'
      || type === 'coding_part_failed' || type === 'coding_edit_applied'
      || type === 'coding_file_written' || type === 'coding_run_completed'
      || type === 'coding_media_resolved'
      || type === 'coding_runtime_autofix_started' || type === 'coding_runtime_autofix_succeeded'
      || type === 'coding_runtime_autofix_failed'
      || type.startsWith('run_investigation_') || type === 'run_investigating') {
    state.run = { ...state.run, pipeline: [...state.run.pipeline, { type, ...data, at: Date.now() }].slice(-200) };
  }
  if (type === 'coding_file_written' || type === 'coding_edit_applied'
      || type === 'media_downloaded') {
    const kind = type === 'media_downloaded'
      ? 'media'
      : type === 'coding_file_written' ? 'write' : 'edit';
    const path = String(data.path || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (path) {
      const ledger = state.run.ledger.filter(item => item.path !== path || item.runId !== runId);
      state.run = { ...state.run, ledger: [...ledger, { ...data, path, kind, at: Date.now() }] };
    }
  }
  if (type.startsWith('coding_runtime_autofix_')) {
    state.run = { ...state.run, verification: { ...state.run.verification, type, ...data } };
  }
  if (type === 'coding_replan_inserted') {
    const history = state.run.repairCycle?.history || [];
    state.run = { ...state.run, repairCycle: { ...state.run.repairCycle, history: [...history, { ...data, at: Date.now() }] } };
  }
  if ((type.startsWith('coding_') || type.startsWith('run_investigation_') ||
      type === 'run_investigating') && runId) {
    const traceEvents = new Set([
      'coding_task_classified', 'coding_exploration_done', 'coding_exploration_degraded',
      'coding_plan_created', 'coding_replan_inserted', 'coding_part_started',
      'coding_part_completed', 'coding_part_failed', 'coding_edit_applied',
      'coding_file_written', 'coding_step_rescued', 'coding_runtime_autofix_started',
      'coding_runtime_autofix_succeeded', 'coding_runtime_autofix_failed',
      'run_investigating', 'run_investigation_fixed', 'run_investigation_failed',
      'run_investigation_no_convergence'
    ]);
    if (traceEvents.has(type)) {
      const byRun = { ...state.thought.byRun };
      byRun[runId] = [...(byRun[runId] || []), { ...data, type, runId, at: Date.now() }].slice(-1000);
      state.thought = { ...state.thought, byRun };
    }
  }
  if (type === 'chat_thinking_start' || type === 'chat_thinking_step' || type === 'chat_thinking_end') {
    if (data.sessionId && data.sessionId !== state.sessions.activeId) {
      scheduleEmit();
      return state;
    }
    const steps = type === 'chat_thinking_start'
      ? state.thought.steps.filter(step => step.step === 'route' && step.sessionId === data.sessionId)
      : state.thought.steps;
    state.thought = {
      ...state.thought,
      active: type !== 'chat_thinking_end',
      steps: type === 'chat_thinking_step' ? [...steps, { ...data, type, at: Date.now() }] : steps
    };
  }
  if (type === 'pending_snapshot') state.pending = { actions: data.pending || [] };
  if (type === 'tool_pending_created') state.pending = { actions: [...state.pending.actions.filter(item => item.id !== data.id), data] };
  if (type === 'tool_pending_resolved') state.pending = { actions: state.pending.actions.filter(item => item.id !== data.id) };
  if (type === 'project_switched' && data.projectId) {
    state.projects = { ...state.projects, activeId: data.projectId };
  }
  scheduleEmit();
  return state;
}

export function selectModifiedFiles(current = state) {
  const ledger = current.run.ledger;
  if (modifiedCache.ledger !== ledger || modifiedCache.length !== ledger.length) {
    modifiedCache = { ledger, length: ledger.length, value: ledger.filter(item => item.kind === 'edit') };
  }
  return modifiedCache.value;
}

export function selectNewFiles(current = state) {
  const ledger = current.run.ledger;
  if (newCache.ledger !== ledger || newCache.length !== ledger.length) {
    newCache = { ledger, length: ledger.length, value: ledger.filter(item => item.kind === 'write') };
  }
  return newCache.value;
}

export function selectPerspectives(current = state) {
  const history = current.run.repairCycle?.history || EMPTY_ARRAY;
  const runId = current.run.activeId;
  const tried = current.run.perspectivesTried || EMPTY_ARRAY;
  if (perspectivesCache.history === history && perspectivesCache.tried === tried
      && perspectivesCache.runId === runId) return perspectivesCache.value;
  const sameRun = item => !runId || !item.runId || item.runId === runId;
  perspectivesCache = {
    history,
    tried,
    runId,
    value: [...history, ...tried].filter(sameRun)
  };
  return perspectivesCache.value;
}

export function selectFailureReason(current = state) {
  return current.run.explanation?.suggestion || current.run.explanation?.reason
    || current.run.explanation?.message || current.run.explanation || null;
}

export function setRunTrace(runId, steps) {
  state = {
    ...state,
    thought: { ...state.thought, byRun: { ...state.thought.byRun, [runId]: steps } }
  };
  scheduleEmit();
}

export function resetStore() {
  state = structuredClone(initialState);
  scheduleEmit();
}
