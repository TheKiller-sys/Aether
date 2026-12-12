import { request } from '../core/api.js';
import { bytes, clock } from '../core/format.js';

export async function requestJson(url, options) {
  return request(url, options);
}

export function page(host, title) {
  const section = document.createElement('section');
  section.className = 'page-view';
  const heading = document.createElement('h1');
  heading.textContent = title;
  section.append(heading);
  host.replaceChildren(section);
  return section;
}

export function card(parent, title) {
  const section = document.createElement('section');
  section.className = 'page-card';
  if (title) {
    const heading = document.createElement('h2');
    heading.textContent = title;
    section.append(heading);
  }
  parent.append(section);
  return section;
}

export function showError(parent, error, retryAction) {
  if (error?.name === 'AbortError') return;
  const message = document.createElement('p');
  message.className = 'page-error';
  message.textContent = error?.message || String(error);
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-ghost btn-sm';
  retry.textContent = 'Reintentar';
  retry.addEventListener('click', () => {
    if (retryAction) retryAction();
    else window.dispatchEvent(new Event('hashchange'));
  });
  const container = document.createElement('div');
  container.className = 'error-with-retry';
  container.setAttribute('role', 'alert');
  container.append(message, retry);
  parent.append(container);
}

export function badge(text, variant = '') {
  const element = document.createElement('span');
  element.className = `badge${variant ? ` badge-${variant}` : ''}`;
  element.textContent = text;
  return element;
}

export function pill(text, variant = '') {
  const element = document.createElement('span');
  element.className = `pill${variant ? ` pill-${variant}` : ''}`;
  element.textContent = text;
  return element;
}

export function kvGrid(items) {
  const grid = document.createElement('dl');
  grid.className = 'kv-grid';
  for (const [label, value] of Object.entries(items)) {
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    grid.append(term, detail);
  }
  return grid;
}

export function skeleton(label = 'Cargando…') {
  const element = document.createElement('div');
  element.className = 'skeleton';
  element.setAttribute('aria-label', label);
  element.textContent = label;
  return element;
}

export function emptyState(message) {
  const element = document.createElement('div');
  element.className = 'empty-state';
  element.textContent = message;
  return element;
}

export function spinner(label = 'Cargando…') {
  const element = document.createElement('span');
  element.className = 'spinner';
  element.setAttribute('role', 'status');
  element.setAttribute('aria-label', label);
  return element;
}

export function formatBytes(value) {
  return bytes(value);
}

export function relTime(value) {
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return '—';
  const difference = Date.now() - timestamp;
  if (difference < 60_000) return 'ahora';
  if (difference < 3_600_000) return `hace ${Math.floor(difference / 60_000)} min`;
  if (difference < 86_400_000) return `hace ${Math.floor(difference / 3_600_000)} h`;
  return clock(timestamp);
}
