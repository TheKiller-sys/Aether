import { requestJson, page, card, showError } from './common.js';
import { toast } from '../components/toast.js';

function parsePlan(raw) {
  const text = String(raw || '').trim();
  if (!text) return { steps: [] };

  try {
    const obj = JSON.parse(text);
    if (Array.isArray(obj)) return { steps: obj };
    if (obj && Array.isArray(obj.steps)) return { steps: obj.steps };
  } catch {
    // Try a fenced work-plan or JSON block below.
  }

  const fence = /```(?:work-plan|json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) {
    try {
      const obj = JSON.parse(fence[1].trim());
      if (Array.isArray(obj)) return { steps: obj };
      if (obj && Array.isArray(obj.steps)) return { steps: obj.steps };
    } catch {
      // Report the format error below.
    }
  }

  return {
    steps: [],
    error: 'Formato no reconocido. Pega JSON con { "task": "...", "steps": [...] } o un bloque ```work-plan.',
  };
}

export async function mount({ host }) {
  const view = page(host, 'Modo Trabajo');
  view.classList.add('work-view');

  const taskBox = card(view, 'Tarea');
  const taskInput = document.createElement('textarea');
  taskInput.placeholder = 'Descripción del trabajo (mínimo 10 caracteres)…';
  taskBox.append(taskInput);

  const modeLabel = document.createElement('label');
  modeLabel.textContent = 'Modo';
  const modeSelect = document.createElement('select');
  for (const [value, label] of [
    ['edit', 'Editar proyecto'],
    ['create', 'Crear proyecto'],
    ['syntax', 'Solo comprobar sintaxis'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    modeSelect.append(option);
  }
  modeLabel.append(modeSelect);
  taskBox.append(modeLabel);

  const planBox = card(view, 'Plan de trabajo (steps)');
  const planInput = document.createElement('textarea');
  planInput.rows = 18;
  planInput.placeholder = 'Pega JSON. Para reemplazar un archivo existente, usa "overwrite": true.';
  planBox.append(planInput);

  const actions = document.createElement('div');
  actions.className = 'row-actions';
  const run = document.createElement('button');
  run.type = 'button';
  run.className = 'btn btn-primary';
  run.textContent = 'Ejecutar plan';
  const example = document.createElement('button');
  example.type = 'button';
  example.textContent = 'Cargar ejemplo';
  const syntaxExample = document.createElement('button');
  syntaxExample.type = 'button';
  syntaxExample.textContent = 'Ejemplo de sintaxis';
  const toChat = document.createElement('button');
  toChat.type = 'button';
  toChat.className = 'btn btn-ghost btn-sm';
  toChat.textContent = 'Adjuntar imágenes en el chat';
  toChat.title = 'Las imágenes de referencia se adjuntan en #/chat';
  toChat.addEventListener('click', () => { location.hash = '#/chat'; });
  actions.append(run, example, syntaxExample, toChat);
  view.append(actions);

  const result = document.createElement('section');
  result.className = 'work-result';
  view.append(result);

  example.addEventListener('click', () => {
    modeSelect.value = 'edit';
    taskInput.value = 'Crear util de suma';
    planInput.value = JSON.stringify({
      steps: [
        {
          kind: 'write',
          path: 'src/sum.ts',
          content: 'export const sum = (a: number, b: number) => a + b;\n',
        },
        { kind: 'shell', command: 'npx tsc --noEmit' },
      ],
    }, null, 2);
  });

  syntaxExample.addEventListener('click', () => {
    modeSelect.value = 'syntax';
    taskInput.value = 'Comprobar sintaxis del proyecto sin modificar archivos';
    planInput.value = JSON.stringify({
      steps: [{ kind: 'verify', what: 'syntax' }],
    }, null, 2);
  });

  run.addEventListener('click', async () => {
    const task = taskInput.value.trim();
    const parsed = parsePlan(planInput.value);
    if (parsed.error) return toast(parsed.error, { type: 'error' });
    if (!task || task.length < 10) {
      return toast('La tarea debe tener al menos 10 caracteres', { type: 'error' });
    }
    if (!parsed.steps.length) return toast('El plan no tiene pasos', { type: 'error' });

    run.disabled = true;
    try {
      const response = await requestJson('/api/work', {
        method: 'POST',
        body: { task, steps: parsed.steps, mode: modeSelect.value },
      });
      result.replaceChildren();
      const link = document.createElement('a');
      link.href = `#/runs/${encodeURIComponent(response.runId)}`;
      link.textContent = `Run lanzado: ${response.runId} · abrir detalle`;
      const status = document.createElement('p');
      status.textContent = response.status || 'running';
      result.append(link, status);

      if (response.confirmationRequired) {
        const confirmation = document.createElement('p');
        confirmation.textContent = 'El run puede quedar pausado esperando confirmación de escrituras.';
        result.append(confirmation);
      }
      for (const warning of response.warnings || []) {
        const message = document.createElement('p');
        message.textContent = warning;
        result.append(message);
      }
      toast('Plan lanzado', { type: 'success' });
    } catch (error) {
      if (error.name !== 'AbortError') showError(result, error);
    } finally {
      run.disabled = false;
    }
  });
}
