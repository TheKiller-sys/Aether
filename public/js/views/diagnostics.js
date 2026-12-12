import { requestJson, page, card, showError, badge, kvGrid, emptyState, formatBytes } from './common.js';
import { mountTable } from '../components/table.js';
import { mount as mountEventFeed } from '../widgets/eventFeed.js';
import { getState, subscribe } from '../core/store.js';

let controller;
let eventFeedCleanup;
let detachStore;
let terminalTimer;
let terminalId;
let terminalOffset = 0;
let terminalOutput;
let terminalStatus;
let terminalError;

function metricCard(container, label, value, variant = '') {
  const element = card(container, label);
  element.classList.add('diagnostic-kpi');
  const output = document.createElement('strong');
  output.className = 'diagnostic-kpi-value';
  if (variant) output.append(badge(value, variant));
  else output.textContent = value;
  element.append(output);
  return output;
}

function renderConnection(output, state) {
  output.replaceChildren(badge(state.conn.connected ? 'Conectado' : 'Desconectado', state.conn.connected ? 'success' : 'warning'));
}

function formatLatency(value) {
  return Number.isFinite(value) ? `${Math.round(value)} ms` : '—';
}

function createTerminalView(parent, projectId, signal) {
  const terminalCard = card(parent, 'Terminal embebida');
  const start = document.createElement('button');
  start.type = 'button';
  start.textContent = 'Iniciar terminal';
  terminalStatus = document.createElement('span');
  terminalStatus.className = 'terminal-status';
  terminalError = document.createElement('p');
  terminalError.className = 'page-error';
  terminalError.hidden = true;
  terminalOutput = document.createElement('pre');
  terminalOutput.className = 'diagnostic-terminal-output';
  terminalOutput.setAttribute('aria-live', 'polite');
  const form = document.createElement('form');
  form.className = 'terminal-input-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.autocomplete = 'off';
  input.placeholder = 'Escribe un comando…';
  input.setAttribute('aria-label', 'Comando de terminal');
  const send = document.createElement('button');
  send.type = 'submit';
  send.textContent = 'Enviar';
  send.disabled = true;
  input.disabled = true;
  form.append(input, send);
  terminalCard.append(start, terminalStatus, terminalError, terminalOutput, form);

  const showTerminalError = error => {
    if (signal.aborted) return;
    terminalError.hidden = false;
    const message = document.createElement('span');
    message.textContent = error.message;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn btn-ghost btn-sm';
    retry.textContent = 'Reintentar';
    retry.addEventListener('click', () => poll().catch(showTerminalError));
    terminalError.replaceChildren(message, retry);
  };
  const poll = async () => {
    if (!terminalId || signal.aborted) return;
    try {
      const result = await requestJson(`/api/terminals/${encodeURIComponent(terminalId)}/output?since=${terminalOffset}`, { signal });
      if (signal.aborted) return;
      const terminal = result.terminal;
      terminalOffset = terminal.next;
      if (terminal.output) terminalOutput.textContent += terminal.output;
      terminalStatus.textContent = `Terminal ${terminal.status}${terminal.pid ? ` · PID ${terminal.pid}` : ''}`;
      if (terminal.status === 'running') terminalTimer = setTimeout(() => poll().catch(showTerminalError), 1000);
      else {
        input.disabled = true;
        send.disabled = true;
      }
    } catch (error) {
      if (error.name !== 'AbortError') showTerminalError(error);
    }
  };

  start.addEventListener('click', async () => {
    start.disabled = true;
    terminalError.hidden = true;
    try {
      if (!projectId) throw new Error('No hay un proyecto activo para iniciar la terminal.');
      const result = await requestJson('/api/terminals', {
        method: 'POST',
        signal,
        body: { projectId }
      });
      if (signal.aborted) return;
      terminalId = result.terminal.id;
      start.hidden = true;
      input.disabled = false;
      send.disabled = false;
      input.focus();
      await poll();
    } catch (error) {
      if (error.name !== 'AbortError') showTerminalError(error);
      start.disabled = false;
    }
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = input.value;
    if (!data.trim() || !terminalId) return;
    input.disabled = true;
    send.disabled = true;
    try {
      await requestJson(`/api/terminals/${encodeURIComponent(terminalId)}/write`, {
        method: 'POST',
        signal,
        body: { data: `${data}\n` }
      });
      if (!signal.aborted) input.value = '';
    } catch (error) {
      if (error.name !== 'AbortError') showTerminalError(error);
    } finally {
      if (!signal.aborted && terminalId) {
        input.disabled = false;
        send.disabled = false;
        input.focus();
      }
    }
  });
}

