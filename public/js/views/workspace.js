import { requestJson, page, card, showError } from './common.js';
import { createWorkspaceBrowser } from '../components/workspaceBrowser.js';

let controller;

export async function mount({ host }) {
  const active = new AbortController();
  controller = active;
  const view = page(host, 'Workspace');
  const panel = card(view, 'Explorar y seleccionar proyecto');
  const status = document.createElement('p');
  status.className = 'ws-note';
  status.textContent = 'Cargando workspace…';
  panel.append(status);

  try {
    const info = await requestJson('/api/projects', { signal: active.signal });
    if (active.signal.aborted || controller !== active) return;
    status.textContent = `Workspace: ${info.workspaceRoot || '—'}`;
    if (info.mode === 'single') {
      const warning = document.createElement('p');
      warning.className = 'page-error';
      warning.textContent =
        'Modo single activo: se puede navegar pero no adoptar. ' +
        'Define AGENT_WORKSPACE_ROOT (y quita AGENT_PROJECT_ROOT) para multi-proyecto.';
      panel.append(warning);
    }
    const browser = createWorkspaceBrowser({
      mode: info.mode || 'multi',
      onSelect: () => { window.location.hash = '#/projects'; },
    });
    panel.append(browser.element);
    browser.reload();
  } catch (error) {
    if (error.name !== 'AbortError') {
      status.remove();
      showError(panel, error);
    }
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
}
