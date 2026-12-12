// src/core/ChatSessionManager.js
// V1.2 — Persistencia de sesiones de chat + screenshots runtime.
//
// CAMBIOS V1.2 (respecto a V1.1):
//   · [NEW] `_onRunCompleted` ya no asume que las screenshots vienen en
//     el evento; si no vienen, las busca en `.aether/screenshots/<runId>/`
//     del proyecto (fuente de verdad en disco). Esto garantiza que los
//     screenshots se adjunten al mensaje incluso si el `runtimeVerification`
//     del evento perdió el array por un fallo upstream.
//   · [NEW] `attachScreenshotsToMessage(sessionId, runId, screenshots, extra)`
//     idempotente: si el mensaje del run ya tiene screenshots con el
//     mismo file, no duplica. Útil para "re-attach" tras reinicios.
//   · [NEW] `getScreenshotsForRun(runId)` — descubre screenshots del run
//     desde disco (todos los proyectos, por si el proyecto cambió).
//     Devuelve array de `{ route, file, bytes, url, path }` listo para
//     render o para zip.
//   · [NEW] `rehydrateSessionsFromDB()` — al arrancar, relee las últimas
//     N sesiones de la DB para que AetherPersona (en server.js) pueda
//     hidratar su historial. Sin esto, el agente "olvidaba" la conversación.
//   · [NEW] `getPersonaHistory(sessionId, { limit })` — devuelve
//     `[{ role, content, at }]` de los últimos N mensajes, listo para
//     `AetherPersona.appendExternalHistory`.
//   · [NEW] `buildVerificationSummary(rv)` — helper para el mensaje
//     del run: incluye `httpChecks`, `errorsCount`, `wasFixed`, duración.
//   · [NEW] `metrics.diskScreenshotLookups` para diagnóstico.
//   · Conservado V1.1: LRU cache, auto-naming, cap por proyecto,
//     associateRun, screenshots en metadata.

import fs from 'fs';
import path from 'path';
import { getSystemCore } from './systemLocator.js';
import { projectManager } from './ProjectManager.js';
import { getHostProjectPath, tuning } from '../config/tuning.js';

const systemCore = new Proxy({}, {
    get: (_target, prop) => {
        const core = getSystemCore();
        const value = core[prop];
        return typeof value === 'function' ? value.bind(core) : value;
    },
});

const MAX_MESSAGES_PER_SESSION = 10000;
const MAX_SESSIONS_PER_PROJECT = 500;
const MAX_MESSAGE_CHARS = 120000;
const MAX_NAME_CHARS = 100;
const CACHE_MAX_SESSIONS = 50;
const REHYDRATE_DEFAULT_LIMIT = 30;

class ChatSessionManager {
    constructor() {
        this._cache = new Map();
        this._runSessionMap = new Map();
        this.metrics = {
            sessionsCreated: 0,
            sessionsDeleted: 0,
            messagesAppended: 0,
            cacheHits: 0,
            cacheMisses: 0,
            cacheEvictions: 0,
            runsAssociated: 0,
            runsReported: 0,
            screenshotsAttached: 0,
            screenshotsSkipped: 0,
            diskScreenshotLookups: 0,
            rehydrations: 0,
        };
        this._initialized = false;
        this._subId = null;
    }

