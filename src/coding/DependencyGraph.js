// src/coding/DependencyGraph.js
// V1.1 — Grafo de dependencias del proyecto.
//
// CAMBIOS V1.1:
//   · [NEW] Soporte para `import()` dinámico y `export ... from` en
//     JS/TS. Antes solo se detectaban `import x from '...'` y
//     `require(...)` estáticos, perdiendo imports dinámicos (comunes
//     en carga lazy y en re-exports con comillas simples.
//   · [NEW] Soporte para re-exports (ver patrones de IMPORT_PATTERNS).
//   · [FIX] _resolveImport ahora también prueba extensiones `.mjs`,
//     `.cjs`, `.jsx`, `.tsx` antes de fallar. Antes las omitía.
//   · [NEW] getStats incluye `lastBuildAt`.
//   · Conservado: extracción por regex, resolución de extensiones,
//     getRelevantFiles, getDependencies, getDependents.

import fs from 'fs';
import path from 'path';
import { systemCore } from '../core/AgentCore.js';
import { projectMemory } from './ProjectMemory.js';

const IMPORT_PATTERNS = {
    javascript: [
        // import x from '...'
        /import\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g,
        // require('...')
        /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        // import('...') dinámico
        /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        // re-export directo  /  re-export con comodín
        /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
    ],
    typescript: [
        /import\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g,
        /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
        /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
        /from\s+['"]([^'"]+)['"]/g,
    ],
    python: [
        /(?:^|\n)\s*import\s+([\w.]+)/g,
        /(?:^|\n)\s*from\s+([\w.]+)\s+import/g,
    ],
    rust: [
        /(?:^|\n)\s*use\s+([\w:]+)/g,
        /mod\s+([a-zA-Z_]\w*)/g,
    ],
    go: [
        /(?:^|\n)\s*import\s+(?:[._a-zA-Z]\w*\s+)?["']([^"']+)["']/g,
    ],
    java: [
        /(?:^|\n)\s*import\s+([\w.]+)/g,
    ],
};

class DependencyGraph {
    constructor() {
        this.dependencies = new Map();
        this.dependents = new Map();
        this.symbols = new Map();
        this.metrics = {
            filesAnalyzed: 0,
            edges: 0,
            unresolved: 0,
            external: 0,
        };
        this._fileMetrics = new Map();
        this._unresolvedSample = [];
        this._initialized = false;
        this._building = false;
        this._needsBuild = false;
        this._lastBuildAt = 0;
    }

    _ensureBuilt() {
        if (this._building || !this._needsBuild || projectMemory._indexed === false) return;
        this.build();
    }

    async initialize() {
        this.build();
        systemCore.logSystem(
            `🕸️ DependencyGraph V1.1 inicializado · ` +
            `${this.metrics.filesAnalyzed} archivos · ${this.metrics.edges} aristas · ` +
            `${this.metrics.external} externos · ${this.metrics.unresolved} sin resolver`
        );
    }

    build() {
        if (this._building) return this.getStats();
        this._building = true;
        this._needsBuild = true;
        try {
            this.dependencies.clear();
            this.dependents.clear();
            this._fileMetrics.clear();
            this._unresolvedSample = [];
            this.metrics = { filesAnalyzed: 0, edges: 0, unresolved: 0, external: 0 };

            const allFiles = projectMemory.getAllFiles();
            const relSet = new Set(allFiles.map(file => file.rel));

            for (const file of allFiles) {
                this._addFileEdges(file, relSet);
            }

            this._lastBuildAt = Date.now();
            this._initialized = true;
            this._needsBuild = false;
            return this.getStats();
        } finally {
            this._building = false;
        }
    }

    _normalizeGoImports(content) {
        return String(content).replace(
            /(^|\n)\s*import\s*\(([\s\S]*?)\)/g,
            (_match, leading, body) => {
                const lines = body.split('\n')
                    .map(line => line.replace(/\/\/.*$/, '').trim())
                    .filter(Boolean)
                    .map(line => `import ${line}`);
                return `${leading}${lines.join('\n')}`;
            }
        );
    }

    _normalizeRel(rel) {
        return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
    }

    registerSymbol(file, symbol) {
        const key = this._normalizeRel(file);
        if (!key || !symbol?.name) return false;
        const symbols = this.symbols.get(key) || [];
        if (!symbols.some(item => item.name === symbol.name && item.kind === symbol.kind)) {
            symbols.push({ kind: symbol.kind || 'symbol', name: symbol.name, line: symbol.line || null });
            this.symbols.set(key, symbols);
        }
        return true;
    }

