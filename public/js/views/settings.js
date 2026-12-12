import { requestJson, page, card, showError, badge } from './common.js';
import { setAppearance } from '../core/prefs.js';
import { mountTabs } from '../components/tabs.js';
import { setState } from '../core/store.js';

const sections = [
  { id: 'appearance', label: 'Apariencia' },
  { id: 'agent', label: 'Agente' },
  { id: 'coding', label: 'Coding' },
  { id: 'verification', label: 'Verificación' },
  { id: 'sandbox', label: 'Sandbox' },
  { id: 'llm', label: 'LLM' }
];

const definitions = [
  { path: 'architect.enabled', group: 'agent', label: 'Arquitectura habilitada', type: 'boolean', defaultValue: true, effect: 'Permite al agente dividir tareas complejas en partes planificadas.' },
  { path: 'architect.maxParts', group: 'agent', label: 'Máximo de partes', type: 'number', min: 1, max: 50, step: 1, defaultValue: 20, effect: 'Limita la cantidad de partes que puede generar el arquitecto.' },
  { path: 'coding.requireUserConfirmationForWrites', group: 'coding', label: 'Confirmar escrituras', type: 'boolean', defaultValue: false, effect: 'Solicita confirmación antes de aplicar escrituras de archivos.' },
  { path: 'coding.maxIterations', group: 'coding', label: 'Máximo de iteraciones (run)', type: 'number', min: 1, max: 20000, step: 100, defaultValue: 20000, effect: 'Límite de iteraciones del ciclo de coding.' },
  { path: 'persona.maxToolCallIterations', group: 'agent', label: 'Iteraciones de acción en chat', type: 'number', min: 6, max: 20000, step: 100, defaultValue: 20000, effect: 'Presupuesto del bucle de tool-calling del chat.' },
  { path: 'persona.maxToolCallDeadlineMs', group: 'agent', label: 'Deadline del turno (ms, 0 = sin límite)', type: 'number', min: 0, max: 86400000, step: 60000, defaultValue: 0, effect: 'Corta el turno de chat por tiempo.' },
  { path: 'coding.maxFilesToExplore', group: 'coding', label: 'Máximo de archivos explorados', type: 'number', min: 1, max: 500, step: 1, defaultValue: 50, effect: 'Límite de archivos que el agente explora por ciclo.' },
  { path: 'coding.maxContextChars', group: 'coding', label: 'Máximo de caracteres de contexto', type: 'number', min: 20000, max: 2000000, step: 1000, defaultValue: 200000, effect: 'Presupuesto máximo de caracteres enviado como contexto.' },
  { path: 'coding.exploreIndexWaitMs', group: 'coding', label: 'Espera del índice (ms)', type: 'number', min: 0, max: 120000, step: 1000, defaultValue: 15000, effect: 'Tiempo máximo que la exploración espera por el índice del proyecto.' },
  { path: 'verifier.runtime.enabled', group: 'verification', label: 'Verificación runtime habilitada', type: 'boolean', defaultValue: true, effect: 'Ejecuta verificaciones de runtime al completar cambios.' },
  { path: 'verifier.runtime.maxAutoFixAttempts', group: 'verification', label: 'Intentos de autocorrección', type: 'range', min: 1, max: 20, step: 1, defaultValue: 7, effect: 'Cantidad máxima de intentos para corregir fallos de runtime.' },
  { path: 'verifier.runtime.enableScreenshots', group: 'verification', label: 'Capturar screenshots', type: 'boolean', defaultValue: true, effect: 'Habilita capturas durante la verificación visual.' },
  { path: 'sandbox.auditShell', group: 'sandbox', label: 'Auditar comandos de shell', type: 'boolean', defaultValue: false, effect: 'Registra información de auditoría para llamadas a shell.' }
];

let controller;
let searchTimer;

function readPath(object, path) {
  return path.split('.').reduce((value, key) => value?.[key], object);
}

function nestPath(path, value) {
  return path.split('.').reverse().reduce((nested, key) => ({ [key]: nested }), value);
}

function setValue(object, path, value) {
  const keys = path.split('.');
  let target = object;
  for (const key of keys.slice(0, -1)) target = target[key];
  target[keys.at(-1)] = value;
}

