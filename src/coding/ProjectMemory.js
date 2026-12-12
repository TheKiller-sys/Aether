// src/coding/ProjectMemory.js
// V2.1 — Memoria del proyecto. Multi-proyecto + recent files + límites.
//
// CAMBIOS V2.1 (respecto a V2.0):
//   · [NEW] `getRecentFiles({ sinceMs, max, language })` — devuelve los
//     archivos MODIFICADOS recientemente (por mtime) con ageMs. Uso:
//     el agente los "relee" al explorar un proyecto (para no tocar
//     código que acaba de escribir sin verlo antes).
//   · [NEW] `getRecentPaths({ sinceMs, max, language })` — array de strings.
//   · [NEW] `readRecentFilesContent({ sinceMs, max, language, maxBytesEach })`
//     — lee el CONTENIDO de los archivos recientes. Útil para hidratar
//     el ContextWindow cuando el agente arranca un run sobre un proyecto
//     que ya tiene archivos frescos (p.ej. en mode=edit tras un run).
//   · [NEW] `getFreshFiles()` — archivos creados en los últimos 24h
//     (basado en `_createdAt` que se captura al indexar por primera vez).
//   · [NEW] `_createdAt` por archivo (primera vez indexado) además de
//     `mtimeMs` (última modificación). Permite distinguir "archivo viejo
//     pero recién modificado" de "archivo nuevo".
//   · [NEW] `metrics.recentQueries` y `metrics.recentReads`.
//   · Conservado V2.0: multi-proyecto, projectVersion counter, batching,
//     idempotencia, ensureIndexed, clearAllIndexes.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { tuning } from '../config/tuning.js';
import { systemCore } from '../core/AgentCore.js';
import { getProjectRoot } from './sandbox.js';
import { projectManager } from '../core/ProjectManager.js';

const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.next', 'target',
    '__pycache__', '.venv', 'venv', 'coverage', '.cache', '.turbo',
    '.pytest_cache', '.mypy_cache', '.ruff_cache', 'out', '.output',
    'vendor', 'bower_components', '.nuxt', '.svelte-kit', '.astro',
    '.aether',
]);

const LANGUAGE_BY_EXT = {
    '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.ts': 'typescript', '.tsx': 'typescript',
    '.jsx': 'javascript',
    '.py': 'python', '.pyi': 'python',
    '.rs': 'rust',
    '.go': 'go',
    '.java': 'java',
    '.rb': 'ruby',
    '.php': 'php',
    '.c': 'c', '.h': 'c',
    '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hxx': 'cpp',
    '.cs': 'csharp',
    '.swift': 'swift',
    '.kt': 'kotlin', '.kts': 'kotlin',
    '.scala': 'scala',
    '.md': 'markdown', '.mdx': 'markdown',
    '.json': 'json', '.jsonc': 'json',
    '.yaml': 'yaml', '.yml': 'yaml',
    '.toml': 'toml',
    '.html': 'html', '.htm': 'html',
    '.css': 'css',
    '.scss': 'scss', '.sass': 'scss', '.less': 'scss',
    '.sql': 'sql',
    '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
    '.vue': 'vue',
    '.svelte': 'svelte',
    '.astro': 'astro',
    '.xml': 'xml',
    '.svg': 'svg',
    '.env': 'env', '.env.example': 'env',
    '.dockerfile': 'dockerfile',
    '.tf': 'terraform', '.tfvars': 'terraform',
};

const MAX_HASH_BYTES = 5 * 1024 * 1024; // 5MB
const BINARY_MEDIA_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.ico', '.mp4', '.webm',
]);

