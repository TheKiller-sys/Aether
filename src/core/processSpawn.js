import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

export const IS_WIN = process.platform === 'win32';
export const IS_UNIX = !IS_WIN;

export function winQuote(arg) {
    const s = String(arg);
    return /[\s&|<>^"()]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildWindowsCommandLine(binary, args = []) {
    return [winQuote(binary), ...args.map(winQuote)].join(' ');
}

// FIX(spawn-win): `cmd.exe /d /s /c` no maneja de forma fiable rutas con
// espacios ni argumentos con comillas anidadas. Los ejecutables (.exe/.com o
// rutas reales) se spawnean directo. Solo .cmd/.bat (npm, npx) requieren cmd.exe.
//
// FIX(spawn-env-path): el resolvedor usaba process.env.PATH, ignorando el env
// construido para el hijo (buildSandboxEnv con AGENT_EXTRA_PATH y merge
// PATH/Path). Ahora recibe el PATH del hijo y la caché se invalida por PATH.
const _resolvedCache = new Map();
const _CACHE_MAX = 512;

function _cacheKey(lower, envPath) {
    // Hash barato del PATH: longitud + primeros/últimos 24 chars. Suficiente
    // para invalidar cuando cambia AGENT_EXTRA_PATH o el env del hijo.
    const p = String(envPath || '');
    const sig = `${p.length}:${p.slice(0, 24)}:${p.slice(-24)}`;
    return `${sig}::${lower}`;
}

function _resolveWindowsBinary(binary, envPath) {
    const b = String(binary || '');
    const lower = b.toLowerCase();

    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
        return { useCmd: true, bin: b };
    }

    if (/[\\/]/.test(b)) {
        // FIX(spawn-win): ruta con separador. Si existe, spawn directo con la
        // ruta citada. Si no existe, NO caemos a cmd: devolvemos la ruta tal
        // cual para que el spawn falle con ENOENT explícito en vez de ejecutar
        // un binario distinto del PATH.
        if (/\.(exe|com)$/i.test(b)) return { useCmd: false, bin: b };
        try { if (fs.existsSync(b)) return { useCmd: false, bin: b }; } catch (_) {}
        return { useCmd: false, bin: b };
    }

    if (/\.(exe|com)$/i.test(b)) return { useCmd: false, bin: b };

    const key = _cacheKey(lower, envPath);
    if (_resolvedCache.has(key)) return _resolvedCache.get(key);

    const sourcePath = envPath || process.env.PATH || process.env.Path || '';
    const dirs = String(sourcePath).split(path.delimiter);
    // Preferimos .exe/.com (directo) sobre .cmd/.bat (cmd).
    const exts = ['.exe', '.com', '.cmd', '.bat', ''];
    let result = { useCmd: true, bin: b };

    for (const dir of dirs) {
        if (!dir) continue;
        for (const ext of exts) {
            try {
                if (fs.existsSync(path.join(dir, b + ext))) {
                    result = {
                        useCmd: ext === '.cmd' || ext === '.bat',
                        bin: b + (ext || ''),
                    };
                    if (_resolvedCache.size >= _CACHE_MAX) _resolvedCache.clear();
                    _resolvedCache.set(key, result);
                    return result;
                }
            } catch (_) {}
        }
    }

    if (_resolvedCache.size >= _CACHE_MAX) _resolvedCache.clear();
    _resolvedCache.set(key, result);
    return result;
}

export function spawnPlatform(binary, args = [], options = {}) {
    if (!IS_WIN) {
        return spawn(binary, args, { shell: false, ...options });
    }
    // FIX(spawn-env-path): usar el PATH del hijo, no el del proceso padre.
    const envPath = options.env?.PATH || options.env?.Path || process.env.PATH || process.env.Path;
    const resolved = _resolveWindowsBinary(binary, envPath);
    if (!resolved.useCmd) {
        return spawn(resolved.bin, args, { ...options, shell: false, windowsHide: true });
    }
    return spawn(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', buildWindowsCommandLine(resolved.bin, args)],
        { ...options, shell: false, windowsHide: true },
    );
}

export function killTree(pid, signal = 'SIGTERM') {
    if (!pid) return;
    try {
        if (IS_UNIX) {
            try { process.kill(-pid, signal); } catch (_) {}
        } else {
            try { spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore' }); } catch (_) {}
        }
        try { process.kill(pid, signal); } catch (_) {}
    } catch (_) {}
}
