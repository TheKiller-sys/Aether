import { on } from '../core/sse.js';
import { subscribe, getState, selectPerspectives } from '../core/store.js';
import { toast as showToast } from '../components/toast.js';

const names = ['direct', 'read_full', 'hypothesis', 'tool_switch', 'rewrite', 'isolate'];

export function mount(container, { runId, repairCycle, perspectivesTried = [], toast = (message) => showToast(message, { type: 'info' }) } = {}) {
  const cleanups = [];
  let previousLevel = null;
  cleanups.push(on('coding_replan_inserted', data => {
    if (runId && data.runId !== runId) return;
    if (Number.isFinite(data.perspectiveLevel)) {
      if (previousLevel !== null && data.perspectiveLevel !== previousLevel) toast(`Cambio de hipótesis → L${data.perspectiveLevel}`);
      previousLevel = data.perspectiveLevel;
    }
  }));
  const render = state => {
    const cycle = state.run.repairCycle || repairCycle || {};
    const tried = [...selectPerspectives(state), ...perspectivesTried];
    const levels = [...new Set(tried.map(item => typeof item === 'number' ? item : item.perspectiveLevel).filter(Number.isFinite))];
    const active = levels.length ? Math.max(...levels) : -1;
    const list = document.createElement('ol');
    list.className = 'perspective-ladder';
    names.forEach((name, level) => {
      const item = document.createElement('li');
      item.className = level < active ? 'is-done' : level === active ? 'is-active' : 'is-pending';
      item.textContent = `L${level} ${name}`;
      list.append(item);
    });
    if (cycle.enabled === false) {
      const note = document.createElement('p');
      note.textContent = 'Escalera de perspectivas desactivada.';
      container.replaceChildren(note, list);
    } else container.replaceChildren(list);
  };
  cleanups.push(subscribe(render));
  render(getState());
  return () => cleanups.forEach(cleanup => cleanup());
}
