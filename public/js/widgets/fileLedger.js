import { getState, subscribe } from '../core/store.js';
import { bytes } from '../core/format.js';
import { icon as svgIcon } from '../core/icons.js';

export function mount(container, { ui, runId } = {}) {
  const render = state => {
    const activeId = state.run.activeId;
    const matchesRun = item => runId
      ? item.runId === runId
      : (!activeId || item.runId === activeId);
    const files = (state.run.ledger || []).filter(matchesRun);
    const edits = files.filter(item => item.kind === 'edit');
    const writes = files.filter(item => item.kind === 'write');
    const heading = document.createElement('h2');
    heading.textContent = runId
      ? `Archivos del run · ${writes.length} nuevos · ${edits.length} modificados`
      : `Archivos creados/editados · ${writes.length} nuevos · ${edits.length} modificados`;
    const list = document.createElement('div');
    for (const item of [...writes, ...edits]) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = `ledger-row ledger-${item.kind}`;
      const path = document.createElement('span');
      path.className = 'ledger-path';
      path.append(
        svgIcon(item.kind === 'write' ? 'file' : 'pencil'),
        Object.assign(document.createElement('span'), { textContent: item.path })
      );
      const kind = document.createElement('span');
      kind.textContent = item.kind === 'write' ? 'new' : 'edit';
      const size = document.createElement('span');
      size.textContent = item.size ? bytes(item.size) : '';
      row.append(path, kind, size);
      row.addEventListener('click', () => {
        ui.inspector = { ...ui.inspector, tab: 'file', filePath: item.path };
        window.dispatchEvent(new CustomEvent('inspector:change'));
      });
      list.append(row);
    }
    container.replaceChildren(heading, list);
  };
  const unsubscribe = subscribe(render);
  render(getState());
  return unsubscribe;
}
