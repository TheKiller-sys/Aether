// src/core/EventBus.js
// V2.1.1 — Bus de eventos con recursion limit.
//
// CAMBIOS V2.1.1 (respecto a V2.1):
//   · [NEW] `emit()` ahora tiene un guard de profundidad (`_maxEmitDepth`,
//     default 20). Si un subscriber emite el mismo evento que dispara otro
//     subscriber que re-emite el mismo evento, el bus entraba en loop
//     infinito (CPU 100%, proceso colgado). Ahora se corta al llegar al
//     límite y se cuenta en `metrics.recursionBlocked`.
//   · El body original de `emit()` se movió a `_emitInternal()` sin cambios
//     de comportamiento. `emit()` es un wrapper de 12 líneas.
//   · [NEW] `getState()` expone `recursionBlocked`.
//   · [NEW] `reset()` limpia `_emitDepth` y `recursionBlocked`.
//   · Conservado V2.1: honor de ignore(), update() liviano, importData(),
//     prioridades, wildcards, catch-all, purga de byType/hasSubscribers.

const PRIORITIES = Object.freeze({
    critical: 0,
    high:     1,
    normal:   2,
    low:      3,
});

const PRIORITY_NAMES = Object.freeze(['critical', 'high', 'normal', 'low']);

// ============================================================
// CONTRATOS DE EVENTOS DEL AGENTE DE CÓDIGO
// ============================================================
const EVENT_CONTRACTS = {
    // ── Ciclo de vida del core ─────────────────────────────
    agent_initialized: {
        required: ['modules'],
        optional: ['cwd', 'bootedAt'],
    },
    agent_phase_changed: {
        required: ['phase'],
        optional: ['runId'],
    },

    // ── Clasificación ──────────────────────────────────────
    coding_task_classified: {
        required: ['runId', 'classification'],
        optional: [],
    },

    // ── Exploración ────────────────────────────────────────
    coding_exploration_done: {
        required: ['runId', 'filesFound'],
        optional: ['indexedFound', 'contentFilesFound'],
    },

    // ── Planificación ──────────────────────────────────────
    coding_plan_created: {
        required: ['runId'],
        optional: ['stepsCount', 'confidence', 'reasoning'],
    },
    coding_proposed_fixes_dropped: {
        required: ['runId', 'proposed', 'executed', 'dropped'],
        optional: [],
    },
    coding_replan_inserted: {
        required: ['runId', 'afterStep', 'newSteps'],
        optional: ['scope', 'perspectiveLevel'],
    },

    // ── Edición ────────────────────────────────────────────
    coding_edit_applied: {
        required: ['runId', 'path'],
        optional: ['size', 'language'],
    },
    coding_file_written: {
        required: ['runId', 'path'],
        optional: ['size', 'language'],
    },
    media_downloaded: {
        required: ['path', 'kind', 'bytes', 'source'],
        optional: [],
    },
    coding_media_resolved: {
        required: ['runId', 'searched', 'downloaded', 'failed', 'skipped'],
        optional: ['reused', 'byPart', 'errors'],
    },

    // ── Fin de run ─────────────────────────────────────────
    coding_run_completed: {
        required: ['runId', 'status'],
        optional: ['durationMs', 'filesChanged'],
    },

    // ── Crítica ────────────────────────────────────────────
    proactive_suggestion: {
        required: ['pattern', 'file', 'severity', 'message'],
        optional: ['occurrences', 'at'],
    },
    self_evaluation: {
        required: ['runId', 'status', 'score'],
        optional: ['durationMs', 'filesChanged', 'at'],
    },

    // ── Persistencia ───────────────────────────────────────
    yo_snapshot_saved: {
        required: ['id'],
        optional: ['sizeBytes', 'modulesCount'],
    },
    yo_snapshot_restored: {
        required: ['source'],
        optional: ['capturedAt', 'modulesRestored', 'modulesCount'],
    },

    // ── Razonamiento / blackboard (compatibilidad) ────────
    blackboard_write: {
        required: ['region', 'key'],
        optional: ['writer'],
    },
    blackboard_clear: {
        required: ['region'],
        optional: [],
    },
};

