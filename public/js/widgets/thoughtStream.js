import { getState, subscribe, selectFailureReason, setRunTrace } from '../core/store.js';
import { duration } from '../core/format.js';
import { selectActivity } from '../core/activity.js';
import { fetchWithAuth } from '../core/api.js';
import { icon as svgIcon } from '../core/icons.js';

const typeIcons = {
  classify: 'search', classify_task: 'search', explore: 'search', read_file: 'search',
  plan: 'plan', edit: 'pencil', write: 'file', verify_tests: 'check', done: 'done'
};

function renderStep(step, onSelect) {
  const isChat = step.type === 'chat_thinking_step' || step._source === 'thought';
  const article = document.createElement('article');
  article.className = `thought-step${isChat ? ' thought-step-chat' : ''}${step.status ? ` is-${step.status}` : ''}`;
  const header = document.createElement('header');
  const icon = document.createElement('span');
  icon.className = 'thought-step-icon';
  if (isChat) {
    icon.classList.add('dot');
    if (step.status === 'start') icon.classList.add('dot-busy');
    else if (step.status === 'error') icon.classList.add('dot-off');
    else icon.classList.add('dot-live');
  } else {
    icon.append(svgIcon(typeIcons[step.type] || 'search'));
  }
  const title = document.createElement('strong');
  title.textContent = isChat
    ? (step.label || step.step || 'Pensando…')
    : `${String(step.type || 'step').toUpperCase()}${step.label ? ` · ${step.label}` : ''}`;
  header.append(icon, title);
  if (!isChat && Number.isFinite(step.durationMs)) {
    const elapsed = document.createElement('span');
    elapsed.className = 'thought-step-elapsed';
    elapsed.textContent = duration(step.durationMs);
    header.append(elapsed);
  }
  article.append(header);
  if (!isChat && Number.isFinite(step.confidence)) {
    const confidence = document.createElement('progress');
    confidence.className = 'thought-confidence';
    confidence.max = 1;
    confidence.value = Math.max(0, Math.min(1, step.confidence));
    const label = document.createElement('span');
    label.textContent = `confianza ${step.confidence.toFixed(2)}`;
    article.append(confidence, label);
  }
  if (!isChat && step.justification) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Justificación';
    const explanation = document.createElement('p');
    explanation.textContent = step.justification;
    details.append(summary, explanation);
    article.append(details);
  }
  if (!isChat) {
    const inspect = document.createElement('button');
    inspect.type = 'button';
    inspect.textContent = 'Ver input/output';
    inspect.addEventListener('click', () => onSelect(step));
    article.append(inspect);
  }
  return article;
}

export function mount(container, { runId, ui } = {}) {
  let detachStore;
  let source = [];
  let log;
  let failureNode;
  let thinkingNode;

  function showStep(step) {
    if (ui) {
      ui.inspector = { ...ui.inspector, tab: 'thought', runId, step };
      window.dispatchEvent(new CustomEvent('inspector:change'));
    }
  }

  function render() {
    const state = getState();
    const stored = runId ? (state.thought.byRun[runId] || []) : selectActivity(state);
    const nextSource = stored.length ? stored : (runId === state.run.activeId ? state.run.pipeline : []);
    const isAppend = nextSource.length >= source.length
      && source.every((step, index) => nextSource[index] === step);
    if (!log || !isAppend) {
      log = document.createElement('div');
      log.className = 'thought-stream-log';
      log.setAttribute('role', 'log');
      log.setAttribute('aria-live', 'polite');
      log.setAttribute('aria-relevant', 'additions');
      const visibleSteps = nextSource.slice(-200);
      for (const step of visibleSteps) log.append(renderStep(step, showStep));
      container.replaceChildren(log);
      failureNode = null;
    } else if (nextSource.length > source.length) {
      for (const step of nextSource.slice(source.length)) log.append(renderStep(step, showStep));
      while (log.childElementCount > 200) log.firstElementChild.remove();
    }
    if (!runId && state.thought.active && nextSource.length === 0) {
      if (!thinkingNode) {
        thinkingNode = document.createElement('p');
        thinkingNode.className = 'chat-thinking-empty';
        const dots = document.createElement('span');
        dots.className = 'typing-dots';
        for (let i = 0; i < 3; i++) dots.append(document.createElement('i'));
        thinkingNode.append('Pensando', dots);
      }
      if (!thinkingNode.isConnected) container.append(thinkingNode);
    } else {
      thinkingNode?.remove();
      thinkingNode = null;
    }
    const failure = selectFailureReason(state);
    if (!failure) {
      failureNode?.remove();
      failureNode = null;
    } else {
      if (!failureNode) {
        failureNode = document.createElement('p');
        failureNode.className = 'page-error';
        failureNode.setAttribute('aria-live', 'assertive');
        container.append(failureNode);
      }
      failureNode.textContent = typeof failure === 'string' ? failure : failure.suggestion || failure.reason || failure.message || 'El run reportó un error.';
    }
    source = nextSource;
  }

  detachStore = subscribe(render);
  render();
  return () => {
    detachStore?.();
    source = [];
    failureNode = null;
    thinkingNode = null;
  };
}

export async function hydrate(container, runId, ui, signal) {
  const response = await fetchWithAuth(`/api/runs/${encodeURIComponent(runId)}/trace`, { signal });
  const data = await response.json();
  if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`);
  const root = data.trace?.root;
  const steps = [];
  const visit = node => {
    if (!node) return;
    steps.push(node);
    (node.children || []).forEach(visit);
  };
  visit(root);
  setRunTrace(runId, steps);
  if (container.isConnected) {
    const cleanup = mount(container, { runId, ui });
    return cleanup;
  }
  return () => {};
}
