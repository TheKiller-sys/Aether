const routes = [
  { path: /^\/home$/, load: () => import('../views/home.js') },
  { path: /^\/chat$/, load: () => import('../views/chat.js') },
  { path: /^\/runs$/, load: () => import('../views/runs.js') },
  { path: /^\/runs\/([\w-]+)$/, load: () => import('../views/runDetail.js'), params: ['runId'] },
  { path: /^\/projects$/, load: () => import('../views/projects.js') },
  { path: /^\/files$/, load: () => import('../views/files.js') },
  { path: /^\/workspace$/, load: () => import('../views/workspace.js') },
  { path: /^\/settings$/, load: () => import('../views/settings.js') },
  { path: /^\/work$/, load: () => import('../views/work.js') },
  { path: /^\/diagnostics$/, load: () => import('../views/diagnostics.js') }
];

let activeView = null;
let navigationId = 0;
const host = document.getElementById('routeMount');

export async function navigate(hash = location.hash) {
  const currentNavigation = ++navigationId;
  const path = hash.replace(/^#/, '') || '/home';
  let matchRoute = null;
  let match = null;
  for (const route of routes) {
    match = path.match(route.path);
    if (match) {
      matchRoute = route;
      break;
    }
  }
  if (!matchRoute) {
    location.hash = '#/home';
    return;
  }

  if (activeView?.unmount) await activeView.unmount();
  if (currentNavigation !== navigationId) return;
  activeView = null;
  host.hidden = false;
  host.replaceChildren();
  host.classList.remove('view-enter');
  void host.offsetWidth;
  host.classList.add('view-enter');

  const params = {};
  (matchRoute.params || []).forEach((name, index) => {
    params[name] = decodeURIComponent(match[index + 1]);
  });

  try {
    const view = await matchRoute.load();
    if (currentNavigation !== navigationId) return;
    document.querySelectorAll('.rail-link').forEach(link => {
      if (link.dataset.view === path.split('/')[1]) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    activeView = view;
    await view.mount({ host, params, ui: window.ui });
  } catch (error) {
    if (currentNavigation !== navigationId) return;
    host.hidden = false;
    const message = document.createElement('p');
    message.className = 'page-error';
    message.textContent = `No se pudo abrir la vista: ${error.message}`;
    host.replaceChildren(message);
    console.error('Router navigation error:', error);
  }
}

export function start() {
  window.addEventListener('hashchange', () => navigate());
  if (!location.hash) location.hash = '#/home';
  else navigate();
}
