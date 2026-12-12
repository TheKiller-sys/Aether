// src/core/ProjectManager.js
// V1.4.1 — Fix ESM: elimina `require('os')` (rompía en Render/Node 20).
//
// CAMBIOS V1.4.1 (respecto a V1.4):
//   · [FIX CRÍTICO] `_tryAcquireLock()` usaba `require('os').hostname?.()`
//     para escribir el `hostname` del lock. En ESM, `require` no existe
//     → `ReferenceError: require is not defined` → `_migrateLegacyLayout`
//     fallaba → `_initializeMultiMode` fallaba → ProjectManager quedaba
//     sin inicializar → CodingLoop no podía correr.
//     Ahora se importa `os` arriba y se usa `os.hostname()`.
//   · Conservado V1.4: lock TTL + reclaim de huérfanos + heartbeat +
//     wx atómico + probes de escritura + state file atómico + migración
//     legacy + create con manifest + .trash soft-delete.

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import os from 'os';                     // ← V1.4.1: FIX (antes require('os'))
import { tuning } from '../config/tuning.js';
import { resolveWorkspaceRoot } from '../config/tuning/env.js';

const PROJECT_STATE_VERSION = '1.4.1';
const PROJECT_FILE = 'project.json';
const STATE_FILE = '.project-state.json';
const PROJECTS_DIR = 'projects';
const MIGRATION_LOCK = '.migration-lock';
const MAX_PROJECTS = 500;
const MAX_NAME_LENGTH = 100;
const MAX_DESC_LENGTH = 500;

// Lock TTL y heartbeat
const LOCK_STALE_MS = 5 * 60 * 1000;        // 5 min sin heartbeat → huérfano
const LOCK_HEARTBEAT_MS = 30 * 1000;        // reescribir cada 30s
const LOCK_HEARTBEAT_STALE_MS = 90 * 1000;  // heartbeat > 90s → huérfano

const RESERVED_IDS = new Set(['projects', 'migrating', '.trash']);

function _slugify(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .substring(0, 60);
}

function _newId(name) {
    const slug = _slugify(name) || 'project';
    const suffix = crypto.randomBytes(3).toString('hex');
    return `${slug}-${suffix}`;
}

/**
 * Comprueba si un PID existe sin lanzar.
 */
function _safePidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '📦';
    console.log(`${prefix} [migration] ${msg}`);
}

export class ProjectManager {
    constructor() {
        this.mode = 'multi';
        this.workspaceRoot = null;
        this.projectsDir = null;
        this.stateFile = null;
        this.projects = new Map();
        this.activeId = null;
        this.adoptedByPath = new Map();
        this.workingPaths = new Map();
        this.workspaceProjectsFile = null;

        this.metrics = {
            projectsCreated: 0,
            projectsDeleted: 0,
            activations: 0,
            migrations: 0,
            migrationsSkippedByLock: 0,
            migrationsReclaimed: 0,
            locksCleaned: 0,
            heartbeatWrites: 0,
            errors: 0,
            scans: 0,
            probesOk: 0,
            probesFailed: 0,
            manifestsCreated: 0,
            manifestsLoaded: 0,
        };

        this._initialized = false;
        this._ready = false;
        this._lastProbeResult = null;
        this._heartbeatTimer = null;
    }

    // ═══════════════════════════════════════════════════════════
    // INICIALIZACIÓN
    // ═══════════════════════════════════════════════════════════

    async initialize() {
        const envProjectRoot = process.env.AGENT_PROJECT_ROOT;
        const envWorkspaceRoot = process.env.AGENT_WORKSPACE_ROOT;

        if (envProjectRoot && !envWorkspaceRoot) {
            return this._initializeSingleMode(envProjectRoot);
        }
        return this._initializeMultiMode(envWorkspaceRoot);
    }

    async _initializeSingleMode(envProjectRoot) {
        this.mode = 'single';
        this.workspaceRoot = path.resolve(envProjectRoot);
        this.projectsDir = null;
        this.stateFile = null;

        try {
            if (!fs.existsSync(this.workspaceRoot)) {
                fs.mkdirSync(this.workspaceRoot, { recursive: true });
            }
        } catch (err) {
            throw new Error(
                `AGENT_PROJECT_ROOT no existe y no pude crearlo: ${this.workspaceRoot} (${err.message})`
            );
        }

        this._probeWritePermissions(this.workspaceRoot, 'single-workspace');

        const now = Date.now();
        const project = {
            id: 'legacy',
            name: path.basename(this.workspaceRoot) || 'project',
            description: 'Legacy single-project mode',
            path: this.workspaceRoot,
            createdAt: now,
            updatedAt: now,
            isDefault: true,
            isLegacy: true,
        };
        this.projects.set('legacy', project);
        this.activeId = 'legacy';

        this._initialized = true;
        this._ready = true;
        console.log(`📦 ProjectManager V1.4.1 · MODO SINGLE · ${this.workspaceRoot} · write OK`);
        return true;
    }