function settingControl(definition, current) {
  const row = document.createElement('article');
  row.className = 'setting-control';
  row.dataset.settingSearch = `${definition.label} ${definition.path} ${definition.effect}`.toLowerCase();

  const heading = document.createElement('div');
  heading.className = 'setting-heading';
  const label = document.createElement('label');
  label.className = 'setting-label';
  label.textContent = definition.label;
  const path = document.createElement('code');
  path.textContent = definition.path;
  const modified = badge('Modificado', 'warning');
  modified.hidden = Object.is(current, definition.defaultValue);
  heading.append(label, path, modified);

  const input = document.createElement('input');
  input.type = definition.type === 'boolean' ? 'checkbox' : definition.type === 'range' ? 'range' : 'number';
  input.setAttribute('aria-label', definition.label);
  if (definition.type === 'boolean') input.checked = Boolean(current);
  else {
    input.min = String(definition.min);
    input.max = String(definition.max);
    input.step = String(definition.step);
    input.value = String(current ?? definition.defaultValue);
  }
  const value = document.createElement('output');
  value.className = 'setting-value';
  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'btn btn-ghost btn-sm';
  restore.textContent = 'Restaurar';
  restore.disabled = Object.is(current, definition.defaultValue);
  const updateValue = () => {
    const next = definition.type === 'boolean' ? input.checked : Number(input.value);
    value.textContent = String(next);
    modified.hidden = Object.is(next, definition.defaultValue);
    restore.disabled = Object.is(next, definition.defaultValue);
  };
  updateValue();
  input.addEventListener('input', updateValue);

  const details = document.createElement('p');
  details.className = 'setting-details';
  details.textContent = `Actual: ${String(current)} · Default: ${String(definition.defaultValue)} · Rango: ${definition.type === 'boolean' ? 'activado / desactivado' : `${definition.min}–${definition.max}`}`;
  details.title = definition.effect;
  details.setAttribute('aria-label', definition.effect);

  const controls = document.createElement('div');
  controls.className = 'setting-input-row';
  controls.append(input, value);

  const actions = document.createElement('div');
  actions.className = 'setting-actions';
  actions.append(restore);

  row.append(heading, controls, details, actions);
  return { row, input, modified, value, restore, updateValue, details };
}

function appearanceControl(parent, title, attribute, values, current, defaultValue, effect, onChange) {
  const row = document.createElement('article');
  row.className = 'setting-control';
  row.dataset.settingSearch = `${title} ${attribute} ${effect}`.toLowerCase();
  const heading = document.createElement('div');
  heading.className = 'setting-heading';
  const label = document.createElement('strong');
  label.className = 'setting-label';
  label.textContent = title;
  const modified = badge('Modificado', 'warning');
  modified.hidden = current === defaultValue;
  heading.append(label, badge(attribute, 'muted'), modified);
  const select = document.createElement('select');
  select.setAttribute('aria-label', title);
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
  select.value = current;
  const details = document.createElement('p');
  details.className = 'setting-details';
  details.textContent = `Actual: ${current} · Default: ${defaultValue} · Rango: ${values.join(' / ')}`;
  details.title = effect;
  details.setAttribute('aria-label', effect);
  const actions = document.createElement('div');
  actions.className = 'setting-actions';
  const restore = document.createElement('button');
  restore.type = 'button';
  restore.className = 'btn btn-ghost btn-sm';
  restore.textContent = 'Restaurar';
  restore.disabled = current === defaultValue;
  let selected = current;
  const save = async value => {
    select.disabled = true;
    try {
      await onChange(attribute, value);
      select.value = value;
      details.textContent = `Actual: ${value} · Default: ${defaultValue} · Rango: ${values.join(' / ')}`;
      modified.hidden = value === defaultValue;
      restore.disabled = value === defaultValue;
      selected = value;
    } catch (error) {
      select.value = selected;
      throw error;
    } finally {
      select.disabled = false;
    }
  };
  select.addEventListener('change', () => save(select.value).catch(() => {}));
  restore.addEventListener('click', () => save(defaultValue).catch(() => {}));
  actions.append(restore);
  row.append(heading, select, details, actions);
  parent.append(row);
}

