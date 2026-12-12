// src/coding/sandbox.js
// V2.3 — Production hardening (security + concurrency + audit)
//
// CAMBIOS V2.3 (respecto a V2.2):
//   · [SECURITY] `isSafeUrlAsync()` — resuelve DNS y bloquea:
//     DNS rebinding, IPv4-mapped IPv6 (::ffff:127.0.0.1), carrier
//     NAT (100.64.0.0/10), benchmark (198.18.0.0/15), multicast
//     IPv6 (ff00::/8), y loopback/link-local/private en v4 y v6.
//     `isSafeUrl()` (sync) se conserva por compat pero está marcada
//     como INSECURE en JSDoc — los callers nuevos DEBEN usar
//     `isSafeUrlAsync()`.
//   · [SECURITY] `_blockDangerousBinaryArgs()` bloquea `npx <pkg>` y
//     `npm exec <pkg>` para paquetes que no estén en
//     `tuning('sandbox.trustedNpxPackages')` ni instalados en
//     `node_modules/` del proyecto. Antes el LLM podía ejecutar
//     `npx some-evil-pkg` con postinstall scripts arbitrarios.
//   · [SECURITY] `runShellSafe()` añade `detached: true` en Unix y
//     mata el process group completo (SIGTERM → 2s → SIGKILL) para
//     evitar zombies de cascadas `npm → node → worker`.
//   · [NEW] Auditoría opcional de shell: `tuning('sandbox.auditShell')`
//     (default false). Cuando true, cada `runShellSafe()` emite
//     `[shell-audit]` con timestamp, cwd, binario y comando (truncado).
//     Útil en producción para forense / incident response.
//   · [CHANGE] `command.length` máximo: 4000 → 8000 chars.
//   · [NEW] `_categorizeSpawnCode()` añade ESRCH, ELOOP, EAI_AGAIN.
//   · Conservado V2.2: parseShellCommand quote-aware, pipe allowlist,
//     redirect validation, multi-proyecto cwd dinámico, sandbox paths,
//     SSRF básico sync, allowlist de binarios, dangerous args.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
import dns from 'dns/promises';
import { tuning } from '../config/tuning.js';
import { resolveWorkspaceRoot } from '../config/tuning/env.js';
import { projectManager } from '../core/ProjectManager.js';
import { spawnPlatform, killTree } from '../core/processSpawn.js';

// ═══════════════════════════════════════════════════════════════
// ERRORES
// ═══════════════════════════════════════════════════════════════

export class SandboxError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'SandboxError';
        this.code = code;
    }
}

export const MEDIA_EXT = Object.freeze({
    png: 1, jpg: 1, jpeg: 1, webp: 1, gif: 1, avif: 1, ico: 1,
    mp4: 1, webm: 1,
});

// ═══════════════════════════════════════════════════════════════
// PROJECT ROOT (dinámico)
// ═══════════════════════════════════════════════════════════════

export function getWorkspaceRoot() {
    try {
        if (projectManager?.isInitialized?.()) {
            return projectManager.getWorkspaceRoot();
        }
    } catch (_) {}
    return path.resolve(tuning('sandbox.workspaceRoot', resolveWorkspaceRoot()));
}

export function getProjectRoot() {
    try {
        if (projectManager && projectManager.isInitialized()) {
            return projectManager.getActiveRoot();
        }
    } catch (_) {}
    return getWorkspaceRoot();
}

export function getWorkingRoot() {
    const projectRoot = getProjectRoot();
    try {
        if (projectManager?.isInitialized?.()) {
            const paths = projectManager.getWorkingPaths?.() || [];
            if (paths.length === 1) {
                return path.resolve(projectRoot, paths[0]);
            }
        }
    } catch (_) {}
    return projectRoot;
}

export function resolveWorkspacePath(input, options = {}) {
    if (!input || typeof input !== 'string') {
        throw new SandboxError('invalid_path', 'path debe ser un string no vacío');
    }
    if (input.includes('\0')) {
        throw new SandboxError('invalid_path', 'path contiene null byte');
    }

    const root = path.resolve(getWorkspaceRoot());
    const abs = path.isAbsolute(input)
        ? path.resolve(input)
        : path.resolve(root, input);
    const rel = path.relative(root, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new SandboxError(
            'workspace_path_escape',
            `path "${input}" escapa del workspace (${abs})`
        );
    }

    if (options.followSymlinks !== false && fs.existsSync(abs)) {
        try {
            const real = fs.realpathSync(abs);
            const realRel = path.relative(root, real);
            if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
                throw new SandboxError(
                    'workspace_path_escape',
                    `path "${input}" apunta fuera del workspace (${real})`
                );
            }
        } catch (error) {
            if (error instanceof SandboxError) throw error;
        }
    }

    return { abs, rel, workspaceRoot: root };
    return { abs, rel, workspaceRoot: root };
}

// ═══════════════════════════════════════════════════════════════
// LECTURA ABSOLUTA (fuera del proyecto, restringida a AGENT_READ_ROOTS)
// ═══════════════════════════════════════════════════════════════

const ABS_READ_BLOCKED_SEGMENTS = Object.freeze([
    'windows', 'system32', 'syswow64', 'winsxs', 'program files',
    'program files (x86)', 'programdata', '$recycle.bin', 'recovery',
    'system volume information', '.ssh', '.gnupg', '.aws', '.azure',
    '.kube', '.docker',
]);

function _defaultReadRoots() {
    const roots = [];
    try { roots.push(path.resolve(getWorkspaceRoot())); } catch (_) {}
    try {
        // Raíz de instalación de AetherCode: dos niveles por encima de src/coding
        const here = path.dirname(fileURLToPath(import.meta.url));
        roots.push(path.resolve(here, '..', '..'));
    } catch (_) {}
    return [...new Set(roots)];
}

export function getReadRoots() {
    const raw = process.env.AGENT_READ_ROOTS;
    const configured = raw
        ? raw.split(path.delimiter).map(s => s.trim()).filter(Boolean).map(s => path.resolve(s))
        : [];
    return configured.length ? configured : _defaultReadRoots();
}

function _isBlockedAbsolute(abs) {
    const normalized = abs.replace(/\\/g, '/').toLowerCase();
    const segments = normalized.split('/').filter(Boolean);
    // Bloqueo de segmentos sensibles en cualquier profundidad
    for (const seg of segments) {
        if (ABS_READ_BLOCKED_SEGMENTS.includes(seg)) return `segmento bloqueado: ${seg}`;
    }
    // Bloqueo explícito de C:\Windows y derivados
    if (/^[a-z]:\/windows(\/|$)/.test(normalized)) return 'C:\\Windows bloqueado';
    return null;
}

/**
 * Resuelve una ruta absoluta para LECTURA fuera del proyecto.
 * Restringida a getReadRoots() y con blocklist de rutas sensibles.
 */
