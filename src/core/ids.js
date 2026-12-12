// Generación de identificadores. `Math.random().slice(2, 6)` daba ~1.6M combinaciones
// y colisiona en runs del mismo milisegundo.
import crypto from 'node:crypto';

export function newRunId() {
    return `run_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export const __testing = { newRunId };
