import { page, card, emptyState, relTime } from './common.js';
import { getState, subscribe } from '../core/store.js';
import { on } from '../core/sse.js';

let cleanups = [];

export async function mount({ host }) {
  cleanups = [];
  const view = page(host, 'Centro de operaciones');
  view.querySelector('h1')?.remove();
  view.classList.add('ops-view');

  const hero = document.createElement('section');
  hero.className = 'ops-hero';
  hero.innerHTML = `
    <span class="pill pill-mono"><span class="pill-label">estado</span><span class="pill-value" data-ops="phase">idle</span></span>
    <h1>AetherCode</h1>
    <p>Sistema autónomo de código · estado y actividad en tiempo real</p>`;
  view.append(hero);

  const grid = document.createElement('div');
  grid.className = 'ops-grid';
  view.append(grid);

  const statusBox = card(grid, 'Estado operativo');
  statusBox.classList.add('ops-status');
  const projectBox = card(grid, 'Proyecto activo');
  const activityBox = card(grid, 'Actividad reciente');
  const filesBox = card(grid, 'Archivos modificados');
  const quickBox = card(grid, 'Accesos rápidos');
  quickBox.classList.add('ops-quick');

  const quick = document.createElement('div');
  quick.className = 'row-actions';
  for (const [label, href, cls] of [
    ['Command Center', '#/chat', 'btn btn-primary'],
    ['Runs', '#/runs', 'btn btn-ghost'],
    ['Proyectos', '#/projects', 'btn btn-ghost'],
    ['Workspace', '#/workspace', 'btn btn-ghost']
  ]) {
    const link = document.createElement('a');
    link.className = cls;
    link.href = href;
    link.textContent = label;
    quick.append(link);
  }
  quickBox.append(quick);

  const render = state => {
    const phase = hero.querySelector('[data-ops="phase"]');
    if (phase) phase.textContent = state.run.phase || 'idle';

    statusBox.querySelectorAll(':scope > :not(h2)').forEach(node => node.remove());
    const kv = document.createElement('dl');
    kv.className = 'kv-grid';
    for (const [label, value] of [
      ['Conexión SSE', state.conn.connected ? 'conectada' : `reintentando (${state.conn.retries})`],
      ['Run activo', state.run.activeId || 'ninguno'],
      ['Eventos de fase', String((state.run.pipeline || []).length)],
      ['Acciones pendientes', String((state.pending?.actions || []).length)]
    ]) {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      kv.append(dt, dd);
    }
    statusBox.append(kv);

    projectBox.querySelectorAll(':scope > :not(h2)').forEach(node => node.remove());
    projectBox.append(state.projects.activeId
      ? Object.assign(document.createElement('p'), { textContent: state.projects.activeId })
      : emptyState('Sin proyecto activo'));

    activityBox.querySelectorAll(':scope > :not(h2)').forEach(node => node.remove());
    const steps = (state.run.pipeline || []).slice(-8).reverse();
    if (!steps.length) activityBox.append(emptyState('Sin actividad reciente'));
    else {
      const list = document.createElement('ol');
      list.className = 'ops-activity-list';
      for (const step of steps) {
        const item = document.createElement('li');
        item.append(
          Object.assign(document.createElement('span'), { className: 'tech-label', textContent: step.type || step.phase || 'evento' }),
          Object.assign(document.createElement('span'), { className: 'ops-time', textContent: relTime(step.at) })
        );
        list.append(item);
      }
      activityBox.append(list);
    }

    filesBox.querySelectorAll(':scope > :not(h2)').forEach(node => node.remove());
    const ledger = (state.run.ledger || []).slice(-8).reverse();
    if (!ledger.length) filesBox.append(emptyState('Sin archivos tocados'));
    else {
      const list = document.createElement('div');
      list.className = 'recent-file-list';
      for (const item of ledger) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `ledger-row ledger-${item.kind}`;
        row.replaceChildren(
          Object.assign(document.createElement('span'), { textContent: item.path }),
          Object.assign(document.createElement('span'), { textContent: item.kind }),
          Object.assign(document.createElement('span'), { textContent: '' })
        );
        row.addEventListener('click', () => {
          window.ui.inspector = { ...window.ui.inspector, tab: 'file', filePath: item.path };
          window.dispatchEvent(new CustomEvent('inspector:change'));
        });
        list.append(row);
      }
      filesBox.append(list);
    }
  };

  cleanups.push(subscribe(render));
  cleanups.push(on('project_switched', () => render(getState())));
  render(getState());
}

export function unmount() {
  cleanups.forEach(cleanup => cleanup?.());
  cleanups = [];
}
