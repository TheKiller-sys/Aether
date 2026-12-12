import { getState, setState, subscribe } from '../core/store.js';
import { kvGrid, emptyState, badge, formatBytes } from '../views/common.js';
import { mount as mountErrorCard } from '../widgets/errorCard.js';
import { fetchWithAuth } from '../core/api.js';

const tabs = document.querySelector('.inspector-tabs');
const body = document.getElementById('inspectorBody');
let tabControl;
let renderController;
let detachStore;
let errorCleanup;
const tabDefinitions = [
  { id: 'run', label: 'Run' },
  { id: 'thought', label: 'Razonamiento' },
  { id: 'file', label: 'Archivo' },
  { id: 'metrics', label: 'Métricas' }
];

function inspectorState() {
  return getState().ui.inspector;
}

function setInspector(patch) {
  const inspector = { ...inspectorState(), ...patch };
  window.ui.inspector = inspector;
  setState(state => ({ ...state, ui: { ...state.ui, inspector } }));
}

async function fetchJson(url, signal) {
  const response = await fetchWithAuth(url, { signal });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function addFullViewButton(parent, target, disabled = false) {
  const button = document.createElement('a');
  button.className = 'btn btn-ghost btn-sm inspector-full-view';
  button.textContent = 'Abrir en vista completa';
  button.href = target || '#/chat';
  if (disabled) {
    button.setAttribute('aria-disabled', 'true');
    button.tabIndex = -1;
    button.addEventListener('click', event => event.preventDefault());
  }
  parent.append(button);
}

function createEmpty(message, target) {
  body.replaceChildren(emptyState(message));
  addFullViewButton(body, target, !target);
}

function text(value) {
  if (value === null || value === undefined || value === '') return '—';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function formatMetrics(metrics) {
  const result = {};
  for (const [group, values] of Object.entries(metrics)) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      result[group] = text(values);
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      result[`${group}.${key}`] = text(value);
    }
  }
  return result;
}

function renderThought(step) {
  const section = document.createElement('section');
  section.className = 'inspector-thought';
  const title = document.createElement('h3');
  title.textContent = step.label || step.type || 'Paso de pensamiento';
  section.append(title);
  if (Number.isFinite(step.confidence)) {
    const confidence = document.createElement('progress');
    confidence.className = 'thought-confidence';
    confidence.max = 1;
    confidence.value = Math.max(0, Math.min(1, step.confidence));
    const label = document.createElement('p');
    label.textContent = `Confianza: ${step.confidence.toFixed(2)}`;
    section.append(confidence, label);
  }
  if (step.cost !== undefined) section.append(kvGrid({ Costo: step.cost }));
  for (const key of ['input', 'output', 'justification']) {
    if (step[key] === undefined || step[key] === null) continue;
    const heading = document.createElement('h4');
    heading.textContent = key === 'justification' ? 'Justificación' : key === 'input' ? 'Entrada' : 'Salida';
    const pre = document.createElement('pre');
    pre.textContent = text(step[key]);
    section.append(heading, pre);
  }
  return section;
}

function renderFile(data, filePath) {
  const metadata = document.createElement('div');
  metadata.className = 'inspector-file-metadata';
  metadata.append(badge(data.language || data.file?.language || 'archivo', 'accent'));
  metadata.append(kvGrid({
    Ruta: filePath,
    Tamaño: formatBytes(data.size ?? data.file?.size ?? new Blob([data.content || '']).size),
    Lenguaje: data.language || data.file?.language || '—'
  }));
  const lines = document.createElement('ol');
  lines.className = 'inspector-file-lines';
  for (const line of String(data.content || '').split('\n')) {
    const item = document.createElement('li');
    const code = document.createElement('code');
    code.textContent = line || ' ';
    item.append(code);
    lines.append(item);
  }
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn btn-ghost btn-sm';
  copy.textContent = 'Copiar contenido';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(data.content || '');
      copy.textContent = 'Copiado';
    } catch (error) {
      copy.textContent = `No se pudo copiar: ${error.message}`;
    }
  });
  body.append(metadata, copy, lines);
}

