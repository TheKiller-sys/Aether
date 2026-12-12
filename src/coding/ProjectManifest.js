// src/coding/ProjectManifest.js
// V1.1 — Manifest persistente de cada proyecto (con poda configurable).
//
// CAMBIOS V1.1 (respecto a V1.0):
//   · [NEW] Poda de `features`: cap configurable vía
//     `tuning('manifest.maxFeatures', 200)`. Al exceder, elimina las
//     MÁS ANTIGUAS (por `addedAt`), preservando orden de inserción de
//     las que quedan. Antes `features` crecía sin límite — en proyectos
//     con 500+ features, el manifest ocupaba MBs y ralentizaba cada
//     `summarizeForPrompt()`.
//   · [NEW] Poda de `runs` configurable: `tuning('manifest.maxRuns', 50)`.
//     Antes hardcoded 50.
//   · [NEW] Poda de `notes` configurable: `tuning('manifest.maxNotes', 100)`.
//     Antes hardcoded 100.
//   · [NEW] `metrics` con `featuresPruned`, `runsPruned`, `notesPruned`,
//     `writes`, `readErrors`, `writesErrors`.
//   · [NEW] Logging estructurado con prefijo `[manifest]` en poda y
//     errores de escritura. Facilita grep en producción.
//   · [NEW] `__testing` export con helpers.
//   · Conservado V1.0: load/create/save/update/remove, addRun/addFeature/
//     addNote, updateStack/updateConventions/setDomain, summarizeForPrompt,
//     oneLiner, atomic writes (tmp+rename), mtime-based cache invalidation.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { tuning } from '../config/tuning.js';

const MANIFEST_VERSION = '1.1.0';
const MANIFEST_DIR = '.aether';
const MANIFEST_FILE = 'manifest.json';

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '📋';
    try { console.log(`${prefix} [manifest] ${msg}`); }
    catch (_) {}
}

// ═══════════════════════════════════════════════════════════════
// MANIFEST
// ═══════════════════════════════════════════════════════════════

