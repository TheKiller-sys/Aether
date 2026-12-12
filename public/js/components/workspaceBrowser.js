// Componente de navegación del workspace.
// Reutilizable como modal (openWorkspaceBrowser) o como bloque de una vista.

import { requestJson, badge, emptyState, showError } from '../views/common.js';
import { openModal, closeModal } from './modal.js';
import { toast } from './toast.js';

export function parentPath(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}

export function rootLabelOf(workspaceRoot) {
  const parts = String(workspaceRoot || '').split(/[\\/]/).filter(Boolean);
  return parts.pop() || 'workspace';
}

export function crumbsFor(rel, rootLabel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  const items = [{ label: rootLabel || 'workspace', rel: '' }];
  let acc = '';
  for (const part of parts) {
    acc = acc ? `${acc}/${part}` : part;
    items.push({ label: part, rel: acc });
  }
  return items;
}

export function createWorkspaceBrowser({ mode = 'multi', onSelect = null } = {}) {
  const element = document.createElement('div');
  element.className = 'workspace-browser';

  const toolbar = document.createElement('div');
  toolbar.className = 'view-actions';

  const upButton = document.createElement('button');
  upButton.type = 'button';
  upButton.className = 'btn btn-ghost btn-sm';
  upButton.textContent = '↑ Subir';

  const refreshButton = document.createElement('button');
  refreshButton.type = 'button';
  refreshButton.className = 'btn btn-ghost btn-sm';
  refreshButton.textContent = 'Actualizar';

  const rootBadge = document.createElement('span');
  rootBadge.className = 'ws-root';

  toolbar.append(upButton, refreshButton, rootBadge);

  const crumbs = document.createElement('nav');
  crumbs.className = 'ws-crumbs';
  crumbs.setAttribute('aria-label', 'Ruta dentro del workspace');

  const errors = document.createElement('div');
  errors.className = 'ws-errors';
  errors.setAttribute('role', 'alert');

  const list = document.createElement('div');
  list.className = 'ws-list';
  list.setAttribute('role', 'tree');
  list.setAttribute('aria-label', 'Carpetas del workspace');

  element.append(toolbar, crumbs, errors, list);

  const state = { path: '', loading: false, workspaceRoot: '', hostWorkspaceRoot: '' };

  function renderNote(text) {
    const note = document.createElement('p');
    note.className = 'ws-note';
    note.textContent = text;
    return note;
  }

  function render(data) {
    upButton.disabled = !state.path;
    rootBadge.textContent = state.hostWorkspaceRoot || state.workspaceRoot || '';
    rootBadge.title = state.hostWorkspaceRoot || state.workspaceRoot || '';

    crumbs.replaceChildren();
    for (const crumb of crumbsFor(state.path, rootLabelOf(state.workspaceRoot))) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ws-crumb';
      button.textContent = crumb.label;
      button.disabled = crumb.rel === state.path;
      button.addEventListener('click', () => load(crumb.rel));
      crumbs.append(button);
    }

    list.replaceChildren();
    const dirs = Array.isArray(data.dirs) ? data.dirs : [];
    const files = Array.isArray(data.files) ? data.files : [];

    if (!dirs.length && !files.length) {
      list.append(emptyState('Carpeta vacía'));
      return;
    }
    for (const dir of dirs) list.append(dirRow(dir));
    if (files.length) list.append(renderNote(`${files.length} archivo(s) en esta carpeta`));
    if (data.truncated) list.append(renderNote(`Mostrando 200 de ${data.total} entradas.`));
  }

  function dirRow(dir) {
    const row = document.createElement('div');
    row.className = 'ws-row';
    row.setAttribute('role', 'treeitem');

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'ws-row-name';
    open.textContent = `📁 ${dir.name}`;
    open.title = dir.rel;
    open.addEventListener('click', () => load(dir.rel));

    const actions = document.createElement('div');
    actions.className = 'ws-row-actions';
    if (dir.isAdopted) actions.append(badge('adoptado', 'accent'));
    else if (dir.isProject) actions.append(badge('proyecto', 'success'));

    const adopt = document.createElement('button');
    adopt.type = 'button';
    adopt.className = 'btn btn-primary btn-sm';
    adopt.textContent = dir.isProject ? 'Activar' : 'Adoptar';
    adopt.disabled = !dir.isProject && mode === 'single';
    if (adopt.disabled) adopt.title = 'Modo single: define AGENT_WORKSPACE_ROOT';
    adopt.addEventListener('click', () => selectDirectory(dir, adopt));
    actions.append(adopt);

    row.append(open, actions);
    return row;
  }

  async function selectDirectory(dir, button) {
    button.disabled = true;
    errors.replaceChildren();
    try {
      const result = dir.isProject && dir.projectId
        ? await requestJson(`/api/projects/${encodeURIComponent(dir.projectId)}/activate`, { method: 'POST' })
        : await requestJson('/api/projects/adopt', {
            method: 'POST',
            body: { folderPath: dir.rel, activate: true },
          });
      toast(`Proyecto activo: ${result.project?.name || dir.name}`, { type: 'success' });
      onSelect?.(result, dir);
      await load(state.path);
    } catch (error) {
      button.disabled = false;
      showError(errors, error, () => selectDirectory(dir, button));
    }
  }

  async function load(rel = '') {
    if (state.loading) return;
    state.loading = true;
    upButton.disabled = true;
    errors.replaceChildren();
    list.replaceChildren(renderNote('Cargando…'));
    try {
      const data = await requestJson(
        `/api/workspace/browse?path=${encodeURIComponent(rel || '.')}`
      );
      state.path = data.path || '';
      state.workspaceRoot = data.workspaceRoot || state.workspaceRoot;
      state.hostWorkspaceRoot = data.hostWorkspaceRoot || state.hostWorkspaceRoot;
      render(data);
    } catch (error) {
      list.replaceChildren();
      showError(errors, error, () => load(rel));
    } finally {
      state.loading = false;
      upButton.disabled = !state.path;
    }
  }

  upButton.addEventListener('click', () => load(parentPath(state.path)));
  refreshButton.addEventListener('click', () => load(state.path));

  return {
    element,
    load,
    reload: () => load(state.path),
    getPath: () => state.path,
  };
}

export function openWorkspaceBrowser({ mode = 'multi', onAdopted = null } = {}) {
  const browser = createWorkspaceBrowser({
    mode,
    onSelect: (result, dir) => {
      closeModal();
      onAdopted?.(result, dir);
    },
  });
  openModal({
    title: 'Workspace · seleccionar carpeta',
    content: browser.element,
    actions: [{ label: 'Cerrar' }],
  });
  browser.reload();
  return browser;
}

export const __testing = { parentPath, rootLabelOf, crumbsFor };
