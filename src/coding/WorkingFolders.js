import fs from 'fs';
import path from 'path';

const PRIORITY = ['src', 'app', 'pages', 'components', 'lib', 'server', 'api', 'packages'];
const IGNORED = new Set(['node_modules', '.git']);

export function detectWorkingFolders(projectRoot, { max = 6 } = {}) {
    const out = [];
    let entries = [];
    try {
        entries = fs.readdirSync(projectRoot, { withFileTypes: true });
    } catch (_) {
        return out;
    }

    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED.has(entry.name)) continue;
        const priority = PRIORITY.indexOf(entry.name);
        if (priority >= 0) {
            out.push({ path: entry.name, reason: 'structural', priority });
        }
    }
    out.sort((a, b) => a.priority - b.priority);

    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
        const declared = Array.isArray(pkg.workspaces)
            ? pkg.workspaces
            : pkg.workspaces?.packages || [];
        for (const value of declared) {
            const workspacePath = String(value).replace(/\/\*$/, '').replace(/\\/g, '/');
            if (!workspacePath || workspacePath.startsWith('../') || path.isAbsolute(workspacePath)) {
                continue;
            }
            const abs = path.resolve(projectRoot, workspacePath);
            const rel = path.relative(projectRoot, abs);
            if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
            if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()
                && !out.some(folder => folder.path === rel.replace(/\\/g, '/'))) {
                out.push({
                    path: rel.replace(/\\/g, '/'),
                    reason: 'monorepo-workspace',
                    priority: 50,
                });
            }
        }
    } catch (_) {}

    if (out.length === 0) {
        const scored = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || IGNORED.has(entry.name)) {
                continue;
            }
            const full = path.join(projectRoot, entry.name);
            scored.push({ path: entry.name, count: _countFiles(full, 3) });
        }
        scored.sort((a, b) => b.count - a.count);
        for (const entry of scored.slice(0, 3)) {
            out.push({ path: entry.path, reason: 'largest-dir', priority: 100 });
        }
    }

    const maxFolders = Math.max(0, Math.floor(Number(max) || 0));
    return out.slice(0, maxFolders);
}

function _countFiles(dir, depth) {
    if (depth <= 0) return 0;
    let count = 0;
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
        return 0;
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.') || IGNORED.has(entry.name)) continue;
        if (entry.isDirectory()) count += _countFiles(path.join(dir, entry.name), depth - 1);
        else if (entry.isFile()) count++;
    }
    return count;
}

export const __testing = { PRIORITY, _countFiles };