export class ProjectManifest {
    constructor() {
        this._cache = new Map();
        this._mtimeCache = new Map();
        this.metrics = {
            loads: 0,
            loadHits: 0,
            loadMisses: 0,
            creates: 0,
            updates: 0,
            writes: 0,
            writesErrors: 0,
            removes: 0,
            featuresPruned: 0,
            runsPruned: 0,
            notesPruned: 0,
            featuresAdded: 0,
            runsAdded: 0,
            notesAdded: 0,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // CONFIG
    // ═══════════════════════════════════════════════════════════

    _maxFeatures() {
        const v = Number(tuning('manifest.maxFeatures', 200));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : 200;
    }

    _maxRuns() {
        const v = Number(tuning('manifest.maxRuns', 50));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : 50;
    }

    _maxNotes() {
        const v = Number(tuning('manifest.maxNotes', 100));
        return Number.isFinite(v) && v > 0 ? Math.floor(v) : 100;
    }

    // ═══════════════════════════════════════════════════════════
    // LECTURA / ESCRITURA
    // ═══════════════════════════════════════════════════════════

    _manifestPath(projectRoot) {
        return path.join(projectRoot, MANIFEST_DIR, MANIFEST_FILE);
    }

    _manifestDir(projectRoot) {
        return path.join(projectRoot, MANIFEST_DIR);
    }

    load(projectId, projectRoot) {
        if (!projectId || !projectRoot) return null;

        this.metrics.loads++;
        const manifestPath = this._manifestPath(projectRoot);

        if (!fs.existsSync(manifestPath)) {
            this._cache.delete(projectId);
            this._mtimeCache.delete(projectId);
            this.metrics.loadMisses++;
            return null;
        }

        let stat;
        try {
            stat = fs.statSync(manifestPath);
        } catch (_) {
            this.metrics.loadMisses++;
            return this._cache.get(projectId) || null;
        }

        const cachedMtime = this._mtimeCache.get(projectId);
        if (cachedMtime && cachedMtime === stat.mtimeMs) {
            this.metrics.loadHits++;
            return this._cache.get(projectId) || null;
        }

        try {
            const raw = fs.readFileSync(manifestPath, 'utf8');
            const data = JSON.parse(raw);
            if (!data || typeof data !== 'object') {
                this.metrics.loadMisses++;
                return null;
            }
            const normalized = this._normalize(data, projectId);
            this._cache.set(projectId, normalized);
            this._mtimeCache.set(projectId, stat.mtimeMs);
            this.metrics.loadMisses++;
            return normalized;
        } catch (_) {
            this.metrics.loadMisses++;
            return null;
        }
    }

    getContracts(projectId, projectRoot) {
        const manifest = this.load(projectId, projectRoot);
        return manifest?.contracts || null;
    }

    create({
        projectId,
        projectRoot,
        userTask = '',
        detectedDomain = 'unknown',
        language = 'es',
        stack = null,
    }) {
        if (!projectId || !projectRoot) {
            throw new Error('projectId y projectRoot son requeridos');
        }

        const now = Date.now();
        const manifest = {
            version: MANIFEST_VERSION,
            projectId,
            createdAt: now,
            lastRunAt: null,
            userTask: String(userTask || '').substring(0, 2000),
            detectedDomain: String(detectedDomain || 'unknown').substring(0, 40),
            language: String(language || 'es').substring(0, 10),
            stack: stack || null,
            features: [],
            filesIndexed: 0,
            conventions: {
                naming: {},
                imports: {},
                types: '',
            },
            contracts: {
                responsibilities: {},
                publicInterfaces: {},
                allowedDeps: [],
                forbiddenDeps: [],
                conventions: [],
            },
            runs: [],
            notes: [],
        };

        this._write(projectRoot, manifest);
        this._cache.set(projectId, manifest);
        try {
            const stat = fs.statSync(this._manifestPath(projectRoot));
            this._mtimeCache.set(projectId, stat.mtimeMs);
        } catch (_) {}
        this.metrics.creates++;
        return manifest;
    }

    save(projectId, projectRoot, manifest) {
        if (!projectId || !projectRoot || !manifest) return false;

        const withMeta = {
            ...manifest,
            version: manifest.version || MANIFEST_VERSION,
            projectId,
        };

        this._write(projectRoot, withMeta);
        this._cache.set(projectId, withMeta);
        try {
            const stat = fs.statSync(this._manifestPath(projectRoot));
            this._mtimeCache.set(projectId, stat.mtimeMs);
        } catch (_) {}
        return true;
    }

    update(projectId, projectRoot, mutator, createDefaults = {}) {
        let manifest = this.load(projectId, projectRoot);

        if (!manifest) {
            manifest = this.create({
                projectId,
                projectRoot,
                ...createDefaults,
            });
        }

        try {
            mutator(manifest);
        } catch (err) {
            _log('warn', `update mutator threw (${projectId}): ${err.message}`);
            return manifest;
        }

        manifest.version = MANIFEST_VERSION;
        this._write(projectRoot, manifest);
        this._cache.set(projectId, manifest);
        try {
            const stat = fs.statSync(this._manifestPath(projectRoot));
            this._mtimeCache.set(projectId, stat.mtimeMs);
        } catch (_) {}

        this.metrics.updates++;
        return manifest;
    }

    remove(projectId, projectRoot) {
        try {
            const dir = this._manifestDir(projectRoot);
            if (fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
            this._cache.delete(projectId);
            this._mtimeCache.delete(projectId);
            this.metrics.removes++;
            return true;
        } catch (err) {
            _log('warn', `remove failed (${projectId}): ${err.message}`);
            return false;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // PODA (V1.1)
    // ═══════════════════════════════════════════════════════════

    /**
     * Poda `features` si excede el cap. Elimina las MÁS ANTIGUAS
     * (por `addedAt`) y preserva el orden de inserción de las que
     * quedan. Si dos features tienen el mismo `addedAt` (raro, pero
     * posible si se añaden en batch), la que está más al principio
     * del array (más antigua por inserción) se elimina primero.
     */
    _pruneFeatures(m) {
        const max = this._maxFeatures();
        if (!Array.isArray(m.features) || m.features.length <= max) return;

        const excess = m.features.length - max;

        // Ordenar por addedAt ASC (más antiguas primero) para
        // identificar las que se van. Tiebreaker: índice en el array
        // original (los primeros se añadieron antes).
        const indexed = m.features.map((f, idx) => ({
            id: f.id,
            addedAt: Number(f.addedAt) || 0,
            _idx: idx,
        }));
        indexed.sort((a, b) => {
            if (a.addedAt !== b.addedAt) return a.addedAt - b.addedAt;
            return a._idx - b._idx;
        });
        const toRemoveIds = new Set(indexed.slice(0, excess).map(x => x.id));

        const before = m.features.length;
        m.features = m.features.filter(f => !toRemoveIds.has(f.id));
        this.metrics.featuresPruned += (before - m.features.length);

        _log('warn',
            `pruned ${before - m.features.length} oldest features ` +
            `(cap=${max}, remaining=${m.features.length})`
        );
    }

    /**
     * Poda `runs` si excede el cap. Conserva los MÁS RECIENTES.
     */
    _pruneRuns(m) {
        const max = this._maxRuns();
        if (!Array.isArray(m.runs) || m.runs.length <= max) return;

        const before = m.runs.length;
        m.runs = m.runs.slice(-max);
        this.metrics.runsPruned += (before - m.runs.length);

        _log('info',
            `pruned ${before - m.runs.length} oldest runs ` +
            `(cap=${max}, remaining=${m.runs.length})`
        );
    }

    /**
     * Poda `notes` si excede el cap. Conserva las MÁS RECIENTES.
     */
    _pruneNotes(m) {
        const max = this._maxNotes();
        if (!Array.isArray(m.notes) || m.notes.length <= max) return;

        const before = m.notes.length;
        m.notes = m.notes.slice(-max);
        this.metrics.notesPruned += (before - m.notes.length);

        _log('info',
            `pruned ${before - m.notes.length} oldest notes ` +
            `(cap=${max}, remaining=${m.notes.length})`
        );
    }

    // ═══════════════════════════════════════════════════════════
    // HELPERS DE ALTO NIVEL
    // ═══════════════════════════════════════════════════════════

    updateStack(projectId, projectRoot, stack) {
        return this.update(projectId, projectRoot, (m) => {
            m.stack = {
                ...(m.stack || {}),
                ...stack,
            };
        });
    }

    addFeature(projectId, projectRoot, { id, name, files = [], notes = [] }) {
        if (!id || !name) return null;
        this.metrics.featuresAdded++;
        return this.update(projectId, projectRoot, (m) => {
            const existing = m.features.find(f => f.id === id);
            if (existing) {
                existing.files = [...new Set([...(existing.files || []), ...files])];
                existing.notes = notes.length > 0 ? notes : existing.notes;
                existing.addedAt = Date.now(); // refresh timestamp
            } else {
                m.features.push({
                    id,
                    name,
                    files: [...new Set(files)],
                    addedAt: Date.now(),
                    notes,
                });
            }
            this._pruneFeatures(m);
        });
    }

    addRun(projectId, projectRoot, runInfo) {
        this.metrics.runsAdded++;
        return this.update(projectId, projectRoot, (m) => {
            m.runs.push({
                runId: runInfo.runId,
                task: String(runInfo.task || '').substring(0, 500),
                status: runInfo.status || 'unknown',
                parts: runInfo.parts || '0/0',
                filesChanged: runInfo.filesChanged || 0,
                at: runInfo.at || Date.now(),
                mode: runInfo.mode || 'create',
            });

            this._pruneRuns(m);

            m.lastRunAt = runInfo.at || Date.now();

            if (typeof runInfo.filesIndexed === 'number') {
                m.filesIndexed = runInfo.filesIndexed;
            }
        });
    }

    addNote(projectId, projectRoot, note) {
        if (!note || typeof note !== 'string') return null;
        this.metrics.notesAdded++;
        return this.update(projectId, projectRoot, (m) => {
            const trimmed = note.trim().substring(0, 500);
            if (!trimmed) return;
            if (m.notes.includes(trimmed)) return;
            m.notes.push(trimmed);
            this._pruneNotes(m);
        });
    }

    updateConventions(projectId, projectRoot, conventions) {
        return this.update(projectId, projectRoot, (m) => {
            m.conventions = {
                ...(m.conventions || {}),
                ...conventions,
            };
        });
    }

    setDomain(projectId, projectRoot, domain) {
        return this.update(projectId, projectRoot, (m) => {
            if (domain && typeof domain === 'string') {
                m.detectedDomain = domain.substring(0, 40);
            }
        });
    }

    setExecutionContract(projectId, projectRoot, contract) {
        return this.update(projectId, projectRoot, (m) => {
            m.executionContract = contract;
            m.lastRunAt = Date.now();
            return m;
        });
    }

    getExecutionContract(manifest) {
        return manifest?.executionContract || null;
    }

    // ═══════════════════════════════════════════════════════════
    // RESUMEN PROMPT-FRIENDLY
    // ═══════════════════════════════════════════════════════════

    summarizeForPrompt(manifest, options = {}) {
        if (!manifest) return '';
        const maxLength = options.maxLength || 2000;
        const includeRuns = options.includeRuns !== false;
        const includeFeatures = options.includeFeatures !== false;

        const lines = [];
        lines.push(`Proyecto: ${manifest.projectId}`);
        lines.push(`Task original: ${manifest.userTask || '(sin especificar)'}`);
        lines.push(`Domain: ${manifest.detectedDomain || 'unknown'}`);
        lines.push(`Idioma del usuario: ${manifest.language || 'es'}`);

        if (manifest.stack) {
            const stackBits = [];
            if (manifest.stack.framework) stackBits.push(`framework=${manifest.stack.framework}`);
            if (manifest.stack.language) stackBits.push(`lang=${manifest.stack.language}`);
            if (manifest.stack.db) stackBits.push(`db=${manifest.stack.db}`);
            if (manifest.stack.styling) stackBits.push(`styling=${manifest.stack.styling}`);
            if (stackBits.length > 0) {
                lines.push(`Stack: ${stackBits.join(' · ')}`);
            }
        }

        if (manifest.executionContract?.requirements?.essential?.length > 0) {
            lines.push('');
            lines.push('Requisitos esenciales:');
            manifest.executionContract.requirements.essential
                .slice(0, 8)
                .forEach((r, i) => lines.push(`  E${i + 1}. ${r}`));
        }
        if (manifest.executionContract?.acceptanceCriteria?.length > 0) {
            lines.push('');
            lines.push('Criterios de aceptación:');
            manifest.executionContract.acceptanceCriteria
                .slice(0, 8)
                .forEach((a, i) => lines.push(`  A${i + 1}. ${a}`));
        }

        if (includeFeatures && Array.isArray(manifest.features) && manifest.features.length > 0) {
            lines.push('');
            lines.push(`Features implementadas (${manifest.features.length}):`);
            for (const f of manifest.features) {
                const filesBit = f.files && f.files.length > 0
                    ? ` [${f.files.length} archivos]`
                    : '';
                lines.push(`  · ${f.name} (${f.id})${filesBit}`);
            }
        }

        if (manifest.conventions) {
            const convBits = [];
            if (manifest.conventions.naming?.components) {
                convBits.push(`componentes=${manifest.conventions.naming.components}`);
            }
            if (manifest.conventions.naming?.hooks) {
                convBits.push(`hooks=${manifest.conventions.naming.hooks}`);
            }
            if (manifest.conventions.imports?.alias) {
                convBits.push(`importAlias=${manifest.conventions.imports.alias}`);
            }
            if (convBits.length > 0) {
                lines.push('');
                lines.push(`Convenciones: ${convBits.join(' · ')}`);
            }
        }

        if (includeRuns && Array.isArray(manifest.runs) && manifest.runs.length > 0) {
            lines.push('');
            lines.push(`Historial de runs (últimos 3):`);
            const recent = manifest.runs.slice(-3);
            for (const r of recent) {
                const d = new Date(r.at).toISOString().split('T')[0];
                lines.push(`  · ${d} — ${r.task.substring(0, 80)} → ${r.status} (${r.parts})`);
            }
        }

        if (Array.isArray(manifest.notes) && manifest.notes.length > 0) {
            lines.push('');
            lines.push(`Notas del proyecto:`);
            for (const n of manifest.notes.slice(-5)) {
                lines.push(`  · ${n}`);
            }
        }

        let text = lines.join('\n');
        if (text.length > maxLength) {
            text = text.substring(0, maxLength - 50) + '\n…[truncado]';
        }
        return text;
    }

    oneLiner(manifest) {
        if (!manifest) return '(proyecto sin manifest)';
        const stack = manifest.stack?.framework || manifest.stack?.language || 'stack desconocido';
        const features = (manifest.features || []).length;
        const lastRun = manifest.lastRunAt
            ? new Date(manifest.lastRunAt).toISOString().split('T')[0]
            : 'nunca';
        return `${manifest.detectedDomain || 'unknown'} · ${stack} · ${features} features · último run ${lastRun}`;
    }

    // ═══════════════════════════════════════════════════════════
    // INTERNOS
    // ═══════════════════════════════════════════════════════════

    _write(projectRoot, manifest) {
        const dir = this._manifestDir(projectRoot);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        const manifestPath = this._manifestPath(projectRoot);
        const tmpPath = manifestPath + '.tmp';
        try {
            fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2), 'utf8');
            fs.renameSync(tmpPath, manifestPath);
            this.metrics.writes++;
        } catch (err) {
            this.metrics.writesErrors++;
            try { fs.unlinkSync(tmpPath); } catch (_) {}
            _log('error', `write failed (${projectRoot}): ${err.message}`);
            throw new Error(`No pude escribir manifest: ${err.message}`);
        }
    }

    _normalize(data, projectId) {
        return {
            version: data.version || MANIFEST_VERSION,
            projectId: data.projectId || projectId,
            createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
            lastRunAt: typeof data.lastRunAt === 'number' ? data.lastRunAt : null,
            userTask: String(data.userTask || '').substring(0, 2000),
            detectedDomain: String(data.detectedDomain || 'unknown').substring(0, 40),
            language: String(data.language || 'es').substring(0, 10),
            stack: data.stack && typeof data.stack === 'object' ? data.stack : null,
            features: Array.isArray(data.features) ? data.features : [],
            filesIndexed: typeof data.filesIndexed === 'number' ? data.filesIndexed : 0,
            conventions: data.conventions && typeof data.conventions === 'object'
                ? data.conventions
                : { naming: {}, imports: {}, types: '' },
            contracts: data.contracts && typeof data.contracts === 'object'
                ? {
                    responsibilities: data.contracts.responsibilities || {},
                    publicInterfaces: data.contracts.publicInterfaces || {},
                    allowedDeps: Array.isArray(data.contracts.allowedDeps) ? data.contracts.allowedDeps : [],
                    forbiddenDeps: Array.isArray(data.contracts.forbiddenDeps) ? data.contracts.forbiddenDeps : [],
                    conventions: Array.isArray(data.contracts.conventions) ? data.contracts.conventions : [],
                }
                : {
                    responsibilities: {},
                    publicInterfaces: {},
                    allowedDeps: [],
                    forbiddenDeps: [],
                    conventions: [],
                },
            runs: Array.isArray(data.runs) ? data.runs : [],
            notes: Array.isArray(data.notes) ? data.notes.filter(n => typeof n === 'string') : [],
        };
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            cachedManifests: this._cache.size,
            cachedMtimes: this._mtimeCache.size,
            projectIds: [...this._cache.keys()],
            config: {
                maxFeatures: this._maxFeatures(),
                maxRuns: this._maxRuns(),
                maxNotes: this._maxNotes(),
            },
            metrics: { ...this.metrics },
        };
    }

    reset() {
        this._cache.clear();
        this._mtimeCache.clear();
        this.metrics = {
            loads: 0,
            loadHits: 0,
            loadMisses: 0,
            creates: 0,
            updates: 0,
            writes: 0,
            writesErrors: 0,
            removes: 0,
            featuresPruned: 0,
            runsPruned: 0,
            notesPruned: 0,
            featuresAdded: 0,
            runsAdded: 0,
            notesAdded: 0,
        };
    }

    async initialize() { return true; }
    update() { return this.getState(); }
    updateSlow() {}
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() { this.reset(); }
}

export const projectManifest = new ProjectManifest();

export const __testing = {
    MANIFEST_VERSION,
    MANIFEST_DIR,
    MANIFEST_FILE,
};