export async function mount({ host }) {
  controller = new AbortController();
  const signal = controller.signal;
  const view = page(host, 'Diagnósticos');
  const kpis = document.createElement('div');
  kpis.className = 'diagnostic-kpis';
  const connection = metricCard(kpis, 'Conexión SSE', '', 'warning');
  const latency = metricCard(kpis, 'Latencia LLM', '—');
  const modules = metricCard(kpis, 'Módulos', '—');
  const memory = metricCard(kpis, 'Memoria', '—');
  const runs = metricCard(kpis, 'Runs activos', '—');
  view.append(kpis);
  const renderConnectionKpi = state => renderConnection(connection, state);
  detachStore = subscribe(renderConnectionKpi);
  renderConnectionKpi(getState());

  try {
    const [diagnostics, metrics, system, traces, runData] = await Promise.all([
      requestJson('/api/diagnostics', { signal }),
      requestJson('/api/metrics', { signal, timeout: 10000 }),
      requestJson('/api/system/info', { signal }),
      requestJson('/api/traces?limit=50', { signal }),
      requestJson('/api/runs?limit=200', { signal, timeout: 10000 })
    ]);
    if (signal.aborted) return;
    latency.textContent = formatLatency(metrics.llm?.avgLatencyMs);
    const moduleCount = Object.keys(diagnostics.modules || {}).length;
    modules.textContent = String(moduleCount);
    modules.title = `${moduleCount} módulos reportados`;
    memory.textContent = formatBytes(system.memory?.rss);
    const activeRuns = Number(Boolean(diagnostics.loop?.busy)) + Number(diagnostics.loop?.pausedRuns || 0);
    runs.textContent = String(activeRuns);

    const traceCard = card(view, 'Trazas recientes');
    const runByTrace = new Map();
    for (const run of [...(runData.inDatabase || []), ...(runData.inMemory || [])]) {
      if (run.traceId && (run.run_id || run.id)) runByTrace.set(run.traceId, run.run_id || run.id);
    }
    const recent = traces.recent || [];
    if (!recent.length) traceCard.append(emptyState('No hay trazas recientes.'));
    else {
      mountTable(traceCard, {
        columns: [
          { label: 'Traza', render: trace => trace.id || '—' },
          { label: 'Estado', render: trace => badge(trace.status || 'unknown', trace.status === 'completed' ? 'success' : trace.status === 'failed' ? 'warning' : 'muted') },
          { label: 'Modo', render: trace => trace.mode || '—' },
          { label: 'Duración', render: trace => trace.durationMs == null ? '—' : `${trace.durationMs} ms` },
          { label: 'Run', render: trace => {
            const runId = runByTrace.get(trace.id) || trace.metadata?.runId;
            if (!runId) return '—';
            const link = document.createElement('a');
            link.href = `#/runs/${encodeURIComponent(runId)}`;
            link.textContent = String(runId);
            return link;
          } }
        ],
        rows: recent
      });
    }

    const systemCard = card(view, 'Información del sistema');
    systemCard.append(kvGrid({
      Versión: system.version,
      Node: system.node,
      Plataforma: `${system.platform || '—'} ${system.arch || ''}`.trim(),
      'Tiempo activo': system.uptimeMs == null ? '—' : `${Math.floor(system.uptimeMs / 1000)} s`,
      Proyecto: metrics.project?.activeId || '—'
    }));

    createTerminalView(view, metrics.project?.activeId, signal);
    eventFeedCleanup = mountEventFeed(card(view, 'Feed de eventos'));
  } catch (error) {
    if (error.name !== 'AbortError' && !signal.aborted) showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  clearTimeout(terminalTimer);
  terminalTimer = null;
  terminalId = null;
  terminalOffset = 0;
  terminalOutput = null;
  terminalStatus = null;
  terminalError = null;
  eventFeedCleanup?.();
  eventFeedCleanup = null;
  detachStore?.();
  detachStore = null;
}
