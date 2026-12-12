import { requestJson, page, card, kvGrid, showError, badge, emptyState } from './common.js';
import { openModal, confirmDialog } from '../components/modal.js';
import { toast } from '../components/toast.js';
import { openWorkspaceBrowser } from '../components/workspaceBrowser.js';

let controller;

function projectName(project) {
  return project.name || project.id || 'Proyecto';
}

function projectFields(project) {
  const health = project.health;
  const healthText = health && typeof health === 'object'
    ? [health.status, health.state, health.message].filter(Boolean).join(' · ')
    : health;
  return {
    ID: project.id,
    Framework: project.stack?.framework || project.framework || project.detectedFramework || project.context?.framework || '—',
    Working: Array.isArray(project.workingPaths) && project.workingPaths.length
      ? project.workingPaths.join(', ')
      : '—',
    Salud: healthText || '—',
    Archivos: project.fileCount ?? project.filesCount ?? project.files?.length ?? '—',
    Ruta: project.path || '—'
  };
}

function projectForm(title, values, onSubmit) {
  const form = document.createElement('form');
  form.className = 'project-form';
  const name = document.createElement('input');
  name.required = true;
  name.value = values.name || '';
  name.placeholder = 'Nombre del proyecto';
  name.setAttribute('aria-label', 'Nombre del proyecto');
  const description = document.createElement('textarea');
  description.value = values.description || '';
  description.placeholder = 'Descripción';
  description.setAttribute('aria-label', 'Descripción del proyecto');
  form.append(name, description);
  const activate = document.createElement('label');
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = Boolean(values.activate);
  activate.append(checkbox, document.createTextNode('Activar al crear'));
  if (title === 'Crear proyecto') form.append(activate);
  const dialog = openModal({
    title,
    content: form,
    actions: [
      { label: 'Cancelar' },
      {
        label: title === 'Crear proyecto' ? 'Crear' : 'Guardar',
        className: 'btn btn-primary',
        close: false,
        onClick: async () => {
          if (!name.value.trim()) return;
          try {
            await onSubmit({ name: name.value.trim(), description: description.value.trim(), activate: checkbox.checked });
            document.getElementById('overlayHost').replaceChildren();
          } catch (error) {
            showError(dialog, error);
          }
        }
      }
    ]
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    dialog.querySelector('footer button:last-child')?.click();
  });
}