    async initialize() {
        this._initialized = true;
        systemCore.logSystem(
            '💬 ChatSessionManager V1.2 inicializado · screenshots=ON · ' +
            'disk-fallback=ON · persona-hydration=ON'
        );

        try {
            this._subId = systemCore.onEvent((evt) => {
                if (evt?.type === 'coding_run_completed') {
                    this._onRunCompleted(evt.data).catch(() => {});
                }
            });
        } catch (_) {}

        // FIX-Q: forward run events → chat_thinking_step (visible en chat)
        try {
            systemCore.onEvent((evt) => {
                if (!evt || !evt.type) return;
                const _dQ = evt.data || {};
                const _runIdQ = _dQ.runId;
                if (!_runIdQ) return;
                const _sidQ = this._runSessionMap.get(_runIdQ);
                if (!_sidQ) return;
                const _tQ = evt.type;
                const _emitQ = (step, status, label) => {
                    try {
                        systemCore.dispatchEvent('chat_thinking_step', { sessionId: _sidQ, step, status, label });
                    } catch (_) {}
                };
                if (_tQ === 'agent_phase_changed' && _dQ.phase) {
                    _emitQ('phase', 'start', 'Fase: ' + _dQ.phase);
                } else if (_tQ === 'coding_task_classified') {
                    const c = _dQ.classification || {};
                    _emitQ('classify', 'ok', 'Clasificado: ' + (c.kind || '?') + ' · conf=' + Number(c.confidence || 0).toFixed(2));
                } else if (_tQ === 'coding_exploration_done') {
                    _emitQ(
                        'explore',
                        'ok',
                        'Explorados ' + (_dQ.filesFound || 0) + ' archivos' +
                            ((_dQ.contentFilesFound != null
                                && _dQ.contentFilesFound !== _dQ.filesFound)
                                ? ' (' + _dQ.contentFilesFound + ' leídos con contenido)'
                                : '')
                    );
                } else if (_tQ === 'coding_plan_created') {
                    _emitQ('plan', 'ok', 'Plan: ' + (_dQ.stepsCount || 0) + ' pasos · conf=' + Number(_dQ.confidence || 0).toFixed(2));
                } else if (_tQ === 'coding_proposed_fixes_dropped') {
                    _emitQ(
                        'plan',
                        'warn',
                        (_dQ.proposed || 0) + ' propuestos, ' +
                            (_dQ.executed || 0) + ' ejecutados, ' +
                            (_dQ.dropped || 0) + ' descartados'
                    );
                } else if (_tQ === 'coding_replan_inserted') {
                    _emitQ('replan', 'warn', 'Replan: +' + (_dQ.newSteps || 0) + ' pasos tras step ' + ((_dQ.afterStep || 0) + 1));
                } else if (_tQ === 'coding_part_started') {
                    _emitQ('exec', 'start', 'Parte ' + _dQ.index + '/' + _dQ.total + ': ' + (_dQ.partName || ''));
                } else if (_tQ === 'coding_part_completed') {
                    _emitQ('exec', 'ok', 'Parte ' + _dQ.index + '/' + _dQ.total + ' OK' + (_dQ.autoCompleted ? ' (auto)' : ''));
                } else if (_tQ === 'coding_part_failed') {
                    _emitQ('exec', 'warn', 'Parte falló: ' + (_dQ.partName || '') + ' · ' + String(_dQ.reason || '').substring(0, 100));
                } else if (_tQ === 'coding_runtime_autofix_started') {
                    _emitQ('runtime', 'start', 'Auto-fix ' + _dQ.attempt + '/' + _dQ.maxAttempts + ' · ' + (_dQ.errorsCount || 0) + ' errores');
                } else if (_tQ === 'coding_runtime_autofix_succeeded') {
                    _emitQ('runtime', 'ok', 'Auto-fix OK (' + _dQ.attempts + ' intentos)');
                } else if (_tQ === 'coding_runtime_autofix_failed') {
                    _emitQ('runtime', 'error', 'Auto-fix FALLÓ · ' + (_dQ.errorsCount || 0) + ' errores persisten');
                }
            }, { priority: 'low', label: 'ChatSessionManager.thinkingForward' });
        } catch (_) {}

        try {
            await this._ensureDefaultSession();
        } catch (err) {
            systemCore.logSystem(`⚠️ ChatSessionManager default: ${err.message}`, 'warning');
        }
    }

    // ═══════════════════════════════════════════════════════════
    // HELPERS
    // ═══════════════════════════════════════════════════════════

    _currentProjectId() {
        try {
            if (projectManager?.isInitialized?.()) return projectManager.getActiveId();
        } catch (_) {}
        return null;
    }

