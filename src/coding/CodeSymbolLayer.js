// src/coding/CodeSymbolLayer.js
// V1.2 — Extracción de símbolos del proyecto.
//
// CAMBIOS V1.2:
//   · [FIX] extractFile ya no devuelve símbolos obsoletos si el archivo
//     desapareció. Antes leía con readFileSync → catch → return [] sin
//     invalidar el cache → el siguiente find() devolvía símbolos viejos.
//     Ahora, si el archivo no existe, borra el cache y devuelve [].
//   · [NEW] getForFiles(rels) — utilidad para explorar varios archivos
//     en bloque.
//   · [NEW] findInFiles(rels, name, options) — buscar un símbolo
//     solo en archivos concretos.
//   · Conservadas: hash por contenido, invalidateFile, extractFile.

import fs from 'fs';
import crypto from 'crypto';
import { systemCore } from '../core/AgentCore.js';
import { projectMemory } from './ProjectMemory.js';
import { dependencyGraph } from './DependencyGraph.js';

const PATTERNS = {
    javascript: [
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/g },
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g },
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?[a-zA-Z_$][\w$]*\s*=>/g },
        { kind: 'class', re: /(?:^|\n)\s*(?:export\s+)?class\s+([a-zA-Z_$][\w$]*)/g },
        { kind: 'var', re: /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=/g },
        { kind: 'import', re: /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g },
        { kind: 'export', re: /(?:^|\n)\s*export\s+(?:default\s+)?(?:function|class|const|let|var)\s+([a-zA-Z_$][\w$]*)/g },
    ],
    typescript: [
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*[<(]/g },
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g },
        { kind: 'function', re: /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][\w$]*)\s*=\s*(?:async\s*)?[a-zA-Z_$][\w$]*\s*=>/g },
        { kind: 'class', re: /(?:^|\n)\s*(?:export\s+)?(?:abstract\s+)?class\s+([a-zA-Z_$][\w$]*)/g },
        { kind: 'interface', re: /(?:^|\n)\s*(?:export\s+)?interface\s+([a-zA-Z_$][\w$]*)/g },
        { kind: 'type', re: /(?:^|\n)\s*(?:export\s+)?type\s+([a-zA-Z_$][\w$]*)\s*=/g },
        { kind: 'enum', re: /(?:^|\n)\s*(?:export\s+)?enum\s+([a-zA-Z_$][\w$]*)/g },
        { kind: 'import', re: /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g },
        { kind: 'export', re: /(?:^|\n)\s*export\s+(?:default\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([a-zA-Z_$][\w$]*)/g },
    ],
    python: [
        { kind: 'function', re: /(?:^|\n)\s*(?:async\s+)?def\s+([a-zA-Z_]\w*)\s*\(/g },
        { kind: 'class', re: /(?:^|\n)\s*class\s+([a-zA-Z_]\w*)/g },
        { kind: 'import', re: /(?:^|\n)\s*(?:from\s+([\w.]+)\s+)?import\s+([\w., ]+)/g },
    ],
    rust: [
        { kind: 'function', re: /(?:^|\n)\s*(?:pub\s+)?(?:async\s+)?fn\s+([a-zA-Z_]\w*)/g },
        { kind: 'struct', re: /(?:^|\n)\s*(?:pub\s+)?struct\s+([a-zA-Z_]\w*)/g },
        { kind: 'enum', re: /(?:^|\n)\s*(?:pub\s+)?enum\s+([a-zA-Z_]\w*)/g },
        { kind: 'trait', re: /(?:^|\n)\s*(?:pub\s+)?trait\s+([a-zA-Z_]\w*)/g },
        { kind: 'import', re: /(?:^|\n)\s*(?:pub\s+)?use\s+([\w:]+)/g },
    ],
    go: [
        { kind: 'function', re: /(?:^|\n)\s*func\s+(?:\([^)]+\)\s+)?([a-zA-Z_]\w*)/g },
        { kind: 'struct', re: /(?:^|\n)\s*type\s+([a-zA-Z_]\w*)\s+struct/g },
        { kind: 'interface', re: /(?:^|\n)\s*type\s+([a-zA-Z_]\w*)\s+interface/g },
        { kind: 'import', re: /"([^"]+)"/g },
    ],
    java: [
        { kind: 'class', re: /(?:^|\n)\s*(?:public\s+)?(?:abstract\s+|final\s+)?class\s+([a-zA-Z_]\w*)/g },
        { kind: 'interface', re: /(?:^|\n)\s*(?:public\s+)?interface\s+([a-zA-Z_]\w*)/g },
        { kind: 'function', re: /(?:^|\n)\s*(?:public|private|protected)?\s*(?:static\s+)?[\w<>[\]]+\s+([a-zA-Z_]\w*)\s*\(/g },
    ],
};

