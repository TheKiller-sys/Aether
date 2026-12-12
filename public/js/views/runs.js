import { requestJson, page, showError, badge, emptyState } from './common.js';
import { mountTable } from '../components/table.js';
import { on } from '../core/sse.js';
import { duration, clock } from '../core/format.js';
import { toast } from '../components/toast.js';
import { setState } from '../core/store.js';

let controller;
let refreshTimer;
let unsubscribe = [];
let searchTimer;
let tableObserver;

export function normalizeRun(run) {
  return {
    id: run.run_id || run.id,
    status: run.status || run.state || 'unknown',
    durationMs: run.durationMs ?? run.duration_ms ?? run.duration ?? null,
    filesChanged: run.filesChanged ?? run.files_changed ?? null,
    perspectives: run.perspectivesTried?.length ?? null,
    projectId: run.projectId || run.project_id || null,
    createdAt: run.createdAt || run.created_at || null,
    traceId: run.traceId || null
  };
}

function timestamp(value) {
  if (typeof value === 'number') return value;
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function filterControl(label, values) {
  const select = document.createElement('select');
  select.setAttribute('aria-label', label);
  const all = document.createElement('option');
  all.value = '';
  all.textContent = `Todos (${label.toLowerCase()})`;
  select.append(all);
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    select.append(option);
  }
  return select;
}

function statusBadge(status) {
  return badge(status, `status-${String(status).toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`);
}

function searchableText(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined || depth > 5) return '';
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '';
  seen.add(value);
  const values = Array.isArray(value) ? value : Object.values(value);
  return values.map(item => searchableText(item, depth + 1, seen)).join(' ');
}