    async _initializeMultiMode(envWorkspaceRoot) {
        this.mode = 'multi';
        this.workspaceRoot = envWorkspaceRoot
            ? path.resolve(envWorkspaceRoot)
            : resolveWorkspaceRoot();
        this.projectsDir = path.join(this.workspaceRoot, PROJECTS_DIR);
        this.stateFile = path.join(this.workspaceRoot, STATE_FILE);
        this.workspaceProjectsFile = path.join(this.workspaceRoot, '.workspace-projects.json');

        try {
            if (!fs.existsSync(this.workspaceRoot)) {
                fs.mkdirSync(this.workspaceRoot, { recursive: true });
            }
        } catch (err) {
            throw new Error(`No pude crear workspaceRoot ${this.workspaceRoot}: ${err.message}`);
        }

        this._probeWritePermissions(this.workspaceRoot, 'multi-workspace');

        if (!fs.existsSync(this.projectsDir)) {
            fs.mkdirSync(this.projectsDir, { recursive: true });
        }

        this._probeWritePermissions(this.projectsDir, 'multi-projects-dir');

        await this._scanProjects();
        await this._loadAdoptedProjects();
        await this._loadState();

        if (!this.activeId || !this.projects.has(this.activeId)) {
            if (this.projects.has('default')) {
                this.activeId = 'default';
            } else {
                await this._createDefaultProject();
                this.activeId = 'default';
            }
        }

        const activeRoot = this.projects.get(this.activeId)?.path;
        if (activeRoot) {
            this._probeWritePermissions(activeRoot, `active-project:${this.activeId}`);
        }

        await this._saveState();

        this._initialized = true;
        this._ready = true;
        console.log(
            `📦 ProjectManager V1.4.1 · MODO MULTI · ` +
            `${this.projects.size} proyectos · activo=${this.activeId} · ` +
            `root=${this.workspaceRoot} · write OK`
        );
        return true;
    }

    // ═══════════════════════════════════════════════════════════
    // PROBE DE ESCRITURA
    // ═══════════════════════════════════════════════════════════