    setSymbols(file, symbols = []) {
        const key = this._normalizeRel(file);
        if (!key) return false;
        this.symbols.set(key, []);
        for (const symbol of symbols) this.registerSymbol(key, symbol);
        return true;
    }

    findSymbol(name) {
        if (!name) return [];
        const matches = [];
        for (const [file, symbols] of this.symbols) {
            for (const symbol of symbols) {
                if (symbol.name === name) matches.push({ file, ...symbol });
            }
        }
        return matches;
    }

    dependentsOf(file) {
        this._ensureBuilt();
        return [...(this.dependents.get(this._normalizeRel(file)) || [])];
    }

    symbolsIn(file) {
        return [...(this.symbols.get(this._normalizeRel(file)) || [])];
    }

    clearSymbols(file = null) {
        if (file) return this.symbols.delete(this._normalizeRel(file));
        this.symbols.clear();
        return true;
    }

    _refreshUnresolvedSample() {
        this._unresolvedSample = [];
        for (const [file, metrics] of this._fileMetrics) {
            for (const spec of metrics.unresolvedSpecs) {
                if (this._unresolvedSample.length >= 50) return;
                this._unresolvedSample.push({ file, spec });
            }
        }
    }

    _removeOutgoingEdges(rel) {
        const key = this._normalizeRel(rel);
        const outgoing = this.dependencies.get(key);
        if (outgoing) {
            this.metrics.edges = Math.max(0, this.metrics.edges - outgoing.size);
            for (const dependency of outgoing) {
                const sources = this.dependents.get(dependency);
                if (!sources) continue;
                sources.delete(key);
                if (sources.size === 0) this.dependents.delete(dependency);
            }
            this.dependencies.delete(key);
        }

        const fileMetrics = this._fileMetrics.get(key);
        if (fileMetrics) {
            this.metrics.filesAnalyzed = Math.max(0, this.metrics.filesAnalyzed - fileMetrics.analyzed);
            this.metrics.unresolved = Math.max(0, this.metrics.unresolved - fileMetrics.unresolved);
            this.metrics.external = Math.max(0, this.metrics.external - fileMetrics.external);
            this._fileMetrics.delete(key);
            this._refreshUnresolvedSample();
        }
    }

    _removeFileEdges(rel) {
        const key = this._normalizeRel(rel);
        this._removeOutgoingEdges(key);
        const incoming = this.dependents.get(key);
        if (incoming) {
            for (const source of incoming) {
                const dependencies = this.dependencies.get(source);
                if (dependencies?.delete(key)) {
                    this.metrics.edges = Math.max(0, this.metrics.edges - 1);
                    if (dependencies.size === 0) this.dependencies.delete(source);
                }
            }
            this.dependents.delete(key);
        }
    }

    _addFileEdges(file, relSet) {
        const key = this._normalizeRel(file?.rel);
        if (!key || !file) return 0;
        this._removeOutgoingEdges(key);

        const imports = this._extractImports(file);
        if (imports.length === 0) return 0;

        const fileMetrics = { analyzed: 1, unresolved: 0, external: 0, unresolvedSpecs: [] };
        const dependencies = new Set();
        for (const imp of imports) {
            let resolved = null;
            if (file.language === 'python') {
                resolved = this._resolveImport(imp, key, relSet);
            }
            if (resolved) {
                if (resolved !== key) dependencies.add(resolved);
                continue;
            }
            if (this._isExternalSpecifier(imp)) {
                fileMetrics.external++;
                continue;
            }
            resolved = this._resolveImport(imp, key, relSet);
            if (!resolved) {
                fileMetrics.unresolved++;
                fileMetrics.unresolvedSpecs.push(imp);
                continue;
            }
            if (resolved !== key) dependencies.add(resolved);
        }

        this.dependencies.set(key, dependencies);
        for (const dependency of dependencies) {
            if (!this.dependents.has(dependency)) this.dependents.set(dependency, new Set());
            this.dependents.get(dependency).add(key);
        }
        this._fileMetrics.set(key, fileMetrics);
        this.metrics.filesAnalyzed += fileMetrics.analyzed;
        this.metrics.edges += dependencies.size;
        this.metrics.unresolved += fileMetrics.unresolved;
        this.metrics.external += fileMetrics.external;
        this._refreshUnresolvedSample();
        return dependencies.size;
    }

