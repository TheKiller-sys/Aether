// src/core/Blackboard.js
// V2.1 — Pizarra compartida del agente de código.
//
// CAMBIOS V2.1 (respecto a V2.0.1):
//   · [FIX] `write()` ahora emite `blackboard_write` a través del
//     eventBus. Antes los contratos `blackboard_write`/`blackboard_clear`
//     estaban declarados en EventBus pero nadie los emitía → dead code.
//   · [FIX] `clearRegion()` / `clearAll()` emiten `blackboard_clear`.
//   · [FIX] Import dinámico del eventBus para evitar ciclo con AgentCore.
//   · Conservadas: regiones, scopes, límites duros, listeners internos.

const DEFAULT_REGIONS = Object.freeze([
    'task', 'exploration', 'plan', 'edits',
    'verification', 'critique', 'diagnosis', 'notes', 'result',
]);

const DEFAULT_REGIONS_SET = new Set(DEFAULT_REGIONS);

const MAX_ENTRIES_PER_REGION = 200;
const MAX_HISTORY_PER_REGION = 100;
const MAX_KEY_LENGTH = 120;
const MAX_VALUE_SIZE_BYTES = 64 * 1024;

// ═══════════════════════════════════════════════════════════════
// REGION
// ═══════════════════════════════════════════════════════════════
class Region {
    constructor(name) {
        this.name = name;
        this.entries = new Map();
        this.version = 0;
        this.history = [];
        this.maxHistory = MAX_HISTORY_PER_REGION;
    }

    write(key, value, writer) {
        if (!key || typeof key !== 'string') return null;
        if (key.length > MAX_KEY_LENGTH) {
            key = key.substring(0, MAX_KEY_LENGTH);
        }

        const valueSize = this._estimateSize(value);
        if (valueSize > MAX_VALUE_SIZE_BYTES) {
            value = `[truncated: ${valueSize} bytes]`;
        }

        const prev = this.entries.get(key);
        const entry = {
            value,
            writer: writer || 'unknown',
            at: Date.now(),
            version: ++this.version,
            previousValue: prev?.value,
        };
        this.entries.set(key, entry);

        if (this.entries.size > MAX_ENTRIES_PER_REGION) {
            const firstKey = this.entries.keys().next().value;
            if (firstKey !== undefined) {
                this.entries.delete(firstKey);
            }
        }

        this.history.push({
            key,
            writer: entry.writer,
            at: entry.at,
            version: entry.version,
        });
        if (this.history.length > this.maxHistory) this.history.shift();

        return entry;
    }

    _estimateSize(value) {
        if (value === null || value === undefined) return 0;
        if (typeof value === 'string') return value.length;
        if (typeof value === 'number' || typeof value === 'boolean') return 8;
        try {
            const json = JSON.stringify(value);
            return json ? json.length : 0;
        } catch (_) {
            return 1000;
        }
    }

    read(key) {
        const entry = this.entries.get(key);
        return entry ? entry.value : undefined;
    }

    readEntry(key) {
        return this.entries.get(key) || null;
    }

    has(key) {
        return this.entries.has(key);
    }

    remove(key) {
        return this.entries.delete(key);
    }

    all() {
        const out = {};
        for (const [k, e] of this.entries) out[k] = e.value;
        return out;
    }

    entriesWithMeta() {
        const out = [];
        for (const [k, e] of this.entries) {
            out.push({ key: k, value: e.value, writer: e.writer, at: e.at, version: e.version });
        }
        return out;
    }

    clear() {
        this.entries.clear();
        this.version = 0;
        this.history = [];
    }

    snapshot() {
        return {
            name: this.name,
            version: this.version,
            entries: this.entriesWithMeta(),
        };
    }
}

// ═══════════════════════════════════════════════════════════════
// BLACKBOARD
// ═══════════════════════════════════════════════════════════════
export class Blackboard {
    constructor() {
        this.regions = new Map();
        for (const name of DEFAULT_REGIONS) {
            this.regions.set(name, new Region(name));
        }

        this.currentScope = null;
        this.scopeCounter = 0;

        this._listeners = {
            write: [],
            clear: [],
            scopeOpen: [],
            scopeClose: [],
        };

        this.metrics = {
            totalWrites: 0,
            totalReads: 0,
            totalScopes: 0,
            totalErrors: 0,
            rejectedRegions: 0,
            rejectedLargeValues: 0,
            evictedEntries: 0,
            busEmissionsFailed: 0,
        };

        this._initialized = false;
        this._eventBus = null;
    }