// ============================================================
// CONFIGURACIÓN DE PODA
// ============================================================
const MAX_BY_TYPE_ENTRIES = parseInt(
    process.env.EVENTBUS_MAX_BY_TYPE || '500',
    10
);

const PRUNE_KEEP_RATIO = 0.6;
const PRUNE_INTERVAL_MS = 60000;

const MAX_HAS_SUBSCRIBERS_ENTRIES = 5000;
const HAS_SUBSCRIBERS_KEEP = 2000;

// ============================================================
// SUBSCRIPTION
// ============================================================
class Subscription {
    constructor({ id, type, callback, priority, filter, once, label }) {
        this.id = id;
        this.type = type;
        this.callback = callback;
        this.priority = PRIORITIES[priority] ?? PRIORITIES.normal;
        this.priorityName = PRIORITY_NAMES[this.priority] || 'normal';
        this.filter = typeof filter === 'function' ? filter : null;
        this.once = !!once;
        this.label = (typeof label === 'string' && label.length > 0)
            ? label.substring(0, 60)
            : 'unknown';

        this.emitted = 0;
        this.totalTimeMs = 0;
        this.errors = 0;
        this.createdAt = Date.now();
    }

    toJSON() {
        return {
            id: this.id,
            type: this.type,
            label: this.label,
            priority: this.priorityName,
            priorityValue: this.priority,
            once: this.once,
            hasFilter: !!this.filter,
            emitted: this.emitted,
            errors: this.errors,
            avgTimeMs: this.emitted > 0
                ? +(this.totalTimeMs / this.emitted).toFixed(3)
                : 0,
            createdAt: this.createdAt,
            ageMs: Date.now() - this.createdAt,
        };
    }
}

// ============================================================
// EVENT BUS
// ============================================================
export class EventBus {
    constructor() {
        this.subscriptions = new Map();
        this.wildcards = new Map();
        this.catchAll = [];

        this._nextId = 1;

        this.metrics = {
            emitted: 0,
            delivered: 0,
            errors: 0,
            slowEvents: 0,
            recursionBlocked: 0,
            byType: new Map(),
            slowThresholdMs: 50,
            byTypePruned: 0,
            hasSubscribersPurged: 0,
        };

        this._initialized = false;
        this._paused = false;
        this._queue = [];
        this._queueHead = 0;
        this._maxQueue = 1000;

        this._ignoredTypes = new Set();
        this._hasSubscribers = new Map();

        this._lastSlowLogAt = 0;
        this._lastErrorLogAt = 0;

        this._lastPruneAt = 0;
        this._lastHasSubscribersPurgeAt = 0;

        // V2.1.1: recursion limit
        this._emitDepth = 0;
        this._maxEmitDepth = 20;
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        return true;
    }

    // ============================================================
    // API DE SUSCRIPCIÓN
    // ============================================================

    on(type, callback, options = {}) {
        if (typeof type === 'function') {
            return this._register({
                type: '*',
                callback: type,
                priority: 'low',
                filter: null,
                once: false,
                label: options.label || 'catchAll',
            });
        }

        if (typeof type !== 'string' || typeof callback !== 'function') {
            return null;
        }

        return this._register({
            type,
            callback,
            priority: options.priority || 'normal',
            filter: options.filter || null,
            once: options.once === true,
            label: options.label || null,
        });
    }

    onPrefix(prefix, callback, options = {}) {
        if (typeof prefix !== 'string' || typeof callback !== 'function') return null;
        // F11 · match por SEGMENTO (ver _prefixMatches). Toleramos 'x' y 'x.*'.
        const clean = prefix.endsWith('.*') ? prefix.slice(0, -2) : prefix;
        if (!clean || clean.includes('*')) return null;
        return this._register({
            type: `${clean}.*`,
            callback,
            priority: options.priority || 'normal',
            filter: options.filter || null,
            once: options.once === true,
            label: options.label || null,
        });
    }

    once(type, callback, options = {}) {
        return this.on(type, callback, { ...options, once: true });
    }

