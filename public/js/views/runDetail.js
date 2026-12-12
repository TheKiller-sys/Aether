import { requestJson, page, kvGrid, showError, badge } from './common.js';
import { getState, setState } from '../core/store.js';
import { duration, clock } from '../core/format.js';
import { on } from '../core/sse.js';
import { mountTabs } from '../components/tabs.js';
import { hydrate as hydrateThoughtStream } from '../widgets/thoughtStream.js';
import { mount as mountFileLedger } from '../widgets/fileLedger.js';
import { mount as mountVerification } from '../widgets/verificationCard.js';
import { mount as mountPerspectiveLadder } from '../widgets/perspectiveLadder.js';
import { mount as mountErrorCard } from '../widgets/errorCard.js';
import { mount as mountPhasePipeline } from '../widgets/phasePipeline.js';

let controller;
let cleanups = [];
let current;

function updateStore(runId, run, verification) {
  setState(state => ({
    ...state,
    run: {
      ...state.run,
      activeId: runId,
      current: run,
      phase: run.live?.phase || run.phase || state.run.phase,
      verification: verification?.verification || (verification?.ok === undefined ? verification : null) || run.runtimeVerification || null,
      repairCycle: verification?.repairCycle || run.runtimeVerification?.repairCycle || null,
      explanation: verification?.explanation || run.explanation || null,
      perspectivesTried: run.perspectivesTried || []
    }
  }));
}

function makeSummary(runId) {
  const state = getState();
  const run = state.run.current || {};
  const record = run.inMemory || run.inDatabase || run;
  let resolution = record.resolution || {};
  if (typeof resolution === 'string') {
    try { resolution = JSON.parse(resolution); } catch { resolution = {}; }
  }
  const title = document.createElement('h2');
  title.textContent = 'Resumen';
  const runStatus = record.status || record.state || 'unknown';
  const status = badge(runStatus, `status-${runStatus}`);
  const metadata = kvGrid({
    Estado: record.status || record.state || 'unknown',
    Fase: run.live?.phase || state.run.phase,
    Duración: record.durationMs ?? record.duration_ms ?? record.duration
      ? duration(Number(record.durationMs ?? record.duration_ms ?? record.duration))
      : '—',
    Proyecto: record.projectId || record.project_id || '—',
    Modelo: record.model || record.llm || '—',
    Resolución: resolution.status || '—',
    'Trace ID': run.traceId || record.traceId || '—',
    Creado: record.createdAt || record.created_at ? clock(Date.parse(record.createdAt || record.created_at)) : '—'
  });
  const pipeline = document.createElement('div');
  pipeline.className = 'run-pipeline';
  current.pipelineCleanup?.();
  current.pipelineCleanup = mountPhasePipeline(pipeline, { runId });
  current.panes.get('summary').replaceChildren(title, status, metadata, pipeline);
}

async function fetchRun() {
  if (!current || !controller) return;
  const activeController = controller;
  const runId = current.runId;
  const run = await requestJson(`/api/runs/${encodeURIComponent(runId)}`, { signal: activeController.signal });
  if (activeController.signal.aborted || current?.runId !== runId) return;
  current.runResponse = run;
  updateStore(runId, run, current.verification);
  makeSummary(runId);
}

async function fetchVerification() {
  if (!current || !controller) return;
  const activeController = controller;
  const runId = current.runId;
  try {
    const verification = await requestJson(`/api/runs/${encodeURIComponent(runId)}/verification`, { signal: activeController.signal });
    if (activeController.signal.aborted || current?.runId !== runId) return;
    current.verification = verification;
    updateStore(runId, current.runResponse, verification);
  } catch (error) {
    if (error.name !== 'AbortError' && error.message !== 'HTTP 404' && current?.runId === runId) {
      showError(current.panes.get('verification'), error);
    }
  }
}

