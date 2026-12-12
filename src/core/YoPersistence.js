// src/core/YoPersistence.js
// V1.1 — Persistencia del agente. Multi-proyecto + mutex atómico.
//
// CAMBIOS V1.1 (respecto a V1.0):
//   · [FIX] `_isSaving` ahora es un MUTEX ATÓMICO con owner. Antes dos
//     llamadas concurrentes a `save()` podían pasar el check `if
//     (this._isSaving) return null` y ambas proceder.
//   · [NEW] `_saveOwner`: id del save actual. Release solo si owner
//     coincide. Previene corrupción si un save falla y otro empieza.
//   · [NEW] `snapshot.projectId` — el snapshot se firma con el id del
//     proyecto activo al momento de guardar.
//   · [NEW] `restore()` skipea si `snapshot.projectId !== currentProjectId`.
//     Evita restaurar pausedRuns de un proyecto A cuando el activo es B
//     (paths serían incorrectos).
//   · [NEW] `restoreForProject(projectId)` — restore explícito para un
//     proyecto (útil al activar). Carga el último snapshot de ese proyecto
//     si existe.
//   · [NEW] Múltiples snapshots en DB (uno por save), pero restore()
//     siempre toma el último. `restoreForProject` busca el último del
//     proyecto indicado.
//   · Conservado: SNAPSHOT_TYPE, PERSISTED_MODULES, capture, export,
//     truncado si > maxSnapshotBytes.

import { systemCore } from './AgentCore.js';
import { tuning } from '../config/tuning.js';
import { projectManager } from './ProjectManager.js';

const SNAPSHOT_TYPE = 'agent_yosnapshot';
const SNAPSHOT_VERSION = '1.1.0';

// Solo estos módulos se persisten
const PERSISTED_MODULES = [
    'projectMemory',
    'codeSymbolLayer',
    'dependencyGraph',
    'contextWindow',
    'codingLoop',
];

export class YoPersistence {
    constructor() {
        this._initialized = false;
        this._lastSnapshotAt = 0;
        this._snapshotCount = 0;
        this._isSaving = false;
        this._saveOwner = null;
        this._saveSeq = 0;
        this._restoredModules = new Set();
        this._lastError = null;
        this._lastSnapshotSize = 0;
        this._restoreHistory = [];
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem('💾 YoPersistence V1.1 inicializado');
        await this.restore().catch(err => {
            systemCore.logSystem(`⚠️ Restore inicial: ${err.message}`, 'warning');
        });
    }

    update() {
        const now = Date.now();
        const interval = tuning('snapshotIntervalMs', 45000);
        if (now - this._lastSnapshotAt < interval) return this.getState();
        if (this._isSaving) return this.getState();
        this._lastSnapshotAt = now;
        this.save().catch(err => {
            this._lastError = err.message;
            systemCore.logSystem(`⚠️ Snapshot error: ${err.message}`, 'warning');
        });
        return this.getState();
    }

    updateSlow() {}

    // ═══════════════════════════════════════════════════════════
    // MUTEX ATÓMICO
    // ═══════════════════════════════════════════════════════════
    _acquireSave() {
        if (this._isSaving) return null;
        this._isSaving = true;
        this._saveSeq++;
        this._saveOwner = this._saveSeq;
        return this._saveOwner;
    }

    _releaseSave(ownerId) {
        if (this._saveOwner !== ownerId) return false;
        this._isSaving = false;
        this._saveOwner = null;
        return true;
    }