    _allProjects() {
        const out = [];
        try {
            if (projectManager?.isInitialized?.()) {
                const activeId = projectManager.getActiveId?.();
                const activeRoot = projectManager.getActiveRoot?.();
                if (activeId && activeRoot) out.push({ id: activeId, path: activeRoot });
                for (const p of (projectManager.list?.() || [])) {
                    if (!out.find(x => x.id === p.id)) out.push(p);
                }
            }
        } catch (_) {}
        return out;
    }

    async getOrCreateSessionForProject(projectId) {
        if (!systemCore.database?.isInitialized) return null;
        const pid = projectId !== undefined ? projectId : this._currentProjectId();
        const sessions = await this.listSessions({ projectId: pid, limit: 1 });
        if (sessions.length > 0) return sessions[0];
        return await this.createSession({ projectId: pid, name: 'Conversación inicial' });
    }

    async _ensureDefaultSession() {
        if (!systemCore.database?.isInitialized) return;
        const projectId = this._currentProjectId();
        const sessions = await this.listSessions({ projectId, limit: 1 });
        if (sessions.length === 0) {
            await this.createSession({ projectId, name: 'Conversación inicial' });
        }
    }

    _buildScreenshotsFromRuntime(runId, runtimeVerification) {
        if (!runtimeVerification || !Array.isArray(runtimeVerification.screenshots)) {
            return [];
        }
        const out = [];
        for (const s of runtimeVerification.screenshots) {
            if (!s || !s.file || s.error) continue;
            out.push({
                route: s.route || '/',
                file: s.file,
                bytes: s.bytes || 0,
                url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(s.file)}`,
            });
        }
        return out;
    }

    /**
     * V1.2: descubre screenshots del run desde disco.
     * Busca en todos los proyectos porque el proyecto activo puede haber
     * cambiado desde que se ejecutó el run.
     */
    getScreenshotsForRun(runId) {
        if (!runId || typeof runId !== 'string') return [];
        this.metrics.diskScreenshotLookups++;

        const shotMap = new Map();
        const candidates = this._allProjects();

        for (const p of candidates) {
            if (!p.path) continue;
            const dir = path.join(p.path, '.aether', 'screenshots', runId);
            if (!fs.existsSync(dir)) continue;

            // FIX-MEDIO-2: leer _index.json si existe (routes reales)
            let indexByFile = null;
            try {
                const indexPath = path.join(dir, '_index.json');
                if (fs.existsSync(indexPath)) {
                    const arr = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
                    if (Array.isArray(arr)) {
                        indexByFile = new Map(arr.map(e => [e.file, e.route]));
                    }
                }
            } catch (_) { indexByFile = null; }

            let entries;
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
            catch (_) { continue; }
            for (const entry of entries) {
                if (!entry.isFile()) continue;
                if (!entry.name.toLowerCase().endsWith('.png')) continue;
                if (shotMap.has(entry.name)) continue;
                const filePath = path.join(dir, entry.name);
                let bytes = 0;
                try { bytes = fs.statSync(filePath).size; } catch (_) {}
                const route = (indexByFile && indexByFile.get(entry.name))
                    || (entry.name === 'home.png'
                        ? '/'
                        : '/' + entry.name.replace(/\.png$/i, '').replace(/_/g, '/'));
                shotMap.set(entry.name, {
                    route,
                    file: entry.name,
                    bytes,
                    path: filePath,
                    url: `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(entry.name)}`,
                });
            }
        }

        return [...shotMap.values()];
    }

    buildVerificationSummary(rv) {
        if (!rv) return null;
        return {
            ok: !!rv.ok,
            wasFixed: !!rv.wasFixed,
            errorsCount: rv.errorsCount || 0,
            httpChecks: rv.httpChecks || 0,
            durationMs: rv.durationMs || 0,
        };
    }

    // ═══════════════════════════════════════════════════════════
    // SESIONES
    // ═══════════════════════════════════════════════════════════

    async createSession({ name = null, projectId = null } = {}) {
        if (!systemCore.database?.isInitialized) {
            systemCore.logSystem('⚠️ ChatSessionManager: DB no disponible', 'warning');
            return null;
        }

        const id = `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const now = Date.now();
        const pid = projectId || this._currentProjectId();
        const finalName = String(
            name || `Conversación ${new Date(now).toLocaleString('es')}`
        ).substring(0, MAX_NAME_CHARS);

        try {
            const existing = await this.listSessions({
                projectId: pid,
                limit: MAX_SESSIONS_PER_PROJECT + 1,
            });
            if (existing.length > MAX_SESSIONS_PER_PROJECT) {
                const oldest = existing[existing.length - 1];
                await this.deleteSession(oldest.id).catch(() => {});
            }
        } catch (_) {}

        const session = {
            id, projectId: pid, name: finalName,
            createdAt: now, updatedAt: now,
            messageCount: 0, lastMessagePreview: '',
        };

        try {
            await systemCore.database.db.run(
                `INSERT INTO chat_sessions
                  (id, project_id, name, created_at, updated_at, message_count, metadata)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [id, pid, finalName, now, now, 0, JSON.stringify({})]
            );
        } catch (err) {
            systemCore.logSystem(`ChatSessionManager create error: ${err.message}`, 'warning');
            return null;
        }

        this._cacheSet(id, session, []);
        this.metrics.sessionsCreated++;
        systemCore.dispatchEvent('chat_session_created', {
            sessionId: id, projectId: pid, name: finalName,
        });
        return session;
    }

    async listSessions({ projectId = null, limit = 100, all = false } = {}) {
        if (!systemCore.database?.isInitialized) return [];
        try {
            let rows;
            if (all) {
                rows = await systemCore.database.db.all(
                    `SELECT * FROM chat_sessions ORDER BY updated_at DESC LIMIT ?`,
                    [Math.min(limit, 1000)]
                );
            } else {
                const pid = projectId !== null ? projectId : this._currentProjectId();
                if (pid === null || pid === undefined) {
                    rows = await systemCore.database.db.all(
                        `SELECT * FROM chat_sessions WHERE project_id IS NULL
                         ORDER BY updated_at DESC LIMIT ?`,
                        [Math.min(limit, 1000)]
                    );
                } else {
                    rows = await systemCore.database.db.all(
                        `SELECT * FROM chat_sessions WHERE project_id = ?
                         ORDER BY updated_at DESC LIMIT ?`,
                        [pid, Math.min(limit, 1000)]
                    );
                }
            }
            return rows.map(r => this._rowToSession(r));
        } catch (err) {
            systemCore.logSystem(`ChatSessionManager list error: ${err.message}`, 'warning');
            return [];
        }
    }

    async getSession(sessionId) {
        if (!sessionId) return null;
        const cached = this._cache.get(sessionId);
        if (cached) {
            this.metrics.cacheHits++;
            return cached.session;
        }
        if (!systemCore.database?.isInitialized) return null;
        try {
            const row = await systemCore.database.db.get(
                `SELECT * FROM chat_sessions WHERE id = ?`, [sessionId]
            );
            if (!row) return null;
            const session = this._rowToSession(row);
            this._cacheSet(sessionId, session, []);
            this.metrics.cacheMisses++;
            return session;
        } catch (_) {
            return null;
        }
    }

    async renameSession(sessionId, newName) {
        if (!sessionId || !newName) return null;
        const session = await this.getSession(sessionId);
        if (!session) return null;
        const finalName = String(newName).trim().substring(0, MAX_NAME_CHARS);
        if (!finalName) return null;
        session.name = finalName;
        session.updatedAt = Date.now();
        if (systemCore.database?.isInitialized) {
            try {
                await systemCore.database.db.run(
                    `UPDATE chat_sessions SET name = ?, updated_at = ? WHERE id = ?`,
                    [finalName, session.updatedAt, sessionId]
                );
            } catch (_) {}
        }
        const cached = this._cache.get(sessionId);
        if (cached) cached.session = session;
        systemCore.dispatchEvent('chat_session_renamed', { sessionId, name: finalName });
        return session;
    }

    async deleteSession(sessionId) {
        if (!sessionId) return false;
        const session = await this.getSession(sessionId);
        if (!session) return false;
        if (systemCore.database?.isInitialized) {
            try {
                await systemCore.database.db.run(
                    `DELETE FROM chat_messages WHERE session_id = ?`, [sessionId]
                );
                await systemCore.database.db.run(
                    `DELETE FROM chat_sessions WHERE id = ?`, [sessionId]
                );
            } catch (_) {
                return false;
            }
        }
        this._cache.delete(sessionId);
        this.metrics.sessionsDeleted++;
        systemCore.dispatchEvent('chat_session_deleted', { sessionId });
        return true;
    }

    async clearMessages(sessionId) {
        if (!sessionId) return false;
        const session = await this.getSession(sessionId);
        if (!session) return false;
        if (systemCore.database?.isInitialized) {
            try {
                await systemCore.database.db.run(
                    `DELETE FROM chat_messages WHERE session_id = ?`, [sessionId]
                );
                await systemCore.database.db.run(
                    `UPDATE chat_sessions SET message_count = 0, metadata = '{}', updated_at = ?
                     WHERE id = ?`,
                    [Date.now(), sessionId]
                );
            } catch (_) {
                return false;
            }
        }
        session.messageCount = 0;
        session.lastMessagePreview = '';
        const cached = this._cache.get(sessionId);
        if (cached) cached.messages = [];
        systemCore.dispatchEvent('chat_session_cleared', { sessionId });
        return true;
    }

    async autoNameSession(sessionId, firstUserMessage) {
        const session = await this.getSession(sessionId);
        if (!session) return null;
        if (session.name && !session.name.startsWith('Conversación ')) {
            return session;
        }
        const msg = String(firstUserMessage || '').trim();
        if (!msg) return session;
        const baseName = msg.length > 60 ? msg.substring(0, 60) + '…' : msg;
        return this.renameSession(sessionId, baseName);
    }

    // ═══════════════════════════════════════════════════════════
    // MENSAJES
    // ═══════════════════════════════════════════════════════════

    async getMessages(sessionId, { limit = 500, offset = 0 } = {}) {
        if (!sessionId) return [];
        const cached = this._cache.get(sessionId);
        if (cached && cached.messages.length > 0 && offset === 0) {
            this.metrics.cacheHits++;
            return cached.messages.slice(-limit);
        }
        if (!systemCore.database?.isInitialized) return [];
        try {
            const rows = await systemCore.database.db.all(
                `SELECT * FROM chat_messages WHERE session_id = ?
                 ORDER BY created_at ASC LIMIT ? OFFSET ?`,
                [sessionId, Math.min(limit, 2000), offset]
            );
            const messages = rows.map(r => this._rowToMessage(r));
            if (offset === 0) {
                const s = this._cache.get(sessionId);
                if (s) s.messages = messages;
            }
            this.metrics.cacheMisses++;
            return messages;
        } catch (_) {
            return [];
        }
    }

    async appendMessage(sessionId, { role, content, metadata = {} } = {}) {
        if (!sessionId || !role || typeof content !== 'string') return null;
        const session = await this.getSession(sessionId);
        if (!session) return null;

        let safeContent = content;
        if (safeContent.length > MAX_MESSAGE_CHARS) {
            safeContent = safeContent.substring(0, MAX_MESSAGE_CHARS) + '\n…[truncado]';
        }

        const id = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const now = Date.now();
        const safeMetadata = metadata || {};
        const message = {
            id, sessionId, role, content: safeContent,
            metadata: safeMetadata, createdAt: now,
        };

        if (systemCore.database?.isInitialized) {
            try {
                await systemCore.database.db.run(
                    `INSERT INTO chat_messages
                      (id, session_id, role, content, metadata, created_at)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [id, sessionId, role, safeContent, JSON.stringify(safeMetadata), now]
                );
                const preview = safeContent.substring(0, 200);
                await systemCore.database.db.run(
                    `UPDATE chat_sessions
                     SET updated_at = ?, message_count = message_count + 1,
                         metadata = json_set(COALESCE(metadata, '{}'), '$.lastMessagePreview', ?)
                     WHERE id = ?`,
                    [now, preview, sessionId]
                );

                const cnt = await systemCore.database.db.get(
                    `SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ?`,
                    [sessionId]
                );
                if (cnt && cnt.c > MAX_MESSAGES_PER_SESSION) {
                    const excess = cnt.c - MAX_MESSAGES_PER_SESSION;
                    await systemCore.database.db.run(
                        `DELETE FROM chat_messages WHERE id IN (
                           SELECT id FROM chat_messages WHERE session_id = ?
                           ORDER BY created_at ASC LIMIT ?
                         )`,
                        [sessionId, excess]
                    );
                }
            } catch (err) {
                systemCore.logSystem(`appendMessage error: ${err.message}`, 'warning');
                return null;
            }
        }

        session.messageCount++;
        session.updatedAt = now;
        session.lastMessagePreview = safeContent.substring(0, 200);

        const cached = this._cache.get(sessionId);
        if (cached) {
            cached.messages.push(message);
            if (cached.messages.length > MAX_MESSAGES_PER_SESSION) cached.messages.shift();
        }

        this.metrics.messagesAppended++;
        const screenshotsForEvent = Array.isArray(safeMetadata.screenshots)
            ? safeMetadata.screenshots
            : [];
        systemCore.dispatchEvent('chat_message_saved', {
            sessionId,
            messageId: id,
            role,
            preview: safeContent.substring(0, 100),
            metadata: safeMetadata,
            screenshots: screenshotsForEvent,
        });
        return message;
    }