export async function mount({ host }) {
  controller = new AbortController();
  const signal = controller.signal;
  const view = page(host, 'Ajustes');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'settings-search';
  search.placeholder = 'Buscar parámetros…';
  search.setAttribute('aria-label', 'Buscar parámetros');
  const tabs = mountTabs(view, sections.map(({ id, label }) => ({ id, label })));
  view.insertBefore(search, tabs.panes.get('appearance').parentElement);

  try {
    const config = await requestJson('/api/config', { signal });
    if (signal.aborted) return;

    const appearancePanel = tabs.panes.get('appearance');
    const appearance = card(appearancePanel, 'Preferencias visuales');
    const appearanceDefaults = { 'data-theme': 'dark', 'data-density': 'normal', 'data-motion': 'full' };
    const appearanceOptions = [
      ['Tema', 'data-theme', ['dark', 'light'], 'Cambia la paleta de colores de la interfaz.'],
      ['Densidad', 'data-density', ['normal', 'compact'], 'Ajusta el espacio vertical y el tamaño de las filas.'],
      ['Animaciones', 'data-motion', ['full', 'reduce'], 'Reduce las animaciones de interfaz cuando se selecciona reducir.']
    ];
    for (const [label, attribute, values, effect] of appearanceOptions) {
      appearanceControl(appearance, label, attribute, values, document.body.getAttribute(attribute) || appearanceDefaults[attribute], appearanceDefaults[attribute], effect, async (key, value) => {
        const previous = document.body.getAttribute(key) || appearanceDefaults[key];
        try {
          await setAppearance(key, value, { sync: true });
          setState(state => ({
            ...state,
            ui: { ...state.ui, [key.slice(5)]: value }
          }));
        } catch (error) {
          setAppearance(key, previous);
          if (!signal.aborted) {
            showError(appearance, error);
            throw error;
          }
        }
      });
    }

    for (const definition of definitions) {
      const current = readPath(config, definition.path) ?? definition.defaultValue;
      const group = tabs.panes.get(definition.group);
      const section = group.querySelector('.settings-group') || card(group, sections.find(item => item.id === definition.group).label);
      section.classList.add('settings-group');
      const control = settingControl(definition, current);
      const save = async value => {
        control.input.disabled = true;
        try {
          const result = await requestJson('/api/config', {
            method: 'PATCH',
            signal,
            body: nestPath(definition.path, value)
          });
          if (signal.aborted) return;
          const rejected = result.rejected || [];
          if (rejected.length) {
            throw new Error(rejected.map(item => `${item.path}: ${item.reason}`).join(' · '));
          }
          const applied = (result.applied || []).find(item => item.path === definition.path);
          if (!applied) throw new Error(`El backend no confirmó el cambio de ${definition.path}.`);
          setValue(config, definition.path, applied.to);
          if (definition.type === 'boolean') control.input.checked = Boolean(applied.to);
          else control.input.value = String(applied.to);
          control.restore.disabled = Object.is(applied.to, definition.defaultValue);
          control.detailsText = `Actual: ${String(applied.to)} · Default: ${String(definition.defaultValue)}`;
          control.modified.hidden = Object.is(applied.to, definition.defaultValue);
          control.updateValue();
          control.details.textContent = `${control.detailsText} · Rango: ${definition.type === 'boolean' ? 'activado / desactivado' : `${definition.min}–${definition.max}`}`;
          control.row.querySelector('.setting-error')?.remove();
        } catch (error) {
          if (!signal.aborted) {
            const message = document.createElement('p');
            message.className = 'page-error setting-error';
            message.textContent = error.message;
            control.row.querySelector('.setting-error')?.remove();
            control.row.append(message);
          }
        } finally {
          if (!signal.aborted) control.input.disabled = false;
        }
      };
      control.input.addEventListener('change', () => {
        const value = definition.type === 'boolean' ? control.input.checked : Number(control.input.value);
        save(value);
      });
      control.restore.addEventListener('click', () => save(definition.defaultValue));
      section.append(control.row);
    }

    const llmPanel = tabs.panes.get('llm');
    const llmCard = card(llmPanel, 'Proveedor y modelo');
    llmCard.append(badge('Requiere reinicio', 'warning'));
    const llmValues = document.createElement('div');
    llmValues.append(
      Object.assign(document.createElement('p'), { textContent: `Proveedor: ${config.llm?.provider || '—'}` }),
      Object.assign(document.createElement('p'), { textContent: `Modelo: ${config.llm?.model || '—'}` }),
      Object.assign(document.createElement('p'), { textContent: `Configurado: ${config.llm?.configured ? 'Sí' : 'No'}` })
    );
    llmCard.append(llmValues);

    search.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
      const query = search.value.trim().toLowerCase();
      for (const section of tabs.panes.values()) {
        section.querySelectorAll('.setting-control').forEach(row => {
          row.hidden = query !== '' && !row.dataset.settingSearch.includes(query);
        });
        section.querySelectorAll('.page-card').forEach(group => {
          if (group.classList.contains('settings-group')) {
            group.hidden = query !== '' && ![...group.querySelectorAll('.setting-control')].some(row => !row.hidden);
          }
        });
      }
      }, 150);
    });
  } catch (error) {
    if (error.name !== 'AbortError' && !signal.aborted) showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  clearTimeout(searchTimer);
}
