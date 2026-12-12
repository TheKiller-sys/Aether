import { connectSSE } from './core/sse.js';
import { start as startRouter } from './core/router.js';
import { start as startPalette } from './components/commandPalette.js';
import { start as startInspector } from './components/inspector.js';
import { start as startToasts } from './components/toast.js';
import { loadAppearance } from './core/prefs.js';
import { getState, setState, subscribe } from './core/store.js';
import { icon } from './core/icons.js';

window.ui = {
  inspector: { tab: 'run', runId: null, filePath: null, step: null }
};

loadAppearance();
setState(state => ({
  ...state,
  ui: {
    ...state.ui,
    theme: document.documentElement.dataset.theme,
    density: document.documentElement.dataset.density
  }
}));

const connectionBanner = document.getElementById('connectionBanner');
function renderConnection(state) {
  if (!connectionBanner) return;
  connectionBanner.hidden = state.conn.connected;
  connectionBanner.textContent = `SSE desconectado, reintentando… (intento ${state.conn.retries})`;
}
subscribe(renderConnection);
renderConnection(getState());

const topProject = document.getElementById('topProject');
const topPhase = document.getElementById('topPhase');
const topConn = document.getElementById('topConn');
function renderTopbar(state) {
  if (topProject) topProject.textContent = state.projects.activeId || '—';
  if (topPhase) topPhase.textContent = state.run.phase || 'idle';
  if (topConn) topConn.className = `dot ${state.conn.connected ? 'dot-live' : 'dot-off'}`;
}
subscribe(renderTopbar);
renderTopbar(getState());

const inspectorToggle = document.getElementById('inspectorToggle');
const inspectorBackdrop = document.getElementById('inspectorBackdrop');
const closeInspector = () => {
  document.body.classList.remove('inspector-open');
  inspectorToggle?.setAttribute('aria-expanded', 'false');
};
inspectorToggle?.addEventListener('click', () => {
  const isOpen = document.body.classList.toggle('inspector-open');
  inspectorToggle.setAttribute('aria-expanded', String(isOpen));
});
inspectorBackdrop?.addEventListener('click', closeInspector);
document.querySelector('.inspector-close')?.addEventListener('click', closeInspector);
window.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeInspector();
});

startToasts();
const railIcons = {
  home: 'home', chat: 'chat', runs: 'runs', projects: 'projects', files: 'files',
  workspace: 'workspace', settings: 'settings', work: 'work', diagnostics: 'diagnostics'
};
for (const link of document.querySelectorAll('.rail-link[data-view]')) {
  const name = railIcons[link.dataset.view];
  if (name) link.replaceChildren(icon(name));
}
startInspector();
startPalette();
connectSSE();
startRouter();
