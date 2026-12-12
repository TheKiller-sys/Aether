// src/core/ReasoningTrace.js
// V2.0 — Trazas de razonamiento auditables del agente de código.
//
// CAMBIOS V2.0 (respecto al V1.2 original):
//   - [FIX] El campo `mode` de una traza ahora acepta:
//       'classify' | 'explore' | 'plan' | 'edit' | 'verify' | 'replan'
//     Antes era 'quick' | 'deep' | 'analogic' | 'creative' | 'tool_calling'.
//   - [FIX] El campo `situation` de la traza es la tarea en lenguaje
//     natural, no un objeto de situación biológica.
//   - [FIX] `concludeTrace()` recibe `conclusion` como texto o
//     estructura de plan, no como objeto de razonamiento.
//   - [FIX] `emergencyProtocol()` conserva el comportamiento del
//     original: aborta todas las trazas en estado 'running'.
//
// CONSERVADO del original V1.2:
//   - [FIX OOM] `abortStaleTraces()` — limpieza forzada de trazas
//     colgadas, llamada desde AgentCore cada N ciclos.
//   - [FIX OOM] `startTrace()` borra siempre la traza más antigua
//     cuando se supera `maxTracesKept`, sin importar el estado.
//   - [FIX OOM] `_cleanupStaleTraces()` se llama en `update()`.
//   - [FIX OOM] El input/output de cada Step se trunca antes de
//     guardarse (MAX_INPUT_SIZE / MAX_OUTPUT_SIZE = 2000 chars).
//   - `getMemoryFootprint()` para diagnóstico.
//   - Steps anidados (root + children).
//   - `beginStep` / `endStep` / `failStep` con stack interno.
//   - `reconstruct()` — narrativa legible de una traza.
//   - Persistencia opcional delegada al llamante (aquí no hay DB).
//   - `STALE_TRACE_MS` configurable por env.
//
// CAMBIOS V2.0.1 (esta revisión):
//   - [FIX] Añadido `importData()` para cumplir el contrato de módulo
//     que ya implementan EventBus, ProjectMemory, CodingLoop, etc.
//     No-op porque `reasoningTrace` NO está en PERSISTED_MODULES de
//     YoPersistence (no se restaura entre arranques).

let TRACE_COUNTER = 0;

const STALE_TRACE_MS = parseInt(process.env.STALE_TRACE_MS || '60000', 10);
const MAX_INPUT_SIZE = 2000;
const MAX_OUTPUT_SIZE = 2000;

// ============================================================
// TIPOS DE STEP
// ============================================================
// Cada step de una traza tiene un `type` que indica qué hizo el agente.
// Los tipos conocidos están aquí, pero cualquier string es aceptado.
// ============================================================
export const STEP_TYPES = Object.freeze({
    CLASSIFY: 'classify',
    EXPLORE: 'explore',
    SEARCH: 'search',
    READ_FILE: 'read_file',
    PLAN: 'plan',
    EDIT: 'edit',
    WRITE: 'write',
    DELETE: 'delete',
    SHELL: 'shell',
    VERIFY: 'verify',
    VERIFY_SYNTAX: 'verify_syntax',
    VERIFY_LINTER: 'verify_linter',
    VERIFY_TESTS: 'verify_tests',
    NOTE: 'note',
    REPLAN: 'replan',
    ASK_USER: 'ask_user',
    DONE: 'done',
    ERROR: 'error',
    OBSERVATION: 'observation',
    EVIDENCE: 'evidence',
    INFERENCE: 'inference',
    HYPOTHESIS: 'hypothesis',
    REFUTATION: 'refutation',
    CONFIRMATION: 'confirmation',
});

