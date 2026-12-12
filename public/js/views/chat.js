import { requestJson, page, card, emptyState, showError } from './common.js';
import { markdown } from '../core/format.js';
import { loadPreference, savePreference } from '../core/prefs.js';
import { getState, setState, subscribe } from '../core/store.js';
import { on } from '../core/sse.js';
import { mount as mountThoughtStream } from '../widgets/thoughtStream.js';
import { mount as mountFileLedger } from '../widgets/fileLedger.js';
import { confirmDialog, openModal } from '../components/modal.js';
import { toast } from '../components/toast.js';
import { mountTabs } from '../components/tabs.js';
import { createWorkspaceBrowser, openWorkspaceBrowser } from '../components/workspaceBrowser.js';
import { icon } from '../core/icons.js';

let controller;
let cleanups = [];
let current;
const ATTACH_SUPPORTED = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'image/avif', 'image/x-icon', 'image/vnd.microsoft.icon'
]);
const ATTACH_MAX_DIMENSION = 1600;
let attachLimits = { maxCount: 6, maxBytes: 10 * 1024 * 1024 };

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;

function rawFileUrl(path) {
  return `/api/files/raw?path=${encodeURIComponent(path)}`;
}

function mediaGallery(metadata) {
  const shots = Array.isArray(metadata?.screenshots) ? metadata.screenshots : [];
  const generated = Array.isArray(metadata?.generatedImages) ? metadata.generatedImages : [];
  const items = [
    ...generated.map(g => ({ path: g.path, url: g.url || rawFileUrl(g.path), label: g.prompt })),
    ...shots.map(s => ({ path: s.file || s.path, url: s.url || rawFileUrl(s.file || s.path), label: s.label })),
  ].filter(item => item.path || item.url);
  if (items.length === 0) return null;

  const gallery = document.createElement('div');
  gallery.className = 'msg-media';
  for (const item of items) {
    const figure = document.createElement('figure');
    figure.className = 'msg-media-item';
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = item.label || item.path || 'imagen generada';
    img.src = item.url;
    img.addEventListener('error', () => {
      figure.classList.add('msg-media-broken');
      if (!figure.querySelector('.msg-media-fallback')) {
        figure.append(Object.assign(document.createElement('span'), {
          className: 'msg-media-fallback',
          textContent: `No pude cargar ${item.path || 'la imagen'}`
        }));
      }
    });
    const caption = document.createElement('figcaption');
    const open = document.createElement('a');
    open.href = item.url;
    open.target = '_blank';
    open.rel = 'noopener';
    open.textContent = item.path || 'abrir';
    caption.append(open);
    figure.append(img, caption);
    gallery.append(figure);
  }
  return gallery;
}

function messageNode(message) {

  const role = message.role === 'user' ? 'user' : message.role === 'system' ? 'system' : 'agent';
  const article = document.createElement('article');
  article.className = `msg msg-${role}`;
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const timestamp = message.createdAt || message.created_at || message.timestamp;
  const author = document.createElement('span');
  author.className = 'msg-author';
  if (role === 'agent') author.append(icon('brain'));
  author.append(document.createTextNode(role === 'user' ? 'Tú' : role === 'system' ? 'Sistema' : 'Aether'));
  meta.append(author);
  if (timestamp) meta.append(Object.assign(document.createElement('span'), {
    className: 'msg-time', textContent: new Date(timestamp).toLocaleTimeString()
  }));
  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = markdown(message.content || message.text || 'texto');

  for (const pre of bubble.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const lang = code?.dataset?.lang || 'texto';
    const header = document.createElement('div');
    header.className = 'code-block-header';
    header.append(Object.assign(document.createElement('span'), { className: 'tech-label', textContent: lang }));
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'btn btn-ghost btn-sm';
    copy.textContent = 'Copiar';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code?.textContent || '');
        copy.textContent = 'Copiado';
      } catch {
        copy.textContent = 'No se pudo copiar';
      }
    });
    header.append(copy);
    pre.prepend(header);
  }

  const gallery = mediaGallery(message.metadata);
  if (gallery) article.append(meta, bubble, gallery);
  else article.append(meta, bubble);
  return article;

}

function renderMessages() {
  if (!current) return;
  const messages = getState().sessions.messages;
  current.messages.replaceChildren(...messages.map(messageNode));
  current.messages.scrollTop = current.messages.scrollHeight;
}

