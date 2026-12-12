import { selectFailureReason, selectPerspectives, getState, subscribe } from '../core/store.js';
import { icon as svgIcon } from '../core/icons.js';

export function mount(container, { explanation, repairCycle } = {}) {
  const render = state => {
    const reason = explanation || state.run.explanation || selectFailureReason(state);
    if (!reason) {
      container.replaceChildren();
      return;
    }
    const cycle = state.run.repairCycle || repairCycle || {};
    const section = document.createElement('section');
    section.className = 'error-card';
    section.setAttribute('aria-live', 'assertive');
    const title = document.createElement('h2');
    title.textContent = reason.code || reason.title || 'Error de verificación';
    title.prepend(svgIcon('error'));
    const cause = document.createElement('p');
    const rootCause = reason.rootCauseClass || cycle.rootCauseClass || 'unknown';
    cause.textContent = `Causa raíz: ${rootCause}`;
    cause.className = `root-cause-${rootCause}`;
    const files = document.createElement('p');
    files.textContent = `Archivos tocados: ${(reason.filesTouched || cycle.filesTouched || []).join(', ') || '—'}`;
    const perspectives = document.createElement('p');
    perspectives.textContent = `Perspectivas probadas: ${selectPerspectives(state).map(item => typeof item === 'number' ? `L${item}` : `L${item.perspectiveLevel}`).join(', ') || '—'}`;
    const suggestion = document.createElement('p');
    suggestion.textContent = reason.suggestion || reason.message || String(reason);
    section.append(title, cause, files, perspectives, suggestion);
    container.replaceChildren(section);
  };
  const unsubscribe = subscribe(render);
  render(getState());
  return unsubscribe;
}
