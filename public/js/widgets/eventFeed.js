import { on } from '../core/sse.js';

const events = [];
const limit = 500;
const pageSize = 200;

const knownLabels = {
  task_run_finished: ['success', 'Run finalizado'],
  task_run_failed: ['error', 'Run fallido'],
  coding_task_started: ['info', 'Tarea iniciada'],
  coding_task_completed: ['success', 'Tarea completada'],
  coding_task_failed: ['error', 'Tarea fallida'],
  chat_thinking_start: ['info', 'Pensamiento iniciado'],
  chat_thinking_step: ['info', 'Paso de pensamiento'],
  chat_thinking_end: ['info', 'Pensamiento finalizado'],
  chat_message_saved: ['success', 'Mensaje guardado'],
  project_switched: ['info', 'Proyecto cambiado'],
  self_evaluation: ['info', 'Autoevaluación'],
  proactive_suggestion: ['warn', 'Sugerencia proactiva']
};

function describe(type, data) {
  const [severity, title] = knownLabels[type] || ['info', type.replaceAll('_', ' ')];
  const details = data.path || data.reason || data.message || data.status || data.phase || '';
  return { severity, title, details: String(details) };
}

function exportJson() {
  const blob = new Blob([JSON.stringify(events, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'aether-events.json';
  link.click();
  URL.revokeObjectURL(url);
}

function createEventNode(event) {
  const item = document.createElement('li');
  item.className = `event-${event.severity}`;
  const title = document.createElement('strong');
  title.textContent = event.title;
  const details = document.createElement('span');
  details.textContent = event.details;
  const type = document.createElement('small');
  type.textContent = event.type;
  item.append(title, details, type);
  return item;
}

export function mount(container) {
  let startIndex = Math.max(0, events.length - pageSize);
  let filteredEvents = [];
  const filters = ['severity', 'type'].map(kind => {
    const select = document.createElement('select');
    select.setAttribute('aria-label', kind === 'severity' ? 'Filtrar eventos por severidad' : 'Filtrar eventos por tipo');
    select.dataset.filter = kind;
    return select;
  });
  const exportButton = document.createElement('button');
  exportButton.type = 'button';
  exportButton.textContent = 'Exportar JSON';
  exportButton.addEventListener('click', exportJson);
  const list = document.createElement('ol');
  list.className = 'event-feed-list';
  list.setAttribute('aria-live', 'polite');
  list.setAttribute('aria-relevant', 'additions');
  const sentinel = document.createElement('div');
  sentinel.className = 'event-feed-sentinel';
  sentinel.setAttribute('aria-hidden', 'true');
  const controls = document.createElement('div');
  controls.className = 'event-feed-controls';
  controls.append(...filters, exportButton);
  container.replaceChildren(controls, sentinel, list);

  function updateOptions() {
    const options = [
      ['severity', ['all', ...new Set(events.map(event => event.severity))]],
      ['type', ['all', ...new Set(events.map(event => event.type))]]
    ];
    for (const [kind, values] of options) {
      const select = filters.find(item => item.dataset.filter === kind);
      const current = select.value || 'all';
      select.replaceChildren(...values.map(value => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value === 'all' ? `Todos los ${kind === 'type' ? 'tipos' : 'niveles'}` : value;
        return option;
      }));
      select.value = values.includes(current) ? current : 'all';
    }
  }

  function getFilteredEvents() {
    const severity = filters[0].value || 'all';
    const type = filters[1].value || 'all';
    return events.filter(event =>
      (severity === 'all' || event.severity === severity)
      && (type === 'all' || event.type === type));
  }

  function render() {
    filteredEvents = getFilteredEvents();
    startIndex = Math.min(startIndex, Math.max(0, filteredEvents.length - 1));
    const endIndex = Math.min(filteredEvents.length, startIndex + pageSize);
    list.replaceChildren(...filteredEvents.slice(startIndex, endIndex).map(createEventNode));
    sentinel.hidden = startIndex === 0;
  }

  const observer = new IntersectionObserver(entriesInView => {
    if (!entriesInView.some(entry => entry.isIntersecting) || startIndex === 0) return;
    startIndex = Math.max(0, startIndex - pageSize);
    render();
  });
  observer.observe(sentinel);
  filters.forEach(filter => filter.addEventListener('change', () => {
    startIndex = Math.max(0, getFilteredEvents().length - pageSize);
    render();
  }));
  const unsubscribe = on('*', (data, type) => {
    const info = describe(type, data || {});
    events.push({ type, ...info, at: Date.now(), data });
    if (events.length > limit) events.shift();
    updateOptions();
    if (filters.every(filter => !filter.value || filter.value === 'all')) {
      startIndex = Math.max(0, events.length - pageSize);
    }
    render();
  });
  updateOptions();
  render();
  return () => {
    observer.disconnect();
    unsubscribe();
  };
}