async function loadMessages(sessionId) {
  const viewState = current;
  const activeController = viewState?.controller;
  if (!viewState || !activeController) return;
  if (!sessionId) {
    setState(state => ({ ...state, sessions: { ...state.sessions, messages: [] } }));
    return;
  }
  const result = await requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal: activeController.signal });
  if (activeController.signal.aborted || current !== viewState || viewState.sessionId !== sessionId) return;
  setState(state => ({ ...state, sessions: { ...state.sessions, messages: result.messages || [] } }));
}

async function loadPending() {
  const viewState = current;
  const activeController = viewState?.controller;
  if (!viewState || !activeController) return;
  const result = await requestJson('/api/tools/pending', { signal: activeController.signal });
  if (activeController.signal.aborted || current !== viewState) return;
  viewState.pending.replaceChildren();
  for (const action of result.pending || []) {
    const row = document.createElement('article');
    row.className = 'pending-action';
    const summary = document.createElement('p');
    summary.textContent = `${action.tool || 'Acción'} · ${action.preview || action.id}`;
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.textContent = 'Confirmar';
    accept.addEventListener('click', () => resolvePending(action.id, true));
    const reject = document.createElement('button');
    reject.type = 'button';
    reject.textContent = 'Rechazar';
    reject.addEventListener('click', () => resolvePending(action.id, false));
    row.append(summary, accept, reject);
    viewState.pending.append(row);
  }
  viewState.pending.hidden = !(result.pending || []).length;
}

async function resolvePending(id, accepted) {
  const viewState = current;
  const confirmed = await confirmDialog({
    title: accepted ? 'Confirmar acción' : 'Rechazar acción',
    message: accepted ? '¿Permitir esta acción pendiente?' : '¿Rechazar esta acción pendiente?',
    confirmText: accepted ? 'Confirmar' : 'Rechazar'
  });
  if (!confirmed) return;
  try {
    await requestJson(`/api/tools/${accepted ? 'confirm' : 'reject'}/${encodeURIComponent(id)}`, {
      method: 'POST',
      body: accepted ? {} : { reason: 'user_rejected' }
    });
    if (current === viewState) await loadPending();
  } catch (error) {
    toast(error.message, { type: 'error' });
  }
}

async function answerRun(runId, answer) {
  const viewState = current;
  if (!viewState) return;
  try {
    await requestJson(`/api/answer/${encodeURIComponent(runId)}`, {
      method: 'POST',
      body: { answer }
    });
    if (current === viewState) viewState.question.replaceChildren();
    toast('Respuesta enviada', { type: 'success' });
  } catch (error) {
    if (current === viewState) showError(viewState.question, error);
  }
}

function renderQuestion(data) {
  current.question.replaceChildren();
  const form = document.createElement('form');
  form.className = 'answer-form';
  const prompt = document.createElement('p');
  prompt.textContent = data.question || 'El agente solicita una respuesta.';
  const input = document.createElement('textarea');
  input.required = true;
  input.setAttribute('aria-label', 'Respuesta');
  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.textContent = 'Enviar respuesta';
  form.append(prompt, input, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    answerRun(data.runId, input.value.trim());
  });
  current.question.append(form);
}

function renderSessions(sessions) {
  current.sessions.replaceChildren();
  if (!sessions.length) current.sessions.append(emptyState('No hay sesiones.'));
  for (const session of sessions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `session-item${session.id === current.sessionId ? ' is-active' : ''}`;
    button.textContent = session.name || 'Nueva sesión';
    button.addEventListener('click', async () => {
      current.sessionId = session.id;
      savePreference('aether_active_session', session.id);
      setState(state => ({ ...state, sessions: { ...state.sessions, activeId: session.id } }));
      setComposerBusy(current, current.busy);
      renderSessions(current.sessionsList);
      await loadMessages(session.id).catch(error => showError(current.messages, error));
    });
    current.sessions.append(button);
  }
}

async function refreshSessions(selectId) {
  const viewState = current;
  const activeController = viewState?.controller;
  if (!viewState || !activeController) return;
  const desiredSessionId = selectId === undefined ? viewState.sessionId : selectId;
  const result = await requestJson('/api/sessions', { signal: activeController.signal });
  if (activeController.signal.aborted || current !== viewState) return;
  viewState.sessionsList = result.sessions || [];
  const selected = viewState.sessionsList.some(item => item.id === desiredSessionId)
    ? desiredSessionId
    : viewState.sessionsList[0]?.id || null;
  viewState.sessionId = selected;
  setComposerBusy(viewState, viewState.busy);
  setState(state => ({
    ...state,
    sessions: { ...state.sessions, list: viewState.sessionsList, activeId: selected }
  }));
  if (selected) savePreference('aether_active_session', selected);
  renderSessions(viewState.sessionsList);
  await loadMessages(selected);
}