export async function mount({ host }) {
  const activeController = new AbortController();
  controller = activeController;
  const view = page(host, 'Proyectos');
  const actions = document.createElement('div');
  actions.className = 'view-actions';
  const create = document.createElement('button');
  create.type = 'button';
  create.textContent = 'Crear proyecto';
  const adoptFolder = document.createElement('button');
  adoptFolder.type = 'button';
  adoptFolder.className = 'btn btn-ghost';
  adoptFolder.textContent = 'Adoptar carpeta';
  adoptFolder.addEventListener('click', async () => {
    try {
      const info = await requestJson('/api/projects', { signal: activeController.signal });
      if (activeController.signal.aborted || controller !== activeController) return;
      openWorkspaceBrowser({
        mode: info.mode || 'multi',
        onAdopted: () => {
          refresh().catch(error => {
            if (error.name !== 'AbortError' && controller === activeController) {
              showError(view, error);
            }
          });
        },
      });
    } catch (error) {
      if (error.name !== 'AbortError') showError(view, error);
    }
  });
  const explorer = document.createElement('button');
  explorer.type = 'button';
  explorer.className = 'btn btn-ghost';
  explorer.textContent = 'Abrir explorador';
  explorer.addEventListener('click', () => { window.location.hash = '#/workspace'; });
  actions.append(create, adoptFolder, explorer);
  const list = document.createElement('div');
  list.className = 'project-grid';
  view.append(actions, list);

  const refresh = async () => {
    const data = await requestJson('/api/projects/summaries', { signal: activeController.signal });
    if (activeController.signal.aborted || controller !== activeController) return;
    list.replaceChildren();
    const projects = data.projects || [];
    if (!projects.length) list.append(emptyState('No hay proyectos.'));
    for (const project of projects) {
      const item = card(list, projectName(project));
      item.classList.add('project-card');
      const projectId = project.id;
      item.append(badge(projectId === data.activeId ? 'Activo' : 'Inactivo', projectId === data.activeId ? 'success' : 'muted'));
      const framework = project.stack?.framework || project.framework || project.detectedFramework || project.context?.framework;
      if (framework) item.append(badge(String(framework), 'accent'));
      if (project.isAdopted) item.append(badge('adoptado', 'accent'));
      item.append(kvGrid(projectFields(project)));
      const detailsPromise = requestJson(`/api/projects/${encodeURIComponent(projectId)}/context`, {
        signal: activeController.signal
      });
      detailsPromise.then(details => {
        if (activeController.signal.aborted || !item.isConnected) return;
        const terms = [...item.querySelectorAll('.kv-grid dt')];
        const fileTerm = terms.find(term => term.textContent === 'Archivos');
        if (fileTerm?.nextElementSibling && details.filesCount !== undefined) {
          fileTerm.nextElementSibling.textContent = String(details.filesCount);
        }
      }).catch(error => {
        if (error.name !== 'AbortError' && item.isConnected) showError(item, error);
      });

      const controls = document.createElement('div');
      controls.className = 'project-actions';
      const activate = document.createElement('button');
      activate.type = 'button';
      activate.textContent = 'Activar';
      activate.disabled = projectId === data.activeId;
      activate.addEventListener('click', async () => {
        try {
          await requestJson(`/api/projects/${encodeURIComponent(projectId)}/activate`, { method: 'POST' });
          toast('Proyecto activado', { type: 'success' });
          await refresh();
        } catch (error) { showError(item, error); }
      });
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.textContent = 'Renombrar';
      rename.addEventListener('click', () => projectForm('Renombrar proyecto', { name: projectName(project) }, async values => {
        await requestJson(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'PATCH', body: { name: values.name } });
        await refresh();
      }));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Eliminar';
      remove.addEventListener('click', async () => {
        const confirmed = await confirmDialog({
          title: 'Eliminar proyecto',
          message: `¿Eliminar ${projectName(project)}?`
        });
        if (!confirmed) return;
        try {
          await requestJson(`/api/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
          toast('Proyecto eliminado', { type: 'success' });
          await refresh();
        } catch (error) { showError(item, error); }
      });
      const context = document.createElement('button');
      context.type = 'button';
      context.textContent = 'Contexto y start-command';
      context.addEventListener('click', async () => {
        try {
          const [details, command] = await Promise.all([
            detailsPromise,
            requestJson(`/api/projects/${encodeURIComponent(projectId)}/start-command`, { signal: activeController.signal })
          ]);
          let contextGrid = item.querySelector('.project-context');
          if (!contextGrid) {
            contextGrid = document.createElement('div');
            contextGrid.className = 'project-context';
            item.append(contextGrid);
          }
          const contextValues = {
            Framework: details.stack?.framework || framework || '—',
            Contexto: details.summaryText || details.summary || details.description || '—',
            'Start command': command.oneLiner || command.command || command.startCommand || command.value || '—',
            'Archivos en contexto': details.filesCount
          };
          contextGrid.replaceChildren(kvGrid(contextValues));
        } catch (error) { showError(item, error); }
      });
      const working = document.createElement('button');
      working.type = 'button';
      working.textContent = 'Carpetas de trabajo';
      working.addEventListener('click', async () => {
        try {
          const suggestion = await requestJson(
            `/api/projects/${encodeURIComponent(projectId)}/working-paths/suggest`,
            { signal: activeController.signal }
          );
          if (activeController.signal.aborted || controller !== activeController) return;
          const input = document.createElement('input');
          input.type = 'text';
          input.value = (project.workingPaths || []).join(', ');
          input.placeholder = (suggestion.folders || []).map(folder => folder.path).join(', ') || 'src, app';
          input.setAttribute('aria-label', 'Carpetas de trabajo separadas por coma');
          const hint = document.createElement('p');
          hint.className = 'ws-note';
          hint.textContent = 'Separadas por coma. Vacío = todo el proyecto.';
          const wrap = document.createElement('div');
          wrap.append(input, hint);
          const dialog = openModal({
            title: 'Carpetas de trabajo',
            content: wrap,
            actions: [
              { label: 'Cancelar' },
              {
                label: 'Guardar',
                className: 'btn btn-primary',
                close: false,
                onClick: async () => {
                  try {
                    const paths = input.value.split(',').map(value => value.trim()).filter(Boolean);
                    await requestJson(
                      `/api/projects/${encodeURIComponent(projectId)}/working-paths`,
                      { method: 'PUT', body: { paths } }
                    );
                    toast('Carpetas de trabajo guardadas', { type: 'success' });
                    document.getElementById('overlayHost').replaceChildren();
                    await refresh();
                  } catch (error) {
                    showError(dialog, error);
                  }
                },
              },
            ],
          });
        } catch (error) {
          if (error.name !== 'AbortError') showError(item, error);
        }
      });
      controls.append(activate, rename, working, remove, context);
      item.append(controls);
    }
  };
  create.addEventListener('click', () => projectForm('Crear proyecto', { activate: true }, async values => {
    await requestJson('/api/projects', { method: 'POST', body: values });
    toast('Proyecto creado', { type: 'success' });
    await refresh();
  }));
  try {
    await refresh();
  } catch (error) {
    if (error.name !== 'AbortError') showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
}