// ============================================================
// STEP
// ============================================================
class Step {
    constructor({ type, label, input, parent = null }) {
        this.id = `step_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        this.type = type;
        this.label = label || type;
        this.input = this._safe(input);
        this.output = null;
        this.justification = null;
        this.confidence = null;
        this.cost = 0;
        this.startedAt = Date.now();
        this.endedAt = null;
        this.durationMs = 0;
        this.parent = parent;
        this.children = [];
        this.errors = [];
        this.metadata = {};
        this.aborted = false;
    }

    conclude(output, { justification = null, confidence = null, cost = 0, metadata = {} } = {}) {
        this.output = this._safe(output);
        this.justification = justification;
        this.confidence = confidence;
        this.cost = cost;
        this.metadata = { ...this.metadata, ...metadata };
        this.endedAt = Date.now();
        this.durationMs = this.endedAt - this.startedAt;
        return this;
    }

    fail(error, { cost = 0 } = {}) {
        this.errors.push(String(error).substring(0, 500));
        this.cost = cost;
        this.endedAt = Date.now();
        this.durationMs = this.endedAt - this.startedAt;
        this.aborted = true;
        return this;
    }

    addChild(child) {
        child.parent = this;
        this.children.push(child);
        return child;
    }

    toJSON() {
        return {
            id: this.id,
            type: this.type,
            label: this.label,
            input: this._safe(this.input),
            output: this._safe(this.output),
            justification: this.justification,
            confidence: this.confidence,
            cost: this.cost,
            durationMs: this.durationMs,
            errors: this.errors,
            aborted: this.aborted,
            metadata: this._safe(this.metadata),
            children: this.children.map(c => c.toJSON()),
        };
    }

    _safe(v) {
        if (v === null || v === undefined) return v;
        if (typeof v === 'number' || typeof v === 'boolean') return v;
        if (typeof v === 'string') {
            return v.length > MAX_INPUT_SIZE ? v.substring(0, MAX_INPUT_SIZE) + '…' : v;
        }
        try {
            const json = JSON.stringify(v);
            if (json.length > MAX_OUTPUT_SIZE) {
                return json.substring(0, MAX_OUTPUT_SIZE) + '…';
            }
            return JSON.parse(json);
        } catch (_) {
            return String(v).substring(0, MAX_OUTPUT_SIZE);
        }
    }
}

// ============================================================
// REASONING TRACE
// ============================================================
export class ReasoningTrace {
    constructor() {
        this.traces = new Map();
        this.recentIds = [];
        this.maxRecent = 200;
        this.maxTracesKept = 500;

        this.metrics = {
            totalTraces: 0,
            totalSteps: 0,
            totalCost: 0,
            avgDurationMs: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            staleAborted: 0,
            forcedAborted: 0,
        };

        this._initialized = false;
        this._lastStaleCheckAt = 0;
        this._staleCheckIntervalMs = 10000;
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        return true;
    }

    // ============================================================
    // CICLO DE VIDA DE UNA TRAZA
    // ============================================================

    /**
     * Inicia una traza.
     *
     * @param {string|Object} situation  descripción de la tarea o contexto
     * @param {string}        mode       'classify' | 'explore' | 'plan' |
     *                                   'edit' | 'verify' | 'replan' | libre
     * @returns {string} traceId
     */
    startTrace(situation, mode = 'plan') {
        const id = `trace_${++TRACE_COUNTER}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

        const trace = {
            id,
            situation: this._safe(situation),
            mode,
            startedAt: Date.now(),
            endedAt: null,
            durationMs: 0,
            root: null,
            stack: [],
            status: 'running',
            conclusion: null,
            confidence: null,
            cost: 0,
            errors: [],
            metadata: {},
        };

        this.traces.set(id, trace);
        this.recentIds.push(id);

        // Enforce límite de recentIds
        if (this.recentIds.length > this.maxRecent) {
            this.recentIds.shift();
        }

        // Enforce límite de traces SIEMPRE, sin importar el estado
        if (this.traces.size > this.maxTracesKept) {
            const keysToDelete = [];
            let toDelete = this.traces.size - this.maxTracesKept;
            for (const key of this.traces.keys()) {
                if (toDelete-- <= 0) break;
                keysToDelete.push(key);
            }
            for (const key of keysToDelete) {
                this.traces.delete(key);
                const idx = this.recentIds.indexOf(key);
                if (idx >= 0) this.recentIds.splice(idx, 1);
            }
        }

        this.metrics.totalTraces++;
        return id;
    }