function promptSession(title, initial = '') {
  const input = document.createElement('input');
  input.value = initial;
  input.setAttribute('aria-label', 'Nombre de sesión');
  const dialog = openModal({
    title,
    content: input,
    actions: [
      { label: 'Cancelar' },
      {
        label: 'Guardar',
        className: 'btn btn-primary',
        close: false,
        onClick: async () => {
          if (!input.value.trim()) return;
          try {
            if (current.sessionId && title !== 'Nueva sesión') {
              await requestJson(`/api/sessions/${encodeURIComponent(current.sessionId)}`, {
                method: 'PATCH', body: { name: input.value.trim() }
              });
            } else {
              const result = await requestJson('/api/sessions', {
                method: 'POST', body: { name: input.value.trim() }
              });
              await refreshSessions(result.session?.id);
            }
            if (title !== 'Nueva sesión') await refreshSessions();
            document.getElementById('overlayHost').replaceChildren();
          } catch (error) {
            showError(dialog, error);
          }
        }
      }
    ]
  });
  input.focus();
}

function sessionActions() {
  const actions = document.createElement('div');
  actions.className = 'row-actions';
  const newSession = document.createElement('button');
  newSession.type = 'button';
  newSession.textContent = '+ Nueva sesión';
  newSession.addEventListener('click', () => promptSession('Nueva sesión'));
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.textContent = 'Renombrar';
  rename.addEventListener('click', () => promptSession(
    'Renombrar sesión',
    current.sessionsList.find(item => item.id === current.sessionId)?.name || ''
  ));
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.textContent = 'Limpiar';
  clear.addEventListener('click', async () => {
    if (!current.sessionId || !await confirmDialog({
      title: 'Limpiar sesión',
      message: 'Se eliminarán los mensajes de esta sesión.'
    })) return;
    try {
      await requestJson(`/api/sessions/${encodeURIComponent(current.sessionId)}/clear`, { method: 'POST' });
      await loadMessages(current.sessionId);
    } catch (error) {
      showError(current.messages, error);
    }
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Eliminar';
  remove.addEventListener('click', async () => {
    if (!current.sessionId || !await confirmDialog({
      title: 'Eliminar sesión',
      message: '¿Eliminar esta sesión?'
    })) return;
    try {
      await requestJson(`/api/sessions/${encodeURIComponent(current.sessionId)}`, { method: 'DELETE' });
      await refreshSessions(null);
    } catch (error) {
      showError(current.messages, error);
    }
  });
  actions.append(newSession, rename, clear, remove);
  return actions;
}

function buildComposer() {
  const form = document.createElement('form');
  form.className = 'chat-composer';

  const preview = document.createElement('div');
  preview.className = 'chat-attach-preview';
  preview.setAttribute('aria-live', 'polite');

  const row = document.createElement('div');
  row.className = 'chat-composer-row';

  const attachButton = document.createElement('button');
  attachButton.type = 'button';
  attachButton.className = 'btn btn-ghost btn-sm chat-attach-button';
  attachButton.setAttribute('aria-label', 'Adjuntar imágenes');
  attachButton.title = 'Adjuntar imágenes (PNG, JPG, WEBP, GIF · máx. 10 MB)';
  attachButton.dataset.testid = 'chat-attach';
  const attachLabel = document.createElement('span');
  attachLabel.className = 'chat-attach-label';
  attachLabel.textContent = 'Adjuntar';
  attachButton.append(icon('attach'), attachLabel);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp,image/gif,image/avif,image/x-icon,image/vnd.microsoft.icon';
  fileInput.multiple = true;
  fileInput.className = 'chat-attach-input';
  attachButton.addEventListener('click', () => fileInput.click());

  const input = document.createElement('textarea');
  input.setAttribute('aria-label', 'Mensaje');
  input.placeholder = 'Pídele a Aether que cree, repare, optimice o explore… (Ctrl+Enter · arrastra o pega imágenes)';

  const send = document.createElement('button');
  send.type = 'submit';
  send.textContent = 'Enviar · Ctrl+Enter';

  row.append(attachButton, fileInput, input, send);
  form.append(preview, row);
  return { form, input, send, fileInput, preview, attachButton };
}

function workspaceButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-ghost btn-sm';
  button.textContent = 'Explorar workspace';
  button.addEventListener('click', async () => {
    try {
      const info = await requestJson('/api/projects', { signal: current?.controller.signal });
      if (!current || current.controller.signal.aborted) return;
      openWorkspaceBrowser({
        mode: info.mode || 'multi',
        onAdopted: () => {
          toast('Proyecto listo', { type: 'success' });
          current?.browser?.reload();
        }
      });
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message, { type: 'error' });
    }
  });
  return button;
}

