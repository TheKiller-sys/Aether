import fs from 'fs';
import path from 'path';

const MAX_ANCESTOR_LEVELS = 6;
const ENV_TSC = process.env.AETHER_TSC_PATH || process.env.TSC_PATH || null;

const PLATFORM_PKG = {
    'win32-x64': 'win32-x64', 'win32-arm64': 'win32-arm64',
    'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64',
    'linux-arm': 'linux-arm',
    'darwin-x64': 'darwin-x64', 'darwin-arm64': 'darwin-arm64',
};

const NATIVE_BIN_NAMES = process.platform === 'win32'
    ? ['tsc.exe', 'tsc.cmd', 'tsc']
    : ['tsc', 'tsc.exe'];

// TS 7 no publica `typescript/bin/tsc` utilizable ni `typescript/lib/tsc.js`:
// el compilador vive en @typescript/typescript-<plat>-<arch>/.
function _nativeCandidates(dir) {
    const triple = PLATFORM_PKG[`${process.platform}-${process.arch}`];
    if (!triple) return [];
    const pkgDir = path.join(dir, 'node_modules', '@typescript', `typescript-${triple}`);
    const out = [];
    for (const sub of ['', 'lib', 'bin']) {
        const base = sub ? path.join(pkgDir, sub) : pkgDir;
        for (const name of NATIVE_BIN_NAMES) out.push(path.join(base, name));
        out.push(path.join(base, 'tsc.js'));
    }
    return out;
}

function _candidatePaths(root) {
    const out = [];
    let dir = path.resolve(root || '.');
    for (let i = 0; i < MAX_ANCESTOR_LEVELS; i++) {
        const tsDir = path.join(dir, 'node_modules', 'typescript');
        out.push(path.join(tsDir, 'lib', 'tsc.js'));
        out.push(path.join(tsDir, 'bin', 'tsc'));
        out.push(..._nativeCandidates(dir));
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return out;
}

export function resolveTsc(root) {
    const probed = [];
    if (ENV_TSC) {
        probed.push(ENV_TSC);
        if (fs.existsSync(ENV_TSC)) {
            return { kind: 'local', bin: ENV_TSC, via: 'env', probed };
        }
    }
    for (const candidate of _candidatePaths(root)) probed.push(candidate);
    for (const candidate of probed) {
        if (fs.existsSync(candidate)) return { kind: 'local', bin: candidate, via: 'local', probed };
    }
    return { kind: 'npx', bin: null, probed };
}

function _isJsEntrypoint(file) {
    if (/\.(?:js|mjs|cjs)$/i.test(file)) return true;
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(512);
        const n = fs.readSync(fd, buf, 0, 512, 0);
        const bytes = buf.subarray(0, n);
        if (bytes.indexOf(0) !== -1) return false;
        const head = bytes.toString('utf8');
        if (head.startsWith('#!')) return /node/i.test(head.split('\n')[0]);
        return /^\s*(?:\/\/|\/\*|['"]use strict['"]|import\s|const\s|var\s|let\s|exports\.|module\.exports|require\s*\(|function\s|class\s|async\s|setInterval\s*\(|setTimeout\s*\(|console\.|process\.)/.test(head);
    } catch (_) {
        return false;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
}

// TS 5.x = JS puro (node <bin>); TS 7 = binario por plataforma (ejecutar directo).
export function tscCommand(resolution, args = ['--noEmit']) {
    if (resolution?.kind === 'local') {
        if (_isJsEntrypoint(resolution.bin)) {
            return {
                cmd: process.execPath,
                args: [resolution.bin, ...args],
                label: `node ${path.basename(resolution.bin)} ${args.join(' ')}`,
            };
        }
        return {
            cmd: resolution.bin,
            args,
            label: `${path.basename(resolution.bin)} ${args.join(' ')}`,
        };
    }
    return {
        cmd: 'npx',
        args: ['--yes', '--package', 'typescript@5', '--', 'tsc', ...args],
        label: `npx --package typescript@5 tsc ${args.join(' ')}`,
    };
}

const TSC_UNAVAILABLE = /not found|not recognized|command not found|no se reconoce|ENOENT|ERR_MODULE_NOT_FOUND/i;

export function isTscUnavailable(execution) {
    if (!execution) return false;
    if (execution.spawnError) return true;
    const combined = `${execution.stderr || ''}\n${execution.stdout || ''}`;
    if (/\berror TS\d+:/i.test(combined)) return false;
    return execution.exitCode !== 0 && TSC_UNAVAILABLE.test(combined);
}

export const __testing = { MAX_ANCESTOR_LEVELS, _candidatePaths };
