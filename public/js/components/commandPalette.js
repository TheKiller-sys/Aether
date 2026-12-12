import { setState } from '../core/store.js';
import { loadAppearance, resetPreferences, setAppearance } from '../core/prefs.js';
import { fetchWithAuth } from '../core/api.js';

const palette = document.getElementById('commandPalette');
const input = document.getElementById('commandInput');
const results = document.getElementById('commandResults');
let commands = [];

function command(label, action, keywords = '') {
  return { label, action, search: `${label} ${keywords}`.toLowerCase() };
}

function getCommands() {
  const views = [
    ['Chat', '#/chat'],
    ['Runs', '#/runs'],
    ['Proyectos', '#/projects'],
    ['Archivos', '#/files'],
    ['Ajustes', '#/settings'],
    ['Modo Trabajo', '#/work'],
    ['Diagnósticos', '#/diagnostics']
  ];
  const actions = views.map(([label, hash]) => command(`Ir a ${label}`, () => { location.hash = hash; }, 'vista navegar'));
  actions.push(
    command('Gestionar proyectos', () => { location.hash = '#/projects'; }, 'cambiar proyecto'),
    command('Seleccionar sesión', () => {
      location.hash = '#/chat';
      requestAnimationFrame(() => document.querySelector('.chat-session-list button')?.focus());
    }, 'cambiar sesión')
  );
  actions.push(
    command('Ver run activo', async () => openActiveRun(false), 'run actual'),
    command('Ver trace del run activo', async () => openActiveRun(true), 'trace timeline'),
    command('Alternar tema', toggleTheme, 'apariencia dark light'),
    command('Alternar densidad', toggleDensity, 'compact normal'),
    command('Restaurar ajustes de apariencia', resetAppearance, 'restaurar ajustes')
  );
  const help = command('Atajos de teclado', () => {
    showHelp();
  }, 'ayuda shortcuts');
  actions.push(help);
  return actions;
}

async function openActiveRun(showTrace) {
  const response = await fetchWithAuth('/api/runs/active');
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  const runId = data.currentRun?.id || data.pausedRuns?.[0]?.runId || data.run?.id || data.runId || data.id;
  if (!runId) throw new Error('No hay un run activo');
  window.ui.inspector = { ...window.ui.inspector, runId, tab: showTrace ? 'thought' : 'run' };
  setState(state => ({ ...state, ui: { ...state.ui, inspector: window.ui.inspector } }));
  location.hash = `#/runs/${encodeURIComponent(runId)}`;
}

function toggleTheme() {
  const value = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  setAppearance('data-theme', value);
  setState(state => ({ ...state, ui: { ...state.ui, theme: value } }));
}

function toggleDensity() {
  const value = document.documentElement.dataset.density === 'compact' ? 'normal' : 'compact';
  setAppearance('data-density', value);
  setState(state => ({ ...state, ui: { ...state.ui, density: value } }));
}

function resetAppearance() {
  resetPreferences();
  setState(state => ({ ...state, ui: { ...state.ui, theme: 'dark', density: 'normal' } }));
}

function showHelp() {
  results.replaceChildren();
  const message = document.createElement('p');
  message.textContent = 'Ctrl/Cmd+K: paleta · Ctrl/Cmd+1–7: vistas · ?: atajos · Esc: cerrar';
  results.append(message);
}

function showActionError(error) {
  open();
  const message = document.createElement('p');
  message.className = 'page-error';
  message.textContent = error.message;
  results.replaceChildren(message);
}

function render() {
  results.replaceChildren();
  const query = input.value.trim().toLowerCase();
  const matches = commands.filter(item => item.search.includes(query));
  for (const item of matches) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'option');
    button.textContent = item.label;
    button.addEventListener('click', async () => {
      try {
        await item.action();
        close();
      } catch (error) {
        showActionError(error);
      }
    });
    results.append(button);
  }
}

export function open() {
  commands = getCommands();
  palette.hidden = false;
  input.value = '';
  render();
  input.focus();
}

export function close() {
  palette.hidden = true;
}

export function start() {
  input.addEventListener('input', render);
  palette.addEventListener('click', event => {
    if (event.target.matches('[data-command-close]')) close();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') results.querySelector('button')?.click();
  });
  document.addEventListener('keydown', event => {
    const modifier = event.metaKey || event.ctrlKey;
    if (modifier && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      open();
      return;
    }
    if (modifier && /^[1-7]$/.test(event.key)) {
      event.preventDefault();
      const hashes = ['#/chat', '#/runs', '#/projects', '#/files', '#/settings', '#/work', '#/diagnostics'];
      const hash = hashes[Number(event.key) - 1];
      if (event.key === '7') openActiveRun(false).catch(showActionError);
      else location.hash = hash;
      return;
    }
    if (event.key === '?' && !['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) {
      open();
      showHelp();
    }
    if (event.key === 'Escape') close();
  });
  window.addEventListener('hashchange', close);
  loadAppearance();
}