    // ═══════════════════════════════════════════════════════════
    // ASOCIACIÓN CON RUNS + SCREENSHOTS
    // ═══════════════════════════════════════════════════════════

    associateRun(runId, sessionId) {
        if (!runId || !sessionId) return;
        this._runSessionMap.set(runId, sessionId);
        try {
            const db = systemCore.database;
            if (db?.isInitialized && db.db) {
                db.db.run(
                    `UPDATE agent_runs SET resolution = json_set(
                        COALESCE(resolution, '{}'),
                        '$.chatSessionId', ?
                     ) WHERE run_id = ?`,
                    [sessionId, runId]
                ).catch(err => {
                    systemCore.logSystem(`ChatSessionManager associateRun persist: ${err.message}`, 'warning');
                });
            }
        } catch (err) {
            systemCore.logSystem(`ChatSessionManager associateRun persist: ${err.message}`, 'warning');
        }
        this.metrics.runsAssociated++;
        if (this._runSessionMap.size > 1000) {
            const firstKey = this._runSessionMap.keys().next().value;
            if (firstKey) this._runSessionMap.delete(firstKey);
        }
    }

    async _onRunCompleted(data) {
        if (!data?.runId) return;
        let sessionId = this._runSessionMap.get(data.runId);
        if (!sessionId && systemCore.database?.isInitialized && systemCore.database.db) {
            try {
                const row = await systemCore.database.db.get(
                    `SELECT json_extract(resolution, '$.chatSessionId') AS sid
                     FROM agent_runs WHERE run_id = ?`,
                    [data.runId]
                );
                sessionId = row?.sid || null;
            } catch (err) {
                systemCore.logSystem(`ChatSessionManager run session lookup: ${err.message}`, 'warning');
            }
        }
        if (!sessionId) return;
        this._runSessionMap.delete(data.runId);
        this.metrics.runsReported++;

        const status = data.status || 'unknown';
        const emoji = (status === 'success' || status === 'success_with_warnings') ? '✅'
                    : status === 'failed' ? '❌'
                    : '⚠️';
        const dur = data.durationMs ? ` · ${(data.durationMs / 1000).toFixed(1)}s` : '';
        const files = data.filesChanged ? ` · ${data.filesChanged} archivo(s)` : '';
        const parts = data.partsTotal
            ? ` · partes ${data.partsCompleted || 0}/${data.partsTotal}`
            : '';
        const failures = data.partsFailed ? ` · ${data.partsFailed} fallidas` : '';
        const truncated = data.truncatedParts ? ` · ${data.truncatedParts} truncadas` : '';

        let msg = `${emoji} Run ${data.runId} finalizado: ${status}${dur}${files}${parts}${failures}${truncated}`;

        if (status === 'success' || status === 'success_with_warnings') {
            try {
                const runProject = data.projectId ? projectManager.get?.(data.projectId) : null;
                const projectRoot = runProject?.path
                    || (!data.projectId && projectManager.isInitialized?.()
                        ? projectManager.getActiveRoot()
                        : null);
                const hostProjectRoot = projectRoot ? getHostProjectPath(projectRoot) : null;
                if (hostProjectRoot) {
                    const portStart = tuning('sandbox.projectPortRangeStart', 3001);
                    const portEnd = tuning('sandbox.projectPortRangeEnd', 3006);
                    msg += `\n\n📂 **Proyecto en:** \`${hostProjectRoot}\`\n`;
                    msg += '▶️ **Para arrancarlo en tu host:**\n';
                    msg += `\`\`\`\ncd "${hostProjectRoot}"\nnpm install\nnpm run dev\n\`\`\`\n`;
                    msg += `_Puerto por defecto: ${portStart} (si está ocupado, usa ${portStart}-${portEnd})._`;
                }
            } catch (err) {
                systemCore.logSystem(
                    `ChatSessionManager start command hint: ${err.message}`,
                    'warning'
                );
            }
        }

        // V1.2: screenshots — del evento O del disco (fallback)
        let screenshots = this._buildScreenshotsFromRuntime(data.runId, data.runtimeVerification);
        if (screenshots.length === 0) {
            screenshots = this.getScreenshotsForRun(data.runId).map(s => ({
                route: s.route,
                file: s.file,
                bytes: s.bytes,
                url: s.url,
            }));
        }

        const rv = data.runtimeVerification || null;
        const verifSummary = this.buildVerificationSummary(rv);

        if (screenshots.length > 0) {
            msg += `\n\n📸 ${screenshots.length} captura(s) del proyecto generadas.`;
        }

        if (rv && rv.ok === false) {
            msg += `\n\n⚠️ Verificación runtime falló: ${rv.errorsCount || 0} error(es).`;
        } else if (rv && rv.wasFixed) {
            msg += `\n\n🔧 Runtime auto-fixed tras los intentos del planner.`;
        } else if (verifSummary && verifSummary.ok && verifSummary.httpChecks > 0) {
            msg += `\n\n✅ Runtime verificado (${verifSummary.httpChecks} rutas OK).`;
        }

        if (screenshots.length > 0) {
            this.metrics.screenshotsAttached += screenshots.length;
        }

        await this.appendMessage(sessionId, {
            role: 'assistant',
            content: msg,
            metadata: {
                runId: data.runId,
                status,
                durationMs: data.durationMs || 0,
                filesChanged: data.filesChanged || 0,
                type: 'run_completed',
                screenshots,
                runtimeVerification: verifSummary,
            },
        }).catch(() => {});

        // BUG5: el run terminó → el chat deja de "pensar".
        try {
            systemCore.dispatchEvent('chat_thinking_end', { sessionId });
        } catch (_) {}
    }

