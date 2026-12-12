import { parseCompileErrors } from './build.js';
import { walkSourceFiles } from './imports.js';
import { resolveTsc, tscCommand, isTscUnavailable } from './tscResolver.js';

const CONFIG_FILES = [
    'next.config.js', 'next.config.mjs',
    'vite.config.js', 'vite.config.mjs',
    'svelte.config.js', 'svelte.config.mjs',
    'postcss.config.js', 'postcss.config.mjs', 'postcss.config.cjs',
    'tailwind.config.js', 'tailwind.config.mjs', 'tailwind.config.cjs',
    'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs',
];

function _has(deps, root, rel) {
    try {
        return deps.fs.existsSync(deps.path.join(root, rel));
    } catch {
        return false;
    }
}

function _isEsmProject(deps, root) {
    try {
        const raw = deps.fs.readFileSync(deps.path.join(root, 'package.json'), 'utf8');
        return JSON.parse(raw).type === 'module';
    } catch {
        return false;
    }
}

function _nodeCheckError(output, file, code) {
    const text = String(output || '');
    const lineMatch = text.match(/:(\d+)\s*\n/);
    const typeMatch = text.match(/(\w+Error):\s*([^\n]+)/);
    return {
        isSyntax: true,
        file,
        line: lineMatch ? Number(lineMatch[1]) : null,
        column: null,
        code,
        message: typeMatch ? `${typeMatch[1]}: ${typeMatch[2].trim()}` : 'node --check falló',
    };
}

function _finish(result, startedAt) {
    result.syntaxErrors = result.errors.filter(error => error.isSyntax !== false).length;
    result.typeErrors = result.errors.filter(error => error.isSyntax === false).length;
    result.hasSyntaxErrors = result.syntaxErrors > 0;
    result.durationMs = Date.now() - startedAt;
    result.verdict = result.hasSyntaxErrors || result.failed
        ? 'fail'
        : result.oracle && !result.skipped ? 'pass' : 'unverifiable';
    result.ok = result.verdict !== 'fail';
    result.skipped = result.verdict === 'unverifiable';
    return result;
}