export function resolveAbsoluteReadPath(input) {
    if (!input || typeof input !== 'string') {
        throw new SandboxError('invalid_path', 'path debe ser un string no vacío');
    }
    if (input.includes('\0')) {
        throw new SandboxError('invalid_path', 'path contiene null byte');
    }
    if (!path.isAbsolute(input)) {
        throw new SandboxError(
            'not_absolute',
            `read_file_absolute requiere ruta absoluta; recibí "${input}". Para rutas relativas usa read_file.`
        );
    }
    const abs = path.resolve(input);
    const blocked = _isBlockedAbsolute(abs);
    if (blocked) {
        throw new SandboxError('absolute_read_blocked', `lectura bloqueada: ${blocked} (${abs})`);
    }
    const roots = getReadRoots();
    const inside = roots.some(root => {
        const rel = path.relative(root, abs);
        return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
    if (!inside) {
        throw new SandboxError(
            'absolute_read_outside_roots',
            `"${abs}" no está dentro de AGENT_READ_ROOTS (${roots.join(', ')})`
        );
    }
    if (fs.existsSync(abs)) {
        try {
            const real = fs.realpathSync(abs);
            const blockedReal = _isBlockedAbsolute(real);
            if (blockedReal) {
                throw new SandboxError('absolute_read_blocked', `lectura bloqueada (symlink): ${blockedReal} (${real})`);
            }
            const realInside = roots.some(root => {
                const rel = path.relative(path.resolve(root), real);
                return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
            });
            if (!realInside) {
                throw new SandboxError(
                    'absolute_read_outside_roots',
                    `el symlink "${input}" apunta fuera de AGENT_READ_ROOTS (${real})`
                );
            }
        } catch (err) {
            if (err instanceof SandboxError) throw err;
        }
    }
    return { abs, roots };
}

/**
 * Resuelve una ruta absoluta para ESCRITURA fuera del proyecto.
 * Mismas roots y blocklist que la lectura, más:
 *  - nunca permite escribir dentro de .git/
 *  - nunca permite escribir en la raíz de una root (debe ser un archivo)
 */
export function resolveAbsoluteWritePath(input) {
    const { abs, roots } = resolveAbsoluteReadPath(input);

    const normalized = abs.replace(/\\/g, '/').toLowerCase();
    if (/(^|\/)\.git(\/|$)/.test(normalized)) {
        throw new SandboxError('git_write_blocked', `no se permite escribir en .git/ (${abs})`);
    }

    for (const root of roots) {
        const rel = path.relative(path.resolve(root), abs);
        if (rel === '') {
            throw new SandboxError(
                'absolute_write_root_blocked',
                `no se puede escribir sobre la raíz de AGENT_READ_ROOTS (${abs})`
            );
        }
    }

    return { abs, roots };
}

// ═══════════════════════════════════════════════════════════════
// TOKENIZADOR DE SHELL (quote-aware)
// ═══════════════════════════════════════════════════════════════

export function tokenizeShell(str) {
    if (!str || typeof str !== 'string') return [];
    const tokens = [];
    let cur = '';
    let quote = null;
    let escaping = false;
    let hasContent = false;

    for (let i = 0; i < str.length; i++) {
        const c = str[i];

        if (escaping) {
            cur += c;
            escaping = false;
            hasContent = true;
            continue;
        }
        // FIX(win-backslash): en Windows, '\' fuera de comillas es separador de ruta
        // literal, no escape. Dentro de comillas dobles SOLO escapa si precede a '"'
        // (regla de CommandLineToArgvW). Así "C:\msys64\bin" no pierde las barras.
        const _isWin = process.platform === 'win32';
        const _backslashEscapes = _isWin
            ? (quote === '"' && str[i + 1] === '"')
            : (quote !== "'");
        if (c === '\\' && _backslashEscapes) {
            escaping = true;
            hasContent = true;
            continue;
        }
        if (quote) {
            if (c === quote) { quote = null; continue; }
            cur += c;
            hasContent = true;
            continue;
        }
        if (c === '"' || c === "'") {
            quote = c;
            hasContent = true;
            continue;
        }
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
            if (hasContent) { tokens.push(cur); cur = ''; hasContent = false; }
            continue;
        }
        cur += c;
        hasContent = true;
    }
    if (hasContent) tokens.push(cur);
    return tokens;
}

function _unquotedIndices(str, chars) {
    const out = [];
    let quote = null;
    let escaping = false;
    const isWin = process.platform === 'win32';
    for (let i = 0; i < str.length; i++) {
        const c = str[i];
        if (escaping) { escaping = false; continue; }
        // FIX(win-backslash): misma regla que tokenizeShell — en Windows dentro de
        // comillas dobles solo escapa '\"' y fuera de comillas '\' es literal.
        const backslashEscapes = isWin
            ? (quote === '"' && str[i + 1] === '"')
            : (quote !== "'");
        if (c === '\\' && backslashEscapes) { escaping = true; continue; }
        if (quote) { if (c === quote) quote = null; continue; }
        if (c === '"' || c === "'") { quote = c; continue; }
        if (chars.includes(c)) out.push(i);
    }
    return out;
    return out;
}

// ═══════════════════════════════════════════════════════════════
// FILESYSTEM
// ═══════════════════════════════════════════════════════════════

export function resolveProjectRootById(projectId) {
    if (!projectId || typeof projectId !== 'string') {
        throw new SandboxError('invalid_project_id', 'projectId debe ser un string no vacío');
    }
    let pm = null;
    try { pm = projectManager?.isInitialized?.() ? projectManager : null; } catch (_) {}
    if (!pm) {
        throw new SandboxError('project_manager_unavailable', 'ProjectManager no inicializado');
    }
    const project = pm.get(projectId);
    if (!project) {
        const known = pm.list().map(p => p.id).join(', ');
        throw new SandboxError('unknown_project', `proyecto "${projectId}" no existe (disponibles: ${known})`);
    }
    return path.resolve(project.path);
}

/**
 * Detecta si `input` empieza por "projects/<id>/..." o "projects\<id>\...".
 * Devuelve { projectId, rest } donde rest es la ruta relativa DENTRO del proyecto,
 * o null si no es una ruta con prefijo de workspace.
 *
 * El objetivo es que la ruta que devuelve browse_workspace ("projects/X/y/z")
 * se pueda pasar tal cual a read_file/list_dir/search_code sin ambigüedad.
 */
function _matchWorkspacePrefix(input) {
    if (typeof input !== 'string') return null;
    const norm = input.replace(/\\/g, '/');
    const m = norm.match(/^projects\/([^/]+)(?:\/(.*))?$/);
    if (!m) return null;
    const projectId = m[1];
    if (!projectId) return null;
    const tail = m[2] || '';
    // rest conserva el prefijo "projects/<id>" para resolver contra la raíz del workspace.
    const rest = tail ? `projects/${projectId}/${tail}` : `projects/${projectId}`;
    return { projectId, rest };
}

export function resolvePath(input, options = {}) {
    if (!input || typeof input !== 'string') {
        throw new SandboxError('invalid_path', 'path debe ser un string no vacío');
    }
    if (input.includes('\0')) {
        throw new SandboxError('invalid_path', 'path contiene null byte');
    }
    // FIX(project-scope): projectId permite operar sobre otro proyecto sin cambiar el activo.
    // FIX(workspace-prefix): una ruta que empieza por "projects/<id>/..." se resuelve
    // contra la raíz del workspace, igual que browse_workspace. Sin esto, pasar la ruta
    // que devuelve browse_workspace a read_file buscaba dentro del proyecto activo y
    // fallaba o leía otro archivo — la "contaminación" aparente entre proyectos.
    const _wsPrefix = _matchWorkspacePrefix(input);
    if (_wsPrefix && !options.projectId && !options.root) {
        const wsRoot = getWorkspaceRoot();
        const absWs = path.resolve(wsRoot, _wsPrefix.rest);
        const relWsNative = path.relative(wsRoot, absWs);
        if (relWsNative.startsWith('..') || path.isAbsolute(relWsNative)) {
            throw new SandboxError(
                'path_escape',
                `path "${input}" escapa del workspace (resuelve a ${absWs})`
            );
        }
        const relWs = relWsNative.replace(/\\/g, '/');
        if (options.forWrite && relWs.split('/').includes('.git')) {
            throw new SandboxError('git_write_blocked', `no se permite escribir en .git/ (${relWs})`);
        }
        return { abs: absWs, rel: relWs, workspaceScoped: true, projectId: _wsPrefix.projectId };
    }

    const projectRoot = options.projectId
        ? resolveProjectRootById(options.projectId)
        : getProjectRoot();
    const root = options.root ? path.resolve(options.root) : projectRoot;
    const rootRel = path.relative(projectRoot, root);
    if (rootRel === '..' || rootRel.startsWith(`..${path.sep}`) || path.isAbsolute(rootRel)) {
        throw new SandboxError('invalid_root', 'root debe estar dentro del proyecto activo');
    }
    const abs = path.isAbsolute(input)
        ? path.resolve(input)
        : path.resolve(root, input);

    const relNative = path.relative(root, abs);
    if (relNative.startsWith('..') || path.isAbsolute(relNative)) {
        throw new SandboxError(
            'path_escape',
            `path "${input}" escapa del proyecto (resuelve a ${abs})`
        );
    }
    const rel = relNative.replace(/\\/g, '/');

    if (options.forWrite && rel.split('/').includes('.git')) {
        throw new SandboxError('git_write_blocked', `no se permite escribir en .git/ (${rel})`);
    }

    if (fs.existsSync(abs) && options.followSymlinks !== false) {
        try {
            const real = fs.realpathSync(abs);
            const realRel = path.relative(root, real);
            if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
                throw new SandboxError(
                    'symlink_escape',
                    `el symlink "${input}" apunta fuera del proyecto (${real})`
                );
            }
        } catch (err) {
            if (err instanceof SandboxError) throw err;
        }
    }

    return { abs, rel };
}