    off(subscriptionId) {
        if (!subscriptionId) return false;
        for (const [type, subs] of this.subscriptions) {
            const idx = subs.findIndex(s => s.id === subscriptionId);
            if (idx >= 0) {
                subs.splice(idx, 1);
                this._invalidateHasSubscribers(type);
                return true;
            }
        }
        for (const [prefix, subs] of this.wildcards) {
            const idx = subs.findIndex(s => s.id === subscriptionId);
            if (idx >= 0) {
                subs.splice(idx, 1);
                this._invalidateHasSubscribers(prefix);
                return true;
            }
        }
        const idx = this.catchAll.findIndex(s => s.id === subscriptionId);
        if (idx >= 0) {
            this.catchAll.splice(idx, 1);
            return true;
        }
        return false;
    }

    offAll(type) {
        if (!type) return 0;
        let removed = 0;

        if (type.endsWith('.*')) {
            const prefix = type.slice(0, -2);
            const subs = this.wildcards.get(prefix);
            if (subs) {
                removed = subs.length;
                subs.length = 0;
                this.wildcards.delete(prefix);
                this._invalidateHasSubscribers(prefix);
            }
        } else if (type === '*') {
            removed = this.catchAll.length;
            this.catchAll.length = 0;
        } else {
            const subs = this.subscriptions.get(type);
            if (subs) {
                removed = subs.length;
                subs.length = 0;
                this.subscriptions.delete(type);
                this._invalidateHasSubscribers(type);
            }
        }

        return removed;
    }

    offByLabel(label) {
        if (!label || typeof label !== 'string') return 0;
        let removed = 0;

        for (const [type, subs] of this.subscriptions) {
            const before = subs.length;
            for (let i = subs.length - 1; i >= 0; i--) {
                if (subs[i].label === label) subs.splice(i, 1);
            }
            removed += (before - subs.length);
            if (subs.length === 0) {
                this.subscriptions.delete(type);
                this._invalidateHasSubscribers(type);
            }
        }

        for (const [prefix, subs] of this.wildcards) {
            const before = subs.length;
            for (let i = subs.length - 1; i >= 0; i--) {
                if (subs[i].label === label) subs.splice(i, 1);
            }
            removed += (before - subs.length);
            if (subs.length === 0) {
                this.wildcards.delete(prefix);
                this._invalidateHasSubscribers(prefix);
            }
        }

        const before = this.catchAll.length;
        for (let i = this.catchAll.length - 1; i >= 0; i--) {
            if (this.catchAll[i].label === label) this.catchAll.splice(i, 1);
        }
        removed += (before - this.catchAll.length);

        return removed;
    }

    _register({ type, callback, priority, filter, once, label }) {
        const sub = new Subscription({
            id: this._nextId++,
            type,
            callback,
            priority,
            filter,
            once,
            label,
        });

        if (type === '*') {
            this.catchAll.push(sub);
            this._sortByPriority(this.catchAll);
        } else if (type.endsWith('.*')) {
            const prefix = type.slice(0, -2);
            if (!this.wildcards.has(prefix)) this.wildcards.set(prefix, []);
            this.wildcards.get(prefix).push(sub);
            this._sortByPriority(this.wildcards.get(prefix));
        } else {
            if (!this.subscriptions.has(type)) this.subscriptions.set(type, []);
            this.subscriptions.get(type).push(sub);
            this._sortByPriority(this.subscriptions.get(type));
            this._invalidateHasSubscribers(type);
        }

        return sub.id;
    }

    _sortByPriority(arr) {
        arr.sort((a, b) => a.priority - b.priority);
    }

    _invalidateHasSubscribers(type) {
        this._hasSubscribers.delete(type);
    }

    // ============================================================
    // API DE EMISIÓN
    // ============================================================

    /**
     * V2.1.1: wrapper con recursion limit. Si un subscriber emite un
     * evento que dispara otro subscriber que re-emite el mismo evento,
     * el bus entraba en loop infinito (CPU 100%). Se corta al llegar
     * a `_maxEmitDepth` (default 20).
     */
    emit(type, data = {}, options = {}) {
        if (!type || typeof type !== 'string') return 0;

        if (this._emitDepth >= this._maxEmitDepth) {
            this.metrics.recursionBlocked++;
            this._logErrorThrottled(
                `EventBus: recursion limit (${this._maxEmitDepth}) excedido en "${type}"`
            );
            return 0;
        }

        this._emitDepth++;
        try {
            return this._emitInternal(type, data, options);
        } finally {
            this._emitDepth--;
        }
    }

