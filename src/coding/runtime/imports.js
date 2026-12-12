import path from 'path';

export const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.next', 'target',
    '__pycache__', '.venv', 'venv', 'coverage', '.cache', '.turbo',
    '.aether', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'out',
    '.output', 'vendor',
]);
export const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.astro']);
export const IMPORT_SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
export const IMPORT_PATTERNS = [
    /import\s+(?:[^'"\n]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
];
export const EXTENSIONS_TO_TRY = [
    '', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.astro', '.json',
    '.css', '.scss', '.sass', '.less', '.svg', '.png', '.jpg', '.webp',
    '/index.js', '/index.mjs', '/index.ts', '/index.tsx', '/index.jsx', '/index.vue', '/index.svelte',
];

export function loadPathAliases(projectRoot, { fs }) {
    const aliases = [];
    for (const cfgName of ['tsconfig.json', 'jsconfig.json']) {
        const p = path.join(projectRoot, cfgName);
        if (!fs.existsSync(p)) continue;
        try {
            let raw = fs.readFileSync(p, 'utf8');
            if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
            raw = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
            const cfg = JSON.parse(raw);
            const baseUrl = String(cfg.compilerOptions?.baseUrl || '.').replace(/\\/g, '/');
            const paths = cfg.compilerOptions?.paths || {};
            for (const [pattern, targets] of Object.entries(paths)) {
                if (!Array.isArray(targets) || targets.length === 0) continue;
                const target = String(targets[0]).replace(/\\/g, '/');
                if (!pattern.endsWith('/*') || !target.endsWith('/*')) continue;
                const prefix = pattern.slice(0, -1);
                const targetBase = target.slice(0, -1);
                const resolvedBase = path.posix.normalize(path.posix.join(baseUrl === '.' ? '' : baseUrl, targetBase)).replace(/^\.\//, '').replace(/\/$/, '');
                aliases.push({ prefix, targetBase: resolvedBase + '/' });
            }
        } catch (_) {}
        break;
    }
    aliases.sort((a, b) => b.prefix.length - a.prefix.length);
    return aliases;
}

export function resolveAliasedImport(spec, aliases) {
    for (const a of aliases) {
        if (spec.startsWith(a.prefix)) return path.posix.join(a.targetBase, spec.slice(a.prefix.length)).replace(/^\.\//, '');
    }
    return null;
}

export function walkSourceFiles(projectRoot, { fs }) {
    const out = [];
    const walk = (dirAbs, dirRel) => {
        let entries;
        try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (_) { return; }
        for (const entry of entries) {
            if (IGNORED_DIRS.has(entry.name)) continue;
            if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
            const abs = path.join(dirAbs, entry.name);
            const rel = dirRel ? path.join(dirRel, entry.name) : entry.name;
            if (entry.isDirectory()) { walk(abs, rel); continue; }
            if (entry.isFile() && SOURCE_EXT.has(path.extname(entry.name).toLowerCase())) out.push({ rel, abs });
        }
    };
    walk(projectRoot, '');
    return out;
}

export function verifyImports(projectRoot, { fs, log, metrics }) {
    const missing = [];
    const files = walkSourceFiles(projectRoot, { fs });
    const allFiles = new Set(files.map(f => f.rel));
    metrics.importsChecked += files.length;
    const aliases = loadPathAliases(projectRoot, { fs });
    if (aliases.length) log('info', 'verifyImports: ' + aliases.length + ' alias(es) cargados: ' + aliases.map(a => a.prefix).join(', '));

    for (const { rel, abs } of files) {
        const ext = path.extname(rel).toLowerCase();
        if (!IMPORT_SOURCE_EXT.has(ext)) continue;
        let content;
        try { content = fs.readFileSync(abs, 'utf8'); } catch (_) { continue; }
        const seen = new Set();
        for (const re of IMPORT_PATTERNS) {
            re.lastIndex = 0;
            let m;
            while ((m = re.exec(content)) !== null) {
                const spec = m[1];
                if (!spec || seen.has(spec)) continue;
                let base = null;
                if (spec.startsWith('.') || spec.startsWith('/')) {
                    const fromDir = path.posix.dirname(rel);
                    base = spec.startsWith('/') ? spec.slice(1)
                        : path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, spec));
                } else if (aliases.length) base = resolveAliasedImport(spec, aliases);
                if (base === null) continue;
                seen.add(spec);
                const line = content.substring(0, m.index).split('\n').length;
                const tried = [];
                let found = false;
                for (const tryExt of EXTENSIONS_TO_TRY) {
                    const cand = (base + tryExt).replace(/^\.\//, '');
                    tried.push(cand);
                    if (allFiles.has(cand)) { found = true; break; }
                }
                if (!found) {
                    if (spec.startsWith('..') && spec.split('../').length > 4) continue;
                    metrics.importErrors++;
                    missing.push({ from: rel, specifier: spec, line, tried: tried.slice(0, 8) });
                }
            }
        }
    }
    return { ok: missing.length === 0, checked: files.length, missing };
}
