import { on } from '../core/sse.js';
import { request } from '../core/api.js';
import { showError } from './widgetCommon.js';
import { mountTabs } from '../components/tabs.js';
import { getState, subscribe } from '../core/store.js';

export function mount(container, { runId, screenshots = [], result: initialResult } = {}) {
  const abort = new AbortController();
  const state = { result: initialResult || null, channel: 'install', maxAttempts: 7 };
  const render = () => {
    const stored = runId === getState().run.activeId ? getState().run.verification : null;
    const verification = stored || state.result?.verification || state.result || {};
    const section = document.createElement('section');
    section.className = `verification-card ${verification.ok === false ? 'failed' : 'passed'}`;
    const title = document.createElement('h2');
    title.textContent = `Verificación runtime · ${verification.ok === false ? 'FALLÓ' : verification.ok ? 'OK' : 'SIN DATOS'}`;
    section.append(title);
    const attempts = document.createElement('p');
    const count = verification.attempts || verification.repairCycle?.attempts?.length || 0;
    const max = verification.maxAutoFixAttempts || state.maxAttempts;
    attempts.textContent = `Intentos ${count} / ${max}`;
    section.append(attempts);
    const getOutput = key => verification.checks?.[key] || verification[key] || verification.errors || [];
    const tabs = document.createElement('div');
    mountTabs(tabs, ['install', 'build', 'tests', 'stderr'].map(channel => ({
      id: channel, label: channel
    })), (channel, pane) => {
      state.channel = channel;
      const output = document.createElement('pre');
      output.textContent = JSON.stringify(getOutput(channel), null, 2);
      pane.replaceChildren(output);
    }, state.channel);
    section.append(tabs);
    if (screenshots.length) {
      const imageList = document.createElement('div');
      imageList.className = 'screenshot-grid';
      for (const screenshot of screenshots) {
        const image = document.createElement('img');
        image.src = screenshot.url;
        image.alt = screenshot.route || 'Runtime screenshot';
        image.loading = 'lazy';
        imageList.append(image);
      }
      section.append(imageList);
    }
    container.replaceChildren(section);
  };
  const cleanups = [
    subscribe(render),
    ...['coding_runtime_autofix_started', 'coding_runtime_autofix_succeeded', 'coding_runtime_autofix_failed']
      .map(type => on(type, data => { if (!runId || data.runId === runId) { state.result = { ...state.result, ...data }; render(); } }))
  ];
  if (runId && !initialResult) {
    request(`/api/runs/${encodeURIComponent(runId)}/verification`, { signal: abort.signal })
      .then(data => { state.result = data; render(); })
      .catch(error => { if (error.name !== 'AbortError') showError(container, error); });
  } else render();
  request('/api/config', { signal: abort.signal })
    .then(config => {
      state.maxAttempts = config.verifier?.runtime?.maxAutoFixAttempts || state.maxAttempts;
      render();
    })
    .catch(error => { if (error.name !== 'AbortError') showError(container, error); });
  return () => {
    abort.abort();
    cleanups.forEach(cleanup => cleanup());
  };
}
