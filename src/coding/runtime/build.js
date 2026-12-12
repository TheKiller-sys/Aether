import path from 'path';
import { walkSourceFiles } from './imports.js';
import { resolveTsc, tscCommand } from './tscResolver.js';

const TS_SYNTAX_CODES = new Set([
    'TS1005','TS1009','TS1011','TS1014','TS1016','TS1029','TS1030','TS1036','TS1039','TS1056','TS1068','TS1095','TS1109','TS1110','TS1123','TS1128','TS1131','TS1134','TS1136','TS1141','TS1154','TS1160','TS1161','TS1162','TS1176','TS1185','TS17002','TS17008','TS17013','TS17019',
]);

export function parseCompileErrors(text, projectRoot = null) {
    if (!text || typeof text !== 'string') return [];
    const errors = [];
    const seen = new Set();
    const normalize = file => projectRoot
        ? path.resolve(projectRoot, String(file).trim().replace(/\\/g, '/')).replace(/\\/g, '/')
        : String(file).trim().replace(/\\/g, '/');
    const add = e => {
        const key = e.file + ':' + e.line + ':' + e.column;
        if (!seen.has(key)) { seen.add(key); errors.push(e); }
    };

    const reTs = /([^\r\n(]+\.(?:tsx?|jsx?))\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*([^\n]+)/g;
    let m;
    while ((m = reTs.exec(text)) !== null) {
        add({ file: normalize(m[1]), line: +m[2], column: +m[3], code: m[4], message: m[5].trim(), isSyntax: TS_SYNTAX_CODES.has(m[4]), rawSnippet: m[0].substring(0, 300) });
    }

    const reWp = /(?:^|[\s"'\x60])((?:app|src|components|pages|lib|types)\/[^\s:]+\.(?:tsx?|jsx?)):(\d+):(\d+)/gm;
    while ((m = reWp.exec(text)) !== null) {
        const after = text.substring(m.index + m[0].length, m.index + m[0].length + 500);
        const msgMatch = after.match(/(?:Error:\s*|×\s*|⨯\s*)([^\n]+)/);
        add({ file: normalize(m[1]), line: +m[2], column: +m[3], code: null, message: msgMatch ? msgMatch[1].trim() : 'Compilation error', isSyntax: true, rawSnippet: m[0].substring(0, 300) });
    }

    const reSwc = /╭─\[([^\]:]+):(\d+):(\d+)\]/g;
    while ((m = reSwc.exec(text)) !== null) {
        add({ file: normalize(m[1]), line: +m[2], column: +m[3], code: null, message: 'Syntax error (SWC)', isSyntax: true, rawSnippet: m[0].substring(0, 300) });
    }

    // ─── C/C++ (gcc, g++, clang, clang++) ───
    // Formato: path/file.cpp:12:34: error: mensaje
    //          path/file.cpp:12:34: warning: mensaje
    //          path/file.cpp:12: fatal error: header.h: No such file or directory
    // También soporta el prefijo "In file included from ..." (se ignora).
    const reCpp = /^([^\s:][^:\r\n]*\.(?:c|cc|cpp|cxx|h|hpp|hxx|m|mm|cu)):(\d+)(?::(\d+))?:\s*(fatal error|error|warning|note):\s*(.+)$/gm;
    while ((m = reCpp.exec(text)) !== null) {
        const severity = m[4];
        if (severity === 'note') continue; // los "note:" son contexto, no errores
        const file = m[1].trim();
        // Ignorar rutas de sistema (toolchain headers) para no inundar el reporte
        if (/[\\/](?:include|lib[\\/]gcc|lib[\\/]clang)[\\/]/i.test(file)) continue;
        add({
            file: normalize(file),
            line: +m[2],
            column: m[3] ? +m[3] : null,
            code: severity === 'fatal error' ? 'CPP_FATAL' : (severity === 'warning' ? 'CPP_WARNING' : 'CPP_ERROR'),
            message: m[5].trim(),
            isSyntax: severity === 'fatal error' || /expected|unterminated|missing/i.test(m[5]),
            severity,
            rawSnippet: m[0].substring(0, 300),
        });
    }

    // ─── Linker (ld / lld / collect2) ───
    const reLink = /(?:undefined reference to|multiple definition of)\s+[`'"]([^`'"]+)[`'"]/g;
    while ((m = reLink.exec(text)) !== null) {
        add({
            file: null,
            line: null,
            column: null,
            code: 'LINK_ERROR',
            message: m[0].trim(),
            isSyntax: false,
            rawSnippet: m[0].substring(0, 300),
        });
    }

    // ─── CMake (errores de configuración) ───
    const reCmake = /^CMake Error(?: at ([^\r\n:]+):(\d+)[^\r\n]*)?:\s*\r?\n?([\s\S]*?)(?=\r?\n\r?\n|$)/gm;
    while ((m = reCmake.exec(text)) !== null) {
        add({
            file: m[1] ? normalize(m[1]) : 'CMakeLists.txt',
            line: m[2] ? +m[2] : null,
            column: null,
            code: 'CMAKE_ERROR',
            message: (m[3] || 'CMake error').trim().split(/\r?\n/)[0].substring(0, 400),
            isSyntax: false,
            rawSnippet: m[0].substring(0, 300),
        });
    }

    return errors;
}

export async function runBuildCheck(projectRoot, polyglotEnabled, deps) {
    const pkgPath = deps.path.join(projectRoot, 'package.json');
    if (!deps.fs.existsSync(pkgPath) && !polyglotEnabled) {
        return { ok: true, skipped: true, reason: 'no_package_json', timedOut: false, exitCode: null, errors: [], hasSyntaxErrors: false };
    }
    let pkg = {};
    if (deps.fs.existsSync(pkgPath)) {
        try { pkg = JSON.parse(deps.fs.readFileSync(pkgPath, 'utf8')); }
        catch (_) {
            if (!polyglotEnabled) return { ok: true, skipped: true, reason: 'bad_package_json', timedOut: false, exitCode: null, errors: [], hasSyntaxErrors: false };
        }
    }
    const depsMap = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const hasTs = !!(depsMap.typescript || deps.fs.existsSync(deps.path.join(projectRoot, 'tsconfig.json')));
    const tsc = resolveTsc(projectRoot);
    const hasTsBin = tsc.kind === 'local';
    const hasNext = !!depsMap.next;
    const hasVite = !!depsMap.vite;
    let cmd, args, cmdLabel, kind = null;
    const resolved = polyglotEnabled ? deps.resolveBuildCheck(deps.languageManifests(projectRoot)) : null;
    if (resolved) ({ cmd, args, label: cmdLabel, kind } = resolved);
    else if (polyglotEnabled) return { ok: true, skipped: true, reason: 'no_build_cmd', timedOut: false, exitCode: null, errors: [], hasSyntaxErrors: false };
    else if (hasTs && hasTsBin) ({ cmd, args, label: cmdLabel } = tscCommand(tsc));
    else if (hasNext) { cmd = 'npx'; args = ['next', 'build']; cmdLabel = 'npx next build'; }
    else if (hasVite) { cmd = 'npx'; args = ['vite', 'build']; cmdLabel = 'npx vite build'; }
    else return { ok: true, skipped: true, reason: 'no_build_cmd', timedOut: false, exitCode: null, errors: [], hasSyntaxErrors: false };

    const timeoutMs = deps.tuning('verifier.runtime.buildTimeoutMs', 180000);
    const t0 = Date.now();
    deps.log('info', 'build check: ' + cmdLabel + ' (timeout=' + timeoutMs + 'ms)');
    let r;
    try {
        if (kind === 'php' || kind === 'ruby') {
            const extension = kind === 'php' ? '.php' : '.rb';
            const files = walkSourceFiles(projectRoot, { fs: deps.fs }).filter(file => path.extname(file.rel).toLowerCase() === extension);
            if (files.length === 0) return { ok:true, skipped:true, reason:`no_${kind}_files`, timedOut:false, exitCode:0, errors:[], hasSyntaxErrors:false };
            const results=[];
            for (const file of files) results.push(await deps.exec(cmd,[...args,file.abs],projectRoot,Math.min(timeoutMs,15000)));
            r={ok:results.every(result=>result.ok),exitCode:results.every(result=>result.ok)?0:1,timedOut:results.some(result=>result.timedOut),stdout:results.map(result=>result.stdout).join('\n'),stderr:results.map(result=>result.stderr).join('\n')};
        } else {
            r = await deps.exec(cmd, args, projectRoot, timeoutMs);
        }
    }
    catch (err) { return { ok: false, skipped: true, reason: 'exec_throw: ' + err.message, timedOut: false, exitCode: null, errors: [], hasSyntaxErrors: false }; }
    const combined = (r.stdout || '') + '\n' + (r.stderr || '');
    const errors = parseCompileErrors(combined, projectRoot);
    const syntaxCount = errors.filter(e => e.isSyntax).length;
    deps.log(r.ok ? 'ok' : 'warn', 'build check: exitCode=' + r.exitCode + ' · ' + errors.length + ' error(s) · ' + syntaxCount + ' syntax · ' + (errors.length - syntaxCount) + ' type');
    return { ok: r.ok && errors.length === 0, skipped: false, cmd: cmdLabel, durationMs: Date.now() - t0, kind, exitCode: r.exitCode, timedOut: r.timedOut === true, errors, hasSyntaxErrors: syntaxCount > 0, stdout: (r.stdout || '').substring(0, 5000), stderr: (r.stderr || '').substring(0, 5000) };
}