export async function mount({ host }) {
  controller = new AbortController();
  unsubscribe = [];
  const view = page(host, 'Historial de runs');
  const controls = document.createElement('div');
  controls.className = 'view-filters';
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Buscar runs…';
  search.setAttribute('aria-label', 'Buscar runs');
  const statusFilter = filterControl('Estado', []);
  const projectFilter = filterControl('Proyecto', []);
  controls.append(search, statusFilter, projectFilter);
  const tableHost = document.createElement('div');
  tableHost.className = 'runs-table-host';
  tableHost.setAttribute('aria-live', 'polite');
  view.append(controls, tableHost);
  let rows = [];

  let visibleCount = 50;
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const filtered = rows.filter(row =>
      (!query || row.haystack.includes(query))
      && (!statusFilter.value || row.normalized.status === statusFilter.value)
      && (!projectFilter.value || row.normalized.projectId === projectFilter.value)
    );
    if (!filtered.length) {
      tableObserver?.disconnect();
      tableObserver = null;
      tableHost.replaceChildren(emptyState(rows.length ? 'No hay runs que coincidan con los filtros.' : 'No hay runs.'));
      return;
    }
    const visible = filtered.slice(0, visibleCount);
    const table = mountTable(tableHost, {
      columns: [
        { label: 'Estado', render: row => statusBadge(row.normalized.status) },
        { label: 'Run', render: row => {
          const link = document.createElement('a');
          link.href = `#/runs/${encodeURIComponent(row.normalized.id)}`;
          link.textContent = row.normalized.id || '—';
          return link;
        } },
        { label: 'Proyecto', render: row => row.normalized.projectId },
        { label: 'Duración', render: row => row.normalized.durationMs === null ? '—' : duration(Number(row.normalized.durationMs)) },
        { label: 'Archivos', render: row => row.normalized.filesChanged },
        { label: 'Perspectivas', render: row => row.normalized.perspectives },
        { label: 'Fecha', render: row => row.normalized.createdAt ? clock(timestamp(row.normalized.createdAt)) : '—' },
        { label: 'Acciones', render: row => {
          const actions = document.createElement('div');
          actions.className = 'row-actions';
          const detail = document.createElement('a');
          detail.href = `#/runs/${encodeURIComponent(row.normalized.id)}`;
          detail.textContent = 'Detalle';
          const trace = document.createElement('a');
          trace.href = `#/runs/${encodeURIComponent(row.normalized.id)}`;
          trace.textContent = 'Traza';
          trace.addEventListener('click', () => {
            window.ui.inspector = { ...window.ui.inspector, tab: 'thought', runId: row.normalized.id };
            setState(state => ({ ...state, ui: { ...state.ui, inspector: window.ui.inspector } }));
          });
          const copy = document.createElement('button');
          copy.type = 'button';
          copy.textContent = 'Copiar ID';
          copy.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(row.normalized.id);
              toast('ID copiado', { type: 'success' });
            } catch (error) {
              toast(`No se pudo copiar: ${error.message}`, { type: 'error' });
            }
          });
          actions.append(detail, trace, copy);
          return actions;
        } }
      ],
      rows: visible,
      onRowClick: row => {
        location.hash = `#/runs/${encodeURIComponent(row.normalized.id)}`;
      }
    });
    table.setAttribute('aria-label', 'Historial de runs');
    if (filtered.length > visible.length) {
      const sentinel = document.createElement('div');
      sentinel.className = 'runs-table-sentinel';
      sentinel.setAttribute('aria-hidden', 'true');
      tableHost.append(sentinel);
      tableObserver?.disconnect();
      tableObserver = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          visibleCount = Math.min(visibleCount + 50, 200);
          render();
        }
      });
      tableObserver.observe(sentinel);
    } else {
      tableObserver?.disconnect();
      tableObserver = null;
    }
  };

  const refresh = async () => {
    const data = await requestJson('/api/runs?limit=200', { signal: controller.signal, timeout: 10000 });
    const byId = new Map();
    for (const run of [...(data.inDatabase || []), ...(data.inMemory || [])]) {
      const normalized = normalizeRun(run);
      if (!normalized.id) continue;
      const prior = byId.get(normalized.id);
      const merged = prior ? { ...prior, ...run } : run;
      const record = normalizeRun(merged);
      byId.set(record.id, {
        raw: merged,
        normalized: record,
        haystack: searchableText({ ...merged, ...record }).toLowerCase()
      });
    }
    rows = [...byId.values()].sort((a, b) => timestamp(b.normalized.createdAt) - timestamp(a.normalized.createdAt));
    const statuses = [...new Set(rows.map(row => row.normalized.status))].sort();
    const projects = [...new Set(rows.map(row => row.normalized.projectId).filter(Boolean))].sort();
    const currentStatus = statusFilter.value;
    const currentProject = projectFilter.value;
    const replaceOptions = (select, values, label) => {
      const options = [new Option(`Todos (${label})`, ''), ...values.map(value => new Option(value, value))];
      select.replaceChildren(...options);
      if (values.includes(select === statusFilter ? currentStatus : currentProject)) {
        select.value = select === statusFilter ? currentStatus : currentProject;
      }
    };
    replaceOptions(statusFilter, statuses, 'estados');
    replaceOptions(projectFilter, projects, 'proyectos');
    visibleCount = 50;
    render();
  };

  for (const eventName of ['coding_run_completed', 'agent_phase_changed']) {
    unsubscribe.push(on(eventName, () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => refresh().catch(error => {
        if (error.name !== 'AbortError') showError(view, error);
      }), 150);
    }));
  }
  search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      visibleCount = 50;
      render();
    }, 150);
  });
  [statusFilter, projectFilter].forEach(control => control.addEventListener('input', () => {
    visibleCount = 50;
    render();
  }));
  [statusFilter, projectFilter].forEach(control => control.addEventListener('change', render));
  try {
    await refresh();
  } catch (error) {
    if (error.name !== 'AbortError') showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  clearTimeout(refreshTimer);
  clearTimeout(searchTimer);
  tableObserver?.disconnect();
  tableObserver = null;
  unsubscribe.forEach(cleanup => cleanup());
  unsubscribe = [];
}