export function statFile(input, options = {}) {
    const { abs, rel } = resolvePath(input, options);
    if (!fs.existsSync(abs)) {
        return { exists: false, abs, rel, isFile: false, isDir: false, size: 0 };
    }
    const stat = fs.statSync(abs);
    return {
        exists: true, abs, rel,
        isFile: stat.isFile(),
        isDir: stat.isDirectory(),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
    };
}

function _looksBinary(buf) {
    const checkLen = Math.min(8192, buf.length);
    for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0) return true;
    }
    return false;
}

export function readFileSafe(input, options = {}) {
    const { abs, rel } = resolvePath(input, options);
    const info = statFile(input, options);

    if (!info.exists) throw new SandboxError('not_found', `no existe: ${rel}`);
    if (!info.isFile) throw new SandboxError('not_a_file', `no es un archivo: ${rel}`);

    const maxBytes = options.maxBytes ?? tuning('sandbox.maxFileBytes', 4294967296);
    if (info.size > maxBytes) {
        throw new SandboxError(
            'file_too_large',
            `archivo demasiado grande: ${rel} (${info.size}B > ${maxBytes}B)`
        );
    }

    const buf = fs.readFileSync(abs);
    if (options.binary === true) {
        return { buffer: buf, abs, rel, size: info.size };
    }
    if (options.allowBinary !== true && _looksBinary(buf)) {
        throw new SandboxError(
            'binary_file',
            `${rel} parece binario; no es legible como texto`
        );
    }

    return { content: buf.toString('utf8'), abs, rel, size: info.size };
}

export function writeFileSafeBinary(input, buffer, options = {}) {
    if (!Buffer.isBuffer(buffer)) {
        throw new SandboxError('invalid_content', 'buffer debe ser un Buffer');
    }
    const { abs, rel } = resolvePath(input, { forWrite: true });
    const ext = path.extname(rel).slice(1).toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(MEDIA_EXT, ext)) {
        throw new SandboxError(
            'ext_not_allowed',
            `.${ext} no permitida para binarios (${Object.keys(MEDIA_EXT).join(', ')})`
        );
    }
    const maxBytes = Number(options.maxBytes) || tuning('media.maxBytes', 26214400);
    if (buffer.length > maxBytes) {
        throw new SandboxError('file_too_large', `${rel}: ${buffer.length}B > ${maxBytes}B`);
    }
    if (options.overwrite !== true && fs.existsSync(abs)) {
        throw new SandboxError('already_exists', `${rel} ya existe`);
    }
    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) {
        try {
            fs.mkdirSync(dir, { recursive: true });
        } catch (err) {
            throw new SandboxError('mkdir_failed', `no pude crear ${dir}: ${err.message}`);
        }
    }
    try {
        fs.writeFileSync(abs, buffer);
        return { abs, rel, bytes: buffer.length };
    } catch (err) {
        throw new SandboxError('write_failed', `write ${rel}: ${err.message}`);
    }
}

export function writeFileSafe(input, content) {
    if (typeof content !== 'string') {
        throw new SandboxError('invalid_content', 'content debe ser un string');
    }
    const { abs, rel } = resolvePath(input, { forWrite: true });

    // FIX-E1: validate JSON before writing (root cause of npm EJSONPARSE)
    // Any .json write is validated atomically. If invalid -> SandboxError.
    // The caller (codingToolRegistry) catches it and returns ok:false so the
    // LLM sees the exact parse error and retries with valid content.
    if (rel.toLowerCase().endsWith('.json')) {
        try {
            JSON.parse(content);
        } catch (jsonErr) {
            throw new SandboxError(
                'invalid_json',
                `JSON inválido en "${rel}": ${jsonErr.message}. ` +
                `El contenido debe ser JSON estricto (sin trailing commas, sin comentarios, todas las comas en su sitio).`
            );
        }
    }

    const maxBytes = tuning('sandbox.maxFileBytes', 4294967296);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > maxBytes) {
        throw new SandboxError(
            'file_too_large',
            `write rechazado: ${rel} (${bytes}B > ${maxBytes}B)`
        );
    }

    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) {
        try { fs.mkdirSync(dir, { recursive: true }); }
        catch (err) {
            throw new SandboxError('mkdir_failed', `no pude crear ${dir}: ${err.message}`);
        }
    }

    try {
        fs.writeFileSync(abs, content, 'utf8');
        return { abs, rel, bytes };
    } catch (err) {
        throw new SandboxError('write_failed', `write ${rel}: ${err.message}`);
    }
}

export function deleteFileSafe(input) {
    const { abs, rel } = resolvePath(input, { forWrite: true });
    const info = statFile(input);
    if (!info.exists) throw new SandboxError('not_found', `no existe: ${rel}`);
    if (!info.isFile) throw new SandboxError('not_a_file', `no es un archivo: ${rel}`);
    try {
        fs.unlinkSync(abs);
        return { abs, rel, deleted: true };
    } catch (err) {
        throw new SandboxError('delete_failed', `delete ${rel}: ${err.message}`);
    }
}

// ═══════════════════════════════════════════════════════════════
// TOOLS DE ESCRITURA
// ═══════════════════════════════════════════════════════════════

export function mkdirSafe(input, { recursive = true } = {}) {
    const { abs, rel } = resolvePath(input, { forWrite: true });
    if (fs.existsSync(abs)) {
        const st = fs.statSync(abs);
        if (st.isDirectory()) return { abs, rel, existed: true };
        throw new SandboxError('not_a_dir', `${rel} existe pero no es directorio`);
    }
    try {
        fs.mkdirSync(abs, { recursive });
        return { abs, rel, existed: false };
    } catch (err) {
        throw new SandboxError('mkdir_failed', `mkdir ${rel}: ${err.message}`);
    }
}

export function touchSafe(input, content = '') {
    if (typeof content !== 'string') {
        throw new SandboxError('invalid_content', 'content debe ser string');
    }
    const { abs, rel } = resolvePath(input, { forWrite: true });
    if (fs.existsSync(abs)) {
        const now = new Date();
        try { fs.utimesSync(abs, now, now); }
        catch (_) {}
        return { abs, rel, created: false };
    }
    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return { abs, rel, created: true };
}

export function copySafe(src, dst, { overwrite = false, recursive = false } = {}) {
    const s = resolvePath(src);
    const d = resolvePath(dst, { forWrite: true });
    if (!fs.existsSync(s.abs)) throw new SandboxError('not_found', `no existe: ${s.rel}`);
    if (fs.existsSync(d.abs) && !overwrite) {
        throw new SandboxError('exists', `${d.rel} ya existe (overwrite=false)`);
    }
    const st = fs.statSync(s.abs);
    if (st.isDirectory()) {
        if (!recursive) {
            throw new SandboxError('is_dir', `${s.rel} es directorio; usa recursive=true`);
        }
        fs.cpSync(s.abs, d.abs, { recursive: true, force: overwrite });
    } else {
        const dir = path.dirname(d.abs);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(s.abs, d.abs);
    }
    return { src: s.rel, dst: d.rel };
}