const GENERIC_PATTERN = [
    { kind: 'function', re: /(?:^|\n)\s*(?:function|def|fn|func|sub)\s+([a-zA-Z_]\w*)/g },
    { kind: 'class', re: /(?:^|\n)\s*class\s+([a-zA-Z_]\w*)/g },
];

function _hashContent(str) {
    return crypto.createHash('sha1').update(str).digest('hex').substring(0, 12);
}

class CodeSymbolLayer {
    constructor() {
        this.cache = new Map();
        this.metrics = {
            extractions: 0,
            cacheHits: 0,
            symbolsTotal: 0,
            cacheInvalidations: 0,
        };
        this._initialized = false;
    }

    async initialize() {
        this._initialized = true;
        for (const file of projectMemory.getAllFiles()) this.extractFile(file.rel);
        systemCore.logSystem('🔣 CodeSymbolLayer V1.2 inicializado');
    }

    extractFile(rel) {
        const fileInfo = projectMemory.getFile(rel);
        if (!fileInfo) {
            // V1.2: si el archivo ya no está indexado, invalidar cache
            if (this.cache.has(rel)) {
                this.cache.delete(rel);
                this.metrics.cacheInvalidations++;
            }
            dependencyGraph.setSymbols(rel, []);
            return [];
        }

        let content;
        try {
            content = fs.readFileSync(fileInfo.abs, 'utf8');
        } catch (_) {
            // V1.2: si el archivo desapareció del disco, invalidar cache
            if (this.cache.has(rel)) {
                this.cache.delete(rel);
                this.metrics.cacheInvalidations++;
            }
            dependencyGraph.setSymbols(rel, []);
            return [];
        }

        const currentHash = _hashContent(content);

        const cached = this.cache.get(rel);
        if (cached && cached.hash === currentHash) {
            this.metrics.cacheHits++;
            dependencyGraph.setSymbols(rel, cached.symbols);
            return cached.symbols;
        }

        const symbols = this._extractFromContent(content, fileInfo.language);
        this.cache.set(rel, { hash: currentHash, symbols });
        dependencyGraph.setSymbols(rel, symbols);
        this.metrics.extractions++;
        this.metrics.symbolsTotal = this._totalSymbols();

        return symbols;
    }

    _extractFromContent(content, language) {
        const patterns = PATTERNS[language] || GENERIC_PATTERN;
        const found = new Map();

        for (const p of patterns) {
            p.re.lastIndex = 0;
            let m;
            while ((m = p.re.exec(content)) !== null) {
                const name = m[1] || m[2];
                if (!name || name.length < 2) continue;
                const line = content.substring(0, m.index).split('\n').length;
                const key = `${p.kind}:${name}`;
                if (!found.has(key)) {
                    found.set(key, { kind: p.kind, name, line });
                }
            }
        }

        return [...found.values()];
    }

    find(name, options = {}) {
        if (!name || typeof name !== 'string') return [];
        const kindFilter = options.kind || null;
        const maxResults = options.max || 30;
        const results = [];

        for (const file of projectMemory.getAllFiles()) {
            if (results.length >= maxResults) break;
            const symbols = this.extractFile(file.rel);
            for (const sym of symbols) {
                if (sym.name === name && (!kindFilter || sym.kind === kindFilter)) {
                    results.push({
                        path: file.rel,
                        line: sym.line,
                        kind: sym.kind,
                        name: sym.name,
                    });
                    if (results.length >= maxResults) break;
                }
            }
        }

        return results;
    }

    findInFiles(rels, name, options = {}) {
        if (!Array.isArray(rels) || !name) return [];
        const kindFilter = options.kind || null;
        const maxResults = options.max || 30;
        const results = [];

        for (const rel of rels) {
            if (results.length >= maxResults) break;
            const symbols = this.extractFile(rel);
            for (const sym of symbols) {
                if (sym.name === name && (!kindFilter || sym.kind === kindFilter)) {
                    results.push({ path: rel, line: sym.line, kind: sym.kind, name: sym.name });
                    if (results.length >= maxResults) break;
                }
            }
        }

        return results;
    }

    getForFile(rel) {
        return this.extractFile(rel);
    }

    getForFiles(rels) {
        if (!Array.isArray(rels)) return [];
        return rels.map(rel => ({ file: rel, symbols: this.extractFile(rel) }));
    }

    invalidateFile(rel) {
        const deleted = this.cache.delete(rel);
        if (deleted) this.metrics.cacheInvalidations++;
        dependencyGraph.setSymbols(rel, []);
        this.extractFile(rel);
        return deleted;
    }

    _totalSymbols() {
        let n = 0;
        for (const entry of this.cache.values()) {
            n += entry.symbols.length;
        }
        return n;
    }

    getState() {
        return {
            cachedFiles: this.cache.size,
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        dependencyGraph.clearSymbols();
        this.cache.clear();
        this.metrics = {
            extractions: 0,
            cacheHits: 0,
            symbolsTotal: 0,
            cacheInvalidations: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const codeSymbolLayer = new CodeSymbolLayer();