export async function runSyntaxCheck(projectRoot, deps) {
    const startedAt = Date.now();
    const result = {
        ok: true,
        skipped: false,
        reason: null,
        root: projectRoot || null,
        checks: { tsc: null, configs: null, js: null },
        errors: [],
        syntaxErrors: 0,
        typeErrors: 0,
        hasSyntaxErrors: false,
        timedOut: false,
        durationMs: 0,
    };

    if (!projectRoot) {
        result.skipped = true;
        result.reason = 'no_project_root';
        return _finish(result, startedAt);
    }

    const tscConfig = _has(deps, projectRoot, 'tsconfig.json');
    const allSourceFiles = walkSourceFiles(projectRoot, { fs: deps.fs });
    const typeScriptFiles = allSourceFiles.filter(file =>
        ['.ts', '.tsx'].includes(deps.path.extname(file.rel).toLowerCase())
    );
    const isTsProject = tscConfig || typeScriptFiles.length > 0;
    if (isTsProject) {
        const resolution = resolveTsc(projectRoot);
        let _tscArgs = ['--noEmit'];
        try {
            const _tsRaw = deps.fs.readFileSync(deps.path.join(projectRoot, 'tsconfig.json'), 'utf8');
            if (/"jsx"\s*:\s*"(preserve|react-native)"/i.test(_tsRaw)) {
                _tscArgs = ['--noEmit', '--jsx', 'react-jsx'];
            }
        } catch (_) {}
        const { cmd, args, label } = tscCommand(resolution, _tscArgs);
        const timeoutMs = deps.tuning('verifier.syntax.tscTimeoutMs', 120000);
        const execution = await deps.exec(cmd, args, projectRoot, timeoutMs);
        result.checks.tsc = {
            cmd: label,
            kind: resolution.kind,
            probed: resolution.probed,
            exitCode: execution.exitCode,
            timedOut: execution.timedOut === true,
            errors: 0,
            durationMs: execution.durationMs,
        };
        result.timedOut = execution.timedOut === true;
        if (isTscUnavailable(execution)) {
            result.checks.tsc.skipped = true;
            result.checks.tsc.reason = 'tsc_unresolvable';
            result.skipped = true;
            result.reason = 'tsc_unresolvable';
            result.unverifiableDetail = {
                probed: resolution.probed,
                stderr: String(execution.stderr || execution.stdout || '').substring(0, 400),
            };
        } else {
            const diagnostics = parseCompileErrors(
                `${execution.stdout || ''}\n${execution.stderr || ''}`,
                projectRoot
            );
            result.checks.tsc.errors = diagnostics.length;
            result.errors.push(...diagnostics);
            result.oracle = 'tsc';
            if (execution.exitCode !== 0 && diagnostics.length === 0) {
                result.failed = true;
                result.errors.push({
                    isSyntax: false, file: 'tsconfig.json', line: null, column: null,
                    code: 'TSC_FAILED',
                    message: String(execution.stderr || execution.stdout || 'tsc falló sin diagnóstico')
                        .substring(0, 400),
                });
            }
        }
    }

    const configFiles = [];
    for (const config of CONFIG_FILES) {
        if (!_has(deps, projectRoot, config)) continue;
        configFiles.push(config);
        const absolute = deps.path.join(projectRoot, config);
        const execution = await deps.exec(process.execPath, ['--check', absolute], projectRoot, 15000);
        if (execution.exitCode !== 0) {
            result.errors.push(_nodeCheckError(
                `${execution.stderr || ''}${execution.stdout || ''}`,
                config,
                'CONFIG_SYNTAX'
            ));
        }
    }
    result.checks.configs = { ok: !result.errors.some(error => error.code === 'CONFIG_SYNTAX'), files: configFiles };

    const scanPlainJs = deps.tuning('verifier.syntax.scanPlainJs', false) === true;
    const jsLimit = isTsProject
        ? 0
        : Math.max(0, Number(deps.tuning('verifier.syntax.maxJsFiles', 500)) || 0);
    let scannedFiles = 0;
    if (jsLimit > 0) {
        const esmProject = _isEsmProject(deps, projectRoot);
        const sourceFiles = allSourceFiles
            .filter(file => {
                const extension = deps.path.extname(file.rel).toLowerCase();
                if (extension === '.cjs' || extension === '.mjs') return true;
                return extension === '.js' && !esmProject && scanPlainJs;
            });
        const files = sourceFiles.slice(0, jsLimit);
        scannedFiles = files.length;
        for (const file of files) {
            const execution = await deps.exec(process.execPath, ['--check', file.abs], projectRoot, 10000);
            if (execution.exitCode !== 0) {
                result.errors.push(_nodeCheckError(
                    `${execution.stderr || ''}${execution.stdout || ''}`,
                    file.rel,
                    'JS_SYNTAX'
                ));
            }
        }
        result.checks.js = {
            scanned: files.length,
            esmProject,
            limit: jsLimit,
            truncated: sourceFiles.length > files.length,
        };
        if (sourceFiles.length > files.length) {
            result.skipped = true;
            result.reason = 'js_file_limit';
        }
    }

    if (result.checks.tsc?.skipped) {
        result.skipped = true;
        result.reason = result.checks.tsc.reason;
    } else if (!result.skipped && configFiles.length === 0 && scannedFiles === 0
        && (!result.checks.tsc || result.checks.tsc.skipped)) {
        result.skipped = true;
        result.reason = tscConfig ? 'typescript_not_installed' : 'no_syntax_checker';
    }
    if (!isTsProject && (configFiles.length || scannedFiles)) {
        result.oracle = configFiles.length ? 'configs' : 'js';
    }
    return _finish(result, startedAt);
}