    /**
     * V1.2: re-attach idempotente. Si el run ya está reportado, no duplica.
     * Útil para hidratar sesiones antiguas o si el auto-report falló.
     */
    async attachScreenshotsToMessage(sessionId, runId, screenshots, extra = {}) {
        if (!sessionId || !runId) return null;

        const existing = await this.getMessages(sessionId, { limit: 500 });
        const existingMsg = existing.find(m =>
            m.metadata?.runId === runId && m.metadata?.type === 'run_completed'
        );

        let shots = Array.isArray(screenshots)
            ? screenshots.filter(s => s && s.file).map(s => ({
                route: s.route || '/',
                file: s.file,
                bytes: s.bytes || 0,
                url: s.url || `/api/runs/${encodeURIComponent(runId)}/screenshots/${encodeURIComponent(s.file)}`,
            }))
            : [];

        if (shots.length === 0) {
            shots = this.getScreenshotsForRun(runId).map(s => ({
                route: s.route,
                file: s.file,
                bytes: s.bytes,
                url: s.url,
            }));
        }

        if (existingMsg) {
            const prevFiles = new Set(
                (existingMsg.metadata?.screenshots || []).map(s => s.file)
            );
            const newShots = shots.filter(s => !prevFiles.has(s.file));
            if (newShots.length === 0) {
                this.metrics.screenshotsSkipped += shots.length;
                return existingMsg;
            }
            this.metrics.screenshotsSkipped += shots.length - newShots.length;
        }

        const text = extra.text
            || (shots.length > 0
                ? `📸 ${shots.length} captura(s) del run ${runId}:`
                : `Run ${runId} sin capturas disponibles.`);

        return this.appendMessage(sessionId, {
            role: 'assistant',
            content: text,
            metadata: {
                runId,
                type: 'run_completed',
                screenshots: shots,
                ...extra.metadata,
            },
        });
    }