    _currentProjectId() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveId();
            }
        } catch (_) {}
        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // SAVE
    // ═══════════════════════════════════════════════════════════
    async save() {
        if (!systemCore.database?.isInitialized) return null;

        const owner = this._acquireSave();
        if (owner === null) return null;

        try {
            const snapshot = this._captureSnapshot();
            const json = JSON.stringify(snapshot);
            const sizeBytes = Buffer.byteLength(json, 'utf8');

            const maxBytes = tuning('persistence.maxSnapshotBytes', 5000000);
            let finalJson = json;
            if (sizeBytes > maxBytes) {
                // Truncar historial del ProjectMemory
                if (snapshot.modules.projectMemory) {
                    snapshot.modules.projectMemory.recentDecisions =
                        (snapshot.modules.projectMemory.recentDecisions || []).slice(-50);
                    snapshot.modules.projectMemory.recentRuns =
                        (snapshot.modules.projectMemory.recentRuns || []).slice(-10);
                }
                finalJson = JSON.stringify(snapshot);
            }

            await systemCore.database.saveSnapshot(SNAPSHOT_TYPE, finalJson, {
                modulesCount: Object.keys(snapshot.modules || {}).length,
                version: SNAPSHOT_VERSION,
                cycleCount: systemCore.cycleCount,
                simTime: systemCore.systemTime,
                projectId: snapshot.projectId,
            });

            this._snapshotCount++;
            this._lastSnapshotSize = finalJson.length;
            this._lastError = null;
            return `snap_${Date.now()}_${owner}`;
        } catch (err) {
            this._lastError = err.message;
            throw err;
        } finally {
            this._releaseSave(owner);
        }
    }

    _captureSnapshot() {
        const modules = {};
        for (const name of PERSISTED_MODULES) {
            const mod = systemCore.modules.get(name);
            if (!mod) continue;
            try {
                modules[name] = mod.exportData
                    ? mod.exportData()
                    : mod.getState?.();
            } catch (err) {
                modules[name] = { error: err.message };
            }
        }
        return {
            version: SNAPSHOT_VERSION,
            projectId: this._currentProjectId(),
            capturedAt: Date.now(),
            cycleCount: systemCore.cycleCount,
            simTime: systemCore.systemTime,
            modules,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // RESTORE
    // ═══════════════════════════════════════════════════════════
    async restore() {
        if (!systemCore.database?.isInitialized) {
            return { restored: false, reason: 'no_database' };
        }

        const info = {
            attemptAt: Date.now(),
            source: null,
            modulesRestored: 0,
            errors: [],
            success: false,
        };

        try {
            const latest = await systemCore.database.getLatestSnapshot(SNAPSHOT_TYPE);
            if (!latest || !latest.payload) {
                info.reason = 'no_snapshot';
                return info;
            }

            let snapshot;
            try {
                snapshot = JSON.parse(latest.payload);
            } catch (err) {
                info.errors.push(`parse: ${err.message}`);
                return info;
            }

            if (!snapshot.modules) {
                info.errors.push('snapshot sin modules');
                return info;
            }

            // Verificar projectId
            const currentProjectId = this._currentProjectId();
            if (snapshot.projectId && currentProjectId && snapshot.projectId !== currentProjectId) {
                info.reason = 'different_project';
                info.snapshotProjectId = snapshot.projectId;
                info.currentProjectId = currentProjectId;
                systemCore.logSystem(
                    `💾 snapshot de proyecto "${snapshot.projectId}" ` +
                    `(activo "${currentProjectId}"); skip restore`,
                    'warning'
                );
                return info;
            }

            info.source = 'agent_yosnapshot';
            info.capturedAt = snapshot.capturedAt;
            info.projectId = snapshot.projectId;

            for (const [name, data] of Object.entries(snapshot.modules)) {
                if (!PERSISTED_MODULES.includes(name)) continue;
                const mod = systemCore.modules.get(name);
                if (!mod) continue;
                try {
                    if (typeof mod.importData === 'function') {
                        await mod.importData(data);
                        this._restoredModules.add(name);
                        info.modulesRestored++;
                    }
                } catch (err) {
                    info.errors.push(`${name}: ${err.message}`);
                }
            }

            info.success = true;
            this._restoreHistory.push(info);
            if (this._restoreHistory.length > 20) this._restoreHistory.shift();

            systemCore.logSystem(
                `💾 Yo restaurado · ${info.modulesRestored} módulos · ` +
                `proyecto=${snapshot.projectId || '?'} · ` +
                `capturado ${new Date(snapshot.capturedAt).toISOString()}`
            );

            return info;
        } catch (err) {
            info.errors.push(err.message);
            return info;
        }
    }

    /**
     * restoreForProject — restore explícito para un proyecto concreto.
     * Útil al activar un proyecto distinto del actual.
     */
    async restoreForProject(projectId) {
        if (!systemCore.database?.isInitialized) {
            return { restored: false, reason: 'no_database' };
        }
        if (!projectId) {
            return { restored: false, reason: 'no_project_id' };
        }

        const info = {
            attemptAt: Date.now(),
            projectId,
            source: null,
            modulesRestored: 0,
            errors: [],
            success: false,
        };

        try {
            // Buscar el último snapshot de este proyecto
            const row = await systemCore.database.db.get(
                `SELECT * FROM agent_snapshots
                 WHERE snapshot_type = ?
                   AND json_extract(metadata, '$.projectId') = ?
                 ORDER BY timestamp DESC LIMIT 1`,
                [SNAPSHOT_TYPE, projectId]
            );

            if (!row || !row.payload) {
                info.reason = 'no_snapshot_for_project';
                return info;
            }

            let snapshot;
            try {
                snapshot = JSON.parse(row.payload);
            } catch (err) {
                info.errors.push(`parse: ${err.message}`);
                return info;
            }

            if (!snapshot.modules) {
                info.errors.push('snapshot sin modules');
                return info;
            }

            info.source = 'agent_yosnapshot';
            info.capturedAt = snapshot.capturedAt;

            for (const [name, data] of Object.entries(snapshot.modules)) {
                if (!PERSISTED_MODULES.includes(name)) continue;
                const mod = systemCore.modules.get(name);
                if (!mod) continue;
                try {
                    if (typeof mod.importData === 'function') {
                        await mod.importData(data);
                        this._restoredModules.add(name);
                        info.modulesRestored++;
                    }
                } catch (err) {
                    info.errors.push(`${name}: ${err.message}`);
                }
            }

            info.success = true;
            this._restoreHistory.push(info);
            if (this._restoreHistory.length > 20) this._restoreHistory.shift();

            systemCore.logSystem(
                `💾 Yo restaurado para proyecto "${projectId}" · ${info.modulesRestored} módulos`
            );

            return info;
        } catch (err) {
            info.errors.push(err.message);
            return info;
        }
    }

    async forceFlush() {
        this._lastSnapshotAt = 0;
        return this.save();
    }

    getState() {
        return {
            initialized: this._initialized,
            lastSnapshotAt: this._lastSnapshotAt,
            snapshotCount: this._snapshotCount,
            lastSnapshotSize: this._lastSnapshotSize,
            restoredModules: [...this._restoredModules],
            lastError: this._lastError,
            isSaving: this._isSaving,
            saveOwner: this._saveOwner,
            recentRestores: this._restoreHistory.slice(-3),
        };
    }

    reset() {
        this._lastSnapshotAt = 0;
        this._snapshotCount = 0;
        this._restoredModules.clear();
        this._lastError = null;
        this._isSaving = false;
        this._saveOwner = null;
        this._restoreHistory = [];
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this._lastSnapshotAt = 0;
        this.save().catch(() => {});
    }
}

export const yoPersistence = new YoPersistence();