function _isBinaryMedia(filePath) {
    return BINARY_MEDIA_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function _hashContent(str) {
    return crypto.createHash('sha1').update(str).digest('hex').substring(0, 12);
}

function _languageFor(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return LANGUAGE_BY_EXT[ext] || 'unknown';
}

class ProjectMemory {
    constructor() {
        this.fileIndex = new Map();
        this.readCache = new Map();   // rel → { content, mtimeMs, size, at }
        this.readCacheMax = 200;      // LRU simple
        this.diagnostics = [];        // conclusiones verificadas entre sesiones
        this.experiences = [];
        this.maxExperiences = tuning('memory.maxExperiences', 1000);
        this.maxDiagnostics = tuning('memory.maxDiagnostics', 100);
        this.decisions = [];
        this.runs = [];

        // FIX(env-memory): entorno verificado por proyecto (toolchains, rutas, variables).
        // Sobrevive entre sesiones vía persistencia en database.
        this.environment = Object.create(null); // projectId → { toolchains, paths, vars, updatedAt }


        this.maxDecisions = tuning('memory.maxDecisions', 2000);
        this.maxRuns = tuning('memory.maxRecentRuns', 200);

        this.metrics = {
            indexed: 0,
            indexErrors: 0,
            decisionsAdded: 0,
            runsAdded: 0,
            reindexes: 0,
            ensureIndexedWaits: 0,
            projectSwitches: 0,
            discardedReindexes: 0,
            recentQueries: 0,
            recentReads: 0,
        };
        this._initialized = false;
        this._indexed = false;
        this._lastIndexAt = 0;
        this._lastRoot = null;
        this._reindexPromise = null;
        this._projectVersion = 0;
    }

    async initialize() {
        this._initialized = true;

        this.reindex().catch(err => {
            systemCore.logSystem(
                `⚠️ ProjectMemory.reindex inicial falló: ${err.message}`,
                'warning'
            );
        });

        systemCore.logSystem(
            `🗂️ ProjectMemory V2.1 inicializado · reindex en background · ` +
            `root=${getProjectRoot()} · recent-files=ON`
        );
    }

    // ═══════════════════════════════════════════════════════════
    // ÍNDICE DE ARCHIVOS
    // ═══════════════════════════════════════════════════════════

    isIndexed() {
        return this._indexed;
    }

    async ensureIndexed(timeoutMs = 0) {
        if (this._indexed) return true;

        this.metrics.ensureIndexedWaits++;

        if (!this._reindexPromise) {
            this.reindex().catch(() => {});
        }

        if (!this._reindexPromise) return false;

        if (timeoutMs > 0) {
            try {
                await Promise.race([
                    this._reindexPromise,
                    new Promise((_, reject) =>
                        setTimeout(
                            () => reject(new Error('ensureIndexed timeout')),
                            timeoutMs
                        ).unref?.()
                    ),
                ]);
                return this._indexed;
            } catch (_) {
                return false;
            }
        }

        try {
            await this._reindexPromise;
        } catch (_) {
            return false;
        }
        return this._indexed;
    }

    async reindex() {
        if (this._reindexPromise) return this._reindexPromise;
        this._reindexPromise = this._doReindex().finally(() => {
            this._reindexPromise = null;
        });
        return this._reindexPromise;
    }

    async _doReindex() {
        const root = getProjectRoot();
        const myVersion = this._projectVersion;
        const maxFiles = tuning('coding.maxProjectFiles', 100000);

        const newIndex = new Map();

        // Capturar createdAt de archivos ya conocidos para no perderlo
        const prevCreatedAt = new Map();
        for (const [rel, entry] of this.fileIndex) {
            if (entry.createdAt) prevCreatedAt.set(rel, entry.createdAt);
        }

        const workingPaths = (() => {
            try {
                if (projectManager?.isInitialized?.()) {
                    return projectManager.getWorkingPaths?.() || [];
                }
            } catch (_) {}
            return [];
        })();
        const roots = workingPaths.length > 0
            ? workingPaths.map(rel => path.resolve(root, rel))
            : [root];
        const queue = roots.map(abs => ({ abs, rel: path.relative(root, abs) }));
        while (queue.length > 0 && newIndex.size < maxFiles) {
            const batchSize = 50;
            const batch = queue.splice(0, batchSize);
            await Promise.all(
                batch.map(({ abs, rel }) =>
                    this._processDir(abs, rel, queue, maxFiles, newIndex, myVersion, prevCreatedAt)
                )
            );
            if (this._projectVersion !== myVersion) {
                this.metrics.discardedReindexes++;
                systemCore.logSystem(
                    `↩️ ProjectMemory: reindex descartado (proyecto cambió durante indexación)`,
                    'warning'
                );
                return 0;
            }
        }

        if (this._projectVersion !== myVersion) {
            this.metrics.discardedReindexes++;
            return 0;
        }

        this.fileIndex = newIndex;
        this._indexed = true;
        this._lastRoot = root;
        this.metrics.indexed = this.fileIndex.size;
        this.metrics.reindexes++;
        this._lastIndexAt = Date.now();

        systemCore.logSystem(
            `🗂️ ProjectMemory indexado · ${this.fileIndex.size} archivos · ` +
            `root=${root}`
        );

        return this.fileIndex.size;
    }

    async _processDir(abs, rel, queue, maxFiles, newIndex, myVersion, prevCreatedAt) {
        if (this._projectVersion !== myVersion) return;

        let entries;
        try {
            entries = await fs.promises.readdir(abs, { withFileTypes: true });
        } catch (_) {
            this.metrics.indexErrors++;
            return;
        }

        for (const entry of entries) {
            if (newIndex.size >= maxFiles) return;
            if (IGNORED_DIRS.has(entry.name)) continue;
            if (entry.name.startsWith('.') && entry.name !== '.env.example' && entry.name !== '.gitignore') {
                continue;
            }

            const childAbs = path.join(abs, entry.name);
            const childRel = rel ? path.join(rel, entry.name) : entry.name;

            if (entry.isDirectory()) {
                queue.push({ abs: childAbs, rel: childRel });
                continue;
            }
            if (!entry.isFile()) continue;

            try {
                const stat = await fs.promises.stat(childAbs);
                const language = _languageFor(childRel);
                const createdAt = prevCreatedAt.get(childRel) || stat.mtimeMs;

                if (_isBinaryMedia(childRel) || stat.size > MAX_HASH_BYTES) {
                    newIndex.set(childRel, {
                        rel: childRel, abs: childAbs, size: stat.size,
                        mtimeMs: stat.mtimeMs,
                        hash: _isBinaryMedia(childRel) ? 'binary' : 'large',
                        language, createdAt,
                    });
                    continue;
                }

                const content = await fs.promises.readFile(childAbs, 'utf8');
                newIndex.set(childRel, {
                    rel: childRel, abs: childAbs, size: stat.size,
                    mtimeMs: stat.mtimeMs, hash: _hashContent(content),
                    language, createdAt,
                });
            } catch (_) {
                this.metrics.indexErrors++;
            }
        }
    }

    async reindexFile(rel) {
        if (!rel || typeof rel !== 'string') return false;

        if (this._reindexPromise) {
            try { await this._reindexPromise; } catch (_) {}
        }

        const root = getProjectRoot();
        const abs = path.isAbsolute(rel) ? rel : path.resolve(root, rel);
        const relNorm = path.relative(root, abs);

        if (relNorm.startsWith('..') || path.isAbsolute(relNorm)) {
            this.fileIndex.delete(rel);
            return false;
        }

        try {
            const stat = await fs.promises.stat(abs);
            if (!stat.isFile()) {
                this.fileIndex.delete(relNorm);
                return true;
            }
            const language = _languageFor(relNorm);
            const existing = this.fileIndex.get(relNorm);
            const createdAt = existing?.createdAt || Date.now();

            if (_isBinaryMedia(relNorm) || stat.size > MAX_HASH_BYTES) {
                this.fileIndex.set(relNorm, {
                    rel: relNorm, abs, size: stat.size,
                    mtimeMs: stat.mtimeMs,
                    hash: _isBinaryMedia(relNorm) ? 'binary' : 'large',
                    language, createdAt,
                });
                return true;
            }
            const content = await fs.promises.readFile(abs, 'utf8');
            this.fileIndex.set(relNorm, {
                rel: relNorm, abs, size: stat.size,
                mtimeMs: stat.mtimeMs, hash: _hashContent(content),
                language, createdAt,
            });
            return true;
        } catch (_) {
            this.fileIndex.delete(relNorm);
            return false;
        }
    }

    findFiles(query, options = {}) {
        if (!query || typeof query !== 'string') return [];
        const q = query.toLowerCase();
        const max = options.max || 20;
        const langFilter = options.language || null;

        const results = [];
        for (const entry of this.fileIndex.values()) {
            if (langFilter && entry.language !== langFilter) continue;
            const rel = entry.rel.toLowerCase();
            if (rel.includes(q)) {
                const score = rel === q ? 1.0 : (rel.endsWith(q) ? 0.9 : 0.7);
                results.push({ ...entry, score });
            }
        }
        results.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
        return results.slice(0, max);
    }

    filesByLanguage(language, max = 50) {
        const out = [];
        for (const entry of this.fileIndex.values()) {
            if (entry.language === language) {
                out.push(entry);
                if (out.length >= max) break;
            }
        }
        return out;
    }

    getFile(rel) {
        return this.fileIndex.get(rel) || null;
    }

    getAllFiles() {
        return [...this.fileIndex.values()];
    }

    listReadState() {
        return [...this.readCache.keys()].slice(0, 50);
    }

    getCachedRead(rel) {
        const entry = this.fileIndex.get(rel);
        const cached = this.readCache.get(rel);
        if (!cached || !entry) return null;
        if (cached.mtimeMs !== entry.mtimeMs || cached.size !== entry.size) {
            this.readCache.delete(rel);
            return null;
        }
        return cached.content;
    }

    cacheRead(rel, content) {
        const entry = this.fileIndex.get(rel);
        if (!entry) return;
        this.readCache.set(rel, {
            content,
            mtimeMs: entry.mtimeMs,
            size: entry.size,
            at: Date.now(),
        });
        if (this.readCache.size > this.readCacheMax) {
            const oldest = [...this.readCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest) this.readCache.delete(oldest[0]);
        }
    }

    async scanRoot(root) {
        const absRoot = path.resolve(root);
        const maxFiles = tuning('coding.maxProjectFiles', 100000);
        const out = [];
        const queue = [absRoot];
        while (queue.length > 0 && out.length < maxFiles) {
            const abs = queue.pop();
            const entries = await fs.promises.readdir(abs, { withFileTypes: true });
            for (const entry of entries) {
                if (out.length >= maxFiles) break;
                const full = path.join(abs, entry.name);
                if (entry.isDirectory()) {
                    if (!IGNORED_DIRS.has(entry.name)) queue.push(full);
                } else if (entry.isFile()) {
                    out.push({ rel: path.relative(absRoot, full).replace(/\\/g, '/') });
                }
            }
        }
        return out.sort((a, b) => a.rel.localeCompare(b.rel));
    }

    // ═══════════════════════════════════════════════════════════
    // RECENT FILES (V2.1)
    // ═══════════════════════════════════════════════════════════

    /**
     * Devuelve los archivos modificados recientemente (por mtime).
     *
     * Uso principal: CodingLoop._explore() los incluye para que el
     * agente "relea" lo que acaba de escribir antes de modificar más.
     *
     * @param {Object} options
     *   - sinceMs: number (default 3600000 = 1h) — ventana de tiempo
     *   - max: number (default 50) — cap de resultados
     *   - language: string|null — filtrar por lenguaje
     *   - includeLarge: boolean (default false) — incluir archivos > 5MB
     * @returns {Array<{ path, size, language, mtimeMs, ageMs, isFresh }>}
     */
    getRecentFiles(options = {}) {
        this.metrics.recentQueries++;

        const sinceMs = Math.max(1000, Number(options.sinceMs) || 3600000);
        const max = Math.max(1, Math.min(500, Number(options.max) || 50));
        const language = options.language || null;
        const includeLarge = options.includeLarge === true;
        const now = Date.now();
        const cutoff = now - sinceMs;
        const freshCutoff = now - 24 * 3600 * 1000;

        const out = [];
        for (const entry of this.fileIndex.values()) {
            if (entry.mtimeMs < cutoff) continue;
            if (language && entry.language !== language) continue;
            if (!includeLarge && entry.hash === 'large') continue;

            out.push({
                path: entry.rel,
                size: entry.size,
                language: entry.language,
                mtimeMs: entry.mtimeMs,
                ageMs: now - entry.mtimeMs,
                createdAt: entry.createdAt || entry.mtimeMs,
                // "fresh" = creado en las últimas 24h
                isFresh: (entry.createdAt || entry.mtimeMs) >= freshCutoff,
            });
        }

        out.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return out.slice(0, max);
    }

    /**
     * Solo los paths (array de strings) — atajo para el planner/loop.
     */
    getRecentPaths(options = {}) {
        return this.getRecentFiles(options).map(f => f.path);
    }

    /**
     * Archivos creados en las últimas 24h (no solo modificados).
     * Útil para detectar "qué construyó el agente recientemente".
     */
    getFreshFiles(options = {}) {
        const max = Math.max(1, Math.min(500, Number(options.max) || 50));
        const language = options.language || null;
        const now = Date.now();
        const cutoff = now - 24 * 3600 * 1000;

        const out = [];
        for (const entry of this.fileIndex.values()) {
            const createdAt = entry.createdAt || entry.mtimeMs;
            if (createdAt < cutoff) continue;
            if (language && entry.language !== language) continue;
            out.push({
                path: entry.rel,
                size: entry.size,
                language: entry.language,
                mtimeMs: entry.mtimeMs,
                createdAt,
                ageMs: now - entry.mtimeMs,
                isFresh: true,
            });
        }
        out.sort((a, b) => b.createdAt - a.createdAt);
        return out.slice(0, max);
    }

    /**
     * Lee el CONTENIDO de los archivos recientes. Útil para hidratar
     * el ContextWindow cuando el agente arranca sobre un proyecto que
     * ya tiene archivos frescos (mode=edit post-run, sesión nueva
     * sobre proyecto existente).
     *
     * @param {Object} options
     *   - sinceMs, max, language: igual que getRecentFiles
     *   - maxBytesEach: number (default 20000) — cap por archivo
     *   - maxTotalBytes: number (default 200000) — cap total
     * @returns {Array<{ path, content, truncated, language }>}
     */
    async readRecentFilesContent(options = {}) {
        this.metrics.recentReads++;

        const maxBytesEach = Math.max(1000, Number(options.maxBytesEach) || 20000);
        const maxTotalBytes = Math.max(maxBytesEach, Number(options.maxTotalBytes) || 200000);

        const files = this.getRecentFiles(options);
        const out = [];
        let totalBytes = 0;

        for (const f of files) {
            if (totalBytes >= maxTotalBytes) break;
            if (_isBinaryMedia(f.path)) continue;
            try {
                const stat = await fs.promises.stat(f.path);
                if (stat.size > MAX_HASH_BYTES) continue;
                const content = await fs.promises.readFile(f.path, 'utf8');
                const trimmed = content.length > maxBytesEach
                    ? content.substring(0, maxBytesEach) + '\n…[truncado]'
                    : content;
                out.push({
                    path: f.path,
                    content: trimmed,
                    language: f.language,
                    truncated: content.length > maxBytesEach,
                });
                totalBytes += trimmed.length;
            } catch (_) {
                // archivo desapareció entre index y read → skip
                continue;
            }
        }
        return out;
    }

    clearAllIndexes() {
        this.fileIndex.clear();
        this._indexed = false;
        this._lastIndexAt = 0;
        this._lastRoot = null;
        this._projectVersion++;

        try {
            import('./CodeSymbolLayer.js').then(({ codeSymbolLayer }) => {
                try { codeSymbolLayer.reset?.(); } catch (_) {}
            });
            import('./DependencyGraph.js').then(({ dependencyGraph }) => {
                try { dependencyGraph.reset?.(); } catch (_) {}
            });
        } catch (_) {}
    }

    // ═══════════════════════════════════════════════════════════
    // HISTORIAL DE DECISIONES
    // ═══════════════════════════════════════════════════════════
    addDecision({ task, kind, description, filesAffected = [], metadata = {} }) {
        let projectId = null;
        try { projectId = projectManager.getActiveId(); } catch (_) {}
        const decision = {
            at: Date.now(),
            task: String(task || '').substring(0, 500),
            kind: kind || 'unknown',
            description: String(description || '').substring(0, 1000),
            filesAffected: Array.isArray(filesAffected) ? filesAffected.slice(0, 20) : [],
            metadata,
            projectId,
        };
        this.decisions.push(decision);
        if (this.decisions.length > this.maxDecisions) {
            this.decisions.shift();
        }
        this.metrics.decisionsAdded++;

        if (systemCore.database?.isInitialized) {
            systemCore.queuePersistence('projectMemory', async () => {
                try {
                    await systemCore.database.saveDecision(decision);
                } catch (_) {}
                try {
                    await systemCore.database.saveTrace({
                        id: `decision_${decision.at}_${Math.random().toString(36).slice(2, 6)}`,
                        mode: 'code_decision',
                        status: 'recorded',
                        situation: decision.task,
                        conclusion: decision.description,
                        confidence: 0.8,
                        durationMs: 0,
                        metadata: {
                            kind: decision.kind,
                            filesAffected: decision.filesAffected,
                            ...metadata,
                        },
                        startedAt: decision.at,
                        endedAt: decision.at,
                        projectId,
                    });
                } catch (_) {}
            });
        }

        return decision;
    }

    getRecentDecisions(limit = 10) {
        return this.decisions.slice(-limit);
    }

    // ═══════════════════════════════════════════════════════════
    // ENTORNO VERIFICADO (Bloque 10)
    // ═══════════════════════════════════════════════════════════

    /**
     * Guarda/mezcla datos de entorno verificados para un proyecto.
     * @param {object} env - { toolchains?, paths?, vars? }
     * @param {string|null} projectId - por defecto el activo
     */
    setEnvironment(env = {}, projectId = null) {
        let pid = projectId;
        if (!pid) { try { pid = projectManager.getActiveId(); } catch (_) { pid = 'default'; } }
        const prev = this.environment[pid] || { toolchains: {}, paths: {}, vars: {}, updatedAt: 0 };
        const merge = (base, add) => {
            if (!add || typeof add !== 'object') return base;
            const out = { ...base };
            for (const [k, v] of Object.entries(add)) {
                if (v === null || v === undefined || v === '') continue;
                out[k] = v;
            }
            return out;
        };
        const next = {
            toolchains: merge(prev.toolchains, env.toolchains),
            paths: merge(prev.paths, env.paths),
            vars: merge(prev.vars, env.vars),
            updatedAt: Date.now(),
        };
        this.environment[pid] = next;
        if (systemCore.database?.isInitialized) {
            systemCore.queuePersistence('projectMemoryEnvironment', async () => {
                try {
                    await systemCore.database.saveDecision({
                        at: next.updatedAt,
                        task: 'environment',
                        kind: 'environment',
                        description: 'entorno verificado',
                        filesAffected: [],
                        metadata: { environment: next },
                        projectId: pid,
                    });
                } catch (_) {}
            });
        }
        return next;
    }

    /** Devuelve el entorno del proyecto (o null si no hay datos). */
    getEnvironment(projectId = null) {
        let pid = projectId;
        if (!pid) { try { pid = projectManager.getActiveId(); } catch (_) { pid = 'default'; } }
        return this.environment[pid] || null;
    }

    /** Texto compacto para inyectar en el contexto de sistema. */
    formatEnvironmentForContext(projectId = null) {
        const env = this.getEnvironment(projectId);
        if (!env) return null;
        const lines = [];
        const fmt = (obj) => Object.entries(obj || {}).map(([k, v]) => `${k}=${v}`).join(', ');
        const toolchains = fmt(env.toolchains);
        const paths = fmt(env.paths);
        const vars = fmt(env.vars);
        if (toolchains) lines.push(`toolchains: ${toolchains}`);
        if (paths) lines.push(`rutas: ${paths}`);
        if (vars) lines.push(`variables: ${vars}`);
        if (!lines.length) return null;
        return `[ENTORNO VERIFICADO — no re-descubrir]\n${lines.join('\n')}`;
    }


    saveDiagnostic(diag = {}) {
        let projectId = diag.projectId || null;
        if (!projectId) { try { projectId = projectManager.getActiveId(); } catch (_) {} }
        const entry = {
            projectId,
            summary: String(diag.summary || '').substring(0, 2000),
            files: Array.isArray(diag.files) ? diag.files.slice(0, 200) : [],
            confidence: diag.confidence || 'unverified',
            at: Date.now(),
            evidence: diag.evidence || {},
        };
        this.diagnostics = [entry, ...this.diagnostics].slice(0, this.maxDiagnostics);
        if (systemCore.database?.isInitialized) {
            systemCore.queuePersistence('projectMemoryDiagnostic', async () => {
                try {
                    await systemCore.database.saveDecision({
                        at: entry.at,
                        task: 'diagnostic',
                        kind: 'diagnostic',
                        description: entry.summary,
                        filesAffected: entry.files,
                        metadata: { confidence: entry.confidence, evidence: entry.evidence },
                        projectId: entry.projectId,
                    });
                } catch (_) {}
            });
        }
        return entry;
    }

    getDiagnostics(projectId, limit = 20) {
        return this.diagnostics
            .filter(d => !projectId || !d.projectId || d.projectId === projectId)
            .slice(0, limit);
    }

    saveExperience({
        projectId = null, type, context = null, outcome = null, rootCause = null,
        regressions = [], at = Date.now(),
    } = {}) {
        let resolvedProjectId = projectId;
        if (!resolvedProjectId) {
            try { resolvedProjectId = projectManager.getActiveId(); } catch (_) {}
        }
        const entry = {
            projectId: resolvedProjectId || null,
            type: String(type || 'unknown'),
            context,
            outcome,
            rootCause,
            regressions: Array.isArray(regressions) ? regressions : [],
            at,
        };
        this.experiences.push(entry);
        const max = Math.max(1, Number(this.maxExperiences) || 1000);
        if (this.experiences.length > max) this.experiences.splice(0, this.experiences.length - max);

        if (systemCore.database?.isInitialized) {
            systemCore.queuePersistence('projectMemoryExperience', async () => {
                try {
                    await systemCore.database.saveDecision({
                        at: entry.at,
                        task: 'experience',
                        kind: entry.type,
                        description: String(entry.rootCause || entry.outcome || entry.type).substring(0, 2000),
                        filesAffected: [],
                        metadata: {
                            context: entry.context,
                            outcome: entry.outcome,
                            rootCause: entry.rootCause,
                            regressions: entry.regressions,
                        },
                        projectId: entry.projectId,
                    });
                } catch (_) {}
            });
        }
        return entry;
    }

    getExperiences(projectId, { type = null, outcome = null, limit = 20 } = {}) {
        const matching = this.experiences.filter(entry =>
            (!type || entry.type === type)
            && (!outcome || entry.outcome === outcome)
        );
        const specific = matching
            .filter(entry => projectId && entry.projectId === projectId)
            .slice(-limit);
        const generalizeMinProjects = Math.max(
            2,
            Number(tuning('memory.generalizeMinProjects', 3)) || 3
        );
        const groups = new Map();
        for (const entry of matching) {
            const key = JSON.stringify([entry.type, entry.context, entry.outcome, entry.rootCause]);
            if (!groups.has(key)) groups.set(key, { projects: new Set(), entries: [] });
            const group = groups.get(key);
            if (entry.projectId) group.projects.add(entry.projectId);
            group.entries.push(entry);
        }
        const general = [];
        for (const group of groups.values()) {
            if (group.projects.size < generalizeMinProjects) continue;
            general.push({
                type: group.entries[0].type,
                context: group.entries[0].context,
                outcome: group.entries[0].outcome,
                rootCause: group.entries[0].rootCause,
                projectCount: group.projects.size,
                entries: group.entries.slice(-limit),
            });
        }
        return { specific, general: general.slice(-limit) };
    }

    searchDecisions(query, limit = 10) {
        if (!query) return this.getRecentDecisions(limit);
        const q = String(query).toLowerCase();
        return this.decisions
            .filter(d => d.description.toLowerCase().includes(q) || d.task.toLowerCase().includes(q))
            .slice(-limit);
    }

    // ═══════════════════════════════════════════════════════════
    // HISTORIAL DE RUNS
    // ═══════════════════════════════════════════════════════════
    addRun(run) {
        if (!run || !run.id) return;
        const filesChangedRaw = (run.editsApplied || []).map(e => e.path).filter(Boolean);
        const filesChanged = [...new Set(filesChangedRaw)].slice(0, 200);

        this.runs.push({
            id: run.id,
            traceId: run.traceId || null,
            task: String(run.task || '').substring(0, 500),
            status: run.resolution?.status || 'unknown',
            resolution: run.resolution ? {
                status: run.resolution.status || null,
                message: String(run.resolution.message || '').substring(0, 1000),
                nextSteps: (run.resolution.nextSteps || []).slice(0, 8),
                explanation: run.resolution.explanation ? {
                    reason: String(run.resolution.explanation.reason || '').substring(0, 600),
                    suggestion: String(run.resolution.explanation.suggestion || '').substring(0, 1000),
                    rootCauseClass: run.resolution.explanation.rootCauseClass || null,
                    errorCodes: (run.resolution.explanation.errorCodes || []).slice(0, 12),
                    perspectivesTried: (run.resolution.explanation.perspectivesTried || []).slice(0, 10),
                    nextSteps: (run.resolution.explanation.nextSteps || []).slice(0, 8),
                } : null,
            } : null,
            strategy: run.resolution?._strategy || null,
            strategyReason: run.resolution?._strategyReason || null,
            startedAt: run.startedAt,
            durationMs: run.durationMs || 0,
            filesChanged,
            iterations: run.iterations || 0,
            errorsCount: (run.errors || []).length,
            userAnswers: (run.userAnswers || []).length,
            projectId: run.projectId || null,
        });
        if (this.runs.length > this.maxRuns) this.runs.shift();
        this.metrics.runsAdded++;
    }

    getRecentRuns(limit = 10) {
        return this.runs.slice(-limit);
    }

    // ═══════════════════════════════════════════════════════════
    // API
    // ═══════════════════════════════════════════════════════════
    getState() {
        return {
            indexedFiles: this.fileIndex.size,
            decisions: this.decisions.length,
            runs: this.runs.length,
            lastIndexAt: this._lastIndexAt,
            currentRoot: this._lastRoot,
            isIndexing: this._reindexPromise !== null,
            isIndexed: this._indexed,
            projectVersion: this._projectVersion,
            languages: this._languageStats(),
            environments: Object.keys(this.environment).length,
            metrics: { ...this.metrics },
        };
    }

    _languageStats() {
        const stats = {};
        for (const entry of this.fileIndex.values()) {
            stats[entry.language] = (stats[entry.language] || 0) + 1;
        }
        return stats;
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this.clearAllIndexes();
        this.decisions = [];
        this.diagnostics = [];
        this.experiences = [];
        this.readCache.clear();
        this.runs = [];
        this.environment = Object.create(null);
        this._initialized = false;
        this._reindexPromise = null;
        this.metrics = {
            indexed: 0, indexErrors: 0, decisionsAdded: 0,
            runsAdded: 0, reindexes: 0, ensureIndexedWaits: 0,
            projectSwitches: 0, discardedReindexes: 0,
            recentQueries: 0, recentReads: 0,
        };
    }

    resetForProject() {
        this.clearAllIndexes();
        this._initialized = true;
        this.metrics.projectSwitches++;
    }

    async hydrateFromDatabase(projectId) {
        if (!systemCore.database?.isInitialized) return { decisions: 0, traces: 0 };
        const [decisions, traces] = await Promise.all([
            systemCore.database.getDecisions(50, projectId),
            systemCore.database.getTraces(50, null, projectId),
        ]);
        const parseJson = (value, fallback) => {
            if (!value) return fallback;
            try { return JSON.parse(value); } catch (_) { return fallback; }
        };
        this.decisions = decisions
            .slice()
            .reverse()
            .map(decision => ({
                at: decision.timestamp,
                task: decision.task || '',
                kind: decision.decision_type || 'unknown',
                description: decision.description || '',
                filesAffected: parseJson(decision.files_affected, []),
                metadata: parseJson(decision.metadata, {}),
                projectId: decision.project_id || null,
            }))
            .slice(-this.maxDecisions);
        this.diagnostics = this.decisions
            .filter(d => d.kind === 'diagnostic')
            .reverse()
            .slice(0, this.maxDiagnostics)
            .map(d => ({
                summary: d.description || '',
                projectId: d.projectId || null,
                confidence: d.metadata?.confidence || 'unverified',
                files: d.filesAffected || [],
                at: d.at || null,
                evidence: d.metadata?.evidence || {},
            }));
        const experienceTypes = new Set([
            'repair_success', 'repair_failed', 'hypothesis_refuted', 'regression_introduced',
        ]);
        this.experiences = this.decisions
            .filter(decision => experienceTypes.has(decision.kind))
            .map(decision => ({
                projectId: decision.projectId || null,
                type: decision.kind,
                context: decision.metadata?.context || null,
                outcome: decision.metadata?.outcome || null,
                rootCause: decision.metadata?.rootCause || decision.description || null,
                regressions: decision.metadata?.regressions || [],
                at: decision.at || null,
            }))
            .slice(-this.maxExperiences);
        // Hidratar entorno verificado desde decisiones kind='environment'
        try {
            const envDecisions = this.decisions.filter(d => d.kind === 'environment');
            for (const d of envDecisions) {
                const data = d.metadata?.environment;
                if (!data) continue;
                const pid = d.projectId || 'default';
                this.environment[pid] = {
                    toolchains: data.toolchains || {},
                    paths: data.paths || {},
                    vars: data.vars || {},
                    updatedAt: data.updatedAt || d.at || 0,
                };
            }
        } catch (_) {}
        return { decisions: this.decisions.length, traces: traces.length };
    }

    exportData() {
        return {
            ...this.getState(),
            recentDecisions: this.getRecentDecisions(10),
            recentRuns: this.getRecentRuns(10),
            experiences: this.experiences.slice(-this.maxExperiences),
            environment: { ...this.environment },
        };
    }

    importData(data) {
        if (!data) return true;
        try {
            if (Array.isArray(data.recentDecisions)) {
                this.decisions = data.recentDecisions.slice(-this.maxDecisions);
            }
            if (Array.isArray(data.recentRuns)) {
                this.runs = data.recentRuns.slice(-this.maxRuns);
            }
            if (Array.isArray(data.experiences)) {
                this.experiences = data.experiences.slice(-this.maxExperiences);
            }
            if (data.environment && typeof data.environment === 'object') {
                this.environment = { ...data.environment };
            }
        } catch (_) {}
        return true;
    }

    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const projectMemory = new ProjectMemory();