    _emitInternal(type, data = {}, options = {}) {
        if (!type || typeof type !== 'string') return 0;

        if (this._ignoredTypes.has(type)) return 0;

        if (this._paused) {
            this._enqueue({ type, data, options });
            return 0;
        }

        const wallTime = Date.now();
        const simTime = options.simTime ?? 0;

        if (options.validate !== false) {
            const validation = this._validatePayload(type, data);
            if (!validation.ok) {
                this._logErrorThrottled(
                    `EventBus: payload inválido para "${type}": ${validation.error}`
                );
                return 0;
            }
        }

        const event = {
            type,
            data,
            wallTime,
            simTime,
            priority: options.priority || 'normal',
        };

        const t0 = this._now();

        let delivered = 0;

        const hasDirect = this._hasDirectSubscribers(type);
        const hasWildcard = this._hasWildcardFor(type);
        const hasCatchAll = this.catchAll.length > 0;

        if (!hasDirect && !hasWildcard && !hasCatchAll) {
            this._recordEmit(type, 0);
            return 0;
        }

        if (hasDirect) {
            delivered += this._notify(this.subscriptions.get(type), event);
        }

        if (hasWildcard) {
            for (const [prefix, subs] of this.wildcards) {
                if (this._prefixMatches(prefix, type)) {
                    delivered += this._notify(subs, event);
                }
            }
        }

        if (hasCatchAll) {
            delivered += this._notify(this.catchAll, event);
        }

        const elapsed = this._now() - t0;

        this._recordEmit(type, delivered, elapsed);

        if (elapsed > this.metrics.slowThresholdMs) {
            this.metrics.slowEvents++;
            this._logSlowThrottled(
                `EventBus: evento "${type}" tardó ${elapsed.toFixed(1)}ms (${delivered} suscriptores)`
            );
        }

        return delivered;
    }

    _hasDirectSubscribers(type) {
        if (this._hasSubscribers.has(type)) return this._hasSubscribers.get(type);
        const subs = this.subscriptions.get(type);
        const has = !!(subs && subs.length > 0);
        this._hasSubscribers.set(type, has);
        return has;
    }

    // F11 · se exige separador de segmento tras el prefijo.
    _prefixMatches(prefix, type) {
        if (prefix === type) return true;
        if (!type.startsWith(prefix)) return false;
        const sep = type[prefix.length];
        return sep === '_' || sep === '.' || sep === ':';
    }

    _hasWildcardFor(type) {
        if (this.wildcards.size === 0) return false;
        for (const prefix of this.wildcards.keys()) {
            if (this._prefixMatches(prefix, type)) return true;
        }
        return false;
    }

    _notify(subs, event) {
        let delivered = 0;
        const snapshot = subs.slice();
        for (const sub of snapshot) {
            if (sub.filter) {
                try {
                    if (!sub.filter(event)) continue;
                } catch (_) {
                    sub.errors++;
                    continue;
                }
            }

            const t0 = this._now();
            try {
                sub.callback(event);
                sub.emitted++;
                sub.totalTimeMs += (this._now() - t0);
                delivered++;
            } catch (err) {
                sub.errors++;
                this.metrics.errors++;
                this._logErrorThrottled(
                    `EventBus: error en suscriptor de "${event.type}": ${err.message}`
                );
            }

            if (sub.once) {
                this.off(sub.id);
            }
        }
        return delivered;
    }

    _recordEmit(type, delivered, elapsed = 0) {
        this.metrics.emitted++;
        this.metrics.delivered += delivered;

        let entry = this.metrics.byType.get(type);
        if (!entry) {
            entry = { emitted: 0, delivered: 0, totalTimeMs: 0 };
            this.metrics.byType.set(type, entry);
        }
        entry.emitted++;
        entry.delivered += delivered;
        entry.totalTimeMs += elapsed;

        if (this.metrics.byType.size > MAX_BY_TYPE_ENTRIES) {
            const now = Date.now();
            if (now - this._lastPruneAt > PRUNE_INTERVAL_MS) {
                this._lastPruneAt = now;
                this._pruneByType();
            }
        }

        if (this._hasSubscribers.size > MAX_HAS_SUBSCRIBERS_ENTRIES) {
            const now = Date.now();
            if (now - this._lastHasSubscribersPurgeAt > PRUNE_INTERVAL_MS) {
                this._lastHasSubscribersPurgeAt = now;
                this._purgeHasSubscribers();
            }
        }
    }

