import { request } from './api.js';

const PREFIX = 'aether_';

export function loadPreference(key) {
  try {
    return localStorage.getItem(key);
  } catch (error) {
    console.warn('Unable to read UI preference:', error);
    return null;
  }
}

export function savePreference(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, String(value));
  } catch (error) {
    console.warn('Unable to save UI preference:', error);
  }
}

export function loadAppearance() {
  const theme = loadPreference(`${PREFIX}data-theme`) || 'dark';
  const density = loadPreference(`${PREFIX}data-density`) || 'normal';
  const motion = loadPreference(`${PREFIX}data-motion`) || 'full';
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.density = density;
  document.documentElement.dataset.motion = motion;
  return { theme, density, motion };
}

export async function syncPreferences(patch) {
  const result = await request('/api/config', { method: 'PATCH', body: { ui: patch } });
  if (result.rejected?.length) throw new Error(result.rejected.map(item => `${item.path}: ${item.reason}`).join(', '));
  return result.applied?.find(item => item.path === 'ui')?.to ?? patch;
}

export async function loadRemotePreferences() {
  const config = await request('/api/config');
  return config.ui || {};
}

export function setAppearance(key, value, { sync = false } = {}) {
  const attribute = key.startsWith('data-') ? key : `data-${key}`;
  document.documentElement.setAttribute(attribute, value);
  savePreference(`${PREFIX}${attribute}`, value);
  return sync ? syncPreferences({ [attribute.slice(5)]: value }) : Promise.resolve(value);
}

export function resetPreferences() {
  for (const [key, value] of [['theme', 'dark'], ['density', 'normal'], ['motion', 'full']]) {
    setAppearance(`data-${key}`, value);
  }
}