    _extractImports(file) {
        let content;
        try {
            if (file.size > 500000) return [];
            content = fs.readFileSync(file.abs, 'utf8');
        } catch (_) {
            return [];
        }

        if (file.language === 'go') content = this._normalizeGoImports(content);
        const patterns = IMPORT_PATTERNS[file.language] || [];
        const imports = new Set();
        for (const re of patterns) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(content)) !== null) {
                const raw = m[1];
                if (!raw || typeof raw !== 'string') continue;
                imports.add(raw);
            }
        }
        return [...imports];
    }

    _isExternalSpecifier(raw) {
        const spec = String(raw || '').trim();
        if (!spec || spec.startsWith('.') || spec.startsWith('/')) return false;
        if (/^[a-zA-Z]:[\\/]/.test(spec)) return true;
        if (spec.startsWith('node:')) return true;
        return /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:[/.][a-z0-9._-]+)*$/i.test(spec);
    }

    _resolveImport(raw, fromRel, relSet) {
        if (raw.includes('.') && !raw.includes('/') && !raw.startsWith('.')) {
            const parts = raw.split('.');
            const pyPath = parts.join('/');
            const candidates = [
                `${pyPath}.py`,
                `${pyPath}/__init__.py`,
                pyPath,
            ];
            for (const c of candidates) {
                if (relSet.has(c)) return c;
            }
            return null;
        }

        const fromDir = path.posix.dirname(fromRel);
        const base = raw.startsWith('/')
            ? raw.substring(1)
            : path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, raw));

        const extensions = [
            '', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
            '.py', '.rs', '.go', '.java',
            '/index.js', '/index.mjs', '/index.cjs',
            '/index.ts', '/index.tsx', '/index.jsx',
        ];
        for (const ext of extensions) {
            const candidate = base + ext;
            if (relSet.has(candidate)) return candidate;
        }

        const normalized = base.replace(/^\.\//, '');
        for (const ext of extensions) {
            if (relSet.has(normalized + ext)) return normalized + ext;
        }

        return null;
    }

    getDependencies(rel) {
        this._ensureBuilt();
        return [...(this.dependencies.get(this._normalizeRel(rel)) || [])];
    }

    getDependents(rel) {
        this._ensureBuilt();
        return [...(this.dependents.get(this._normalizeRel(rel)) || [])];
    }

    getRelevantFiles(seedFiles, depth = 1, maxFiles = 20) {
        this._ensureBuilt();
        const visited = new Set();
        const queue = seedFiles.map(file => ({ file: this._normalizeRel(file), level: 0 }));

        while (queue.length > 0 && visited.size < maxFiles) {
            const { file, level } = queue.shift();
            if (visited.has(file)) continue;
            if (!projectMemory.getFile(file)) continue;
            visited.add(file);

            if (level >= depth) continue;

            for (const dep of this.getDependencies(file)) {
                if (!visited.has(dep)) queue.push({ file: dep, level: level + 1 });
            }
            for (const dep of this.getDependents(file)) {
                if (!visited.has(dep)) queue.push({ file: dep, level: level + 1 });
            }
        }

        return [...visited];
    }

    getStats() {
        this._ensureBuilt();
        return {
            filesInGraph: this.dependencies.size,
            edges: this.metrics.edges,
            unresolved: this.metrics.unresolved,
            external: this.metrics.external,
            unresolvedSample: this._unresolvedSample.slice(0, 10),
            lastBuildAt: this._lastBuildAt,
        };
    }

    getState() {
        return {
            ...this.getStats(),
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    invalidateFile(rel) {
        if (!this._initialized) return false;
        const key = this._normalizeRel(rel);
        if (!key) return false;

        const affectedSources = [...(this.dependents.get(key) || [])];
        this._removeFileEdges(key);
        const relSet = new Set(projectMemory.getAllFiles().map(file => file.rel));
        const entry = projectMemory.getFile(key);
        if (entry) this._addFileEdges(entry, relSet);
        for (const source of affectedSources) {
            const sourceEntry = projectMemory.getFile(source);
            if (sourceEntry) this._addFileEdges(sourceEntry, relSet);
        }
        this._lastBuildAt = Date.now();
        return true;
    }

    reset(options = {}) {
        this.dependencies.clear();
        this.dependents.clear();
        this.clearSymbols();
        this.metrics = { filesAnalyzed: 0, edges: 0, unresolved: 0, external: 0 };
        this._fileMetrics.clear();
        this._unresolvedSample = [];
        this._lastBuildAt = 0;
        this._needsBuild = options.rebuild !== false;
        if (options.rebuild === true) this.build();
        return {
            filesInGraph: this.dependencies.size,
            edges: this.metrics.edges,
            unresolved: this.metrics.unresolved,
            external: this.metrics.external,
            unresolvedSample: [],
            lastBuildAt: this._lastBuildAt,
        };
    }

    exportData() {
        return {
            ...this.getState(),
            dependencies: [...this.dependencies.entries()].map(([k, v]) => [k, [...v]]),
        };
    }

    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const dependencyGraph = new DependencyGraph();