function openWorkingPathsModal() {
  const viewState = current;
  if (!viewState) return;
  (async () => {
    try {
      const info = await requestJson('/api/projects', { signal: viewState.controller.signal });
      if (viewState.controller.signal.aborted || current !== viewState) return;
      const projectId = info.activeId;
      if (!projectId) throw new Error('No hay proyecto activo');
      const [suggestion, working] = await Promise.all([
        requestJson(`/api/projects/${encodeURIComponent(projectId)}/working-paths/suggest`, {
          signal: viewState.controller.signal
        }),
        requestJson(`/api/projects/${encodeURIComponent(projectId)}/working-paths`, {
          signal: viewState.controller.signal
        })
      ]);
      if (viewState.controller.signal.aborted || current !== viewState) return;
      const input = document.createElement('input');
      input.type = 'text';
      input.value = (working.workingPaths || []).join(', ');
      input.placeholder = (suggestion.folders || []).map(folder => folder.path).join(', ') || 'src, app';
      input.setAttribute('aria-label', 'Carpetas de trabajo separadas por coma');
      const hint = document.createElement('p');
      hint.className = 'ws-note';
      hint.textContent = 'Separadas por coma. Vacío = todo el proyecto.';
      const content = document.createElement('div');
      content.append(input, hint);
      const dialog = openModal({
        title: 'Carpetas de trabajo',
        content,
        actions: [
          { label: 'Cancelar' },
          {
            label: 'Guardar',
            className: 'btn btn-primary',
            close: false,
            onClick: async () => {
              try {
                const paths = input.value.split(',').map(value => value.trim()).filter(Boolean);
                await requestJson(`/api/projects/${encodeURIComponent(projectId)}/working-paths`, {
                  method: 'PUT',
                  body: { paths }
                });
                toast('Carpetas de trabajo guardadas', { type: 'success' });
                document.getElementById('overlayHost').replaceChildren();
                await viewState.browser?.reload();
              } catch (error) {
                showError(dialog, error);
              }
            }
          }
        ]
      });
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message, { type: 'error' });
    }
  })();
}

function workingPathsButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-ghost btn-sm';
  button.textContent = 'Carpetas de trabajo';
  button.addEventListener('click', openWorkingPathsModal);
  return button;
}

function mountRunSummary(container) {
  const render = state => {
    const run = state.run;
    const phase = run.phase || 'idle';
    const pipeline = (run.pipeline || []).slice(-12);
    const box = document.createElement('div');
    box.className = 'cc-run-summary';
    const heading = document.createElement('h2');
    heading.textContent = `Fase: ${phase}`;
    const active = document.createElement('p');
    active.textContent = run.activeId ? `Run activo: ${run.activeId}` : 'Sin run activo';
    const trail = document.createElement('ol');
    trail.className = 'cc-phase-trail';
    for (const step of pipeline) {
      const item = document.createElement('li');
      item.textContent = `${step.type || step.phase || 'evento'}`;
      trail.append(item);
    }
    box.append(heading, active, trail);
    container.replaceChildren(box);
  };
  const unsubscribe = subscribe(render);
  render(getState());
  return unsubscribe;
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error(`No pude leer ${file.name}`));
    reader.readAsDataURL(file);
  });
}

async function shrinkImage(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
    || typeof createImageBitmap !== 'function') return file;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return file;
  const scale = Math.min(1, ATTACH_MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && file.size <= 400 * 1024) {
    bitmap.close?.();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d');
  if (!context) {
    bitmap.close?.();
    return file;
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.85));
  if (!blob || blob.size >= file.size) return file;
  const mime = ATTACH_SUPPORTED.has(blob.type) ? blob.type : '';
  if (!mime) return file;
  const ext = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png' }[mime] || 'png';
  const name = file.name.replace(/\.[^.]+$/, '') + '.' + ext;
  return new File([blob], name, { type: mime });
}

