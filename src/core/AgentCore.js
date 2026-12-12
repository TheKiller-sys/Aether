// src/core/AgentCore.js
// V1.4 — Núcleo del agente. Multi-proyecto + multi-sesión + cwd dinámico.
//
// CAMBIOS V1.4 (respecto a V1.3):
//   · [NEW] `chatSessionManager` en initOrder (después de projectMemory).
//     Persiste sesiones y mensajes de chat en SQLite. Necesita
//     projectManager para etiquetar sesiones con projectId.
//   · Auto-registro defensivo en initializeSystem().
//   · Conservado de V1.3: projectManager primero, cwd dinámico,
//     getActiveProjectRoot(), _registerProjectEvents(), _stateCache TTL.

import { TUNING, tuning } from '../config/tuning.js';
import { eventBus } from './EventBus.js';
import { blackboard } from './Blackboard.js';
import { reasoningTrace } from './ReasoningTrace.js';
import { projectManager } from './ProjectManager.js';
import { terminalManager } from './TerminalManager.js';
import { chatSessionManager } from './ChatSessionManager.js';
import { setSystemCore } from './systemLocator.js';

const MODULE_INIT_TIMEOUT_MS = 15000;

export class AgentCore {
    constructor() {
        this.modules = new Map();
        this.isRunning = false;
        this.initialized = false;
        this.initDiagnostics = null;

        this.systemTime = 0;
        this.cycleCount = 0;
        this._bootedAt = Date.now();

        this.eventBus = eventBus;
        this.blackboard = blackboard;
        this.reasoningTrace = reasoningTrace;

        this.database = null;

        this.eventListeners = [];
        this.eventHistory = [];
        this.systemLogs = [];
        this.stderrLogs = [];
        this._stderrCaptureInstalled = false;

        this._pendingPersists = new Map();
        this._lastPersistFlushAt = 0;

        this._stateCache = null;
        this._stateCacheAt = 0;
        this._stateCacheTTL = 200;

        this._projectSwitchSub = null;
        this._lastKnownProjectId = null;

        this.systemState = {
            busy: false,
            currentRunId: null,
            phase: 'idle',
            cwd: null, // se computa dinámicamente
            lastError: null,
            lastRunAt: null,
        };

        this.initOrder = [
            // Infraestructura
            'eventBus',
            'blackboard',
            'reasoningTrace',

            // V1.3: projectManager PRIMERO — es la base del sandbox
            'projectManager',
            'terminalManager',

            // Conocimiento del proyecto
            'projectMemory',
            // V1.4: chat sessions (necesita projectManager para projectId)
            'chatSessionManager',
            'codeSymbolLayer',
            'dependencyGraph',
            'contextWindow',

            // Registro de tools y clasificador
            'codingToolRegistry',
            'taskClassifier',

            // Planificación y verificación
            'editPlanner',
            'editVerifier',

            // Architect antes del loop (el loop lo consulta en run())
            'projectArchitect',

            // Bucle de trabajo
            'codingLoop',
            'aetherAgent',

            // Crítica
            'proactiveCritic',
            'selfCritic',

            // Persistencia
            'yoPersistence',
        ];
    }

    // ═══════════════════════════════════════════════════════════
    // REGISTRO E INICIALIZACIÓN
    // ═══════════════════════════════════════════════════════════

    registerModule(name, module) {
        if (!name || !module) return null;
        if (this.modules.has(name)) {
            this.logSystem(`⚠️ Módulo duplicado: ${name}`, 'warning');
        }
        this.modules.set(name, module);
        return module;
    }

    setDatabase(database) {
        this.database = database;
    }

