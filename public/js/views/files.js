import { requestJson, page, card, showError, badge, emptyState, formatBytes } from './common.js';
import { getState, subscribe } from '../core/store.js';
import { renderDiff } from '../widgets/diff.js';
import { icon as svgIcon } from '../core/icons.js';

let controller;
let detachStore;
let searchTimer;
let treeObserver;
let visibleFileCount;

function languageFromPath(path) {
  const extension = path.split('.').pop()?.toLowerCase() || '';
  const languages = {
    js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript',
    tsx: 'TSX', jsx: 'JSX', py: 'Python', json: 'JSON', html: 'HTML',
    css: 'CSS', scss: 'SCSS', md: 'Markdown', yml: 'YAML', yaml: 'YAML',
    sh: 'Shell', ps1: 'PowerShell', sql: 'SQL', go: 'Go', rs: 'Rust'
  };
  return languages[extension] || extension.toUpperCase() || 'Texto';
}

function insertHighlight(container, text, query) {
  const value = String(text);
  if (!query) {
    container.textContent = value;
    return;
  }
  const index = value.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) {
    container.textContent = value;
    return;
  }
  container.append(document.createTextNode(value.slice(0, index)));
  const mark = document.createElement('mark');
  mark.textContent = value.slice(index, index + query.length);
  container.append(mark, document.createTextNode(value.slice(index + query.length)));
}

function buildDirectoryTree(entries) {
  const root = { dirs: new Map(), files: [] };
  for (const file of entries) {
    const path = file.path || file.rel || String(file);
    const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
    let node = root;
    parts.slice(0, -1).forEach(part => {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    });
    node.files.push({ file, path, name: parts.at(-1) || path });
  }
  return root;
}