export async function mount({ host, params, ui }) {
  const activeController = new AbortController();
  controller = activeController;
  cleanups = [];
  const runId = params.runId;
  setState(state => ({
    ...state,
    run: {
      ...state.run,
      activeId: runId,
      current: null,
      phase: 'idle',
      pipeline: [],
      ledger: [],
      verification: null,
      repairCycle: null,
      explanation: null,
      perspectivesTried: []
    }
  }));
  ui.inspector = {
    ...ui.inspector,
    tab: ui.inspector.runId === runId ? ui.inspector.tab : 'run',
    runId
  };
  const view = page(host, `Run ${runId}`);
  const tabs = mountTabs(view, [
    { id: 'summary', label: 'Resumen' },
    { id: 'thought', label: 'Pensamiento' },
    { id: 'files', label: 'Archivos' },
    { id: 'verification', label: 'Verificación' },
    { id: 'perspectives', label: 'Perspectivas' },
    { id: 'error', label: 'Error' }
  ]);
  current = {
    runId, panes: tabs.panes, runResponse: null, verification: null
  };
  try {
    const [run, verification, screenshots] = await Promise.all([
      requestJson(`/api/runs/${encodeURIComponent(runId)}`, { signal: activeController.signal }),
      requestJson(`/api/runs/${encodeURIComponent(runId)}/verification`, { signal: activeController.signal }).catch(error => {
        if (error.message !== 'HTTP 404') throw error;
        return null;
      }),
      requestJson(`/api/runs/${encodeURIComponent(runId)}/screenshots`, { signal: activeController.signal }).catch(error => {
        if (error.message !== 'HTTP 404') throw error;
        return { screenshots: [] };
      })
    ]);
    if (activeController.signal.aborted) return;
    current.runResponse = run;
    current.verification = verification;
    updateStore(runId, run, verification);
    makeSummary(runId);

    try {
      cleanups.push(await hydrateThoughtStream(current.panes.get('thought'), runId, ui, activeController.signal));
    } catch (error) {
      if (error.name !== 'AbortError') showError(current.panes.get('thought'), error);
    }
    if (activeController.signal.aborted) return;
    const traceLedger = new Map();
    for (const step of getState().thought.byRun[runId] || []) {
      if (!['edit', 'write'].includes(step.type) || !step.input?.path) continue;
      const path = String(step.input.path).replace(/\\/g, '/').replace(/^\.\/+/, '');
      traceLedger.set(path, { path, kind: step.type, runId });
    }
    if (traceLedger.size) {
      setState(state => ({
        ...state,
        run: {
          ...state.run,
          ledger: [...new Map([
            ...traceLedger,
            ...state.run.ledger.filter(item => item.runId === runId).map(item => [item.path, item])
          ]).values()]
        }
      }));
    }
    cleanups.push(mountFileLedger(current.panes.get('files'), { ui, runId }));
    cleanups.push(mountVerification(current.panes.get('verification'), {
      runId,
      result: verification || { verification: {} },
      screenshots: screenshots.screenshots || []
    }));
    cleanups.push(mountPerspectiveLadder(current.panes.get('perspectives'), {
      runId,
      repairCycle: verification?.repairCycle || run.runtimeVerification?.repairCycle,
      perspectivesTried: run.perspectivesTried || []
    }));
    cleanups.push(mountErrorCard(current.panes.get('error'), {
      explanation: verification?.explanation || run.explanation,
      repairCycle: verification?.repairCycle || run.runtimeVerification?.repairCycle
    }));
  } catch (error) {
    if (error.name !== 'AbortError') showError(view, error);
  }

  const phaseEvents = [
    'agent_phase_changed', 'coding_task_started', 'coding_task_classified',
    'coding_exploration_done', 'coding_exploration_degraded', 'coding_plan_created',
    'coding_part_started', 'coding_part_completed', 'coding_part_failed',
    'coding_run_completed', 'task_run_finished', 'task_run_failed'
  ];
  for (const type of phaseEvents) {
    cleanups.push(on(type, data => {
      if (!current || data.runId !== current.runId) return;
      fetchRun().catch(error => { if (error.name !== 'AbortError') showError(view, error); });
    }));
  }
  for (const type of ['coding_runtime_autofix_started', 'coding_runtime_autofix_succeeded', 'coding_runtime_autofix_failed']) {
    cleanups.push(on(type, data => {
      if (!current || data.runId !== current.runId) return;
      fetchVerification().catch(error => { if (error.name !== 'AbortError') showError(view, error); });
    }));
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  cleanups.forEach(cleanup => cleanup?.());
  current?.pipelineCleanup?.();
  cleanups = [];
  current = null;
}