    _pruneByType() {
        const currentSize = this.metrics.byType.size;
        if (currentSize <= MAX_BY_TYPE_ENTRIES) return;

        const sorted = [...this.metrics.byType.entries()]
            .sort((a, b) => b[1].emitted - a[1].emitted);

        const keep = Math.floor(MAX_BY_TYPE_ENTRIES * PRUNE_KEEP_RATIO);
        const kept = sorted.slice(0, keep);
        const prunedCount = sorted.length - kept.length;

        this.metrics.byType = new Map(kept);
        this.metrics.byTypePruned += prunedCount;

        for (const [type] of sorted.slice(keep)) {
            if (!this.subscriptions.has(type)) {
                this._hasSubscribers.delete(type);
            }
        }

        this._logSlowThrottled(
            `EventBus: podados ${prunedCount} tipos de byType ` +
            `(${currentSize} → ${this.metrics.byType.size}, keepRatio=${PRUNE_KEEP_RATIO})`
        );
    }

    _purgeHasSubscribers() {
        const before = this._hasSubscribers.size;

        const toDelete = [];
        for (const [type, has] of this._hasSubscribers) {
            if (!this.subscriptions.has(type)) {
                toDelete.push(type);
            }
        }
        for (const type of toDelete) {
            this._hasSubscribers.delete(type);
        }

        if (this._hasSubscribers.size > MAX_HAS_SUBSCRIBERS_ENTRIES) {
            const keys = [...this._hasSubscribers.keys()];
            const excess = keys.length - HAS_SUBSCRIBERS_KEEP;
            const remove = keys.slice(0, excess);
            for (const k of remove) {
                this._hasSubscribers.delete(k);
            }
        }

        const purgedCount = before - this._hasSubscribers.size;
        this.metrics.hasSubscribersPurged += purgedCount;

        if (purgedCount > 0) {
            this._logSlowThrottled(
                `🧹 EventBus: purgados ${purgedCount} tipos de _hasSubscribers ` +
                `(${before} → ${this._hasSubscribers.size})`
            );
        }

        return purgedCount;
    }

    // ============================================================
    // CONTRATOS
    // ============================================================

    _validatePayload(type, data) {
        const contract = EVENT_CONTRACTS[type];
        if (!contract) return { ok: true };

        if (data === null || typeof data !== 'object') {
            return { ok: false, error: 'payload debe ser objeto' };
        }

        for (const req of contract.required || []) {
            if (data[req] === undefined || data[req] === null) {
                return { ok: false, error: `falta campo requerido "${req}"` };
            }
        }
        return { ok: true };
    }

    registerContract(type, contract) {
        if (!type || typeof contract !== 'object') return false;
        if (!Array.isArray(contract.required)) return false;
        if (contract.optional !== undefined && !Array.isArray(contract.optional)) {
            return false;
        }
        EVENT_CONTRACTS[type] = {
            required: contract.required,
            optional: contract.optional || [],
        };
        return true;
    }

    getContracts() {
        const out = {};
        for (const [type, contract] of Object.entries(EVENT_CONTRACTS)) {
            out[type] = {
                required: [...contract.required],
                optional: [...(contract.optional || [])],
            };
        }
        return out;
    }

    // ============================================================
    // PAUSA / REANUDACIÓN
    // ============================================================

    pause() {
        this._paused = true;
        return true;
    }

    resume(flush = true) {
        this._paused = false;
        if (flush && this._queueLength > 0) {
            const queue = this._queue.slice(this._queueHead);
            this._queue.length = 0;
            this._queueHead = 0;
            for (const { type, data, options } of queue) {
                this.emit(type, data, options);
            }
        }
        return true;
    }

    // F10 · avanza un índice de cabeza en vez de `shift()` (O(n)) y compacta de forma amortizada.
    get _queueLength() {
        return this._queue.length - this._queueHead;
    }