    async initializeSystem(characterConfig = {}) {
        this.logSystem(
            `⚙️ AgentCore V1.4 inicializando · ` +
            `workspace=${tuning('sandbox.workspaceRoot')} · ` +
            `${this.initOrder.length} módulos`
        );

        if (!this.modules.has('eventBus')) this.registerModule('eventBus', this.eventBus);
        if (!this.modules.has('blackboard')) this.registerModule('blackboard', this.blackboard);
        if (!this.modules.has('reasoningTrace')) this.registerModule('reasoningTrace', this.reasoningTrace);
        if (!this.modules.has('projectManager')) this.registerModule('projectManager', projectManager);
        if (!this.modules.has('chatSessionManager')) this.registerModule('chatSessionManager', chatSessionManager);

        const failedModules = [];
        const missing = this.initOrder.filter(n => !this.modules.has(n));
        if (missing.length > 0) {
            this.logSystem(`Módulos faltantes: ${missing.join(', ')}`, 'warning');
        }

        for (const name of this.initOrder) {
            const mod = this.modules.get(name);
            if (!mod || typeof mod.initialize !== 'function') continue;

            const t0 = Date.now();
            try {
                await this._withTimeout(
                    Promise.resolve(mod.initialize(characterConfig)),
                    MODULE_INIT_TIMEOUT_MS,
                    name
                );
                const dt = Date.now() - t0;
                if (dt > 1000) {
                    this.logSystem(`⏱️ ${name} inicializado en ${dt}ms`);
                }
            } catch (err) {
                failedModules.push({ name, error: err.message });
                this.logSystem(`❌ Error inicializando "${name}": ${err.message}`, 'error');
            }
        }

        // Registrar cwd tras init de projectManager
        this._refreshCwd();

        // Suscribirse a cambios de proyecto (defensa en profundidad)
        this._registerProjectEvents();

        this.initialized = true;
        this.isRunning = failedModules.length === 0;
        this.initDiagnostics = {
            missing: missing.slice(),
            failed: failedModules.slice(),
            ok: missing.length === 0 && failedModules.length === 0,
            at: Date.now(),
        };
        if (failedModules.length > 0) {
            this.logSystem(
                `⚠️ AgentCore iniciado DEGRADADO: ${failedModules.length} módulo(s) fallido(s): ` +
                failedModules.map(f => f.name).join(', '),
                'error'
            );
        }
        this._lastPersistFlushAt = Date.now();
        this._lastKnownProjectId = this._getActiveProjectId();

        this.dispatchEvent('agent_initialized', {
            modules: [...this.modules.keys()],
            cwd: this._computeCwd(),
            activeProjectId: this._lastKnownProjectId,
            bootedAt: this._bootedAt,
        });

        this.logSystem(
            `${this.isRunning ? '✅ AgentCore listo' : '⚠️ AgentCore iniciado DEGRADADO'} · ` +
            `${this.modules.size} módulos · proyecto activo: ${this._lastKnownProjectId || 'ninguno'}`
        );
        return true;
    }

    _withTimeout(promise, ms, label) {
        return Promise.race([
            promise,
            new Promise((_, reject) =>
                setTimeout(
                    () => reject(new Error(`init timeout (${ms}ms) en ${label}`)),
                    ms
                ).unref?.()
            ),
        ]);
    }