async function render() {
  renderController?.abort();
  errorCleanup?.();
  errorCleanup = null;
  renderController = new AbortController();
  const { signal } = renderController;
  const { tab, runId, filePath, step } = inspectorState();
  body.replaceChildren();

  const fullView = runId
    ? `#/runs/${encodeURIComponent(runId)}`
    : filePath ? '#/files' : null;
  if (tab === 'run' && runId) {
    try {
      const response = await fetchJson(`/api/runs/${encodeURIComponent(runId)}`, signal);
      if (signal.aborted) return;
      const run = response.inMemory || response.inDatabase || response.live || response.run || response;
      const resolution = run.resolution || response.resolution || {};
      body.append(kvGrid({
        Run: run.id || run.run_id || runId,
        Estado: run.status || run.state || resolution.status || '—',
        Fase: run.phase || response.phase || '—',
        Resolución: resolution.status || '—',
        Proyecto: run.projectId || run.project_id || '—'
      }));
      const errorHost = document.createElement('div');
      body.append(errorHost);
      const explanation = response.explanation || run.explanation;
      if (explanation) errorCleanup = mountErrorCard(errorHost, { explanation });
      else errorHost.append(emptyState('El run no tiene una explicación de error.'));
      addFullViewButton(body, fullView);
    } catch (error) {
      if (!signal.aborted) {
        body.append(emptyState(error.message));
        addFullViewButton(body, fullView);
      }
    }
  } else if (tab === 'thought') {
    if (step) {
      body.append(renderThought(step));
      addFullViewButton(body, fullView);
    } else if (runId) {
      try {
        const response = await fetchJson(`/api/runs/${encodeURIComponent(runId)}/trace`, signal);
        if (signal.aborted) return;
        const root = response.trace?.root;
        if (!root) body.append(emptyState('La traza no contiene pasos.'));
        else body.append(renderThought(root));
        addFullViewButton(body, fullView);
      } catch (error) {
        if (!signal.aborted) body.append(emptyState(error.message));
      }
    } else {
      createEmpty('Selecciona un paso o run para ver el pensamiento.', fullView);
    }
  } else if (tab === 'file' && filePath) {
    try {
      const query = new URLSearchParams({ path: filePath });
      const data = await fetchJson(`/api/files/content?${query}`, signal);
      if (signal.aborted) return;
      renderFile(data, filePath);
      addFullViewButton(body, fullView);
    } catch (error) {
      if (!signal.aborted) createEmpty(error.message, fullView);
    }
  } else if (tab === 'metrics') {
    try {
      const metrics = await fetchJson('/api/metrics', signal);
      if (signal.aborted) return;
      body.append(kvGrid(formatMetrics(metrics)));
      addFullViewButton(body, '#/diagnostics');
    } catch (error) {
      if (!signal.aborted) createEmpty(error.message, '#/diagnostics');
    }
  } else {
    createEmpty('Selecciona un run, un paso o un archivo para ver su contexto.', fullView);
  }
}

function update() {
  const inspector = inspectorState();
  window.ui.inspector = inspector;
  tabControl?.activate(inspector.tab, { notify: false });
  render();
}

export function start() {
  if (!tabs || !body) return;
  tabs.setAttribute('role', 'tablist');
  body.setAttribute('role', 'tabpanel');
  body.id = 'inspectorBody';
  const buttons = new Map();
  for (const definition of tabDefinitions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = `inspector-tab-${definition.id}`;
    button.dataset.tab = definition.id;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', body.id);
    button.textContent = definition.label;
    button.addEventListener('click', () => setInspector({ tab: definition.id }));
    tabs.append(button);
    buttons.set(definition.id, button);
  }
  tabControl = {
    activate(id) {
      for (const [tabId, button] of buttons) {
        const selected = tabId === id;
        button.setAttribute('aria-selected', String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
      body.setAttribute('aria-labelledby', `inspector-tab-${id}`);
    }
  };
  tabs.addEventListener('keydown', event => {
    const active = [...buttons.values()].indexOf(document.activeElement);
    if (active < 0) return;
    let next;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (active + 1) % buttons.size;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (active - 1 + buttons.size) % buttons.size;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.size - 1;
    else return;
    event.preventDefault();
    const button = [...buttons.values()][next];
    button.focus();
    setInspector({ tab: button.dataset.tab });
  });
  const onChange = () => {
    const inspector = window.ui.inspector;
    setState(state => ({ ...state, ui: { ...state.ui, inspector } }));
  };
  window.addEventListener('inspector:change', onChange);
  detachStore = subscribe(update);
  update();
}
