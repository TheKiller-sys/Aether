const controllers = new Map();
let authToken = null;
let authPrompt = null;

function promptForAuthToken() {
  if (authToken) return Promise.resolve(authToken);
  if (authPrompt) return authPrompt;
  authPrompt = Promise.resolve().then(() => {
    const value = window.prompt('Introduce AGENT_AUTH_TOKEN para conectar con Aether:');
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }).then(value => {
    authToken = value;
    return value;
  }).finally(() => {
    authPrompt = null;
  });
  return authPrompt;
}

function resolveApiUrl(path) {
  const base = window.AETHER_API_BASE;
  if (!base || typeof path !== 'string' || !path.startsWith('/api/')) return path;
  return new URL(path, base).toString();
}

export async function fetchWithAuth(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const hasExplicitAuth = headers.has('Authorization');
  const url = resolveApiUrl(path);
  const tokenAtRequest = authToken;
  if (!hasExplicitAuth && tokenAtRequest) headers.set('Authorization', `Bearer ${tokenAtRequest}`);

  const response = await fetch(url, { ...options, headers });
  if (response.status !== 401 || hasExplicitAuth) return response;

  if (tokenAtRequest && authToken === tokenAtRequest) authToken = null;
  const token = await promptForAuthToken();
  if (!token) return response;
  headers.set('Authorization', `Bearer ${token}`);
  const retryResponse = await fetch(url, { ...options, headers });
  if (retryResponse.status === 401) authToken = null;
  return retryResponse;
}

export async function request(path, { method = 'GET', body, key, signal, headers = {}, timeout } = {}) {
  let controller = null;
  let timeoutId = null;
  let timedOut = false;
  const needsController = Boolean(key || timeout);
  if (needsController) controller = new AbortController();
  if (key) {
    controllers.get(key)?.abort();
    controllers.set(key, controller);
  }
  const forwardAbort = () => controller?.abort(signal.reason);
  if (signal && controller) {
    if (signal.aborted) forwardAbort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  if (timeout && controller) {
    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
  }
  const requestSignal = controller?.signal || signal;
  const requestHeaders = { ...headers };
  const options = { method, headers: requestHeaders, signal: requestSignal };
  if (body !== undefined) {
    requestHeaders['Content-Type'] ||= 'application/json';
    options.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  try {
    const response = await fetchWithAuth(path, options);
    const data = await response.json();
    if (!response.ok || data?.ok === false) {
      const requestError = new Error(data?.error || `HTTP ${response.status}`);
      requestError.status = response.status;
      if (data?.code) requestError.code = data.code;
      if (data?.details) requestError.details = data.details;
      throw requestError;
    }
    return data;
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error(`La solicitud superó el límite de ${timeout} ms.`);
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw error;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    signal?.removeEventListener('abort', forwardAbort);
    if (key && controllers.get(key) === controller) controllers.delete(key);
  }
}

export function abort(key) {
  controllers.get(key)?.abort();
  controllers.delete(key);
}

export function abortAll() {
  for (const controller of controllers.values()) controller.abort();
  controllers.clear();
}