async function fileToAttachment(file) {
  if (!ATTACH_SUPPORTED.has(file.type)) {
    throw new Error(`Formato de imagen no soportado: ${file.name}`);
  }
  if (file.size > attachLimits.maxBytes) {
    throw new Error(
      `Imagen demasiado grande (máx ${Math.round(attachLimits.maxBytes / 1048576)} MB): ${file.name}`
    );
  }
  const prepared = await shrinkImage(file);
  const dataUrl = await readAsDataUrl(prepared);
  const dataBase64 = dataUrl.split(',')[1] || '';
  if (!dataBase64) throw new Error(`Archivo vacío: ${file.name}`);
  return {
    name: prepared.name || file.name,
    mime: prepared.type,
    dataBase64,
    bytes: Math.round(dataBase64.length * 0.75),
    previewUrl: dataUrl
  };
}

async function readAttachments(fileList) {
  const viewState = current;
  if (!viewState || viewState.busy) return;
  try {
    const files = Array.from(fileList || []).filter(file => file && file.size > 0);
    if (!files.length) return;
    const room = attachLimits.maxCount - (viewState.attachments || []).length;
    if (room <= 0) {
      throw new Error(`Puedes adjuntar un máximo de ${attachLimits.maxCount} imágenes por mensaje.`);
    }
    if (files.length > room) {
      throw new Error(`Solo caben ${room} imagen(es) más (máx. ${attachLimits.maxCount}).`);
    }
    const attachments = await Promise.all(files.map(fileToAttachment));
    viewState.attachments = [...(viewState.attachments || []), ...attachments];
    renderAttachments(viewState);
  } catch (error) {
    toast(error.message, { type: 'error' });
  } finally {
    if (viewState.fileInput) viewState.fileInput.value = '';
  }
}

