import { subscribe, getState } from '../core/store.js';

const phases = ['classifying', 'exploring', 'planning', 'executing', 'verifying', 'investigating', 'done'];
const labels = {
  classifying: 'Clasificar', exploring: 'Explorar', planning: 'Planificar',
  executing: 'Ejecutar', verifying: 'Verificar', investigating: 'Investigar', done: 'Finalizado'
};

export function mount(container, { runId } = {}) {
  const render = state => {
    const counts = new Map();
    const events = state.run.pipeline.filter(item => !runId || !item.runId || item.runId === runId);
    for (const item of events) {
      const phase = item.phase || ({
        coding_task_classified: 'classifying',
        coding_task_started: 'classifying',
        coding_exploration_done: 'exploring',
        coding_plan_created: 'planning',
        coding_part_started: 'executing',
        coding_run_completed: 'done'
      })[item.type];
      if (phase) counts.set(phase, (counts.get(phase) || 0) + 1);
    }
    const current = [...events].reverse().find(item => item.phase)?.phase
      || (runId === state.run.activeId ? state.run.phase : null)
      || 'idle';
    const currentIndex = phases.indexOf(current);
    const nodes = phases.map((phase, index) => {
      const node = document.createElement('span');
      node.className = `pipeline-node ${index < currentIndex ? 'is-done' : index === currentIndex ? 'is-active' : 'is-pending'}`;
      node.title = `${labels[phase]} · ${counts.get(phase) || 0} eventos`;
      node.textContent = labels[phase];
      return node;
    });
    container.replaceChildren(...nodes);
  };
  const unsubscribe = subscribe(render);
  render(getState());
  return unsubscribe;
}
