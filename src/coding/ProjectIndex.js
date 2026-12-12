import { tuning } from '../config/tuning.js';
import { projectMemory } from './ProjectMemory.js';
import { codeSymbolLayer } from './CodeSymbolLayer.js';
import { dependencyGraph } from './DependencyGraph.js';
import { readFileSafe, getProjectRoot } from './sandbox.js';
import { projectManager } from '../core/ProjectManager.js';

const BINARY_RE = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|mp4|webm|mov|avi|mp3|wav|ogg|woff2?|ttf|otf|eot|zip|gz|tar|pdf|so|dylib|dll|exe|bin|class|jar|wasm|db|sqlite3?)$/i;
const MODES = new Set(['tree', 'index', 'symbols', 'imports', 'full']);

function _norm(rel) {
    return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function _limits() {
    const int = (key, fallback) =>
        Math.max(1, Math.floor(Number(tuning(key, fallback)) || fallback));
    return {
        maxFiles: int('coding.analysisMaxFiles', 500),
        pageSize: int('coding.analysisPageSize', 25),
        maxPageSize: int('coding.analysisMaxPageSize', 100),
        maxCharsPerPage: int('coding.analysisMaxCharsPerPage', 200000),
        maxContentBytes: int('coding.analysisMaxContentBytesPerFile', 20000),
    };
}

class ProjectIndex {
    constructor() {
        this._cache = null;
        this.metrics = { builds: 0, cacheHits: 0, pages: 0 };
    }

    _signature() {
        const workingPaths = projectManager?.isInitialized?.()
            ? projectManager.getWorkingPaths?.() || []
            : [];
        return `${String(getProjectRoot() || process.cwd())}|${workingPaths.join('|')}`;
    }

    _filterFiles(raw, { maxFiles, language, pathPrefix, pathPrefixes, filter }) {
        const _cleanPrefix = (p) => {
            const normalized = _norm(p);
            return normalized ? normalized.replace(/\/+$/, '') : normalized;
        };
        const prefixes = Array.isArray(pathPrefixes)
            ? pathPrefixes.map(_cleanPrefix).filter(Boolean)
            : (pathPrefix ? [_cleanPrefix(pathPrefix)] : null);
        const needle = filter ? String(filter).toLowerCase() : null;
        const out = [];
        for (const entry of raw) {
            const rel = _norm(entry.rel || entry.path);
            if (!rel || BINARY_RE.test(rel)) continue;
            if (prefixes && !prefixes.some(prefix =>
                rel === prefix || rel.startsWith(`${prefix}/`)
            )) continue;
            if (needle && !rel.toLowerCase().includes(needle)) continue;
            if (language && String(entry.language || '') !== String(language)) continue;
            out.push({
                rel,
                size: Number(entry.size) || 0,
                language: entry.language || null,
                mtimeMs: Number(entry.mtimeMs) || 0,
                hash: entry.hash || null,
            });
        }
        out.sort((a, b) => a.rel.localeCompare(b.rel));
        return out.slice(0, maxFiles);
    }

    buildIndex(options = {}) {
        const workingPaths = (() => {
            try {
                if (projectManager?.isInitialized?.()) {
                    return projectManager.getWorkingPaths?.() || [];
                }
            } catch (_) {}
            return [];
        })();
        if (workingPaths.length > 0 && !options.pathPrefix && !options.pathPrefixes) {
            options = { ...options, pathPrefixes: workingPaths };
        }
        const limits = _limits();
        const signature = this._signature();
        if (this._cache && this._cache.signature === signature) {
            this.metrics.cacheHits++;
            return this._filterFiles(this._cache.files, { ...limits, ...options });
        }

        const raw = projectMemory.getAllFiles() || [];
        this.metrics.builds++;
        this._cache = { signature, files: raw };
        return this._filterFiles(raw, { ...limits, ...options });
    }

    _symbolsFor(rels) {
        return new Map(
            codeSymbolLayer.getForFiles(rels).map(entry => [
                _norm(entry.file),
                (entry.symbols || []).slice(0, 40).map(symbol => ({
                    kind: symbol.kind,
                    name: symbol.name,
                    line: symbol.line,
                })),
            ])
        );
    }

    _importsFor(rel) {
        const dependencies = dependencyGraph.getDependencies(rel);
        return Array.isArray(dependencies) ? dependencies.slice(0, 40) : null;
    }

    _content(rel, maxBytes) {
        try {
            const { content, size } = readFileSafe(rel);
            const cut = content.slice(0, maxBytes);
            return { content: cut, truncated: cut.length < content.length, size };
        } catch (_) {
            return null;
        }
    }

    getPage({
        offset = 0, limit = null, mode = 'index',
        language = null, pathPrefix = null, filter = null,
        includeContent = false,
    } = {}) {
        const limits = _limits();
        const effectiveMode = MODES.has(mode) ? mode : 'index';
        const files = this.buildIndex({ language, pathPrefix, filter });
        const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
        const requested = Math.floor(Number(limit) || limits.pageSize);
        const safeLimit = Math.min(limits.maxPageSize, Math.max(1, requested));
        const slice = files.slice(safeOffset, safeOffset + safeLimit);
        const wantSymbols = effectiveMode === 'symbols' || effectiveMode === 'full';
        const wantImports = effectiveMode === 'imports' || effectiveMode === 'full';
        const symbolsMap = wantSymbols ? this._symbolsFor(slice.map(file => file.rel)) : null;
        let charsUsed = 0;
        const rows = [];

        for (const file of slice) {
            if (effectiveMode === 'tree') {
                const projected = file.rel.length + 1;
                if (charsUsed + projected > limits.maxCharsPerPage) break;
                charsUsed += projected;
                rows.push({ path: file.rel });
                continue;
            }
            const row = {
                path: file.rel,
                size: file.size,
                language: file.language,
                mtimeMs: file.mtimeMs,
            };
            if (wantSymbols) row.symbols = symbolsMap.get(file.rel) || [];
            if (wantImports) row.imports = this._importsFor(file.rel);
            if (includeContent) {
                const content = this._content(file.rel, limits.maxContentBytes);
                if (content) {
                    row.content = content.content;
                    row.contentTruncated = content.truncated;
                }
            }
            const projected = row.path.length + (row.content?.length || 0)
                + (wantSymbols ? 400 : 0) + (wantImports ? 200 : 0) + 80;
            if (charsUsed + projected > limits.maxCharsPerPage && rows.length > 0) break;
            charsUsed += projected;
            rows.push(row);
        }

        const nextOffset = safeOffset + rows.length < files.length
            ? safeOffset + rows.length
            : null;
        this.metrics.pages++;
        return {
            mode: effectiveMode,
            totalFiles: files.length,
            offset: safeOffset,
            limit: safeLimit,
            returned: rows.length,
            nextOffset,
            truncated: nextOffset !== null || rows.length < slice.length,
            filters: { language, pathPrefix, filter, includeContent: !!includeContent },
            files: rows,
        };
    }

    invalidate() {
        this._cache = null;
    }

    reset() {
        this._cache = null;
        this.metrics = { builds: 0, cacheHits: 0, pages: 0 };
    }

    getState() {
        return {
            cached: !!this._cache,
            cachedFiles: this._cache?.files?.length || 0,
            limits: _limits(),
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}
    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const projectIndex = new ProjectIndex();
export const __testing = { _norm, _limits, MODES, ProjectIndex };