export function moveSafe(src, dst, { overwrite = false } = {}) {
    const s = resolvePath(src, { forWrite: true });
    const d = resolvePath(dst, { forWrite: true });
    if (!fs.existsSync(s.abs)) throw new SandboxError('not_found', `no existe: ${s.rel}`);
    if (fs.existsSync(d.abs) && !overwrite) {
        throw new SandboxError('exists', `${d.rel} ya existe (overwrite=false)`);
    }
    const dir = path.dirname(d.abs);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    try {
        fs.renameSync(s.abs, d.abs);
        return { src: s.rel, dst: d.rel };
    } catch (err) {
        throw new SandboxError('move_failed', `mv ${s.rel} -> ${d.rel}: ${err.message}`);
    }
}

export function listDirSafe(input, options = {}) {
    const { abs, rel } = resolvePath(input || '.');
    const info = statFile(input || '.');
    if (!info.exists) throw new SandboxError('not_found', `no existe: ${rel}`);
    if (!info.isDir) throw new SandboxError('not_a_dir', `no es un directorio: ${rel}`);

    const recursive = options.recursive === true;
    const maxDepth = Math.max(0, Math.min(50, Number(options.maxDepth) ?? tuning('sandbox.maxDirDepth', 20)));
    const maxEntries = Math.max(1, Number(options.maxEntries) ?? 50000);
    const out = [];

    const walk = (dirAbs, dirRel, depth) => {
        if (depth > maxDepth) return;
        if (out.length >= maxEntries) return;
        let entries;
        try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); }
        catch (_) { return; }
        entries.sort((a, b) => {
            if (a.isDirectory() && !b.isDirectory()) return -1;
            if (!a.isDirectory() && b.isDirectory()) return 1;
            return a.name.localeCompare(b.name);
        });
        for (const entry of entries) {
            if (out.length >= maxEntries) return;
            if (['node_modules', '.git', 'dist', 'build', '.next', 'target',
                 '__pycache__', '.venv', 'venv', '.cache', 'coverage', '.turbo'].includes(entry.name)) {
                continue;
            }
            const childAbs = path.join(dirAbs, entry.name);
            const childRel = path.posix.join(dirRel, entry.name);
            let size = 0;
            try { if (entry.isFile()) size = fs.statSync(childAbs).size; } catch (_) {}
            out.push({
                name: entry.name,
                path: childRel,
                type: entry.isDirectory() ? 'dir' : 'file',
                size,
            });
            if (entry.isDirectory() && recursive) {
                walk(childAbs, childRel, depth + 1);
            }
        }
    };

    walk(abs, rel, 0);
    return {
        path: rel,
        entries: out,
        truncated: out.length >= maxEntries,
    };
}

// ═══════════════════════════════════════════════════════════════
// SSRF GUARD — v4/v6 safety classifier
// ═══════════════════════════════════════════════════════════════

/**
 * Clasifica una IP (v4 o v6) como segura o bloqueada.
 * @param {string} ip
 * @returns {{ ok: boolean, reason?: string }}
 */
function _checkIpSafety(ip) {
    if (!ip || typeof ip !== 'string') {
        return { ok: false, reason: 'invalid_ip' };
    }
    if (!net.isIP(ip)) {
        return { ok: false, reason: 'invalid_ip' };
    }

    if (net.isIPv4(ip)) {
        const parts = ip.split('.').map(Number);
        const [a, b, c] = parts;
        if (a === 0) return { ok: false, reason: 'this_host' };
        if (a === 10) return { ok: false, reason: 'private_10' };
        if (a === 127) return { ok: false, reason: 'loopback' };
        if (a === 169 && b === 254) return { ok: false, reason: 'link_local' };
        if (a === 172 && b >= 16 && b <= 31) return { ok: false, reason: 'private_172' };
        if (a === 192 && b === 168) return { ok: false, reason: 'private_192' };
        if (a === 100 && b >= 64 && b <= 127) return { ok: false, reason: 'carrier_nat' };
        if (a === 198 && (b === 18 || b === 19)) return { ok: false, reason: 'benchmark' };
        if (a === 192 && b === 0 && c === 0) return { ok: false, reason: 'ietf_reserved' };
        if (a === 192 && b === 0 && c === 2) return { ok: false, reason: 'test_net_1' };
        if (a === 198 && b === 51 && c === 100) return { ok: false, reason: 'test_net_2' };
        if (a === 203 && b === 0 && c === 113) return { ok: false, reason: 'test_net_3' };
        if (a >= 240) return { ok: false, reason: 'reserved_future_use' };
        if (a >= 224) return { ok: false, reason: 'multicast_reserved' };
        return { ok: true };
    }

    if (net.isIPv6(ip)) {
        const lower = ip.toLowerCase();
        if (lower === '::' || lower === '::1') return { ok: false, reason: 'loopback_v6' };
        if (lower.startsWith('fe80') || lower.startsWith('fe8')
            || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
            return { ok: false, reason: 'link_local_v6' };
        }
        if (lower.startsWith('fc') || lower.startsWith('fd')) {
            return { ok: false, reason: 'unique_local_v6' };
        }
        if (lower.startsWith('ff')) return { ok: false, reason: 'multicast_v6' };
        if (lower.startsWith('::ffff:')) {
            const v4 = lower.substring(7);
            if (net.isIPv4(v4)) return _checkIpSafety(v4);
        }
        return { ok: true };
    }

    return { ok: false, reason: 'invalid_ip' };
}

/**
 * SSRF guard SÍNCRONO (no resuelve DNS).
 *
 * ⚠️ INSECURE para producción: un dominio que resuelve a 127.0.0.1
 * (DNS rebinding) pasa este check. Usar `isSafeUrlAsync()` en su lugar.
 *
 * @deprecated usar `isSafeUrlAsync()` en código nuevo.
 */
export function isSafeUrl(input, options = {}) {
    try {
        const u = new URL(String(input));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return { ok: false, reason: 'protocol_not_allowed' };
        }
        const host = u.hostname.toLowerCase();

        const allowlist = options.domainAllowlist
            || tuning('security.readUrlDomainAllowlist', []);
        if (Array.isArray(allowlist) && allowlist.length > 0) {
            const allowed = allowlist.some(d => {
                const dn = d.toLowerCase();
                if (dn.startsWith('*.')) {
                    return host.endsWith(dn.slice(1));
                }
                return host === dn;
            });
            if (!allowed) {
                return { ok: false, reason: 'domain_not_in_allowlist' };
            }
        }

        if (host === 'localhost' || host.endsWith('.localhost')) {
            return { ok: false, reason: 'localhost' };
        }

        if (net.isIP(host)) {
            return _checkIpSafety(host);
        }

        return { ok: true };
    } catch (_) {
        return { ok: false, reason: 'invalid_url' };
    }
}

const SANDBOX_ENV_ALLOW = [
    'PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP',
    'HOME', 'USER', 'USERPROFILE', 'LANG', 'LC_ALL', 'SHELL',
    'NODE_OPTIONS', 'npm_config_registry', 'npm_config_cache',
];

const SANDBOX_ENV_BLOCK = /(?:key|token|secret|password|pass|credential|private|auth)/i;

