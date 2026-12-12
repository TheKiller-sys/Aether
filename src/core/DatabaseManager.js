// src/core/DatabaseManager.js
// V1.2 — Base de datos del agente. Migración v2 (chat + blueprint)
//        + mantenimiento automático (PRAGMA optimize + VACUUM).
//
// CAMBIOS V1.2 (respecto a V1.1):
//   · [NEW] `_startMaintenance()` — timer que corre cada 6h. Primer
//     pase a los 5 min de arrancar (deja respirar al boot).
//   · [NEW] `_runMaintenance()`:
//       - `PRAGMA optimize`: reúne estadísticas (siempre barato, ~10ms).
//       - `VACUUM`: SOLO si el archivo > 500MB. Puede tardar minutos.
//     Sin esto, `chat_messages` puede llegar a 2-3GB en 6-12 meses
//     y los SELECT se degradan a segundos.
//   · [NEW] `close()` limpia el timer.
//   · [NEW] `getStats()` incluye `maintenanceStartedAt` y
//     `lastVacuumAt` / `lastVacuumSizeBefore` / `lastVacuumSizeAfter`.
//   · Conservado V1.1: migraciones v1+v2, saveRun con blueprint cap 5MB,
//     getChatStats, saveSnapshot, saveTrace, saveDecision, close.

import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { tuning } from '../config/tuning.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_BLUEPRINT_BYTES = 5 * 1024 * 1024; // 5MB
const VACUUM_THRESHOLD_BYTES = 500 * 1024 * 1024; // 500MB
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6h
const FIRST_MAINTENANCE_DELAY_MS = 5 * 60 * 1000; // 5 min

// ═══════════════════════════════════════════════════════════════
// MIGRACIONES
// ═══════════════════════════════════════════════════════════════
const MIGRATIONS = [
    {
        version: 1,
        name: 'initial_schema',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS agent_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    snapshot_type TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    size_bytes INTEGER DEFAULT 0,
                    metadata TEXT,
                    timestamp INTEGER NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_snapshots_type_ts
                    ON agent_snapshots(snapshot_type, timestamp DESC);

                CREATE TABLE IF NOT EXISTS agent_traces (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trace_id TEXT UNIQUE NOT NULL,
                    mode TEXT NOT NULL,
                    status TEXT NOT NULL,
                    situation TEXT,
                    conclusion TEXT,
                    confidence REAL,
                    duration_ms INTEGER DEFAULT 0,
                    errors TEXT,
                    metadata TEXT,
                    payload TEXT,
                    started_at INTEGER,
                    ended_at INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_traces_mode_ts
                    ON agent_traces(mode, started_at DESC);
                CREATE INDEX IF NOT EXISTS idx_traces_status
                    ON agent_traces(status);

                CREATE TABLE IF NOT EXISTS agent_decisions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    decision_type TEXT NOT NULL,
                    task TEXT,
                    description TEXT,
                    files_affected TEXT,
                    metadata TEXT,
                    timestamp INTEGER NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_decisions_ts
                    ON agent_decisions(timestamp DESC);

                CREATE TABLE IF NOT EXISTS agent_runs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT UNIQUE NOT NULL,
                    task TEXT NOT NULL,
                    status TEXT NOT NULL,
                    iterations INTEGER DEFAULT 0,
                    files_changed TEXT,
                    errors TEXT,
                    resolution TEXT,
                    duration_ms INTEGER DEFAULT 0,
                    started_at INTEGER,
                    ended_at INTEGER,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_runs_started
                    ON agent_runs(started_at DESC);
                CREATE INDEX IF NOT EXISTS idx_runs_status
                    ON agent_runs(status);
            `);
        },
    },
    {
        version: 2,
        name: 'chat_sessions_and_blueprints',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS chat_sessions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT,
                    name TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    message_count INTEGER DEFAULT 0,
                    metadata TEXT
                );
                CREATE INDEX IF NOT EXISTS idx_chat_sessions_project
                    ON chat_sessions(project_id, updated_at DESC);

                CREATE TABLE IF NOT EXISTS chat_messages (
                    id TEXT PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    metadata TEXT,
                    created_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_chat_messages_session
                    ON chat_messages(session_id, created_at ASC);
            `);

            const cols = await db.all(`PRAGMA table_info(agent_runs)`);
            const hasBlueprint = cols.some(c => c.name === 'blueprint');
            if (!hasBlueprint) {
                await db.exec(`ALTER TABLE agent_runs ADD COLUMN blueprint TEXT`);
            }
        },
    },
    {
        version: 3,
        name: 'project_scoped_memory',
        async run(db) {
            const decisionColumns = await db.all('PRAGMA table_info(agent_decisions)');
            if (!decisionColumns.some(column => column.name === 'project_id')) {
                await db.exec('ALTER TABLE agent_decisions ADD COLUMN project_id TEXT');
            }

            const traceColumns = await db.all('PRAGMA table_info(agent_traces)');
            if (!traceColumns.some(column => column.name === 'project_id')) {
                await db.exec('ALTER TABLE agent_traces ADD COLUMN project_id TEXT');
            }

            await db.exec(`
                CREATE INDEX IF NOT EXISTS idx_decisions_project_ts
                    ON agent_decisions(project_id, timestamp DESC);
                CREATE INDEX IF NOT EXISTS idx_traces_project_ts
                    ON agent_traces(project_id, started_at DESC);
            `);
        },
    },
    {
        version: 4,
        name: 'agent_tools',
        async run(db) {
            await db.exec(`
                CREATE TABLE IF NOT EXISTS agent_tools (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT UNIQUE NOT NULL,
                    description TEXT,
                    parameters TEXT,
                    handler_code TEXT,
                    enabled INTEGER DEFAULT 1,
                    created_at INTEGER,
                    updated_at INTEGER
                );
                CREATE INDEX IF NOT EXISTS idx_agent_tools_name ON agent_tools(name);
            `);
        },
    },
    {
        version: 5,
        name: 'custom_tools_declarative_spec',
        async run(db) {
            const cols = await db.all('PRAGMA table_info(agent_tools)');
            if (!cols.some(c => c.name === 'handler_spec')) {
                await db.exec('ALTER TABLE agent_tools ADD COLUMN handler_spec TEXT');
                await db.exec('UPDATE agent_tools SET handler_spec = handler_code WHERE handler_spec IS NULL');
            }
            if (!cols.some(c => c.name === 'spec_version')) {
                await db.exec('ALTER TABLE agent_tools ADD COLUMN spec_version INTEGER DEFAULT 1');
            }
        },
    },
];

