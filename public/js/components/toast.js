import { icon } from '../core/icons.js';

let host;

export function toast(message, options = {}) {
  if (!host) return;
  const { type = 'info', timeout = 4000 } = options;
  const item = document.createElement('div');
  item.className = `toast ${type === 'warning' ? 'warn' : type}`;
  const symbol = document.createElement('span');
  symbol.className = 'toast-icon';
  symbol.append(icon(type === 'warning' ? 'warn' : type));
  const content = document.createElement('div');
  const heading = document.createElement('div');
  heading.className = 'toast-title';
  heading.textContent = message;
  content.append(heading);
  item.append(symbol, content);
  host.append(item);
  window.setTimeout(() => {
    item.classList.add('toast-leaving');
    window.setTimeout(() => item.remove(), 320);
  }, timeout);
}

export function start() {
  host = document.getElementById('toasts');
  if (!host) throw new Error('Toast host #toasts was not found');
  window.uiToast = toast;
}