export function buildSandboxEnv(extra = {}) {
    const env = { CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' };
    for (const key of Object.keys(process.env)) {
        if (SANDBOX_ENV_BLOCK.test(key)) continue;
        if (SANDBOX_ENV_ALLOW.includes(key) || key.startsWith('npm_') || key.startsWith('PUBLIC_')) {
            env[key] = process.env[key];
        }
    }

    // FIX(win-path): Windows distingue mayúsculas en el nombre de la variable.
    // Node puede exponer 'Path' en vez de 'PATH'. Mergeamos ambos siempre.
    const _pathParts = [];
    for (const k of ['PATH', 'Path']) {
        const v = process.env[k];
        if (v && typeof v === 'string') {
            for (const seg of v.split(path.delimiter)) {
                if (seg && !_pathParts.includes(seg)) _pathParts.push(seg);
            }
        }
    }

    // AGENT_EXTRA_PATH se prefija: permite apuntar a toolchains (msys64/ucrt64/bin)
    // sin tocar el PATH global del sistema.
    const extraPath = process.env.AGENT_EXTRA_PATH;
    if (extraPath && typeof extraPath === 'string') {
        const prefixed = extraPath.split(path.delimiter).filter(Boolean);
        for (let i = prefixed.length - 1; i >= 0; i--) {
            const seg = prefixed[i];
            const idx = _pathParts.indexOf(seg);
            if (idx >= 0) _pathParts.splice(idx, 1);
            _pathParts.unshift(seg);
        }
    }

    if (_pathParts.length > 0) {
        const joined = _pathParts.join(path.delimiter);
        env.PATH = joined;
        if (process.platform === 'win32') env.Path = joined;
    }

    Object.assign(env, extra);
    return env;
}

/**
 * SSRF guard ASÍNCRONO con resolución DNS.
 *
 * Resuelve el hostname y valida TODAS las IPs devueltas. Bloquea:
 *   · DNS rebinding (dominio → 127.0.0.1, 10.x, 192.168.x, ::1)
 *   · IPv4-mapped IPv6 (::ffff:127.0.0.1)
 *   · Carrier NAT (100.64.0.0/10)
 *   · Benchmark (198.18.0.0/15)
 *   · Multicast IPv6 (ff00::/8)
 *   · Loopback / link-local / private en v4 y v6
 *
 * @param {string} input
 * @param {Object} options
 * @returns {Promise<{ ok: boolean, reason?: string, addresses?: string[] }>}
 */
export async function isSafeUrlAsync(input, options = {}) {
    // 1. Sync check primero (protocolo, allowlist, IP literal, localhost)
    const syncResult = isSafeUrl(input, options);
    if (!syncResult.ok) return syncResult;

    // 2. Resolver DNS y validar TODAS las IPs
    let addresses;
    try {
        const u = new URL(String(input));
        addresses = await dns.lookup(u.hostname, { all: true, verbatim: true });
    } catch (err) {
        return { ok: false, reason: `dns_lookup_failed: ${err.message}` };
    }

    if (!Array.isArray(addresses) || addresses.length === 0) {
        return { ok: false, reason: 'dns_no_addresses' };
    }

    for (const addr of addresses) {
        const result = _checkIpSafety(addr.address);
        if (!result.ok) {
            return {
                ok: false,
                reason: `dns_resolves_to_blocked_ip: ${addr.address} (${result.reason})`,
                addresses: addresses.map(a => a.address),
            };
        }
    }

    return { ok: true, addresses: addresses.map(a => a.address) };
}

// ═══════════════════════════════════════════════════════════════
// SHELL — VALIDACIÓN
// ═══════════════════════════════════════════════════════════════

const SHELL_OPERATORS = new Set(['>', '>>', '<', '<<', '|', '||', '&&', '&', ';']);

const CODE_EXT_RE = /\.(js|mjs|cjs|ts|tsx|jsx|json|py|pyi|rs|go|java|rb|php|c|h|cpp|hpp|cc|cs|swift|kt|scala|sh|bash|zsh|ps1|sql|html|htm|css|scss|sass|less|md|mdx|txt|yaml|yml|toml|ini|env|config|conf|xml|svg|vue|svelte|astro)$/i;

function _looksLikePath(s) {
    if (!s || typeof s !== 'string') return false;
    if (s === '.' || s === '..') return true;
    if (s.startsWith('./') || s.startsWith('../')) return true;
    if (s.startsWith('/') || s.startsWith('~')) return true;
    if (s.includes('/')) return true;
    if (CODE_EXT_RE.test(s)) return true;
    return false;
}

function _assertPathInProject(p, forWrite = false) {
    try {
        resolvePath(p, { forWrite });
    } catch (err) {
        if (err instanceof SandboxError) throw err;
        throw new SandboxError('path_escape', `path "${p}" rechazado: ${err.message}`);
    }
}

/**
 * FIX(spawn-path): valida un binario invocado por ruta absoluta y devuelve la
 * ruta normalizada que debe spawnearse.
 *
 * Reglas:
 *   1. Normaliza la ruta (path.resolve).
 *   2. Debe existir. Si no, spawn_path_not_allowed (motivo: not_found).
 *      NO se cae a búsqueda por nombre: eso ejecutaría otro binario distinto.
 *   3. Si AGENT_ALLOWED_BIN_DIRS está definido, el directorio padre real
 *      (realpath, resuelve symlinks y '..') debe estar dentro de alguno de
 *      esos directorios. Comparación case-insensitive en Windows y con
 *      separador final para evitar que C:\bin case con C:\bin-evil.
 *      Si la variable está vacía, cualquier directorio está permitido
 *      (solo se valida el basename contra la allowlist, ya hecho antes).
 *
 * @param {string} rawPath ruta tal cual la escribió el usuario
 * @param {string} baseName basename ya validado contra allowlist
 * @returns {string} ruta absoluta real a spawnear
 */
function _validateAbsoluteBinary(rawPath, baseName) {
    let abs;
    try {
        abs = path.resolve(rawPath);
    } catch (err) {
        throw new SandboxError('spawn_path_not_allowed', `ruta inválida "${rawPath}": ${err.message}`);
    }

    let stat = null;
    try { stat = fs.statSync(abs); } catch (_) {}
    if (!stat || !stat.isFile()) {
        throw new SandboxError(
            'spawn_path_not_allowed',
            `binario "${rawPath}" no existe o no es un archivo (normalizado: ${abs})`
        );
    }

    const allowedDirs = tuning('sandbox.allowedBinDirs', []);
    if (!Array.isArray(allowedDirs) || allowedDirs.length === 0) {
        // Sin restricción de directorios: se permite cualquier ruta existente.
        return abs;
    }

    const _realDir = (d) => {
        try { return fs.realpathSync(d); } catch (_) { return path.resolve(d); }
    };
    const _norm = (p) => {
        const s = path.resolve(p);
        return process.platform === 'win32' ? s.toLowerCase() : s;
    };
    const _withSep = (p) => p.endsWith(path.sep) ? p : p + path.sep;

    const realDir = _norm(_realDir(path.dirname(abs)));
    const matched = allowedDirs.some((d) => {
        if (!d || typeof d !== 'string') return false;
        const normAllowed = _norm(_realDir(d));
        return _withSep(realDir) === _withSep(normAllowed)
            || _withSep(realDir).startsWith(_withSep(normAllowed));
    });

    if (!matched) {
        throw new SandboxError(
            'spawn_path_not_allowed',
            `directorio de "${baseName}" (${path.dirname(abs)}) no está en AGENT_ALLOWED_BIN_DIRS: ` +
            allowedDirs.join('; ')
        );
    }

    return abs;
}

function _isBinarioCatastrófico(binary) {
    const bin = String(binary || '').toLowerCase().split(/[\\/]/).pop();
    const blocked = tuning('sandbox.catastrophicBlocklist', []);
    return Array.isArray(blocked) && blocked.includes(bin);
}

function _validateShellArgPaths(binary, args, forWrite = false) {
    // V3.0: en dev (strictMode=false) saltamos la validación de paths.
    // El sandbox de cwd + el aislamiento del contenedor Docker cubren
    // el riesgo. En strictMode=true se mantiene la validación original.
    if (!tuning('sandbox.strictMode', false)) return;

    for (const arg of args) {
        if (!arg || typeof arg !== 'string') continue;
        if (SHELL_OPERATORS.has(arg)) continue;
        if (arg.startsWith('-')) {
            const eq = arg.indexOf('=');
            if (eq > 0) {
                const value = arg.slice(eq + 1);
                if (value && _looksLikePath(value)) _assertPathInProject(value, forWrite);
            }
            continue;
        }
        if (_looksLikePath(arg)) _assertPathInProject(arg, forWrite);
    }
}

/**
 * Extrae el nombre base del paquete (sin versión, manejando @scope).
 * "@scope/pkg@1.2.3" → "@scope/pkg"
 * "pkg@1.2.3" → "pkg"
 * "pkg" → "pkg"
 */
function _extractPackageBase(pkg) {
    if (!pkg || typeof pkg !== 'string') return '';
    if (pkg.startsWith('@')) {
        const atIdx = pkg.indexOf('@', 1);
        return atIdx > 0 ? pkg.substring(0, atIdx) : pkg;
    }
    const atIdx = pkg.indexOf('@');
    return atIdx >= 0 ? pkg.substring(0, atIdx) : pkg;
}

/**
 * Comprueba si un paquete de npx/npm-exec es de confianza.
 *
 * Trusted si:
 *   1. Está en `sandbox.trustedNpxPackages` (allowlist curada).
 *   2. Existe en `node_modules/.bin/<bin>` del proyecto.
 *   3. Existe en `node_modules/<pkg>/package.json` del proyecto.
 *
 * En cualquier otro caso → NO trusted → block.
 */
function _isNpxPackageTrusted(pkgName) {
    if (tuning('sandbox.allowAllBinaries', false)) return true;

    if (!pkgName || typeof pkgName !== 'string') return false;

    const base = _extractPackageBase(pkgName);
    if (!base) return false;

    const trusted = tuning('sandbox.trustedNpxPackages', []);
    if (Array.isArray(trusted) && trusted.includes(base)) return true;

    try {
        const projectRoot = getProjectRoot();
        const binName = base.split('/').pop();
        if (fs.existsSync(path.join(projectRoot, 'node_modules', '.bin', binName))) return true;
        if (fs.existsSync(path.join(projectRoot, 'node_modules', base, 'package.json'))) return true;
    } catch (_) {}

    return false;
}

/**
 * Bloquea args peligrosos o que requieren interacción por binario.
 * Recursivo para npx/npm exec.
 */
function _blockDangerousBinaryArgs(binary, args) {
    // V3.0: en dev (strictMode=false) no bloqueamos nada por args.
    // Solo catástrofes por binario (mkfs, shutdown, etc.).
    if (!tuning('sandbox.strictMode', false)) return;

    const bin = String(binary || '').toLowerCase();

    if (bin === 'find') {
        const blocked = ['-exec', '-execdir', '-delete', '-ok', '-okdir', '-fprint'];
        for (const a of args) {
            if (blocked.includes(a)) {
                throw new SandboxError('dangerous_find', `find ${a} bloqueado`);
            }
        }
    }

    if (bin === 'git') {
        const sub = args[0];
        if (sub === 'push') throw new SandboxError('dangerous_git', 'git push bloqueado');
        if (sub === 'filter-branch' || sub === 'filter-repo') {
            throw new SandboxError('dangerous_git', `git ${sub} bloqueado`);
        }
        if (sub === 'reset' && args.includes('--hard')) {
            throw new SandboxError('dangerous_git', 'git reset --hard bloqueado');
        }
        if (sub === 'clean') {
            throw new SandboxError('dangerous_git', 'git clean bloqueado');
        }
        if (sub === 'rebase') {
            throw new SandboxError('dangerous_git', 'git rebase bloqueado');
        }
        if (sub === 'config' && (args.includes('--global') || args.includes('--system'))) {
            throw new SandboxError('dangerous_git', 'git config --global/--system bloqueado');
        }
    }

    if (bin === 'node' || bin === 'nodejs') {
        const blocked = ['-e', '--eval', '-r', '--require', '--loader',
                         '--experimental-loader', '--inspect', '--inspect-brk'];
        for (const a of args) {
            if (blocked.includes(a)) {
                throw new SandboxError('dangerous_eval', `${bin} ${a} bloqueado`);
            }
            if (/^--(require|loader|inspect|eval)=/.test(a)) {
                throw new SandboxError('dangerous_eval', `${bin} ${a.split('=')[0]}= bloqueado`);
            }
        }
    }

    if (bin === 'deno') {
        const blocked = ['eval', '--allow-all', '-A', '--allow-run', '--allow-write=/', '--allow-read=/'];
        for (const a of args) {
            if (blocked.includes(a)) {
                throw new SandboxError('dangerous_eval', `deno ${a} bloqueado`);
            }
        }
    }

    if (bin === 'bun') {
        for (const a of args) {
            if (a === '-e' || a === '--eval') {
                throw new SandboxError('dangerous_eval', `bun ${a} bloqueado`);
            }
        }
    }

    const pyBins = new Set(['python', 'python2', 'python3', 'python3.10',
                            'python3.11', 'python3.12', 'pypy', 'pypy3']);
    if (pyBins.has(bin)) {
        for (const a of args) {
            if (a === '-c' || a === '--command' || a.startsWith('-c=')) {
                throw new SandboxError('dangerous_eval', `${bin} ${a} bloqueado`);
            }
        }
    }

    // ─── Comandos interactivos (requieren stdin, se colgarían 120s) ───
    if (bin === 'npm') {
        const sub = args[0];
        if (['login', 'adduser', 'logout', 'publish'].includes(sub)) {
            throw new SandboxError('interactive_blocked', `npm ${sub} bloqueado`);
        }
        if (sub === 'token' && args[1] === 'create') {
            throw new SandboxError('interactive_blocked', 'npm token create bloqueado');
        }
    }
    if (bin === 'cargo') {
        const sub = args[0];
        if (['login', 'publish', 'yank'].includes(sub)) {
            throw new SandboxError('interactive_blocked', `cargo ${sub} requiere interacción`);
        }
    }

    // ── npx / dlx / exec (solo en strictMode) ──
    if (bin === 'npx') {
        let pkgIdx = -1;
        for (let i = 0; i < args.length; i++) {
            if (args[i].startsWith('-')) continue;
            pkgIdx = i;
            break;
        }
        if (pkgIdx >= 0) {
            const pkg = args[pkgIdx];
            if (!_isNpxPackageTrusted(pkg)) {
                throw new SandboxError(
                    'npx_untrusted_package',
                    `npx "${pkg}" no está en sandbox.trustedNpxPackages ni instalado en node_modules/.`
                );
            }
            _blockDangerousBinaryArgs(pkg, args.slice(pkgIdx + 1));
        }
    }
    if (bin === 'npm' && args[0] === 'exec') {
        const idx = args.indexOf('--');
        const cmdIdx = idx >= 0 ? idx + 1 : 1;
        if (cmdIdx < args.length && !args[cmdIdx].startsWith('-')) {
            const cmd = args[cmdIdx];
            if (!_isNpxPackageTrusted(cmd)) {
                throw new SandboxError(
                    'npm_exec_untrusted',
                    `npm exec "${cmd}" no está en allowlist.`
                );
            }
        }
    }
}

export function parseShellCommand(command) {
    if (!command || typeof command !== 'string') {
        throw new SandboxError('invalid_command', 'command vacío');
    }
    const trimmed = command.trim();
    if (trimmed.length === 0) {
        throw new SandboxError('invalid_command', 'command vacío');
    }
    if (trimmed.length > 8000) {
        throw new SandboxError('command_too_long', 'command > 8000 chars');
    }

    const tokens = tokenizeShell(trimmed);
    if (tokens.length === 0) {
        throw new SandboxError('invalid_command', 'command sin tokens');
    }

    const firstWord = tokens[0];
    // FIX(win-basename): reconocer también backslashes para rutas absolutas Windows.
    const isPathLike = /[\\/]/.test(firstWord);
    const binary = isPathLike ? path.basename(firstWord) : firstWord;
    // FIX(bin-regex): permitimos '+' para g++/clang++ y otros nombres reales de toolchain.
    if (!/^[a-zA-Z0-9_.+-]+$/.test(binary)) {
        throw new SandboxError('invalid_binary', `binario inválido: ${binary}`);
    }

    if (_isBinarioCatastrófico(binary)) {
        throw new SandboxError(
            'catastrophic_binary',
            `binario "${binary}" está en la blocklist de catástrofes`
        );
    }

    const allowlist = tuning('sandbox.shellAllowlist', []);
    // FIX(win-exe): en Windows el binario real llega como 'g++.exe'. Normalizamos
    // la extensión ejecutable antes de comparar contra la allowlist.
    const _normalizeBin = (b) => {
        const s = String(b || '');
        if (process.platform !== 'win32') return s;
        return s.replace(/\.(exe|com)$/i, '');
    };
    // V3.0: allowAllBinaries → skip allowlist
    if (!tuning('sandbox.allowAllBinaries', false)) {
        if (!allowlist.includes(binary) && !allowlist.includes(_normalizeBin(binary))) {
            throw new SandboxError(
                'not_allowed',
                `comando "${binary}" no está en la allowlist. ` +
                `Añádelo a AGENT_SHELL_ALLOWLIST o activa AGENT_ALLOW_ALL_BINARIES=1.`
            );
        }
    }

    // FIX(spawn-path): si el comando es una ruta absoluta, validarla y conservarla.
    // Antes se descartaba y el spawn resolvía por PATH, pudiendo ejecutar otro binario.
    const resolvedBinary = isPathLike ? _validateAbsoluteBinary(firstWord, binary) : binary;

    const pipePositions = _unquotedIndices(trimmed, '|');
    if (pipePositions.length > 0) {
        const segments = [];
        let prev = 0;
        for (const pos of pipePositions) {
            segments.push(trimmed.substring(prev, pos));
            prev = pos + 1;
        }
        segments.push(trimmed.substring(prev));

        for (const seg of segments) {
            const segTokens = tokenizeShell(seg.trim());
            if (segTokens.length === 0) continue;
            const word = segTokens[0];
            const isSegPath = /[\\/]/.test(word);
            const bin = isSegPath ? path.basename(word) : word;
            if (!/^[a-zA-Z0-9_.+-]+$/.test(bin)) {
                throw new SandboxError('invalid_pipe_segment', `tramo inválido en pipe: "${bin}"`);
            }
            if (_isBinarioCatastrófico(bin)) {
                throw new SandboxError('catastrophic_binary', `pipe a "${bin}" bloqueado`);
            }
            if (!tuning('sandbox.allowAllBinaries', false)
                && !allowlist.includes(bin)
                && !allowlist.includes(_normalizeBin(bin))) {
                throw new SandboxError('pipe_not_allowed', `pipe a "${bin}" no permitido`);
            }
            // FIX(spawn-path): validar también rutas absolutas en tramos de pipe.
            if (isSegPath) _validateAbsoluteBinary(word, bin);
            _blockDangerousBinaryArgs(bin, segTokens.slice(1));
        }
    }

    const redirectPositions = _unquotedIndices(trimmed, '>');
    for (const pos of redirectPositions) {
        let end = pos + 1;
        if (trimmed[end] === '>') end++;
        while (end < trimmed.length && /\s/.test(trimmed[end])) end++;
        let targetEnd = end;
        while (targetEnd < trimmed.length && !/[\s;|&]/.test(trimmed[targetEnd])) targetEnd++;
        const target = trimmed.substring(end, targetEnd);
        if (!target) continue;
        if (target.startsWith('/dev/')) continue;
        _assertPathInProject(target, true);
    }

    // Subshell blocked: solo en strictMode
    if (tuning('sandbox.strictMode', false)) {
        if (trimmed.includes('$(') || trimmed.includes('`')) {
            throw new SandboxError('subshell_blocked', 'command substitution no permitido');
        }
    }

    _blockDangerousBinaryArgs(binary, tokens.slice(1));

    _blockDangerousBinaryArgs(binary, tokens.slice(1));

    const writeBins = new Set(['mkdir', 'touch', 'cp', 'mv']);
    _validateShellArgPaths(binary, tokens.slice(1), writeBins.has(binary));

    return { binary, resolvedBinary, args: tokens.slice(1), command: trimmed };
}


// ═══════════════════════════════════════════════════════════════
// SHELL — EJECUCIÓN
// ═══════════════════════════════════════════════════════════════

function _auditShell(command, binary, args, cwd, result) {
    if (!tuning('sandbox.auditShell', false)) return;
    try {
        const redacted = command
            .replace(/((?:api[_-]?key|token|password|secret|bearer)\s*[=:]\s*)(\S+)/gi, '$1<redacted>')
            .replace(/((?:--[^\s=]*(?:token|auth|registry|pass(?:word)?)[^\s=]*=))\S+/gi, '$1<redacted>')
            .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1<redacted>@')
            .replace(/(bearer\s+)(\S+)/gi, '$1<redacted>');
        const preview = redacted.length > 200 ? redacted.substring(0, 200) + '…' : redacted;
        console.log(
            `[shell-audit] ${new Date().toISOString()} ` +
            `cwd=${cwd} bin=${binary} args=${args.length} ` +
            `exit=${result?.exitCode ?? 'n/a'} signal=${result?.signal ?? '-'} ` +
            `timedOut=${!!result?.timedOut} spawnError=${result?.spawnError ?? '-'} ` +
            `cmd=${JSON.stringify(preview)}`
        );
    } catch (_) {}
}

function _categorizeSpawnCode(code) {
    switch (code) {
        case 'ENOENT':     return 'binario no encontrado';
        case 'EACCES':     return 'permiso denegado';
        case 'ENOMEM':     return 'memoria insuficiente';
        case 'ENOSPC':     return 'disco lleno';
        case 'EMFILE':     return 'demasiados archivos abiertos';
        case 'E2BIG':      return 'argumentos demasiado largos';
        case 'ENOEXEC':    return 'binario no ejecutable';
        case 'ELOOP':      return 'symlink loop';
        case 'ESRCH':      return 'proceso no existe';
        case 'EAI_AGAIN':  return 'DNS temporalmente no disponible';
        case 'CWD_INVALID':return 'cwd inválido';
        case 'PARSE_ERROR':return 'comando rechazado por el sandbox';
        default:           return 'error de spawn';
    }
}

/**
 * Ejecuta un comando validado. NUNCA lanza; siempre resuelve con un
 * resultado estructurado.
 *
 * Contrato de retorno:
 *   {
 *     ok:          boolean,
 *     exitCode:    number|null,
 *     signal:      string|null,
 *     stdout:      string,
 *     stderr:      string,
 *     truncated:   boolean,
 *     timedOut:    boolean,
 *     durationMs:  number,
 *     spawnError?: { code: string, message: string }
 *   }
 */
export function runShellSafe(command, options = {}) {
    // ─── Parse (nunca lanza: convertimos a resultado) ───
    let parsed;
    try {
        parsed = parseShellCommand(command);
    } catch (err) {
        const code = err.code || 'PARSE_ERROR';
        return Promise.resolve({
            ok: false,
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: `[sandbox:${code}] ${err.message}`,
            truncated: false,
            timedOut: false,
            durationMs: 0,
            spawnError: { code, message: err.message },
        });
    }

    // ─── CWD ───
    let cwd;
    try {
        cwd = options.cwd
            ? resolvePath(options.cwd, { projectId: options.projectId }).abs
            : (options.projectId ? resolveProjectRootById(options.projectId) : getProjectRoot());
    } catch (err) {
        return Promise.resolve({
            ok: false,
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: `[cwd error] ${err.message}`,
            truncated: false,
            timedOut: false,
            durationMs: 0,
            spawnError: { code: 'CWD_INVALID', message: err.message },
        });
    }

    if (!fs.existsSync(cwd)) {
        return Promise.resolve({
            ok: false,
            exitCode: null,
            signal: null,
            stdout: '',
            stderr: `[cwd error] directorio no existe: ${cwd}`,
            truncated: false,
            timedOut: false,
            durationMs: 0,
            spawnError: { code: 'ENOENT', message: `cwd no existe: ${cwd}` },
        });
    }

    console.log(`[shell-cwd] ${new Date().toISOString()} root=${getProjectRoot()} cwd=${cwd} bin=${parsed.binary}`);

    const requestedTimeout = Number(options.timeoutMs) || tuning('sandbox.shellTimeoutMs', 120000);
    const timeoutMs = Math.max(1000, Math.min(
        tuning('sandbox.maxShellTimeoutMs', 300000),
        requestedTimeout
    ));
    const maxOutputBytes = Math.max(
        256,
        Number(options.maxOutputBytes) || tuning('sandbox.maxShellOutputBytes', 10485760)
    );
    const isUnix = process.platform !== 'win32';

    return new Promise((resolve) => {
        const t0 = Date.now();

        let child;
        try {
            child = spawnPlatform(parsed.resolvedBinary || parsed.binary, parsed.args, {
                cwd,
                detached: isUnix,
                env: buildSandboxEnv(),
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            const code = err.code || 'SPAWN_SYNC_ERROR';
            _auditShell(parsed.command, parsed.binary, parsed.args, cwd, {
                exitCode: null, signal: null, timedOut: false, spawnError: code,
            });
            resolve({
                ok: false,
                exitCode: null,
                signal: null,
                stdout: '',
                stderr: `[spawn sync error: ${code}] ${err.message}`,
                truncated: false,
                timedOut: false,
                durationMs: Date.now() - t0,
                spawnError: { code, message: err.message },
            });
            return;
        }

        let stdout = '';
        let stderr = '';
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let stdoutTruncated = false;
        let stderrTruncated = false;
        let timedOut = false;
        let settled = false;

        const settle = (patch) => {
            if (settled) return;
            settled = true;
            _auditShell(parsed.command, parsed.binary, parsed.args, cwd, {
                exitCode: patch.exitCode ?? null,
                signal: patch.signal ?? null,
                timedOut,
                spawnError: patch.spawnError?.code || patch.spawnError || null,
            });
            resolve({
                exitCode: null,
                signal: null,
                stdout,
                stderr,
                truncated: stdoutTruncated || stderrTruncated,
                stdoutTruncated,
                stderrTruncated,
                timedOut,
                durationMs: Date.now() - t0,
                ...patch,
            });
        };

        const killGroup = (sig) => {
            killTree(child.pid, sig);
        };

        child.stdout.on('data', (chunk) => {
            if (stdoutTruncated) return;
            const remaining = maxOutputBytes - stdoutBytes;
            if (chunk.length > remaining) {
                stdoutTruncated = true;
                stdout += chunk.subarray(0, Math.max(0, remaining)).toString('utf8') + '\n…[salida stdout truncada]';
                return;
            }
            stdoutBytes += chunk.length;
            stdout += chunk.toString('utf8');
        });

        child.stderr.on('data', (chunk) => {
            if (stderrTruncated) return;
            const remaining = maxOutputBytes - stderrBytes;
            if (chunk.length > remaining) {
                stderrTruncated = true;
                stderr += chunk.subarray(0, Math.max(0, remaining)).toString('utf8') + '\n…[salida stderr truncada]';
                return;
            }
            stderrBytes += chunk.length;
            stderr += chunk.toString('utf8');
        });

        const timer = setTimeout(() => {
            timedOut = true;
            killGroup('SIGTERM');
            setTimeout(() => killGroup('SIGKILL'), 2000).unref?.();
        }, timeoutMs);
        if (timer.unref) timer.unref();

        // 'exit' se emite ANTES de drenar stdout/stderr; 'close' garantiza que todos los 'data' llegaron.
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            settle({
                ok: code === 0 && !timedOut,
                exitCode: code,
                signal,
            });
        });

        child.on('error', (err) => {
            clearTimeout(timer);
            const code = err.code || 'UNKNOWN_SPAWN_ERROR';
            const tagged = `[spawn error: ${code}] ${err.message}`;
            stderr = stderr ? `${stderr}\n${tagged}` : tagged;
            settle({
                ok: false,
                spawnError: { code, message: err.message },
            });
        });
    });
}

// ═══════════════════════════════════════════════════════════════
// DETECCIÓN DE PROYECTO / TEST RUNNER / LINTER
// ═══════════════════════════════════════════════════════════════

export function detectProjectType() {
    const root = getProjectRoot();
    const has = (f) => fs.existsSync(path.join(root, f));

    if (has('deno.json') || has('deno.jsonc')) return 'deno';
    if (has('bun.lockb') || has('bun.lock')) return 'bun';

    if (has('package.json')) {
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
            const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
            if (deps.typescript) return 'node-typescript';
            if (deps.next) return 'nextjs';
            if (deps.react) return 'node-react';
            if (deps.vue) return 'vue';
            if (deps.svelte) return 'svelte';
            if (deps.express || deps.fastify || deps.koa) return 'node-backend';
            return 'node';
        } catch (_) {
            return 'node';
        }
    }
    if (has('pyproject.toml') || has('pytest.ini') || has('setup.py')) return 'python';
    if (has('Cargo.toml')) return 'rust';
    if (has('go.mod')) return 'go';
    if (has('pom.xml') || has('build.gradle')) return 'java';
    if (has('composer.json')) return 'php';
    if (has('Gemfile')) return 'ruby';
    return 'unknown';
}