function appendTree(parent, tree, level, query, onSelect, count) {
  const directories = [...tree.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
  for (const [name, child] of directories) {
    const directory = document.createElement('details');
    directory.className = 'file-tree-directory';
    directory.open = Boolean(query);
    const summary = document.createElement('summary');
    summary.dataset.level = String(level);
    summary.setAttribute('role', 'treeitem');
    summary.setAttribute('aria-expanded', String(directory.open));
    directory.addEventListener('toggle', () => {
      summary.setAttribute('aria-expanded', String(directory.open));
    });
    summary.append(svgIcon('projects'));
    insertHighlight(summary, `${name}/`, query);
    directory.append(summary);
    appendTree(directory, child, level + 1, query, onSelect, count);
    parent.append(directory);
  }
  for (const item of tree.files.sort((a, b) => a.name.localeCompare(b.name))) {
    if (query && !item.path.toLowerCase().includes(query.toLowerCase())) continue;
    if (count.value >= visibleFileCount) return;
    const row = document.createElement('div');
    row.className = 'file-tree-row';
    row.dataset.level = String(level);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'file-tree-entry';
    open.dataset.filePath = item.path;
    open.setAttribute('role', 'treeitem');
    insertHighlight(open, item.name, query);
    open.addEventListener('click', () => onSelect(item.path));
    const language = badge(languageFromPath(item.path), 'muted');
    row.append(open, language);
    parent.append(row);
    count.value++;
  }
}

export async function mount({ host, ui }) {
  const activeController = new AbortController();
  controller = activeController;
  const view = page(host, 'Archivos');
  visibleFileCount = 200;
  const filter = document.createElement('input');
  filter.type = 'search';
  filter.placeholder = 'Buscar archivos…';
  filter.setAttribute('aria-label', 'Buscar archivos');
  view.append(filter);
  const contentPanel = card(view, 'Visor');
  const treePanel = card(view, 'Árbol de archivos');
  const recentPanel = card(view, 'Recientes');
  const content = document.createElement('div');
  content.className = 'file-content-panel';
  contentPanel.append(content);
  const treeContent = document.createElement('div');
  const recentContent = document.createElement('div');
  treePanel.append(treeContent);
  recentPanel.append(recentContent);
  let entries = [];
  let recentEntries = [];
  let selectedPath = null;
  let selectedContent = '';
  const setInspector = filePath => {
    ui.inspector = { ...ui.inspector, tab: 'file', filePath };
    window.dispatchEvent(new CustomEvent('inspector:change'));
  };

  const renderTree = () => {
    const query = filter.value.trim().toLowerCase();
    const filteredEntries = (query
      ? entries.filter(item => String(item.path || item.rel || item).toLowerCase().includes(query))
      : entries).slice().sort((a, b) => String(a.path || a.rel || a).localeCompare(String(b.path || b.rel || b)));
    const tree = buildDirectoryTree(filteredEntries);
    const root = document.createElement('div');
    root.className = 'file-tree';
    root.setAttribute('role', 'tree');
    const count = { value: 0 };
    appendTree(root, tree, 0, filter.value.trim(), selectFile, count);
    if (count.value < filteredEntries.length) {
      const sentinel = document.createElement('div');
      sentinel.className = 'file-tree-sentinel';
      sentinel.textContent = `Mostrando ${count.value} de ${filteredEntries.length} archivos`;
      root.append(sentinel);
      treeObserver?.disconnect();
      treeObserver = new IntersectionObserver(items => {
        if (items.some(item => item.isIntersecting)) {
          visibleFileCount += 200;
          renderTree();
        }
      });
      treeObserver.observe(sentinel);
    } else {
      treeObserver?.disconnect();
      treeObserver = null;
    }
    treeContent.replaceChildren(root);
    if (!filteredEntries.length) treeContent.replaceChildren(emptyState(query ? 'No hay coincidencias.' : 'No hay archivos.'));
  };

  treeContent.addEventListener('keydown', event => {
    const active = document.activeElement;
    if (event.key === 'ArrowRight' && active instanceof HTMLElement && active.matches('summary[role="treeitem"]')) {
      const directory = active.parentElement;
      if (directory instanceof HTMLDetailsElement && !directory.open) {
        event.preventDefault();
        directory.open = true;
        active.setAttribute('aria-expanded', 'true');
      }
      return;
    }
    if (event.key === 'ArrowLeft' && active instanceof HTMLElement && active.matches('summary[role="treeitem"]')) {
      const directory = active.parentElement;
      if (directory instanceof HTMLDetailsElement && directory.open) {
        event.preventDefault();
        directory.open = false;
        active.setAttribute('aria-expanded', 'false');
      } else {
        const parentSummary = directory?.parentElement?.closest('details')?.querySelector(':scope > summary');
        if (parentSummary instanceof HTMLElement) {
          event.preventDefault();
          parentSummary.focus();
        }
      }
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [...treeContent.querySelectorAll('[role="treeitem"]')].filter(item => item.offsetParent);
    const index = items.indexOf(active);
    const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1);
    if (items[next]) {
      event.preventDefault();
      items[next].focus();
    }
  });

  const renderRecent = () => {
    const state = getState();
    const activeLedger = (state.run.ledger || []).filter(item => !state.run.activeId || item.runId === state.run.activeId);
    const rows = recentEntries.map(file => {
      const path = file.path || file.rel || '';
      const changed = activeLedger.find(item => item.path === path);
      return { file, path, kind: changed?.kind || (entries.some(item => (item.path || item.rel) === path) ? 'edit' : 'write') };
    });
    const list = document.createElement('div');
    list.className = 'recent-file-list';
    for (const item of rows) {
      const row = document.createElement('div');
      row.className = 'recent-file-row';
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.path;
      button.addEventListener('click', () => selectFile(item.path));
      row.append(button, badge(item.kind === 'write' ? 'new' : 'mod', item.kind === 'write' ? 'success' : 'warning'));
      list.append(row);
    }
    recentContent.replaceChildren(list);
  };

  async function selectFile(path) {
    const activeSelectionController = activeController;
    selectedPath = path;
    setInspector(path);
    content.replaceChildren();
    try {
      const query = new URLSearchParams({ path });
      const result = await requestJson(`/api/files/content?${query}`, { signal: activeSelectionController.signal });
      if (activeSelectionController.signal.aborted || selectedPath !== path || controller !== activeController) return;
      selectedContent = result.content || '';
      const toolbar = document.createElement('div');
      toolbar.className = 'file-view-toolbar';
      toolbar.append(badge(languageFromPath(path), 'muted'), document.createTextNode(path));
      const copyPath = document.createElement('button');
      copyPath.type = 'button';
      copyPath.textContent = 'Copiar ruta';
      copyPath.addEventListener('click', () => navigator.clipboard.writeText(path).catch(error => showError(content, error)));
      const copyContent = document.createElement('button');
      copyContent.type = 'button';
      copyContent.textContent = 'Copiar contenido';
      copyContent.addEventListener('click', () => navigator.clipboard.writeText(selectedContent).catch(error => showError(content, error)));
      toolbar.append(copyPath, copyContent);
      content.append(toolbar);
      const ledgerItem = getState().run.ledger.find(item => item.path === path);
      if (ledgerItem && typeof ledgerItem.beforeContent === 'string') {
        const diff = document.createElement('div');
        diff.className = 'file-diff';
        renderDiff(diff, ledgerItem.beforeContent, selectedContent);
        content.append(diff);
      } else if (ledgerItem) {
        const note = document.createElement('p');
        note.className = 'empty-state';
        note.textContent = 'No hay snapshot previo para comparar este archivo.';
        content.append(note);
      } else {
        const lines = document.createElement('ol');
        lines.className = 'file-line-numbers';
        for (const line of selectedContent.split('\n')) {
          const item = document.createElement('li');
          const code = document.createElement('code');
          code.textContent = line || ' ';
          item.append(code);
          lines.append(item);
        }
        content.append(lines);
      }
      const size = document.createElement('small');
      size.textContent = formatBytes(result.size);
      content.append(size);
    } catch (error) {
      if (error.name !== 'AbortError') showError(content, error);
    }
  }

  filter.addEventListener('input', () => {
    clearTimeout(searchTimer);
    visibleFileCount = 200;
    searchTimer = setTimeout(renderTree, 150);
  });
  try {
    const [files, recent] = await Promise.all([
      requestJson('/api/files', { signal: activeController.signal }),
      requestJson('/api/files/recent', { signal: activeController.signal })
    ]);
    if (activeController.signal.aborted || controller !== activeController) return;
    entries = Array.isArray(files.files) ? files.files : [];
    recentEntries = Array.isArray(recent.files) ? recent.files : [];
    renderTree();
    renderRecent();
    detachStore = subscribe(renderRecent);
  } catch (error) {
    if (error.name !== 'AbortError') showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  clearTimeout(searchTimer);
  treeObserver?.disconnect();
  treeObserver = null;
  detachStore?.();
  detachStore = null;
}