    async initialize(characterConfig = {}) {
        this._initialized = true;
        // Import dinámico para evitar ciclo con AgentCore
        try {
            const mod = await import('./EventBus.js');
            this._eventBus = mod.eventBus;
        } catch (_) {
            this._eventBus = null;
        }
        return true;
    }

    _emitToBus(type, data) {
        if (!this._eventBus) return;
        try {
            this._eventBus.emit(type, data, { validate: false });
        } catch (_) {
            this.metrics.busEmissionsFailed++;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // SCOPES
    // ═══════════════════════════════════════════════════════════
    openScope(label = null) {
        this.currentScope = {
            id: `scope_${++this.scopeCounter}_${Date.now()}`,
            label: label || 'run',
            startedAt: Date.now(),
            writes: 0,
        };
        this.metrics.totalScopes++;

        for (const cb of this._listeners.scopeOpen) {
            try { cb(this.currentScope); } catch (_) {}
        }
        return this.currentScope.id;
    }

    closeScope(archive = false) {
        if (!this.currentScope) return null;
        const scope = this.currentScope;
        scope.endedAt = Date.now();
        scope.durationMs = scope.endedAt - scope.startedAt;

        const snapshot = archive ? this.snapshot() : null;

        this.currentScope = null;

        for (const cb of this._listeners.scopeClose) {
            try { cb(scope, snapshot); } catch (_) {}
        }
        return { scope, snapshot };
    }

    // ═══════════════════════════════════════════════════════════
    // ESCRITURA
    // ═══════════════════════════════════════════════════════════
    write(regionName, key, value, writer = 'unknown') {
        try {
            const region = this._ensureRegion(regionName);
            if (!region) {
                this.metrics.rejectedRegions++;
                return null;
            }

            const entry = region.write(key, value, writer);
            if (!entry) return null;

            if (this.currentScope) this.currentScope.writes++;
            this.metrics.totalWrites++;

            for (const cb of this._listeners.write) {
                try { cb({ region: regionName, key, entry }); } catch (_) {}
            }

            // V2.1: emitir al bus
            this._emitToBus('blackboard_write', {
                region: regionName,
                key,
                writer: entry.writer,
                version: entry.version,
            });

            return entry;
        } catch (err) {
            this.metrics.totalErrors++;
            return null;
        }
    }

    writeMany(regionName, entries, writer = 'unknown') {
        if (!entries || typeof entries !== 'object') return 0;
        let n = 0;
        for (const [key, value] of Object.entries(entries)) {
            if (this.write(regionName, key, value, writer)) n++;
        }
        return n;
    }

    append(regionName, key, value, writer = 'unknown') {
        const region = this._ensureRegion(regionName);
        if (!region) return null;
        const existing = region.read(key);
        const arr = Array.isArray(existing) ? existing : [];
        arr.push(value);
        if (arr.length > 100) arr.splice(0, arr.length - 100);
        return this.write(regionName, key, arr, writer);
    }

    // ═══════════════════════════════════════════════════════════
    // LECTURA
    // ═══════════════════════════════════════════════════════════
    read(regionName, key, defaultValue = undefined) {
        this.metrics.totalReads++;
        const region = this.regions.get(regionName);
        if (!region) return defaultValue;
        const v = region.read(key);
        return v === undefined ? defaultValue : v;
    }

    readEntry(regionName, key) {
        const region = this.regions.get(regionName);
        if (!region) return null;
        return region.readEntry(key);
    }

    readRegion(regionName) {
        this.metrics.totalReads++;
        const region = this.regions.get(regionName);
        return region ? region.all() : {};
    }

    readRegions(regionNames) {
        const out = {};
        for (const name of regionNames) {
            out[name] = this.readRegion(name);
        }
        return out;
    }

    has(regionName, key) {
        const region = this.regions.get(regionName);
        return region ? region.has(key) : false;
    }

    // ═══════════════════════════════════════════════════════════
    // LIMPIEZA
    // ═══════════════════════════════════════════════════════════
    clearRegion(regionName) {
        const region = this.regions.get(regionName);
        if (!region) return false;
        region.clear();

        for (const cb of this._listeners.clear) {
            try { cb({ region: regionName }); } catch (_) {}
        }
        this._emitToBus('blackboard_clear', { region: regionName });
        return true;
    }

    clearAll() {
        for (const region of this.regions.values()) {
            region.clear();
        }
        for (const cb of this._listeners.clear) {
            try { cb({ region: '*' }); } catch (_) {}
        }
        this._emitToBus('blackboard_clear', { region: '*' });
    }

    clearVolatile() {
        for (const name of ['task', 'exploration', 'plan', 'edits', 'critique', 'notes']) {
            const r = this.regions.get(name);
            if (r) r.clear();
        }
    }

    // ═══════════════════════════════════════════════════════════
    // SNAPSHOT
    // ═══════════════════════════════════════════════════════════
    snapshot() {
        const out = {};
        for (const [name, region] of this.regions) {
            out[name] = region.snapshot();
        }
        return {
            at: Date.now(),
            scope: this.currentScope,
            regions: out,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // SUSCRIPCIÓN INTERNA
    // ═══════════════════════════════════════════════════════════
    onWrite(cb) { if (typeof cb === 'function') this._listeners.write.push(cb); }
    onClear(cb) { if (typeof cb === 'function') this._listeners.clear.push(cb); }
    onScopeOpen(cb) { if (typeof cb === 'function') this._listeners.scopeOpen.push(cb); }
    onScopeClose(cb) { if (typeof cb === 'function') this._listeners.scopeClose.push(cb); }

    // ═══════════════════════════════════════════════════════════
    // INTERNOS
    // ═══════════════════════════════════════════════════════════
    _ensureRegion(name) {
        if (typeof name !== 'string') return null;
        if (this.regions.has(name)) return this.regions.get(name);

        if (!DEFAULT_REGIONS_SET.has(name)) {
            if (process.env.VERBOSE_LOGS === 'true') {
                console.warn(`⚠️ Blackboard: región rechazada "${name}"`);
            }
            return null;
        }

        this.regions.set(name, new Region(name));
        return this.regions.get(name);
    }

    registerRegion(name) {
        if (!DEFAULT_REGIONS_SET.has(name)) return false;
        if (this.regions.has(name)) return false;
        this.regions.set(name, new Region(name));
        return true;
    }

    // ═══════════════════════════════════════════════════════════
    // CICLO DE VIDA
    // ═══════════════════════════════════════════════════════════
    update() { return this.getState(); }
    updateSlow() {}

    getState() {
        const regionSizes = {};
        let totalEntries = 0;
        for (const [name, region] of this.regions) {
            regionSizes[name] = region.entries.size;
            totalEntries += region.entries.size;
        }

        return {
            regionsCount: this.regions.size,
            totalEntries,
            regionSizes,
            currentScope: this.currentScope
                ? {
                    id: this.currentScope.id,
                    label: this.currentScope.label,
                    writes: this.currentScope.writes,
                    ageMs: Date.now() - this.currentScope.startedAt,
                }
                : null,
            metrics: { ...this.metrics },
        };
    }

    exportData() {
        return {
            ...this.getState(),
            snapshot: this.snapshot(),
        };
    }

    importData() { return true; }

    reset() {
        for (const region of this.regions.values()) region.clear();
        this.currentScope = null;
        this.scopeCounter = 0;
        this.metrics.totalWrites = 0;
        this.metrics.totalReads = 0;
        this.metrics.totalScopes = 0;
        this.metrics.totalErrors = 0;
        this.metrics.rejectedRegions = 0;
        this.metrics.rejectedLargeValues = 0;
        this.metrics.evictedEntries = 0;
        this.metrics.busEmissionsFailed = 0;
    }

    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this.closeScope(false);
        for (const name of ['task', 'exploration', 'plan', 'edits', 'critique', 'notes']) {
            const r = this.regions.get(name);
            if (r) r.clear();
        }
    }
}

export const blackboard = new Blackboard();
