import { reduceEvent, setState } from './store.js';
import { fetchWithAuth } from './api.js';

export const KNOWN = Object.freeze([
  'agent_initialized', 'agent_phase_changed',
  'coding_task_classified', 'coding_exploration_done', 'coding_exploration_degraded',
  'coding_plan_created', 'coding_replan_inserted', 'coding_part_started',
  'coding_part_completed', 'coding_part_failed', 'coding_edit_applied',
  'coding_file_written', 'coding_step_rescued', 'coding_manifest_updated',
  'media_downloaded', 'coding_media_resolved',
  'coding_run_completed', 'coding_runtime_autofix_started',
  'coding_runtime_autofix_succeeded', 'coding_runtime_autofix_failed',
  'run_investigating', 'run_investigation_fixed', 'run_investigation_failed',
  'run_investigation_no_convergence',
  'coding_prerequisites_created', 'coding_user_answer_received',
  'coding_architect_started', 'coding_architect_thinking_done',
  'coding_architect_part_done', 'coding_architect_part_failed',
  'coding_architect_consolidation_done', 'coding_architect_completed',
  'coding_architect_fallback', 'coding_part_auto_completed',
  'task_run_finished', 'task_run_failed', 'coding_task_started',
  'coding_task_completed', 'coding_task_failed',
  'chat_thinking_start', 'chat_thinking_step', 'chat_thinking_end',
  'chat_message_saved', 'chat_session_created', 'chat_session_renamed',
  'chat_session_deleted', 'chat_session_cleared',
  'tool_pending_created', 'tool_pending_resolved', 'pending_snapshot',
  'awaiting_state', 'run_awaiting_user', 'run_awaiting_confirmation',
  'run_expired', 'self_evaluation', 'proactive_suggestion',
  'project_switched', 'connected', 'initializing'
]);

const listeners = new Map();
const connectionListeners = new Set();
let source = null;
let retryTimer = null;
let retries = 0;
let explicitlyClosed = false;
let connecting = false;

export function on(type, handler) {
  if (typeof handler !== 'function') throw new TypeError('SSE handler must be a function');
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(handler);
  return () => {
    listeners.get(type)?.delete(handler);
    if (!listeners.get(type)?.size) listeners.delete(type);
  };
}

function dispatch(type, data) {
  reduceEvent(type, data);
  for (const handler of listeners.get(type) || []) handler(data, type);
  for (const handler of listeners.get('*') || []) handler(data, type);
}

function notifyConnection(connected) {
  setState(state => ({
    ...state,
    conn: { ...state.conn, connected, retries }
  }));
  for (const listener of connectionListeners) listener(connected, retries);
}

function scheduleReconnect(delayMs = null) {
  if (explicitlyClosed || retryTimer) return;
  retries++;
  const delay = Number.isFinite(delayMs)
    ? Math.max(250, Math.min(30000, delayMs))
    : Math.min(30000, 500 * (2 ** Math.min(retries, 6)));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, delay);
}

async function connect() {
  if (explicitlyClosed || source || retryTimer || connecting) return;
  connecting = true;
  try {
    const apiBase = window.AETHER_API_BASE || window.location.origin;
    const ticketResponse = await fetchWithAuth('/api/auth/sse-ticket', { method: 'POST' });
    const ticketData = await ticketResponse.json();
    if (!ticketResponse.ok || ticketData?.ok === false) {
      throw new Error(ticketData?.error || `SSE ticket HTTP ${ticketResponse.status}`);
    }
    if (explicitlyClosed) return;
    if (ticketData?.required && !ticketData.ticket) {
      throw new Error('El servidor requiere autenticación y no emitió un ticket SSE.');
    }

    const url = new URL('/api/events', apiBase);
    if (ticketData?.ticket) url.searchParams.set('ticket', ticketData.ticket);
    const current = new EventSource(url.toString());
    source = current;
    for (const type of KNOWN) {
      current.addEventListener(type, event => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch (error) {
          console.error(`Invalid SSE JSON for ${type}:`, error);
          return;
        }
        if (type === 'connected') {
          retries = 0;
          notifyConnection(true);
        } else if (type === 'initializing') {
          current.close();
          if (source === current) source = null;
          notifyConnection(false);
          scheduleReconnect(data?.retryAfterMs);
        }
        dispatch(type, data);
      });
    }
    current.onopen = () => notifyConnection(true);
    current.onerror = () => {
      if (source !== current) return;
      current.close();
      source = null;
      notifyConnection(false);
      scheduleReconnect();
    };
  } catch (error) {
    if (!explicitlyClosed) {
      console.error('SSE connection failed:', error);
      notifyConnection(false);
      scheduleReconnect();
    }
  } finally {
    connecting = false;
  }
}

export function connectSSE({ onConnection } = {}) {
  explicitlyClosed = false;
  if (onConnection) {
    connectionListeners.add(onConnection);
    onConnection(Boolean(source && source.readyState === EventSource.OPEN), retries);
  }
  connect();
  return () => {
    if (onConnection) connectionListeners.delete(onConnection);
  };
}

export function closeSSE() {
  explicitlyClosed = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  source?.close();
  source = null;
  notifyConnection(false);
}

export function getSSEState() {
  return { connected: Boolean(source && source.readyState === EventSource.OPEN), retries };
}
