const seen = new Map();

export function logOnce(key, fn, ttlMs = 60000) {
    const now = Date.now();
    const last = seen.get(key) || 0;
    if (now - last < ttlMs) return false;
    seen.set(key, now);
    try { fn(); } catch (_) {}
    return true;
}

export const __testing = { seen };