export function detectTestRunner() {
    const root = getProjectRoot();
    const has = (f) => fs.existsSync(path.join(root, f));
    const type = detectProjectType();

    if (type === 'bun') {
        return { cmd: 'bun test', kind: 'bun-test' };
    }
    if (type === 'deno') {
        return { cmd: 'deno test -A', kind: 'deno-test' };
    }

    if (type.startsWith('node')) {
        if (has('package.json')) {
            try {
                const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
                const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
                if (deps.vitest) return { cmd: 'npx vitest run', kind: 'vitest' };
                if (deps.jest) return { cmd: 'npx jest', kind: 'jest' };
                if (deps.mocha) return { cmd: 'npx mocha', kind: 'mocha' };
                const testScript = String(pkg.scripts?.test || '').trim();
                const placeholder = /^(echo\b|node\s+-e\b|exit\b)/i.test(testScript)
                    || /no test|not implemented|TODO|coming soon/i.test(testScript);
                if (testScript && !placeholder) {
                    return { cmd: 'npm test', kind: 'npm-test' };
                }
            } catch (_) {}
        }
        return null;
    }
    if (type === 'python') return { cmd: 'pytest', kind: 'pytest' };
    if (type === 'rust') return { cmd: 'cargo test', kind: 'cargo-test' };
    if (type === 'go') return { cmd: 'go test ./...', kind: 'go-test' };
    return null;
}

