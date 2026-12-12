import { getState } from './store.js';

export function selectActivity(state = getState()) {
  const run = (state.run.pipeline || []).map(step => ({
    ...step,
    _source: 'run',
    _at: step.at || 0
  }));
  const think = (state.thought.steps || []).map(step => ({
    ...step,
    _source: 'thought',
    _at: step.at || 0
  }));
  return [...run, ...think]
    .sort((a, b) => (a._at || 0) - (b._at || 0))
    .slice(-400);
}

export function selectActiveRunFiles(state = getState()) {
  const activeId = state.run.activeId;
  const ledger = state.run.ledger || [];
  return activeId
    ? ledger.filter(item => item.runId === activeId)
    : ledger;
}