    _enqueue(item) {
        this._queue.push(item);
        if (this._queueLength > this._maxQueue) {
            this._queueHead++;
            if (this._queueHead > 512 && this._queueHead * 2 > this._queue.length) {
                this._queue = this._queue.slice(this._queueHead);
                this._queueHead = 0;
            }
        }
    }

    // ============================================================
    // FILTROS RÁPIDOS
    // ============================================================

    ignore(type) {
        this._ignoredTypes.add(type);
    }

    unignore(type) {
        this._ignoredTypes.delete(type);
    }

    isIgnored(type) {
        return this._ignoredTypes.has(type);
    }

    // ============================================================
    // INTROSPECCIÓN
    // ============================================================

    getSubscriptions() {
        const out = {};

        for (const [type, subs] of this.subscriptions) {
            out[type] = out[type] || { direct: 0, wildcards: [], catchAll: 0 };
            out[type].direct = subs.length;
        }

        for (const [prefix, subs] of this.wildcards) {
            const key = `${prefix}.*`;
            out[key] = out[key] || { direct: 0, wildcards: [], catchAll: 0 };
            out[key].wildcards.push({ prefix, count: subs.length });
        }

        if (this.catchAll.length > 0) {
            out['*'] = out['*'] || { direct: 0, wildcards: [], catchAll: 0 };
            out['*'].catchAll = this.catchAll.length;
        }

        return out;
    }

    getSubscribersFor(type) {
        if (!type || typeof type !== 'string') {
            return { type: null, direct: [], wildcards: [], catchAll: [] };
        }

        const result = {
            type,
            direct: [],
            wildcards: [],
            catchAll: [],
            total: 0,
        };

        const directSubs = this.subscriptions.get(type);
        if (directSubs && directSubs.length > 0) {
            result.direct = directSubs.map(s => s.toJSON());
        }

        for (const [prefix, subs] of this.wildcards) {
            if (type.startsWith(prefix) && subs.length > 0) {
                result.wildcards.push({
                    prefix,
                    subscribers: subs.map(s => s.toJSON()),
                });
            }
        }

        if (this.catchAll.length > 0) {
            result.catchAll = this.catchAll.map(s => s.toJSON());
        }

        result.total =
            result.direct.length +
            result.wildcards.reduce((s, w) => s + w.subscribers.length, 0) +
            result.catchAll.length;

        return result;
    }

    inspectSubscriptions() {
        const typeStats = [];
        for (const [type, subs] of this.subscriptions) {
            const metric = this.metrics.byType.get(type);
            const totalEmitted = metric?.emitted || 0;
            const avgMs = metric && metric.emitted > 0
                ? +(metric.totalTimeMs / metric.emitted).toFixed(3)
                : 0;

            typeStats.push({
                type,
                kind: 'direct',
                count: subs.length,
                emitted: totalEmitted,
                avgMs,
                labels: this._labelsOf(subs),
                subscribers: subs.map(s => s.toJSON()),
            });
        }

        for (const [prefix, subs] of this.wildcards) {
            const key = `${prefix}.*`;
            typeStats.push({
                type: key,
                kind: 'wildcard',
                count: subs.length,
                emitted: null,
                avgMs: null,
                labels: this._labelsOf(subs),
                subscribers: subs.map(s => s.toJSON()),
            });
        }

        if (this.catchAll.length > 0) {
            typeStats.push({
                type: '*',
                kind: 'catchAll',
                count: this.catchAll.length,
                emitted: null,
                avgMs: null,
                labels: this._labelsOf(this.catchAll),
                subscribers: this.catchAll.map(s => s.toJSON()),
            });
        }

        typeStats.sort((a, b) => {
            const ea = a.emitted ?? -1;
            const eb = b.emitted ?? -1;
            if (eb !== ea) return eb - ea;
            return a.type.localeCompare(b.type);
        });

        return {
            totalTypes: typeStats.length,
            totalSubscriptions:
                this._countSubs(this.subscriptions) +
                this._countSubs(this.wildcards) +
                this.catchAll.length,
            typeStats,
        };
    }

    _labelsOf(subs) {
        const set = new Set();
        for (const s of subs) set.add(s.label);
        return Array.from(set);
    }

    _countSubs(map) {
        let n = 0;
        for (const subs of map.values()) n += subs.length;
        return n;
    }