    // ═══════════════════════════════════════════════════════════
    // PERSONA HYDRATION (V1.2)
    // ═══════════════════════════════════════════════════════════

    /**
     * Devuelve los últimos N mensajes de una sesión en formato
     * `[{ role, content, at }]` listo para `AetherPersona.appendExternalHistory`.
     * Solo incluye 'user' y 'assistant' (no system).
     */
    async getPersonaHistory(sessionId, { limit = 30 } = {}) {
        if (!sessionId) return [];
        const messages = await this.getMessages(sessionId, { limit });
        const out = [];
        for (const m of messages) {
            if (m.role !== 'user' && m.role !== 'assistant') continue;
            out.push({
                role: m.role,
                content: m.content,
                at: m.createdAt,
            });
        }
        // FIX-BUG18: los hechos persistidos NO pertenecen al historial de
        // conversación. Se inyectan en AetherPersona.reply() como
        // [SISTEMA — MEMORIA], que sí llega al LLM. Aquí solo devolvemos
        // user/assistant, respetando el contrato documentado.
        return out;
    }

    /**
     * Relee las últimas N sesiones de la DB para que AetherPersona
     * pueda hidratarse. Devuelve un Map<sessionId, [{role, content, at}]>.
     */
    async rehydrateSessionsFromDB({ limit = 10, messagesPerSession = REHYDRATE_DEFAULT_LIMIT } = {}) {
        const out = new Map();
        if (!systemCore.database?.isInitialized) return out;

        try {
            const sessions = await this.listSessions({ limit });
            for (const s of sessions) {
                const history = await this.getPersonaHistory(s.id, {
                    limit: messagesPerSession,
                });
                if (history.length > 0) {
                    out.set(s.id, history);
                    this.metrics.rehydrations++;
                }
            }
        } catch (_) {}

        return out;
    }