    /**
     * Añade un step anidado a una traza.
     */
    beginStep(traceId, { type, label, input }) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;

        const parent = trace.stack.length > 0
            ? trace.stack[trace.stack.length - 1]
            : null;

        const step = new Step({ type, label, input, parent });

        if (parent) {
            parent.addChild(step);
        } else if (!trace.root) {
            trace.root = step;
        } else {
            trace.root.addChild(step);
        }

        trace.stack.push(step);
        this.metrics.totalSteps++;

        return step;
    }

    /**
     * Cierra el step más reciente de la pila.
     */
    endStep(traceId, { output, justification, confidence, cost, metadata }) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;
        const step = trace.stack.pop();
        if (!step) return null;

        step.conclude(output, { justification, confidence, cost, metadata });
        trace.cost += cost || 0;
        this.metrics.totalCost += cost || 0;

        return step;
    }

    /**
     * Marca como fallido el step más reciente.
     */
    failStep(traceId, error) {
        const trace = this.traces.get(traceId);
        if (!trace) return;
        const step = trace.stack.pop();
        if (step) step.fail(error);
        trace.errors.push(String(error).substring(0, 500));
    }

    /**
     * Concluye una traza con éxito.
     */
    concludeTrace(traceId, { conclusion, confidence, metadata = {} } = {}) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;

        trace.endedAt = Date.now();
        trace.durationMs = trace.endedAt - trace.startedAt;
        trace.conclusion = this._safe(conclusion);
        trace.confidence = confidence ?? null;
        trace.status = 'completed';
        trace.metadata = { ...trace.metadata, ...metadata };

        this.metrics.completed++;
        this._updateAvgDuration(trace.durationMs);

        return trace;
    }

    /**
     * Marca una traza como fallida.
     */
    failTrace(traceId, error) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;

        trace.endedAt = Date.now();
        trace.durationMs = trace.endedAt - trace.startedAt;
        trace.status = 'failed';
        trace.errors.push(String(error).substring(0, 500));

        this.metrics.failed++;
        this._updateAvgDuration(trace.durationMs);

        return trace;
    }

    /**
     * Aborta una traza (por timeout, cancelación o emergencia).
     */
    abortTrace(traceId, reason) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;

        trace.endedAt = Date.now();
        trace.durationMs = trace.endedAt - trace.startedAt;
        trace.status = 'aborted';
        trace.errors.push(`aborted: ${String(reason).substring(0, 500)}`);

        this.metrics.aborted++;
        this._updateAvgDuration(trace.durationMs);

        return trace;
    }

    // ============================================================
    // LIMPIEZA FORZADA — llamada desde AgentCore.update()
    // ============================================================
    /**
     * Fuerza la limpieza de TODAS las trazas colgadas, sin depender
     * del intervalo ni de update(). Garantiza la limpieza incluso si
     * el bucle principal está atascado.
     *
     * @returns {number} número de trazas abortadas
     */
    abortStaleTraces() {
        const now = Date.now();
        const staleIds = [];

        for (const [id, trace] of this.traces) {
            if (trace.status !== 'running') continue;
            const age = now - trace.startedAt;
            if (age > STALE_TRACE_MS) {
                staleIds.push(id);
            }
        }

        for (const id of staleIds) {
            this.abortTrace(id, `stale_forced_${STALE_TRACE_MS}ms`);
            this.metrics.staleAborted++;
            this.metrics.forcedAborted++;
        }

        if (staleIds.length > 0) {
            console.warn(
                `🧹 ReasoningTrace: abortadas ${staleIds.length} trazas colgadas (force)` +
                ` [status=forced, umbral=${STALE_TRACE_MS}ms]`
            );
        }

        return staleIds.length;
    }

    /**
     * Limpieza periódica (llamada desde update()).
     * Más suave que abortStaleTraces: solo corre cada 10s.
     */
    _cleanupStaleTraces() {
        const now = Date.now();
        if (now - this._lastStaleCheckAt < this._staleCheckIntervalMs) return;
        this._lastStaleCheckAt = now;

        const staleIds = [];
        for (const [id, trace] of this.traces) {
            if (trace.status !== 'running') continue;
            const age = now - trace.startedAt;
            if (age > STALE_TRACE_MS) {
                staleIds.push(id);
            }
        }

        for (const id of staleIds) {
            this.abortTrace(id, `stale_timeout_${STALE_TRACE_MS}ms`);
            this.metrics.staleAborted++;
        }

        if (staleIds.length > 0) {
            console.warn(`⚠️ ReasoningTrace: abortadas ${staleIds.length} trazas colgadas`);
        }
    }

    // ============================================================
    // ACCESO
    // ============================================================

    getTrace(traceId) {
        return this.traces.get(traceId) || null;
    }

    getTraceJSON(traceId) {
        const trace = this.traces.get(traceId);
        if (!trace) return null;
        return {
            id: trace.id,
            situation: trace.situation,
            mode: trace.mode,
            startedAt: trace.startedAt,
            endedAt: trace.endedAt,
            durationMs: trace.durationMs,
            status: trace.status,
            conclusion: trace.conclusion,
            confidence: trace.confidence,
            cost: +trace.cost.toFixed(4),
            errors: trace.errors,
            metadata: trace.metadata,
            root: trace.root ? trace.root.toJSON() : null,
        };
    }

    getRecent(limit = 10) {
        return this.recentIds.slice(-limit)
            .map(id => this.getTraceJSON(id))
            .filter(Boolean);
    }

    getCompleted(limit = 10) {
        return this.recentIds
            .map(id => this.traces.get(id))
            .filter(t => t && t.status === 'completed')
            .slice(-limit)
            .map(t => this.getTraceJSON(t.id));
    }

    getFailed(limit = 10) {
        return this.recentIds
            .map(id => this.traces.get(id))
            .filter(t => t && (t.status === 'failed' || t.status === 'aborted'))
            .slice(-limit)
            .map(t => this.getTraceJSON(t.id));
    }

    /**
     * Devuelve una narrativa legible de una traza.
     * Útil para logs, debug y para mostrar al usuario.
     */
    reconstruct(traceId, indent = 0) {
        const trace = this.traces.get(traceId);
        if (!trace) return '';

        const lines = [];
        const pad = '  '.repeat(indent);

        lines.push(`${pad}── traza ${trace.id} [${trace.status}] ${trace.mode}`);
        lines.push(`${pad}   situación: ${this._short(trace.situation)}`);
        if (trace.conclusion) {
            lines.push(`${pad}   conclusión: ${this._short(trace.conclusion)} (confianza ${trace.confidence ?? '?'})`);
        }
        if (trace.errors.length > 0) {
            lines.push(`${pad}   errores: ${trace.errors.slice(0, 3).join('; ')}`);
        }
        if (trace.root) {
            this._reconstructStep(trace.root, indent + 1, lines);
        }
        return lines.join('\n');
    }

    _reconstructStep(step, indent, lines) {
        const pad = '  '.repeat(indent);
        const conf = step.confidence !== null
            ? ` (confianza ${step.confidence.toFixed?.(2) ?? step.confidence})`
            : '';
        const dur = step.durationMs ? ` [${step.durationMs}ms]` : '';
        const ab = step.aborted ? ' ✗' : '';
        lines.push(`${pad}· ${step.type}: ${step.label}${conf}${dur}${ab}`);
        if (step.justification) {
            lines.push(`${pad}    justificación: ${this._short(step.justification)}`);
        }
        for (const child of step.children) {
            this._reconstructStep(child, indent + 1, lines);
        }
    }

    _short(v) {
        if (v === null || v === undefined) return '—';
        if (typeof v === 'string') {
            return v.length > 120 ? v.substring(0, 117) + '…' : v;
        }
        try {
            const s = JSON.stringify(v);
            return s.length > 120 ? s.substring(0, 117) + '…' : s;
        } catch (_) {
            return String(v).substring(0, 120);
        }
    }

    _updateAvgDuration(d) {
        const n = this.metrics.completed + this.metrics.failed + this.metrics.aborted;
        if (n === 0) return;
        this.metrics.avgDurationMs = (this.metrics.avgDurationMs * (n - 1) + d) / n;
    }

    _safe(v) {
        if (v === null || v === undefined) return v;
        if (typeof v === 'number' || typeof v === 'boolean') return v;
        if (typeof v === 'string') {
            return v.length > MAX_INPUT_SIZE ? v.substring(0, MAX_INPUT_SIZE) + '…' : v;
        }
        try {
            const json = JSON.stringify(v);
            if (json.length > MAX_OUTPUT_SIZE) {
                return json.substring(0, MAX_OUTPUT_SIZE) + '…';
            }
            return JSON.parse(json);
        } catch (_) {
            return String(v).substring(0, MAX_OUTPUT_SIZE);
        }
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================

    update() {
        this._cleanupStaleTraces();
        return this.getState();
    }

    updateSlow() {}

    // ============================================================
    // DIAGNÓSTICO DE MEMORIA
    // ============================================================
    getMemoryFootprint() {
        let totalNodes = 0;
        for (const trace of this.traces.values()) {
            if (trace.root) {
                totalNodes += this._countNodes(trace.root);
            }
        }
        return {
            tracesKept: this.traces.size,
            maxTracesKept: this.maxTracesKept,
            recentIdsCount: this.recentIds.length,
            totalNodes,
            estimatedBytes: totalNodes * 200,
            staleAborted: this.metrics.staleAborted,
            forcedAborted: this.metrics.forcedAborted,
            staleTraceMs: STALE_TRACE_MS,
        };
    }

    _countNodes(node) {
        if (!node) return 0;
        let count = 1;
        for (const child of node.children) {
            count += this._countNodes(child);
        }
        return count;
    }

    getState() {
        return {
            activeTraces: [...this.traces.values()].filter(t => t.status === 'running').length,
            totalTracesKept: this.traces.size,
            recentCount: this.recentIds.length,
            maxTracesKept: this.maxTracesKept,
            memoryFootprint: this.getMemoryFootprint(),
            metrics: {
                totalTraces: this.metrics.totalTraces,
                totalSteps: this.metrics.totalSteps,
                totalCost: +this.metrics.totalCost.toFixed(3),
                avgDurationMs: +this.metrics.avgDurationMs.toFixed(1),
                completed: this.metrics.completed,
                failed: this.metrics.failed,
                aborted: this.metrics.aborted,
                staleAborted: this.metrics.staleAborted,
                forcedAborted: this.metrics.forcedAborted,
            },
            recentTraces: this.getRecent(3),
        };
    }

    exportData() {
        return {
            ...this.getState(),
            traces: this.getRecent(20),
        };
    }

    // Contrato de módulo: `reasoningTrace` NO está en PERSISTED_MODULES
    // de YoPersistence (no se restaura entre arranques). No-op para
    // cumplir la simetría del contrato (EventBus, ProjectMemory,
    // CodingLoop, etc. ya lo tienen).
    importData() { return true; }

    reset() {
        this.traces.clear();
        this.recentIds = [];
        this.metrics = {
            totalTraces: 0,
            totalSteps: 0,
            totalCost: 0,
            avgDurationMs: 0,
            completed: 0,
            failed: 0,
            aborted: 0,
            staleAborted: 0,
            forcedAborted: 0,
        };
        TRACE_COUNTER = 0;
        this._lastStaleCheckAt = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}

    /**
     * En emergencia, aborta todas las trazas en estado 'running'.
     * Conserva las ya completadas o fallidas para auditoría.
     */
    emergencyProtocol() {
        for (const [id, trace] of this.traces) {
            if (trace.status === 'running') {
                this.abortTrace(id, 'emergency');
            }
        }
    }
}

export const reasoningTrace = new ReasoningTrace();