    getLabelSummary() {
        const counts = new Map();

        const add = (subs) => {
            for (const s of subs) {
                const label = s.label || 'unknown';
                counts.set(label, (counts.get(label) || 0) + 1);
            }
        };

        for (const subs of this.subscriptions.values()) add(subs);
        for (const subs of this.wildcards.values()) add(subs);
        add(this.catchAll);

        return [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([label, count]) => ({ label, count }));
    }

    // ============================================================
    // UTILIDADES
    // ============================================================

    _now() {
        if (typeof process !== 'undefined' && process.hrtime) {
            const [s, ns] = process.hrtime();
            return s * 1000 + ns / 1e6;
        }
        return Date.now();
    }

    _logSlowThrottled(msg) {
        const now = Date.now();
        if (now - this._lastSlowLogAt < 30000) return;
        this._lastSlowLogAt = now;
        console.warn('⚠️', msg);
    }

    _logErrorThrottled(msg) {
        const now = Date.now();
        if (now - this._lastErrorLogAt < 10000) return;
        this._lastErrorLogAt = now;
        console.error('❌', msg);
    }

    // ============================================================
    // CICLO DE VIDA
    // ============================================================

    update() {
        if (this._hasSubscribers.size > MAX_HAS_SUBSCRIBERS_ENTRIES) {
            this._purgeHasSubscribers();
        }
        return null;
    }

    updateSlow() {}

    getState() {
        if (this._hasSubscribers.size > MAX_HAS_SUBSCRIBERS_ENTRIES) {
            this._purgeHasSubscribers();
        }

        const topTypes = [...this.metrics.byType.entries()]
            .sort((a, b) => b[1].emitted - a[1].emitted)
            .slice(0, 10)
            .map(([type, m]) => ({
                type,
                emitted: m.emitted,
                avgMs: m.emitted > 0 ? +(m.totalTimeMs / m.emitted).toFixed(3) : 0,
            }));

        return {
            emitted: this.metrics.emitted,
            delivered: this.metrics.delivered,
            errors: this.metrics.errors,
            slowEvents: this.metrics.slowEvents,
            recursionBlocked: this.metrics.recursionBlocked || 0,
            directTypes: this.subscriptions.size,
            wildcards: this.wildcards.size,
            catchAll: this.catchAll.length,
            totalSubscriptions:
                this._countSubs(this.subscriptions) +
                this._countSubs(this.wildcards) +
                this.catchAll.length,
            paused: this._paused,
            queueSize: this._queueLength,
            ignoredTypes: this._ignoredTypes.size,
            byTypeSize: this.metrics.byType.size,
            byTypeMax: MAX_BY_TYPE_ENTRIES,
            byTypePruned: this.metrics.byTypePruned,
            hasSubscribersSize: this._hasSubscribers.size,
            hasSubscribersMax: MAX_HAS_SUBSCRIBERS_ENTRIES,
            hasSubscribersPurged: this.metrics.hasSubscribersPurged,
            emitDepth: this._emitDepth,
            maxEmitDepth: this._maxEmitDepth,
            topTypes,
            labelSummary: this.getLabelSummary().slice(0, 10),
            contractsRegistered: Object.keys(EVENT_CONTRACTS).length,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            subscriptions: this.getSubscriptions(),
            labels: this.getLabelSummary(),
            contracts: this.getContracts(),
        };
    }

    importData() { return true; }

    reset() {
        for (const subs of this.subscriptions.values()) subs.length = 0;
        for (const subs of this.wildcards.values()) subs.length = 0;
        this.catchAll.length = 0;
        this._queue.length = 0;
        this._queueHead = 0;
        this.metrics.byType.clear();
        this.metrics.emitted = 0;
        this.metrics.delivered = 0;
        this.metrics.errors = 0;
        this.metrics.slowEvents = 0;
        this.metrics.recursionBlocked = 0;
        this.metrics.byTypePruned = 0;
        this.metrics.hasSubscribersPurged = 0;
        this._hasSubscribers.clear();
        this._ignoredTypes.clear();
        this._paused = false;
        this._emitDepth = 0;
        this._lastPruneAt = 0;
        this._lastHasSubscribersPurgeAt = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const eventBus = new EventBus();
