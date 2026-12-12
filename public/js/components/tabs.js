export function mountTabs(host, tabs, onChange, initialId = tabs[0]?.id) {
  const nav = document.createElement('div');
  nav.className = 'component-tabs';
  nav.setAttribute('role', 'tablist');
  const panes = new Map();
  let selected = initialId;
  const activate = (id, { notify = true } = {}) => {
    if (!panes.has(id)) return;
    selected = id;
    for (const button of nav.querySelectorAll('[data-tab-id]')) {
      const active = button.dataset.tabId === id;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      panes.get(button.dataset.tabId).hidden = !active;
    }
    if (notify) onChange?.(id, panes.get(id));
  };
  for (const tab of tabs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'component-tab';
    button.dataset.tabId = tab.id;
    button.id = `component-tab-${tab.id}`;
    button.setAttribute('aria-controls', `component-tabpanel-${tab.id}`);
    button.setAttribute('role', 'tab');
    button.textContent = tab.label;
    button.addEventListener('click', () => activate(tab.id));
    nav.append(button);
    const pane = document.createElement('section');
    pane.className = 'component-tab-panel';
    pane.dataset.tabPanel = tab.id;
    pane.id = `component-tabpanel-${tab.id}`;
    pane.setAttribute('aria-labelledby', button.id);
    pane.setAttribute('role', 'tabpanel');
    panes.set(tab.id, pane);
  }
  const panels = document.createElement('div');
  panels.className = 'component-tab-panels';
  panes.forEach(pane => panels.append(pane));
  host.replaceChildren(nav, panels);
  nav.addEventListener('keydown', event => {
    const buttons = [...nav.querySelectorAll('[role="tab"]')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    let nextIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (index + 1) % buttons.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (index - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = buttons.length - 1;
    else return;
    event.preventDefault();
    buttons[nextIndex].focus();
    activate(buttons[nextIndex].dataset.tabId);
  });
  activate(selected);
  return { activate, panes, selected: () => selected };
}