const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export class DatabaseManager {
    constructor() {
        this.db = null;
        this.isInitialized = false;
        this.dbPath = tuning('persistence.databasePath', './database/agent.db');
        this._schemaVersion = 0;

        // V1.2: maintenance
        this._maintenanceTimer = null;
        this._maintenanceStartedAt = 0;
        this._lastVacuumAt = 0;
        this._lastVacuumSizeBefore = 0;
        this._lastVacuumSizeAfter = 0;
    }

    async initialize() {
        try {
            const dbDir = path.dirname(path.resolve(this.dbPath));
            if (!fs.existsSync(dbDir)) {
                fs.mkdirSync(dbDir, { recursive: true });
            }

            this.db = await open({
                filename: this.dbPath,
                driver: sqlite3.Database,
            });

            await this.db.exec('PRAGMA journal_mode = WAL');
            await this.db.exec('PRAGMA synchronous = NORMAL');
            await this.db.exec('PRAGMA foreign_keys = ON');
            await this.db.exec('PRAGMA busy_timeout = 5000');

            await this.db.exec(`
                CREATE TABLE IF NOT EXISTS schema_version (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at INTEGER NOT NULL
                )
            `);

            const row = await this.db.get('SELECT MAX(version) AS v FROM schema_version');
            this._schemaVersion = row?.v ?? 0;

            const pending = MIGRATIONS.filter(m => m.version > this._schemaVersion);
            for (const m of pending) {
                try {
                    await m.run(this.db);
                    await this.db.run(
                        'INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)',
                        [m.version, m.name, Date.now()]
                    );
                    this._schemaVersion = m.version;
                    console.log(`✅ DB migración v${m.version} (${m.name}) aplicada`);
                } catch (migErr) {
                    console.error(`❌ Migración v${m.version} falló: ${migErr.message}`);
                    throw migErr;
                }
            }

            this.isInitialized = true;
            console.log(`🗄️ DatabaseManager V1.2 · schema v${this._schemaVersion} · ${this.dbPath}`);

            // V1.2: arrancar mantenimiento
            this._startMaintenance();

            return true;
        } catch (err) {
            console.error(`❌ DatabaseManager: ${err.message}`);
            this.isInitialized = false;
            return false;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // MANTENIMIENTO (V1.2)
    // ═══════════════════════════════════════════════════════════

    _startMaintenance() {
        if (this._maintenanceTimer) return;
        this._maintenanceStartedAt = Date.now();

        // Primer pase a los 5 min (deja arrancar el server primero)
        setTimeout(() => {
            this._runMaintenance().catch(() => {});
        }, FIRST_MAINTENANCE_DELAY_MS).unref?.();

        // Luego cada 6h
        this._maintenanceTimer = setInterval(() => {
            this._runMaintenance().catch(() => {});
        }, MAINTENANCE_INTERVAL_MS);
        this._maintenanceTimer.unref?.();
    }

    async _runMaintenance() {
        if (!this.isInitialized || !this.db) return;
        try {
            // PRAGMA optimize: reúne estadísticas para el query planner.
            // Barato (~10ms), siempre ejecutar.
            await this.db.exec('PRAGMA optimize');

            // VACUUM: reescribe el archivo compactándolo. Puede tardar
            // minutos en DBs grandes, así que solo si supera el umbral.
            let size = 0;
            try { size = fs.statSync(this.dbPath).size; } catch (_) {}

            if (size > VACUUM_THRESHOLD_BYTES) {
                const t0 = Date.now();
                await this.db.exec('VACUUM');
                const newSize = fs.existsSync(this.dbPath)
                    ? fs.statSync(this.dbPath).size : 0;
                const dt = Date.now() - t0;

                this._lastVacuumAt = Date.now();
                this._lastVacuumSizeBefore = size;
                this._lastVacuumSizeAfter = newSize;

                console.log(
                    `🗄️ DB VACUUM · ` +
                    `${(size / 1024 / 1024).toFixed(0)}MB → ` +
                    `${(newSize / 1024 / 1024).toFixed(0)}MB · ` +
                    `${dt}ms`
                );
            } else {
                this._lastVacuumAt = Date.now();
            }
        } catch (err) {
            console.warn(`⚠️ DB maintenance: ${err.message}`);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // SNAPSHOTS
    // ═══════════════════════════════════════════════════════════
    async saveSnapshot(type, payload, metadata = {}) {
        if (!this.isInitialized) return null;
        const str = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const sizeBytes = Buffer.byteLength(str, 'utf8');
        const metaStr = metadata ? JSON.stringify(metadata) : null;
        const result = await this.db.run(
            `INSERT INTO agent_snapshots
                (snapshot_type, payload, size_bytes, metadata, timestamp)
             VALUES (?, ?, ?, ?, ?)`,
            [type, str, sizeBytes, metaStr, Date.now()]
        );
        return result.lastID;
    }

    async getLatestSnapshot(type) {
        if (!this.isInitialized) return null;
        const row = await this.db.get(
            `SELECT * FROM agent_snapshots
             WHERE snapshot_type = ?
             ORDER BY timestamp DESC LIMIT 1`,
            [type]
        );
        if (!row) return null;
        return {
            id: row.id,
            type: row.snapshot_type,
            payload: row.payload,
            sizeBytes: row.size_bytes,
            metadata: row.metadata ? JSON.parse(row.metadata) : null,
            timestamp: row.timestamp,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // TRACES
    // ═══════════════════════════════════════════════════════════
    async saveTrace(trace) {
        if (!this.isInitialized || !trace) return null;
        try {
            return await this.db.run(
                `INSERT OR REPLACE INTO agent_traces
                    (trace_id, mode, status, situation, conclusion, confidence,
                     duration_ms, errors, metadata, payload, started_at, ended_at, project_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    trace.id || trace.trace_id,
                    trace.mode || 'unknown',
                    trace.status || 'unknown',
                    trace.situation ? String(trace.situation).substring(0, 2000) : null,
                    trace.conclusion ? String(trace.conclusion).substring(0, 5000) : null,
                    trace.confidence ?? null,
                    trace.durationMs ?? 0,
                    trace.errors ? JSON.stringify(trace.errors) : null,
                    trace.metadata ? JSON.stringify(trace.metadata) : null,
                    trace.payload ? JSON.stringify(trace.payload) : null,
                    trace.startedAt ?? Date.now(),
                    trace.endedAt ?? null,
                    trace.projectId || null,
                ]
            );
        } catch (_) {
            return null;
        }
    }

    async getTraces(limit = 50, mode = null, projectId = null) {
        if (!this.isInitialized) return [];
        try {
            if (mode && projectId) {
                return await this.db.all(
                    `SELECT * FROM agent_traces
                     WHERE mode = ? AND project_id = ?
                     ORDER BY started_at DESC LIMIT ?`,
                    [mode, projectId, limit]
                );
            }
            if (mode) {
                return await this.db.all(
                    `SELECT * FROM agent_traces WHERE mode = ?
                     ORDER BY started_at DESC LIMIT ?`,
                    [mode, limit]
                );
            }
            if (projectId) {
                return await this.db.all(
                    `SELECT * FROM agent_traces WHERE project_id = ?
                     ORDER BY started_at DESC LIMIT ?`,
                    [projectId, limit]
                );
            }
            return await this.db.all(
                `SELECT * FROM agent_traces ORDER BY started_at DESC LIMIT ?`,
                [limit]
            );
        } catch (_) {
            return [];
        }
    }

    // ═══════════════════════════════════════════════════════════
    // DECISIONS
    // ═══════════════════════════════════════════════════════════
    async saveDecision(decision) {
        if (!this.isInitialized || !decision) return null;
        try {
            return await this.db.run(
                `INSERT INTO agent_decisions
                    (decision_type, task, description, files_affected, metadata, timestamp, project_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    decision.kind || 'unknown',
                    decision.task ? String(decision.task).substring(0, 500) : null,
                    decision.description ? String(decision.description).substring(0, 2000) : null,
                    JSON.stringify(decision.filesAffected || []),
                    decision.metadata ? JSON.stringify(decision.metadata) : null,
                    decision.at || Date.now(),
                    decision.projectId || null,
                ]
            );
        } catch (_) {
            return null;
        }
    }

    async getDecisions(limit = 50, projectId = null) {
        if (!this.isInitialized) return [];
        try {
            if (projectId) {
                return await this.db.all(
                    `SELECT * FROM agent_decisions
                     WHERE project_id = ?
                     ORDER BY timestamp DESC LIMIT ?`,
                    [projectId, limit]
                );
            }
            return await this.db.all(
                `SELECT * FROM agent_decisions ORDER BY timestamp DESC LIMIT ?`,
                [limit]
            );
        } catch (_) {
            return [];
        }
    }

    async searchDecisions(query, limit = 10, projectId = null) {
        if (!this.isInitialized || !query) return [];
        const like = `%${String(query).toLowerCase()}%`;
        try {
            const base = projectId
                ? `WHERE project_id = ? AND (lower(description) LIKE ? OR lower(task) LIKE ?)`
                : `WHERE lower(description) LIKE ? OR lower(task) LIKE ?`;
            const args = projectId ? [projectId, like, like] : [like, like];
            return await this.db.all(
                `SELECT * FROM agent_decisions ${base} ORDER BY timestamp DESC LIMIT ?`,
                [...args, limit]
            );
        } catch (_) {
            return [];
        }
    }

    async saveTool(tool) {
        if (!this.isInitialized || !tool?.name) return null;
        try {
            return await this.db.run(
                `INSERT INTO agent_tools
                    (name, description, parameters, handler_spec, spec_version, enabled, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, 1, ?, ?)
                 ON CONFLICT(name) DO NOTHING`,
                [
                    tool.name,
                    tool.description || '',
                    JSON.stringify(tool.parameters || {}),
                    tool.handlerSpec || tool.handlerCode || null,
                    Number(tool.specVersion) || 1,
                    tool.createdAt || Date.now(),
                    Date.now(),
                ]
            );
        } catch (_) {
            return null;
        }
    }

    async setToolEnabled(name, enabled) {
        if (!this.isInitialized || !name) return null;
        try {
            return await this.db.run(
                'UPDATE agent_tools SET enabled = ?, updated_at = ? WHERE name = ?',
                [enabled ? 1 : 0, Date.now(), name]
            );
        } catch (_) { return null; }
    }

    async deleteTool(name) {
        if (!this.isInitialized || !name) return null;
        try {
            return await this.db.run('DELETE FROM agent_tools WHERE name = ?', [name]);
        } catch (_) { return null; }
    }

    async getTools() {
        if (!this.isInitialized) return [];
        try {
            return await this.db.all(
                'SELECT * FROM agent_tools WHERE enabled = 1 ORDER BY name'
            );
        } catch (_) {
            return [];
        }
    }

    // ═══════════════════════════════════════════════════════════
    // RUNS (con blueprint)
    // ═══════════════════════════════════════════════════════════
    async saveRun(run) {
        if (!this.isInitialized || !run || !run.id) return null;
        try {
            const resolution = run.resolution
                ? {
                    ...run.resolution,
                    ...(run.sessionId ? { chatSessionId: run.sessionId } : {}),
                }
                : null;
            let blueprintJson = null;
            if (run.blueprint) {
                try {
                    const bpStr = JSON.stringify(run.blueprint);
                    if (bpStr.length <= MAX_BLUEPRINT_BYTES) {
                        blueprintJson = bpStr;
                    } else {
                        blueprintJson = JSON.stringify({
                            id: run.blueprint.id,
                            task: run.blueprint.task,
                            truncated: true,
                            totalChars: run.blueprint.totalChars,
                            partsCount: (run.blueprint.parts || []).length,
                            note: 'blueprint > 5MB, guardado resumido',
                        });
                    }
                } catch (_) {}
            }

            return await this.db.run(
                `INSERT OR REPLACE INTO agent_runs
                    (run_id, task, status, iterations, files_changed, errors,
                     resolution, duration_ms, started_at, ended_at, blueprint)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    run.id,
                    run.task ? String(run.task).substring(0, 2000) : null,
                    run.resolution?.status || 'unknown',
                    run.iterations || 0,
                    JSON.stringify((run.editsApplied || []).map(e => e.path)),
                    run.errors ? JSON.stringify(run.errors) : null,
                    resolution ? JSON.stringify(resolution) : null,
                    run.durationMs || 0,
                    run.startedAt || Date.now(),
                    run.completedAt || null,
                    blueprintJson,
                ]
            );
        } catch (err) {
            console.warn(`⚠️ saveRun error: ${err.message}`);
            return null;
        }
    }

    async getRuns(limit = 20, { includeBlueprint = false } = {}) {
        if (!this.isInitialized) return [];
        try {
            const cols = includeBlueprint
                ? '*'
                : 'id, run_id, task, status, iterations, files_changed, errors, resolution, duration_ms, started_at, ended_at, created_at';
            return await this.db.all(
                `SELECT ${cols} FROM agent_runs ORDER BY started_at DESC LIMIT ?`,
                [limit]
            );
        } catch (_) {
            return [];
        }
    }

    async getRun(runId) {
        if (!this.isInitialized || !runId) return null;
        try {
            return await this.db.get(
                `SELECT * FROM agent_runs WHERE run_id = ?`, [runId]
            );
        } catch (_) {
            return null;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // CHAT (stats agregados)
    // ═══════════════════════════════════════════════════════════
    async getChatStats() {
        if (!this.isInitialized) return null;
        try {
            const [sessions, messages, byProject] = await Promise.all([
                this.db.get('SELECT COUNT(*) AS c FROM chat_sessions'),
                this.db.get('SELECT COUNT(*) AS c FROM chat_messages'),
                this.db.all(
                    `SELECT project_id, COUNT(*) AS c
                     FROM chat_sessions
                     GROUP BY project_id
                     ORDER BY c DESC`
                ),
            ]);
            return {
                sessionsTotal: sessions?.c || 0,
                messagesTotal: messages?.c || 0,
                byProject: byProject || [],
            };
        } catch (_) {
            return null;
        }
    }

    // ═══════════════════════════════════════════════════════════
    // UTILIDADES
    // ═══════════════════════════════════════════════════════════
    async getStats() {
        if (!this.isInitialized) return null;
        try {
            const counts = await Promise.all([
                this.db.get('SELECT COUNT(*) AS c FROM agent_snapshots'),
                this.db.get('SELECT COUNT(*) AS c FROM agent_traces'),
                this.db.get('SELECT COUNT(*) AS c FROM agent_decisions'),
                this.db.get('SELECT COUNT(*) AS c FROM agent_runs'),
                this.db.get('SELECT COUNT(*) AS c FROM chat_sessions'),
                this.db.get('SELECT COUNT(*) AS c FROM chat_messages'),
            ]);
            const size = fs.existsSync(this.dbPath)
                ? fs.statSync(this.dbPath).size : 0;
            return {
                snapshots: counts[0].c,
                traces: counts[1].c,
                decisions: counts[2].c,
                runs: counts[3].c,
                chatSessions: counts[4].c,
                chatMessages: counts[5].c,
                databaseBytes: size,
                schemaVersion: this._schemaVersion,
                // V1.2: maintenance info
                maintenanceStartedAt: this._maintenanceStartedAt || null,
                lastVacuumAt: this._lastVacuumAt || null,
                lastVacuumSizeBefore: this._lastVacuumSizeBefore || 0,
                lastVacuumSizeAfter: this._lastVacuumSizeAfter || 0,
            };
        } catch (_) {
            return null;
        }
    }

    async close() {
        // V1.2: parar maintenance
        if (this._maintenanceTimer) {
            clearInterval(this._maintenanceTimer);
            this._maintenanceTimer = null;
        }
        if (this.db) {
            try { await this.db.close(); } catch (_) {}
            this.isInitialized = false;
        }
    }
}

export const databaseManager = new DatabaseManager();