    _probeWritePermissions(dir, label) {
        if (!dir) {
            throw new Error(`[${label}] dir vacío en _probeWritePermissions`);
        }

        const probeName = `.write-probe-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const probeFile = path.join(dir, probeName);
        const content = `ok-${Date.now()}`;

        const t0 = Date.now();
        let stage = 'write';

        try {
            fs.writeFileSync(probeFile, content, 'utf8');

            stage = 'read';
            const readBack = fs.readFileSync(probeFile, 'utf8');
            if (readBack !== content) {
                throw Object.assign(
                    new Error(`lectura inconsistente: esperaba "${content}", got "${readBack}"`),
                    { code: 'EREADBACK' }
                );
            }

            stage = 'unlink';
            fs.unlinkSync(probeFile);

            this.metrics.probesOk++;
            this._lastProbeResult = {
                dir, label, ok: true,
                durationMs: Date.now() - t0, at: Date.now(),
            };
            return true;
        } catch (err) {
            try { fs.unlinkSync(probeFile); } catch (_) {}

            this.metrics.probesFailed++;
            this.metrics.errors++;
            const code = err.code || 'UNKNOWN';
            const category =
                code === 'EACCES'  ? 'permiso denegado'
                : code === 'EPERM'   ? 'operación no permitida'
                : code === 'EROFS'   ? 'filesystem de solo lectura'
                : code === 'ENOSPC'  ? 'disco lleno'
                : code === 'EDQUOT'  ? 'cuota de disco excedida'
                : code === 'ENOENT'  ? 'directorio no existe'
                : code === 'ENOTDIR' ? 'el path no es un directorio'
                : code === 'EREADBACK' ? 'lectura de vuelta inconsistente'
                : 'error desconocido de escritura';

            this._lastProbeResult = {
                dir, label, ok: false,
                stage, code, category,
                message: err.message,
                durationMs: Date.now() - t0,
                at: Date.now(),
            };

            throw new Error(
                `[${label}] no puedo escribir en ${dir}: ${category} (${code}, etapa=${stage}). ` +
                `Revisa permisos del proceso (chown -R / chmod -R 775) ` +
                `o cambia el path con AGENT_WORKSPACE_ROOT / AGENT_PROJECT_ROOT. ` +
                `Detalle: ${err.message}`
            );
        }
    }

    // ═══════════════════════════════════════════════════════════
    // API PÚBLICA
    // ═══════════════════════════════════════════════════════════

    isInitialized() {
        return this._initialized && this._ready;
    }

    getMode() {
        return this.mode;
    }

    getWorkspaceRoot() {
        return this.workspaceRoot;
    }

    getActiveId() {
        if (!this.isInitialized()) throw new Error('ProjectManager no inicializado');
        return this.activeId;
    }

    getActiveIdOrNull() {
        return this.isInitialized() ? this.activeId : null;
    }

    getActiveRoot() {
        if (!this.isInitialized()) {
            return this.workspaceRoot
                || path.resolve(tuning('sandbox.workspaceRoot', './workspace'));
        }
        if (this.mode === 'single') return this.workspaceRoot;

        const proj = this.projects.get(this.activeId);
        if (!proj) {
            throw new Error(`proyecto activo inválido: ${this.activeId}`);
        }
        return proj.path;
    }

    getActiveProject() {
        return this.projects.get(this.activeId) || null;
    }

    list() {
        return [...this.projects.values()].map(p => ({
            id: p.id,
            name: p.name,
            description: p.description,
            createdAt: p.createdAt,
            updatedAt: p.updatedAt,
            isActive: p.id === this.activeId,
            isDefault: !!p.isDefault,
            isLegacy: !!p.isLegacy,
            isAdopted: !!p.isAdopted,
            workingPaths: this.getWorkingPaths(p.id),
            path: p.path,
        })).sort((a, b) => {
            if (a.isActive && !b.isActive) return -1;
            if (!a.isActive && b.isActive) return 1;
            if (a.isDefault && !b.isDefault) return -1;
            if (!a.isDefault && b.isDefault) return 1;
            return a.name.localeCompare(b.name);
        });
    }

    async listWithSummaries() {
        try {
            const { projectManifest } = await import('../coding/ProjectManifest.js');
            const base = this.list();
            return base.map(p => {
                const manifest = projectManifest.load(p.id, p.path);
                return {
                    ...p,
                    hasManifest: !!manifest,
                    oneLiner: manifest
                        ? projectManifest.oneLiner(manifest)
                        : '(sin manifest)',
                    domain: manifest?.detectedDomain || null,
                    stack: manifest?.stack || null,
                    featuresCount: (manifest?.features || []).length,
                    lastRunAt: manifest?.lastRunAt || null,
                    runsCount: (manifest?.runs || []).length,
                };
            });
        } catch (_) {
            return this.list().map(p => ({
                ...p,
                hasManifest: false,
                oneLiner: '(sin manifest)',
            }));
        }
    }

    get(id) {
        return this.projects.get(id) || null;
    }

    has(id) {
        return this.projects.has(id);
    }

    async create({ name, description = '', id = null, activate = false } = {}) {
        if (this.mode === 'single') {
            throw new Error('create() no disponible en modo single (AGENT_PROJECT_ROOT)');
        }
        if (!name || typeof name !== 'string' || !name.trim()) {
            throw new Error('name requerido (string no vacío)');
        }
        if (this.projects.size >= MAX_PROJECTS) {
            throw new Error(`límite de proyectos alcanzado (${MAX_PROJECTS})`);
        }

        let projectId = id ? _slugify(id) : _newId(name);
        if (!projectId) projectId = _newId(name);
        if (RESERVED_IDS.has(projectId)) projectId = _newId(name);

        let attempt = 0;
        while (this.projects.has(projectId)) {
            attempt++;
            projectId = `${_slugify(projectId)}-${attempt}`;
            if (attempt > 100) {
                throw new Error('no pude generar id único para el proyecto');
            }
        }

        const projectPath = path.join(this.projectsDir, projectId);
        if (!fs.existsSync(projectPath)) {
            fs.mkdirSync(projectPath, { recursive: true });
        }

        this._probeWritePermissions(projectPath, `create:${projectId}`);

        const now = Date.now();
        const project = {
            id: projectId,
            name: name.trim().substring(0, MAX_NAME_LENGTH),
            description: String(description || '').trim().substring(0, MAX_DESC_LENGTH),
            path: projectPath,
            createdAt: now,
            updatedAt: now,
            isDefault: false,
            isLegacy: false,
        };

        await this._writeProjectFile(project);
        this.projects.set(projectId, project);
        this.metrics.projectsCreated++;

        await this._ensureManifestFor(project, { userTask: description });

        if (activate) {
            await this.activate(projectId);
        }

        await this._saveState();
        return this.list().find(p => p.id === projectId);
    }

    async adoptFolder({ folderPath, name = null, description = '', activate = false } = {}) {
        if (this.mode === 'single') {
            throw new Error('adoptFolder() no disponible en modo single');
        }
        const { resolveWorkspacePath } = await import('../coding/sandbox.js');
        const { abs } = resolveWorkspacePath(folderPath);
        if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
            throw new Error(`la carpeta no existe o no es directorio: ${folderPath}`);
        }
        if (abs === this.projectsDir || abs === this.workspaceRoot) {
            throw new Error('no se puede adoptar la raíz del workspace ni projects/');
        }
        const existingId = this.adoptedByPath.get(abs);
        if (existingId) {
            if (activate) await this.activate(existingId);
            return this.list().find(project => project.id === existingId);
        }
        if ([...this.projects.values()].some(project => path.resolve(project.path) === abs)) {
            throw new Error('la carpeta ya está registrada como proyecto');
        }
        if (this.projects.size >= MAX_PROJECTS) {
            throw new Error(`límite de proyectos alcanzado (${MAX_PROJECTS})`);
        }

        const projectName = String(name || path.basename(abs)).trim();
        const projectId = _newId(projectName);
        const now = Date.now();
        const project = {
            id: projectId,
            name: projectName.substring(0, MAX_NAME_LENGTH),
            description: String(description || '').substring(0, MAX_DESC_LENGTH),
            path: abs,
            createdAt: now,
            updatedAt: now,
            isDefault: false,
            isLegacy: false,
            isAdopted: true,
        };
        this.projects.set(projectId, project);
        this.adoptedByPath.set(abs, projectId);
        this.metrics.projectsCreated++;
        await this._saveAdoptedProjects();
        await this._saveState();
        if (activate) await this.activate(projectId);
        return this.list().find(entry => entry.id === projectId);
    }

    async setWorkingPaths(id, paths = []) {
        const project = this.projects.get(id);
        if (!project) throw new Error(`proyecto no encontrado: ${id}`);
        if (!Array.isArray(paths)) throw new TypeError('paths debe ser un array');

        const normalized = [];
        for (const value of paths) {
            const rel = String(value || '')
                .replace(/\\/g, '/')
                .replace(/^\/+/, '')
                .replace(/^\.\//, '');
            if (!rel) continue;
            const abs = path.resolve(project.path, rel);
            const relToProject = path.relative(project.path, abs);
            if (relToProject === '..' || relToProject.startsWith(`..${path.sep}`)
                || path.isAbsolute(relToProject)) {
                throw new Error(`working path fuera del proyecto: ${value}`);
            }
            if (fs.existsSync(abs)) {
                const stat = fs.statSync(abs);
                if (!stat.isDirectory()) throw new Error(`working path no es directorio: ${value}`);
                const realRoot = fs.realpathSync(project.path);
                const realPath = fs.realpathSync(abs);
                const realRel = path.relative(realRoot, realPath);
                if (realRel === '..' || realRel.startsWith(`..${path.sep}`)
                    || path.isAbsolute(realRel)) {
                    throw new Error(`working path fuera del proyecto: ${value}`);
                }
            }
            normalized.push(relToProject.replace(/\\/g, '/'));
        }
        this.workingPaths.set(id, [...new Set(normalized)]);
        if (!await this._saveState()) {
            throw new Error('no pude persistir working paths');
        }
        return this.workingPaths.get(id);
    }

    getWorkingPaths(id = this.activeId) {
        return this.workingPaths.get(id) || [];
    }

    async activate(id) {
        if (this.mode === 'single') {
            if (id !== 'legacy') {
                throw new Error('solo existe el proyecto legacy en modo single');
            }
            return this.list()[0];
        }
        const project = this.projects.get(id);
        if (!project) throw new Error(`proyecto no encontrado: ${id}`);

        if (this.activeId && this.activeId !== id) {
            const { terminalManager } = await import('./TerminalManager.js');
            await terminalManager.killAll(this.activeId);
        }

        this._probeWritePermissions(project.path, `activate:${id}`);

        this.activeId = id;
        this.metrics.activations++;
        await this._saveState();

        try {
            const { projectManifest } = await import('../coding/ProjectManifest.js');
            const manifest = projectManifest.load(id, project.path);
            if (manifest) {
                this.metrics.manifestsLoaded++;
            } else {
                await this._ensureManifestFor(project);
            }
        } catch (_) {}

        try {
            const { projectContextLoader } = await import('../coding/ProjectContextLoader.js');
            projectContextLoader.load(id, project.path).catch(() => {});
        } catch (_) {}
        try {
            const { aetherAgent } = await import('../coding/AetherAgent.js');
            await aetherAgent?._loadRules?.(project.path);
        } catch (_) {}

        return this.list().find(p => p.id === id);
    }

    async delete(id, { force = false } = {}) {
        if (this.mode === 'single') {
            throw new Error('delete() no disponible en modo single');
        }
        if (id === this.activeId) {
            throw new Error('no puedo eliminar el proyecto activo; activa otro primero');
        }
        if (id === 'default') {
            throw new Error('no puedo eliminar el proyecto default');
        }
        const project = this.projects.get(id);
        if (!project) throw new Error(`proyecto no encontrado: ${id}`);

        const { terminalManager } = await import('./TerminalManager.js');
        await terminalManager.killAll(id);

        try {
            const { projectManifest } = await import('../coding/ProjectManifest.js');
            projectManifest.remove(id, project.path);
        } catch (_) {}

        if (project.isAdopted) {
            this.adoptedByPath.delete(path.resolve(project.path));
            this.workingPaths.delete(id);
        } else if (force) {
            fs.rmSync(project.path, { recursive: true, force: true });
        } else {
            const trashDir = path.join(this.workspaceRoot, '.trash');
            if (!fs.existsSync(trashDir)) fs.mkdirSync(trashDir, { recursive: true });
            const trashPath = path.join(trashDir, `${id}-${Date.now()}`);
            fs.renameSync(project.path, trashPath);
        }

        this.projects.delete(id);
        this.metrics.projectsDeleted++;
        if (project.isAdopted) await this._saveAdoptedProjects();
        await this._saveState();
        return { id, deleted: true, soft: project.isAdopted || !force };
    }

    async rename(id, newName) {
        if (!newName || typeof newName !== 'string' || !newName.trim()) {
            throw new Error('newName requerido');
        }
        const project = this.projects.get(id);
        if (!project) throw new Error(`proyecto no encontrado: ${id}`);
        if (id === 'default' || id === 'legacy') {
            throw new Error('no puedo renombrar el proyecto default/legacy');
        }
        project.name = newName.trim().substring(0, MAX_NAME_LENGTH);
        project.updatedAt = Date.now();
        if (!project.isAdopted) await this._writeProjectFile(project);
        else await this._saveAdoptedProjects();
        await this._saveState();
        return this.list().find(p => p.id === id);
    }

    // ═══════════════════════════════════════════════════════════
    // INTERNOS
    // ═══════════════════════════════════════════════════════════

    async _ensureManifestFor(project, options = {}) {
        try {
            const { projectManifest } = await import('../coding/ProjectManifest.js');
            const existing = projectManifest.load(project.id, project.path);
            if (existing) return existing;

            const manifest = projectManifest.create({
                projectId: project.id,
                projectRoot: project.path,
                userTask: options.userTask || project.description || project.name || '',
                detectedDomain: 'unknown',
                language: 'es',
                stack: null,
            });
            this.metrics.manifestsCreated++;
            return manifest;
        } catch (err) {
            console.warn(`⚠️ No pude crear manifest para ${project.id}: ${err.message}`);
            return null;
        }
    }

    async _scanProjects() {
        this.metrics.scans++;
        let entries;
        try {
            entries = await fsp.readdir(this.projectsDir, { withFileTypes: true });
        } catch (_) {
            return;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('.')) continue;
            const projDir = path.join(this.projectsDir, entry.name);
            const metaPath = path.join(projDir, PROJECT_FILE);
            let meta = null;
            try {
                const raw = await fsp.readFile(metaPath, 'utf8');
                meta = JSON.parse(raw);
            } catch (_) {
                meta = {
                    id: entry.name,
                    name: entry.name,
                    description: '',
                    createdAt: Date.now(),
                    updatedAt: Date.now(),
                };
            }
            const project = {
                id: meta.id || entry.name,
                name: meta.name || entry.name,
                description: meta.description || '',
                path: projDir,
                createdAt: meta.createdAt || Date.now(),
                updatedAt: meta.updatedAt || Date.now(),
                isDefault: entry.name === 'default',
                isLegacy: false,
            };
            this.projects.set(project.id, project);
        }
    }

    async _loadState() {
        if (!this.stateFile || !fs.existsSync(this.stateFile)) return;
        try {
            const raw = await fsp.readFile(this.stateFile, 'utf8');
            const state = JSON.parse(raw);
            if (state.activeId && this.projects.has(state.activeId)) {
                this.activeId = state.activeId;
            }
            if (state.workingPaths && typeof state.workingPaths === 'object') {
                for (const [id, paths] of Object.entries(state.workingPaths)) {
                    const project = this.projects.get(id);
                    if (!project || !Array.isArray(paths)) continue;
                    const normalized = [];
                    for (const value of paths) {
                        const rel = String(value || '').replace(/\\/g, '/')
                            .replace(/^\/+/, '').replace(/^\.\//, '');
                        if (!rel) continue;
                        const abs = path.resolve(project.path, rel);
                        const projectRel = path.relative(project.path, abs);
                        if (projectRel === '..' || projectRel.startsWith(`..${path.sep}`)
                            || path.isAbsolute(projectRel)) continue;
                        if (fs.existsSync(abs)) {
                            const realRoot = fs.realpathSync(project.path);
                            const realRel = path.relative(realRoot, fs.realpathSync(abs));
                            if (realRel === '..' || realRel.startsWith(`..${path.sep}`)
                                || path.isAbsolute(realRel)
                                || !fs.statSync(abs).isDirectory()) continue;
                        }
                        normalized.push(projectRel.replace(/\\/g, '/'));
                    }
                    this.workingPaths.set(id, [...new Set(normalized)]);
                }
            }
        } catch (err) {
            console.warn(`⚠️ ProjectManager: no pude leer state file: ${err.message}`);
        }
    }

    async _saveState() {
        if (!this.stateFile) return;
        const state = {
            version: PROJECT_STATE_VERSION,
            activeId: this.activeId,
            savedAt: Date.now(),
            projectIds: [...this.projects.keys()],
            workingPaths: Object.fromEntries(this.workingPaths),
        };
        try {
            const tmp = this.stateFile + '.tmp';
            await fsp.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
            await fsp.rename(tmp, this.stateFile);
            return true;
        } catch (err) {
            console.warn(`⚠️ ProjectManager: no pude guardar state: ${err.message}`);
            this.metrics.errors++;
            return false;
        }
    }

    async _saveAdoptedProjects() {
        if (!this.workspaceProjectsFile) return;
        const adopted = [...this.projects.values()]
            .filter(project => project.isAdopted)
            .map(project => ({
                id: project.id,
                name: project.name,
                description: project.description,
                path: project.path,
                createdAt: project.createdAt,
                updatedAt: project.updatedAt,
            }));
        try {
            const tmp = this.workspaceProjectsFile + '.tmp';
            await fsp.writeFile(tmp, JSON.stringify(adopted, null, 2), 'utf8');
            await fsp.rename(tmp, this.workspaceProjectsFile);
        } catch (err) {
            console.warn(`⚠️ ProjectManager: no pude guardar adopted projects: ${err.message}`);
            this.metrics.errors++;
            throw err;
        }
    }

    async _loadAdoptedProjects() {
        if (!this.workspaceProjectsFile || !fs.existsSync(this.workspaceProjectsFile)) return;
        try {
            const adopted = JSON.parse(await fsp.readFile(this.workspaceProjectsFile, 'utf8'));
            if (!Array.isArray(adopted)) throw new TypeError('adopted projects debe ser un array');
            for (const meta of adopted) {
                if (!meta?.path || !meta.id) continue;
                const abs = path.resolve(meta.path);
                const rel = path.relative(this.workspaceRoot, abs);
                if (rel === '..' || rel.startsWith(`..${path.sep}`)
                    || path.isAbsolute(rel) || !fs.existsSync(abs)) continue;
                const realRoot = fs.realpathSync(this.workspaceRoot);
                const realPath = fs.realpathSync(abs);
                const realRel = path.relative(realRoot, realPath);
                if (realRel === '..' || realRel.startsWith(`..${path.sep}`)
                    || path.isAbsolute(realRel) || !fs.statSync(realPath).isDirectory()
                    || abs === this.workspaceRoot
                    || abs === this.projectsDir
                    || [...this.projects.values()].some(
                        project => path.resolve(project.path) === abs
                    )) {
                    continue;
                }
                const id = String(meta.id);
                if (this.projects.has(id)) continue;
                const project = {
                    id,
                    name: String(meta.name || path.basename(abs)).substring(0, MAX_NAME_LENGTH),
                    description: String(meta.description || '').substring(0, MAX_DESC_LENGTH),
                    path: abs,
                    createdAt: Number(meta.createdAt) || Date.now(),
                    updatedAt: Number(meta.updatedAt) || Date.now(),
                    isDefault: false,
                    isLegacy: false,
                    isAdopted: true,
                };
                this.projects.set(project.id, project);
                this.adoptedByPath.set(project.path, project.id);
            }
        } catch (err) {
            console.warn(`⚠️ ProjectManager: no pude leer adopted projects: ${err.message}`);
            this.metrics.errors++;
        }
    }

    async _writeProjectFile(project) {
        const meta = {
            id: project.id,
            name: project.name,
            description: project.description,
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
            version: PROJECT_STATE_VERSION,
        };
        const metaPath = path.join(project.path, PROJECT_FILE);
        try {
            await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        } catch (err) {
            console.warn(`⚠️ ProjectManager: no pude escribir ${metaPath}: ${err.message}`);
        }
    }

    async _createDefaultProject() {
        const defaultPath = path.join(this.projectsDir, 'default');
        if (!fs.existsSync(defaultPath)) {
            fs.mkdirSync(defaultPath, { recursive: true });
        }

        this._probeWritePermissions(defaultPath, 'create-default');

        const now = Date.now();
        const project = {
            id: 'default',
            name: 'Default Project',
            description: 'Proyecto por defecto del agente',
            path: defaultPath,
            createdAt: now,
            updatedAt: now,
            isDefault: true,
            isLegacy: false,
        };
        await this._writeProjectFile(project);
        this.projects.set('default', project);
        this.metrics.projectsCreated++;

        await this._ensureManifestFor(project, { userTask: 'Proyecto por defecto' });
    }

    // ═══════════════════════════════════════════════════════════
    // MIGRACIÓN LEGACY — v1.4 con lock TTL
    // ═══════════════════════════════════════════════════════════

    _isLockStale(lockPath) {
        let raw;
        try {
            raw = fs.readFileSync(lockPath, 'utf8');
        } catch (err) {
            if (err.code === 'ENOENT') return { stale: true, reason: 'no_lock', lock: null };
            return { stale: false, reason: `read_error: ${err.message}`, lock: null };
        }

        let lock;
        try {
            lock = JSON.parse(raw);
        } catch (_) {
            return { stale: true, reason: 'malformed_json', lock: null };
        }

        if (!lock || typeof lock !== 'object') {
            return { stale: true, reason: 'malformed_shape', lock: null };
        }

        if (Number.isInteger(lock.pid) && lock.pid > 0) {
            if (!_safePidAlive(lock.pid)) {
                return { stale: true, reason: `pid_${lock.pid}_dead`, lock };
            }
        }

        const now = Date.now();
        const hb = Number(lock.heartbeatAt) || 0;
        const st = Number(lock.startedAt) || 0;
        const last = hb || st;

        if (last > 0) {
            const age = now - last;
            if (age > LOCK_STALE_MS) {
                return { stale: true, reason: `lock_age_${age}ms`, lock };
            }
        } else {
            return { stale: true, reason: 'no_timestamps', lock };
        }

        return { stale: false, reason: 'active', lock };
    }

    _tryAcquireLock(lockPath) {
        let fd;
        try {
            fd = fs.openSync(lockPath, 'wx');
        } catch (err) {
            if (err.code === 'EEXIST') return { ok: false, fd: null, reason: 'exists' };
            return { ok: false, fd: null, reason: err.message };
        }

        // V1.4.1: FIX — antes era require('os').hostname?.() → ESM break
        const initial = {
            pid: process.pid,
            startedAt: Date.now(),
            heartbeatAt: Date.now(),
            hostname: os.hostname() || 'unknown',
        };
        try {
            fs.writeSync(fd, JSON.stringify(initial, null, 2));
        } catch (_) {}
        return { ok: true, fd };
    }

    _startLockHeartbeat(lockPath) {
        const tick = () => {
            try {
                let current = {};
                try {
                    current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                } catch (_) {}
                const updated = {
                    ...current,
                    heartbeatAt: Date.now(),
                    pid: process.pid,
                };
                fs.writeFileSync(lockPath, JSON.stringify(updated, null, 2));
                this.metrics.heartbeatWrites++;
            } catch (_) {}
        };
        tick();
        this._heartbeatTimer = setInterval(tick, LOCK_HEARTBEAT_MS);
        this._heartbeatTimer.unref?.();
        return () => {
            if (this._heartbeatTimer) {
                clearInterval(this._heartbeatTimer);
                this._heartbeatTimer = null;
            }
        };
    }

    async _migrateLegacyLayout() {
        if (process.env.AGENT_MIGRATE_WORKSPACE !== 'true') {
            _log('info', 'migración deshabilitada; requiere AGENT_MIGRATE_WORKSPACE=true');
            return;
        }

        const lockPath = path.join(this.workspaceRoot, MIGRATION_LOCK);

        if (fs.existsSync(lockPath)) {
            const check = this._isLockStale(lockPath);
            if (!check.stale) {
                _log('info',
                    `lock activo (reason=${check.reason}); skip migración ` +
                    `para no competir con otra instancia`
                );
                this.metrics.migrationsSkippedByLock++;
                return;
            }

            _log('warn',
                `lock huérfano detectado (reason=${check.reason}); reclamando`
            );
            try { fs.unlinkSync(lockPath); } catch (_) {}
            this.metrics.migrationsReclaimed++;
        }

        const acquire = this._tryAcquireLock(lockPath);
        if (!acquire.ok) {
            _log('warn',
                `no pude adquirir lock (reason=${acquire.reason}); skip migración`
            );
            this.metrics.errors++;
            return;
        }
        const initialFd = acquire.fd;
        try { fs.closeSync(initialFd); } catch (_) {}

        const stopHeartbeat = this._startLockHeartbeat(lockPath);

        let migrated = 0;
        let failed = [];
        let totalToMigrate = 0;

        try {
            let entries;
            try {
                entries = await fsp.readdir(this.workspaceRoot, { withFileTypes: true });
            } catch (err) {
                _log('error', `no pude leer workspaceRoot: ${err.message}`);
                return;
            }

            const toMigrate = [];
            for (const entry of entries) {
                if (entry.name === PROJECTS_DIR) continue;
                if (entry.name === STATE_FILE) continue;
                if (entry.name === MIGRATION_LOCK) continue;
                if (entry.name === '.trash') continue;
                if (entry.name.startsWith('.')) continue;
                const absEntry = path.join(this.workspaceRoot, entry.name);
                if (this.adoptedByPath.has(absEntry)) continue;
                if ([...this.projects.values()].some(
                    project => path.resolve(project.path) === absEntry
                )) continue;
                toMigrate.push(entry.name);
            }
            totalToMigrate = toMigrate.length;

            if (toMigrate.length === 0) {
                _log('info', 'nada que migrar');
                return;
            }

            _log('info',
                `migrando ${toMigrate.length} archivo(s)/carpeta(s) a projects/default/`
            );

            const defaultDir = path.join(this.projectsDir, 'default');
            if (!fs.existsSync(this.projectsDir)) {
                fs.mkdirSync(this.projectsDir, { recursive: true });
            }
            if (!fs.existsSync(defaultDir)) {
                fs.mkdirSync(defaultDir, { recursive: true });
            }

            for (const name of toMigrate) {
                const src = path.join(this.workspaceRoot, name);
                const dst = path.join(defaultDir, name);
                try {
                    if (fs.existsSync(dst)) {
                        const ts = Date.now();
                        fs.renameSync(src, `${dst}.${ts}.bak`);
                        _log('warn', `${name} → ${dst}.${ts}.bak (ya existía)`);
                    } else {
                        fs.renameSync(src, dst);
                    }
                    migrated++;
                } catch (err) {
                    failed.push({ name, error: err.message });
                    _log('warn', `no pude migrar ${name}: ${err.message}`);
                }
            }

            this.metrics.migrations++;
            _log('ok', `migrados ${migrated}/${totalToMigrate}`);

        } finally {
            stopHeartbeat();
            try {
                fs.unlinkSync(lockPath);
                this.metrics.locksCleaned++;
            } catch (_) {}

            try {
                const summaryPath = path.join(this.workspaceRoot, '.migration-summary.json');
                fs.writeFileSync(summaryPath, JSON.stringify({
                    finishedAt: Date.now(),
                    pid: process.pid,
                    migrated,
                    failed,
                    total: totalToMigrate,
                }, null, 2));
            } catch (_) {}
        }
    }

    // ═══════════════════════════════════════════════════════════
    // CONTRATO DE MÓDULO
    // ═══════════════════════════════════════════════════════════

    getState() {
        return {
            initialized: this._initialized,
            ready: this._ready,
            mode: this.mode,
            workspaceRoot: this.workspaceRoot,
            activeId: this.activeId,
            activePath: this.isInitialized() ? this.getActiveRoot() : null,
            projectsCount: this.projects.size,
            projects: this.list(),
            lastProbeResult: this._lastProbeResult,
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
        this.projects.clear();
        this.activeId = null;
        this._initialized = false;
        this._ready = false;
        this._lastProbeResult = null;
        this.metrics = {
            projectsCreated: 0,
            projectsDeleted: 0,
            activations: 0,
            migrations: 0,
            migrationsSkippedByLock: 0,
            migrationsReclaimed: 0,
            locksCleaned: 0,
            heartbeatWrites: 0,
            errors: 0,
            scans: 0,
            probesOk: 0,
            probesFailed: 0,
            manifestsCreated: 0,
            manifestsLoaded: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
    }
}

export const projectManager = new ProjectManager();

export const __testing = {
    _slugify,
    _newId,
    _safePidAlive,
    LOCK_STALE_MS,
    LOCK_HEARTBEAT_MS,
    LOCK_HEARTBEAT_STALE_MS,
    RESERVED_IDS,
    PROJECT_STATE_VERSION,
};
