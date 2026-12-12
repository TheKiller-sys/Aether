// Facade for tuning configuration. Keep consumer imports on this path until
// the config module fan-in is below the migration threshold.
import { TUNING } from './tuning/index.js';

export { TUNING, getHostProjectPath, getTuningSummary } from './tuning/index.js';

export function tuning(path, fallback = undefined) {
    if (!path || typeof path !== 'string') return fallback;
    const parts = path.split('.');
    let cur = TUNING;
    for (const part of parts) {
        if (cur === null || cur === undefined) return fallback;
        cur = cur[part];
    }
    return cur === undefined ? fallback : cur;
}
