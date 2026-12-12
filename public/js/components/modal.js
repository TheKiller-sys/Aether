let host;
let onDismiss;
let returnFocus;
let dialogKeydown;

export function start() {
  host = document.getElementById('overlayHost');
  if (!host) throw new Error('Modal host #overlayHost was not found');
}

export function closeModal() {
  const dismiss = onDismiss;
  onDismiss = null;
  const previousFocus = returnFocus;
  returnFocus = null;
  if (dialogKeydown) document.removeEventListener('keydown', dialogKeydown, true);
  dialogKeydown = null;
  host?.replaceChildren();
  dismiss?.();
  if (previousFocus?.isConnected) previousFocus.focus();
}

export function openModal({ title, content, actions = [], onClose } = {}) {
  if (!host) start();
  if (host.childElementCount) {
    const previousDismiss = onDismiss;
    onDismiss = null;
    if (dialogKeydown) document.removeEventListener('keydown', dialogKeydown, true);
    dialogKeydown = null;
    returnFocus = null;
    host.replaceChildren();
    previousDismiss?.();
  }
  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  onDismiss = onClose;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  const dialog = document.createElement('section');
  dialog.className = 'modal-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.tabIndex = -1;
  const heading = document.createElement('h2');
  heading.id = 'modalTitle';
  dialog.setAttribute('aria-labelledby', heading.id);
  heading.textContent = title || '';
  const body = document.createElement('div');
  body.className = 'modal-body-content';
  if (content instanceof Node) body.append(content);
  else body.textContent = String(content ?? '');
  const footer = document.createElement('footer');
  for (const action of actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    button.className = action.className || 'btn';
    button.addEventListener('click', async () => {
      await action.onClick?.();
      if (action.close !== false) closeModal();
    });
    footer.append(button);
  }
  dialog.append(heading, body, footer);
  overlay.append(dialog);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) closeModal();
  });
  dialogKeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...dialog.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter(element => !element.hidden);
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  document.addEventListener('keydown', dialogKeydown, true);
  host.replaceChildren(overlay);
  (dialog.querySelector('input, textarea, select, button') || dialog).focus();
  return dialog;
}

export function confirmDialog({ title = 'Confirmar', message, confirmText = 'Confirmar', cancelText = 'Cancelar' }) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const content = document.createElement('p');
    content.textContent = message || '';
    openModal({
      title,
      content,
      onClose: () => finish(false),
      actions: [
        { label: cancelText, onClick: () => finish(false) },
        { label: confirmText, className: 'btn btn-danger', onClick: () => finish(true) }
      ]
    });
  });
}