    _registerProjectEvents() {
        try {
            this.eventBus.on('project_switched', (evt) => {
                try {
                    const newId = evt?.data?.projectId;
                    if (newId && newId !== this._lastKnownProjectId) {
                        this.logSystem(`📦 Proyecto cambiado: ${this._lastKnownProjectId} → ${newId}`);
                        this._lastKnownProjectId = newId;
                        this._refreshCwd();
                    }
                } catch (_) {}
            }, { priority: 'high', label: 'AgentCore' });
        } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════
    // CWD DINÁMICO
    // ═══════════════════════════════════════════════════════════

    _computeCwd() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveRoot();
            }
        } catch (_) {}
        return tuning('sandbox.workspaceRoot', './workspace');
    }

    _refreshCwd() {
        this.systemState.cwd = this._computeCwd();
        this._stateCache = null;
    }

    _getActiveProjectId() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveId();
            }
        } catch (_) {}
        return null;
    }

    getActiveProjectRoot() {
        return this._computeCwd();
    }

    getActiveProject() {
        try {
            if (projectManager && projectManager.isInitialized?.()) {
                return projectManager.getActiveProject();
            }
        } catch (_) {}
        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // BUCLE PRINCIPAL
    // ═══════════════════════════════════════════════════════════

    update(deltaTime) {
        if (!this.isRunning) return;
        this.systemTime += deltaTime;
        this.cycleCount++;
        this._stateCache = null;

        for (const [name, mod] of this.modules) {
            if (!mod || mod._architecturallyDisabled) continue;
            if (typeof mod.update !== 'function') continue;
            try {
                mod.update(null, deltaTime);
            } catch (err) {
                this.logSystem(`update ${name}: ${err.message}`, 'warning');
            }
        }

        const now = Date.now();
        if (now - this._lastPersistFlushAt >= tuning('persistFlushIntervalMs', 30000)) {
            this._lastPersistFlushAt = now;
            this.flushPendingPersistence().catch(() => {});
        }
    }

    updateSlow(deltaTime) {
        if (!this.isRunning) return;
        for (const [name, mod] of this.modules) {
            if (!mod || mod._architecturallyDisabled) continue;
            if (typeof mod.updateSlow === 'function') {
                try { mod.updateSlow(null, deltaTime); }
                catch (_) {}
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // EVENTOS
    // ═══════════════════════════════════════════════════════════

    onEvent(callback) {
        if (typeof callback !== 'function') return null;
        if (this.eventBus && typeof this.eventBus.on === 'function') {
            try {
                return this.eventBus.on('*', callback, { priority: 'low' });
            } catch (err) {
                this.logSystem(`onEvent bus fallback: ${err.message}`, 'warning');
            }
        }
        this.eventListeners.push(callback);
        return null;
    }

    offEvent(subscriptionIdOrCallback) {
        if (subscriptionIdOrCallback == null) return false;
        if (typeof subscriptionIdOrCallback === 'number') {
            try { return this.eventBus.off(subscriptionIdOrCallback); }
            catch (_) { return false; }
        }
        const idx = this.eventListeners.indexOf(subscriptionIdOrCallback);
        if (idx >= 0) {
            this.eventListeners.splice(idx, 1);
            return true;
        }
        return false;
    }

    dispatchEvent(type, data = {}) {
        const payload = {
            type,
            data,
            simTime: this.systemTime,
            wallTime: Date.now(),
        };

        let busOk = false;
        if (this.eventBus && typeof this.eventBus.emit === 'function') {
            try {
                this.eventBus.emit(type, data, { simTime: this.systemTime });
                busOk = true;
            } catch (err) {
                this.logSystem(`dispatchEvent bus: ${err.message}`, 'warning');
            }
        }

        if (!busOk) {
            for (const cb of this.eventListeners) {
                try { cb(payload); }
                catch (err) { console.error('❌ listener:', err); }
            }
        }

        this.eventHistory.push(payload);
        if (this.eventHistory.length > 500) this.eventHistory.shift();
    }

    // ═══════════════════════════════════════════════════════════
    // PERSISTENCIA
    // ═══════════════════════════════════════════════════════════

    queuePersistence(moduleName, fn) {
        if (typeof fn !== 'function') return;
        if (!this._pendingPersists.has(moduleName)) {
            this._pendingPersists.set(moduleName, []);
        }
        this._pendingPersists.get(moduleName).push(fn);
        if (this._pendingPersists.get(moduleName).length > 200) {
            this._pendingPersists.get(moduleName).shift();
        }
    }

    async flushPendingPersistence() {
        if (!this.database?.isInitialized) {
            this._pendingPersists.clear();
            return;
        }
        const snapshot = new Map();
        for (const [name, arr] of this._pendingPersists) {
            const fns = arr.splice(0);
            if (fns.length > 0) snapshot.set(name, fns);
        }
        for (const [name, fns] of snapshot) {
            for (const fn of fns) {
                try { await fn(); }
                catch (err) {
                    this.logSystem(`persist ${name}: ${err.message}`, 'warning');
                }
            }
        }
    }

    // ═══════════════════════════════════════════════════════════
    // ESTADO
    // ═══════════════════════════════════════════════════════════

    getState() {
        const now = Date.now();
        if (this._stateCache && (now - this._stateCacheAt) < this._stateCacheTTL) {
            return this._stateCache;
        }
        const modulesState = {};
        for (const [name, mod] of this.modules) {
            if (!mod || typeof mod.getState !== 'function') continue;
            try { modulesState[name] = mod.getState(); }
            catch (_) {}
        }

        const projectInfo = this.getActiveProject();

        this._stateCache = {
            initialized: this.initialized,
            running: this.isRunning,
            systemTime: this.systemTime,
            cycleCount: this.cycleCount,
            bootedAt: this._bootedAt,
            systemState: {
                ...this.systemState,
                cwd: this._computeCwd(),
            },
            project: projectInfo ? {
                id: projectInfo.id,
                name: projectInfo.name,
                path: projectInfo.path,
                mode: projectManager.getMode?.() || 'unknown',
            } : null,
            modules: modulesState,
            timestamp: now,
        };
        this._stateCacheAt = now;
        return this._stateCache;
    }

    getMetrics() {
        return {
            cycleCount: this.cycleCount,
            systemTime: this.systemTime,
            modules: [...this.modules.keys()],
            pendingPersists: [...this._pendingPersists.values()].reduce((s, a) => s + a.length, 0),
            eventListeners: this.eventListeners.length,
            busCatchAll: this.eventBus?.catchAll?.length ?? 0,
            eventHistory: this.eventHistory.length,
            cwd: this._computeCwd(),
            activeProjectId: this._getActiveProjectId(),
            busy: this.systemState.busy,
            currentRunId: this.systemState.currentRunId,
            phase: this.systemState.phase,
            timestamp: Date.now(),
        };
    }

    exportSystemData() {
        const modules = {};
        for (const [name, mod] of this.modules) {
            if (mod && typeof mod.exportData === 'function') {
                try { modules[name] = mod.exportData(); }
                catch (_) {}
            }
        }
        return {
            version: '1.4.0',
            timestamp: Date.now(),
            bootedAt: this._bootedAt,
            systemTime: this.systemTime,
            cycleCount: this.cycleCount,
            systemState: { ...this.systemState, cwd: this._computeCwd() },
            activeProjectId: this._getActiveProjectId(),
            modules,
        };
    }

    exportData() { return this.exportSystemData(); }

    resetSystem() {
        this.isRunning = false;
        for (const [, mod] of this.modules) {
            if (mod && typeof mod.reset === 'function') {
                try { mod.reset(); } catch (_) {}
            }
        }
        this.systemTime = 0;
        this.cycleCount = 0;
        this._pendingPersists.clear();
        this.eventHistory.length = 0;
        this.eventListeners.length = 0;
        this._stateCache = null;
        this.systemState = {
            busy: false, currentRunId: null, phase: 'idle',
            cwd: this._computeCwd(), lastError: null, lastRunAt: null,
        };
        this.isRunning = true;
        this.logSystem('Sistema reiniciado');
    }

    reset() { this.resetSystem(); }

    // ═══════════════════════════════════════════════════════════
    // UTILIDADES
    // ═══════════════════════════════════════════════════════════

    setPhase(phase, runId = null) {
        this.systemState.phase = phase;
        this.systemState.busy = phase !== 'idle';
        this.systemState.currentRunId = runId;
        this.dispatchEvent('agent_phase_changed', { phase, runId });
    }

    logSystem(message, type = 'info') {
        this.systemLogs.push({ at: Date.now(), type, message: String(message) });
        if (this.systemLogs.length > 500) this.systemLogs.shift();
        const prefix = type === 'error' ? '❌'
                     : type === 'warning' ? '⚠️'
                     : type === 'success' ? '✅' : '📌';
        const shouldLog = type !== 'info' || process.env.VERBOSE_LOGS === 'true';
        if (shouldLog) {
            const ts = new Date().toLocaleTimeString();
            console.log(`${prefix} [${ts}] ${message}`);
        }
    }

    getLogs(limit = 100, type = null) {
        const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
        const entries = type
            ? this.systemLogs.filter(entry => entry.type === type)
            : this.systemLogs;
        return entries.slice(-safeLimit);
    }

    captureStderr() {
        if (this._stderrCaptureInstalled) return;
        this._stderrCaptureInstalled = true;
        const originalWrite = process.stderr.write;
        const logs = this.stderrLogs;
        process.stderr.write = function (chunk, ...args) {
            logs.push(String(chunk));
            if (logs.length > 300) logs.shift();
            return originalWrite.call(process.stderr, chunk, ...args);
        };
    }

    getStderrLogs(limit = 100) {
        const safeLimit = Math.min(300, Math.max(1, Math.trunc(Number(limit) || 100)));
        return this.stderrLogs.slice(-safeLimit);
    }
}

export const systemCore = new AgentCore();
setSystemCore(systemCore);
export const brain = systemCore;

try { globalThis.__cerebroSystemCore = systemCore; } catch (_) {}