function renderAttachments(viewState) {
  if (!viewState?.attachPreview) return;
  const attachments = viewState.attachments || [];
  viewState.attachPreview.replaceChildren();
  for (const attachment of attachments) {
    const thumb = document.createElement('figure');
    thumb.className = 'chat-attach-thumb';
    const img = document.createElement('img');
    img.src = attachment.previewUrl;
    img.alt = attachment.name;
    img.loading = 'lazy';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Quitar ${attachment.name}`);
    remove.append(icon('x'));
    remove.addEventListener('click', () => {
      viewState.attachments = (viewState.attachments || [])
        .filter(item => item !== attachment);
      renderAttachments(viewState);
    });
    const caption = document.createElement('figcaption');
    caption.textContent = attachment.name;
    thumb.append(img, remove, caption);
    viewState.attachPreview.append(thumb);
  }
  if (attachments.length > 0) {
    const counter = document.createElement('span');
    counter.className = 'chat-attach-count';
    counter.textContent = `${attachments.length}/${attachLimits.maxCount}`;
    viewState.attachPreview.append(counter);
  }
}

function setComposerBusy(viewState, busy) {
  viewState.busy = busy;
  viewState.send.disabled = busy || !viewState.sessionId;
  if (viewState.fileInput) viewState.fileInput.disabled = busy || !viewState.sessionId;
  if (viewState.attachButton) {
    viewState.attachButton.disabled = busy || !viewState.sessionId;
    viewState.attachButton.title = busy
      ? 'Espera a que termine el turno actual'
      : !viewState.sessionId
        ? 'Abre o crea una sesión para adjuntar imágenes'
        : 'Adjuntar imágenes (PNG, JPG, WEBP, GIF · máx. 10 MB)';
  }
}

async function sendMessage(event) {
  event.preventDefault();
  const viewState = current;
  if (!viewState || !viewState.sessionId || viewState.busy) return;
  const text = viewState.input.value.trim();
  const attachments = [...(viewState.attachments || [])];
  if (!text && attachments.length === 0) return;
  const message = text || 'He adjuntado esta imagen para el proyecto.';
  setComposerBusy(viewState, true);
  viewState.input.value = '';
  const optimistic = [...getState().sessions.messages, { role: 'user', content: message, createdAt: Date.now() }];
  setState(state => ({ ...state, sessions: { ...state.sessions, messages: optimistic } }));
  let sent = false;
  try {
    await requestJson('/api/chat', {
      method: 'POST',
      key: 'chat-send',
      timeout: 3600000,
      signal: viewState.controller.signal,
      body: {
        message,
        sessionId: viewState.sessionId,
        attachments: attachments.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 }))
      }
    });
    sent = true;
    if (current !== viewState) return;
    viewState.attachments = [];
    renderAttachments(viewState);
    await loadMessages(viewState.sessionId);
    await refreshSessions(viewState.sessionId);
  } catch (error) {
    if (error.name !== 'AbortError' && current === viewState) {
      if (!sent && !viewState.input.value) viewState.input.value = text;
      if (error.code === 'NO_ACTIVE_PROJECT') {
        toast('Activa un proyecto (Proyectos → Abrir) antes de adjuntar imágenes.', { type: 'warn' });
      } else if (error.code === 'ATTACH_INVALID' || error.code === 'ATTACH_SAVE_FAILED') {
        toast(`No pude guardar la imagen: ${error.message}`, { type: 'error' });
      }
      showError(viewState.messages, error);
    }
  } finally {
    if (current === viewState) setComposerBusy(viewState, false);
  }
}

export async function mount({ host, ui }) {
  if (new URLSearchParams(location.search).get('legacy') === '1') {
    showError(host, new Error('La vista legacy ya no existe. Quita "?legacy=1" de la URL o pulsa Reintentar.'));
    return;
  }
  controller = new AbortController();
  cleanups = [];
  const view = page(host, 'Aether Command Center');
  view.classList.add('chat-view');
  host.classList.add('route-fixed');
  host.parentElement?.classList.add('host-fixed');
  view.querySelector('h1')?.remove();
  const layout = document.createElement('div');
  layout.className = 'command-center';

  const sidebar = document.createElement('aside');
  sidebar.className = 'cc-sidebar';
  const sessionsBlock = card(sidebar, 'Sesiones');
  const sessions = document.createElement('div');
  sessions.className = 'chat-session-list';
  sessionsBlock.append(sessions, sessionActions());

  const foldersBlock = card(sidebar, 'Workspace · carpetas');
  const folderTools = document.createElement('div');
  folderTools.className = 'row-actions';
  folderTools.append(workspaceButton(), workingPathsButton());
  const browserHost = document.createElement('div');
  browserHost.className = 'cc-browser-host';
  foldersBlock.append(folderTools, browserHost);

  const conversation = document.createElement('section');
  conversation.className = 'cc-conversation';
  const messages = document.createElement('div');
  messages.className = 'chat-messages';
  const question = document.createElement('section');
  question.className = 'chat-question';
  const pending = document.createElement('section');
  pending.className = 'chat-pending';
  pending.hidden = true;
  const composer = buildComposer();
  const budget = document.createElement('div');
  budget.id = 'agent-budget';
  budget.className = 'badge badge-info';
  budget.textContent = '—';
  conversation.append(budget, messages, question, pending, composer.form);

  const right = document.createElement('aside');
  right.className = 'cc-right';
  const tabs = mountTabs(right, [
    { id: 'thought', label: 'Pensamiento' },
    { id: 'files', label: 'Archivos' },
    { id: 'run', label: 'Run' }
  ]);
  const panes = tabs.panes;

  layout.append(sidebar, conversation, right);
  view.append(layout);

  current = {
    sessions, messages, question, pending,
    input: composer.input, send: composer.send, panes,
    attachments: [],
    fileInput: composer.fileInput,
    attachPreview: composer.preview,
    attachButton: composer.attachButton,
    sessionId: loadPreference('aether_active_session'), sessionsList: [], busy: false, controller
  };
  const browserLoading = document.createElement('p');
  browserLoading.className = 'ws-note';
  browserLoading.textContent = 'Cargando workspace…';
  browserHost.append(browserLoading);
  requestJson('/api/projects', { signal: controller.signal }).then(info => {
    if (current?.controller !== controller) return;
    current.browser = createWorkspaceBrowser({
      mode: info.mode || 'multi',
      onSelect: () => toast('Proyecto listo', { type: 'success' })
    });
    browserHost.replaceChildren(current.browser.element);
    current.browser.reload();
  }).catch(error => {
    if (error.name !== 'AbortError' && current?.controller === controller) {
      showError(browserHost, error);
    }
  });

  composer.send.disabled = true;
  setComposerBusy(current, false);
  composer.fileInput.addEventListener('change', event => {
    readAttachments(event.target.files);
  });
  composer.input.addEventListener('paste', event => {
    const files = Array.from(event.clipboardData?.items || [])
      .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
      .map(item => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      event.preventDefault();
      readAttachments(files);
    }
  });
  const isFileDrag = event => Array.from(event.dataTransfer?.types || []).includes('Files');
  const onDragOver = event => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    composer.form.classList.add('is-dragging');
  };
  const onDragLeave = event => {
    if (composer.form.contains(event.relatedTarget)) return;
    composer.form.classList.remove('is-dragging');
  };
  const onDrop = event => {
    event.preventDefault();
    composer.form.classList.remove('is-dragging');
    const files = Array.from(event.dataTransfer?.files || [])
      .filter(file => ATTACH_SUPPORTED.has(file.type));
    if (files.length > 0) readAttachments(files);
    else toast('Suelta archivos de imagen (PNG, JPG, WEBP, GIF).', { type: 'warn' });
  };
  composer.form.addEventListener('dragover', onDragOver);
  composer.form.addEventListener('dragleave', onDragLeave);
  composer.form.addEventListener('drop', onDrop);
  cleanups.push(() => {
    composer.form.removeEventListener('dragover', onDragOver);
    composer.form.removeEventListener('dragleave', onDragLeave);
    composer.form.removeEventListener('drop', onDrop);
  });
  requestJson('/api/config', { signal: controller.signal }).then(info => {
    const limits = info?.chatAttachments;
    if (!limits) return;
    if (Number.isFinite(Number(limits.maxAttachments))) {
      attachLimits.maxCount = Math.max(1, Number(limits.maxAttachments));
    }
    if (Number.isFinite(Number(limits.maxBytes))) {
      attachLimits.maxBytes = Math.max(1024, Number(limits.maxBytes));
    }
  }).catch(error => {
    if (error.name !== 'AbortError' && current?.controller === controller) {
      toast('No pude cargar los límites de adjuntos; usaré los valores predeterminados.', { type: 'warn' });
    }
  });
  composer.form.addEventListener('submit', sendMessage);
  composer.input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      composer.form.requestSubmit();
    }
  });
  cleanups.push(mountThoughtStream(current.panes.get('thought'), { ui: ui || window.ui }));
  cleanups.push(mountFileLedger(current.panes.get('files'), { ui: ui || window.ui }));
  cleanups.push(mountRunSummary(current.panes.get('run')));
  cleanups.push(subscribe(renderMessages));
  cleanups.push(on('chat_thinking_step', data => {
    if (data?.step !== 'budget') return;
    if (data.sessionId && current?.sessionId && data.sessionId !== current.sessionId) return;
    budget.textContent = data.label || `Iteraciones restantes: ${data.iterationsLeft}`;
  }));
  cleanups.push(on('chat_message_saved', data => {
    if (!data.sessionId || data.sessionId === current.sessionId) loadMessages(current.sessionId).catch(error => showError(messages, error));
  }));
  cleanups.push(on('chat_session_created', () => refreshSessions().catch(error => showError(view, error))));
  cleanups.push(on('chat_session_renamed', () => refreshSessions().catch(error => showError(view, error))));
  cleanups.push(on('chat_session_deleted', () => refreshSessions().catch(error => showError(view, error))));
  cleanups.push(on('chat_session_cleared', () => loadMessages(current.sessionId).catch(error => showError(view, error))));
  cleanups.push(on('run_awaiting_user', data => renderQuestion(data)));
  cleanups.push(on('pending_snapshot', () => loadPending().catch(error => showError(view, error))));
  cleanups.push(on('tool_pending_created', () => loadPending().catch(error => showError(view, error))));
  cleanups.push(on('tool_pending_resolved', () => loadPending().catch(error => showError(view, error))));
  cleanups.push(on('coding_run_completed', () => toast('Run completado', { type: 'success' })));
  cleanups.push(on('task_run_finished', () => toast('Run finalizado', { type: 'success' })));
  cleanups.push(on('task_run_failed', () => toast('Run fallido', { type: 'error' })));
  try {
    await refreshSessions(current.sessionId);
    await loadPending();
  } catch (error) {
    if (error.name !== 'AbortError') showError(view, error);
  }
}

export function unmount() {
  controller?.abort();
  controller = null;
  cleanups.forEach(cleanup => cleanup());
  cleanups = [];
  current = null;
  document.getElementById('routeMount')?.classList.remove('route-fixed');
  document.getElementById('viewHost')?.classList.remove('host-fixed');
}