    // ═══════════════════════════════════════════════════════════
    // INTERNOS
    // ═══════════════════════════════════════════════════════════

    _rowToSession(row) {
        let metadata = {};
        try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch (_) {}
        return {
            id: row.id,
            projectId: row.project_id,
            name: row.name,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            messageCount: row.message_count,
            lastMessagePreview: metadata.lastMessagePreview || '',
        };
    }

    _rowToMessage(row) {
        let metadata = {};
        try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch (_) {}
        return {
            id: row.id,
            sessionId: row.session_id,
            role: row.role,
            content: row.content,
            metadata,
            createdAt: row.created_at,
        };
    }

    _cacheSet(sessionId, session, messages) {
        this._cache.set(sessionId, { session, messages });
        if (this._cache.size > CACHE_MAX_SESSIONS) {
            const oldest = [...this._cache.entries()]
                .sort((a, b) => a[1].session.updatedAt - b[1].session.updatedAt)[0];
            if (oldest && oldest[0] !== sessionId) {
                this._cache.delete(oldest[0]);
                this.metrics.cacheEvictions++;
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            initialized: this._initialized,
            cachedSessions: this._cache.size,
            pendingRunAssociations: this._runSessionMap.size,
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this._cache.clear();
        this._runSessionMap.clear();
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}

    emergencyProtocol() {
        this._cache.clear();
        this._runSessionMap.clear();
    }
}

export const chatSessionManager = new ChatSessionManager();