export function detectLinter() {
    const root = getProjectRoot();
    const type = detectProjectType();
    const has = (f) => fs.existsSync(path.join(root, f));

    if (has('biome.json') || has('biome.jsonc')) {
        return { cmd: 'npx biome check .', kind: 'biome' };
    }

    if (type === 'deno') {
        return { cmd: 'deno lint', kind: 'deno-lint' };
    }

    if (type.startsWith('node') || type === 'bun') {
        // V3.0: NO usar tsc como linter. tsc es type-checker, no linter.
        // Los errores de tipo ya los captura AutoFixer._runTsc / CodingLoop._incrementalTscCheck.
        // Si no hay linter real configurado, devolver null (se skipea).
        if (has('.eslintrc') || has('.eslintrc.js') || has('.eslintrc.json')
            || has('.eslintrc.cjs') || has('.eslintrc.mjs')
            || has('eslint.config.js') || has('eslint.config.mjs')
            || has('eslint.config.cjs')) {
            return { cmd: 'npx eslint .', kind: 'eslint' };
        }
        return null;  // ← no hay linter configurado → skip
    }
    if (type === 'python') {
        if (has('mypy.ini') || has('pyproject.toml')) {
            return { cmd: 'python3 -m mypy .', kind: 'mypy' };
        }
        return { cmd: 'python3 -m compileall -q .', kind: 'compileall' };
    }
    if (type === 'rust') return { cmd: 'cargo check', kind: 'cargo-check' };
    if (type === 'go') return { cmd: 'go vet ./...', kind: 'go-vet' };
    return null;
}
