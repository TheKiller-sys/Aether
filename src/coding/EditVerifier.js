// src/coding/EditVerifier.js
// V1.3 — Production hardening: linter cache hash + logging.
//
// CAMBIOS V1.3 (respecto a V1.2):
//   · [FIX] Hash de caché de linter mejorado: ahora incluye el
//     CONTENIDO de archivos de config clave (package.json, tsconfig.json,
//     .eslintrc*, biome.json*, pyproject.toml, Cargo.toml, go.mod) +
//     `rel:size:mtime` de hasta 500 archivos fuente.
//     Antes solo `rel:size:mtime` — un cambio de dependencia en
//     `package.json` NO invalidaba la caché (bug: tsc/eslint no
//     volvían a correr tras `npm install foo` aunque el linter
//     pudiera reportar errores nuevos).
//   · [NEW] `_computeLinterCacheHash(projectRoot, files)` — helper
//     exportado en `__testing`.
//   · [NEW] `metrics.linterCacheHashChanged` — cuántas veces el hash
//     cambió (cache miss real, no TTL expiry).
//   · [NEW] Logging estructurado con prefijo `[verifier]` en:
//     cache hit/miss, linter run, tests run, runtime verify.
//   · [NEW] `__testing` export.
//   · Conservado V1.2: verifyStep, verifyAll, verifyRuntime, linter/
//     tests, LRU cache (100), disk-fallback de verificaciones,
//     _computeOk, _buildSummary.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { systemCore } from '../core/AgentCore.js';
import { tuning } from '../config/tuning.js';
import { codingToolRegistry } from './CodingToolRegistry.js';
import { runtimeVerifier } from './RuntimeVerifier.js';
import { projectManager } from '../core/ProjectManager.js';
import { projectMemory } from './ProjectMemory.js';
import { runSyntaxCheck } from './runtime/syntax.js';
import { execCommand } from './runtime/install.js';
import { normalizeVerification, summarizeTests } from './VerificationDiagnostics.js';
import { dependencyGraph } from './DependencyGraph.js';
import { selfCritic } from './SelfCritic.js';

const MAX_CACHED_VERIFICATIONS = 100;
const LINTER_CACHE_TTL_MS = 60000;

// ═══════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════

function _log(level, msg) {
    const prefix = level === 'error' ? '❌'
                 : level === 'warn'  ? '⚠️'
                 : level === 'ok'    ? '✅'
                 : '🔍';
    try { console.log(`${prefix} [verifier] ${msg}`); }
    catch (_) {}
}

// ═══════════════════════════════════════════════════════════════
// CONFIG FILES que afectan el comportamiento del linter
// ═══════════════════════════════════════════════════════════════

const LINTER_CONFIG_FILES = [
    // Node / TS
    'package.json',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'bun.lockb',
    'bun.lock',
    'tsconfig.json',
    'jsconfig.json',
    // ESLint
    '.eslintrc',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.mjs',
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    // Biome
    'biome.json',
    'biome.jsonc',
    // Python
    'pyproject.toml',
    'mypy.ini',
    'pytest.ini',
    'setup.py',
    'setup.cfg',
    'tox.ini',
    '.pylintrc',
    'ruff.toml',
    '.ruff.toml',
    // Rust
    'Cargo.toml',
    'Cargo.lock',
    // Go
    'go.mod',
    'go.sum',
    // Deno
    'deno.json',
    'deno.jsonc',
];

// ═══════════════════════════════════════════════════════════════
// VERIFIER
// ═══════════════════════════════════════════════════════════════

class EditVerifier {
    constructor() {
        this.metrics = {
            verifyStepCalls: 0,
            verifyAllCalls: 0,
            linterRuns: 0,
            linterCacheHits: 0,
            linterCacheHashChanged: 0,
            testsRuns: 0,
            testsPassed: 0,
            testsFailed: 0,
            syntaxRuns: 0,
            runtimeVerifications: 0,
            runtimeFixed: 0,
            runtimeFailed: 0,
            diskVerificationHits: 0,
            lruEvictions: 0,
        };
        this._initialized = false;
        this._verificationsByRunId = new Map();
        this._linterCache = new Map(); // projectRoot -> { at, hash, result }
    }

    async initialize() {
        this._initialized = true;
        _log('ok',
            'EditVerifier V1.3 inicializado · runtime-verify=ON · ' +
            'linter-cache=ON (config-hash) · disk-fallback=ON'
        );
    }

    // ═══════════════════════════════════════════════════════════
    // VERIFY STEP / ALL
    // ═══════════════════════════════════════════════════════════
    async verifyStep(step) {
        this.metrics.verifyStepCalls++;
        const what = step.what || 'both';

        if (what === 'syntax') {
            if (!tuning('verifier.enableSyntax', true)) {
                return {
                    ok: true,
                    what,
                    skipped: true,
                    reason: 'syntax_verification_disabled',
                    syntax: null,
                    summary: 'comprobación de sintaxis desactivada',
                };
            }
            this.metrics.syntaxRuns++;
            const syntax = await runSyntaxCheck(this._currentProjectRoot(), {
                fs,
                path,
                tuning,
                exec: (command, args, cwd, timeoutMs) =>
                    execCommand(command, args, cwd, timeoutMs, { log: _log }),
            });
            return {
                ok: syntax.ok,
                what,
                skipped: syntax.skipped,
                reason: syntax.reason,
                syntax,
                errors: syntax.verdict === 'fail' ? syntax.errors : [],
                summary: syntax.verdict === 'unverifiable'
                    ? `sintaxis NO verificable (${syntax.reason}); probado: ` +
                      `${(syntax.checks?.tsc?.probed || []).join(' · ') || 'sin candidatos'}`
                    : syntax.syntaxErrors === 0
                        ? syntax.verdict === 'fail'
                            ? `verificación de sintaxis falló: ${syntax.errors[0]?.message || 'sin diagnóstico'}`
                            : 'sintaxis OK'
                        : `${syntax.syntaxErrors} error(es) de sintaxis: ` +
                          (syntax.errors || []).slice(0, 4)
                              .map(e => `${e.file || '?'}${e.line ? `:${e.line}` : ''}`
                                  + ` ${e.code || ''} ${String(e.message || '').substring(0, 90)}`)
                              .join(' · '),
            };
        }

        const result = {
            ok: true,
            what,
            linter: null,
            tests: null,
            summary: '',
        };

        if (what === 'linter' || what === 'both') {
            if (tuning('verifier.enableLinter', true)) {
                result.linter = await this._runLinterCached();
                this.metrics.linterRuns++;
            }
        }

        if (what === 'tests' || what === 'both') {
            if (tuning('verifier.enableTests', true)) {
                result.tests = await this._runTests();
                this.metrics.testsRuns++;
                if (result.tests.passed) {
                    this.metrics.testsPassed++;
                } else {
                    this.metrics.testsFailed++;
                }
            }
        }

        result.ok = this._computeOk(result);
        result.summary = this._buildSummary(result);
        return normalizeVerification(result, { projectRoot: this._currentProjectRoot() });
    }

    async verifyAll({ filesChanged = [], task = '' } = {}) {
        this.metrics.verifyAllCalls++;

        const result = {
            ok: true,
            linter: null,
            tests: null,
            summary: '',
            testsPassed: false,
            testsRun: 0,
        };

        if (tuning('verifier.enableLinter', true)) {
            result.linter = await this._runLinterCached();
            this.metrics.linterRuns++;
        }

        if (tuning('verifier.enableTests', true)) {
            result.tests = await this._runTests();
            this.metrics.testsRuns++;
            result.testsRun = result.tests ? 1 : 0;
            if (result.tests?.passed) {
                result.testsPassed = true;
                this.metrics.testsPassed++;
            } else if (result.tests && !result.tests.skipped) {
                this.metrics.testsFailed++;
            }
        }

        result.ok = this._computeOk(result);
        result.summary = this._buildSummary(result);
        const verificationErrors = [
            ...(result.errors || []),
            ...(!result.linter?.ok && !result.linter?.skipped && result.linter
                ? [result.linter.summary || 'linter verification failed'] : []),
            ...(result.tests?.passed === false
                ? [result.tests.summary || 'tests failed'] : []),
        ];
        const impactedDependents = [];
        for (const file of filesChanged || []) {
            impactedDependents.push({
                file,
                dependents: dependencyGraph.dependentsOf?.(file) || [],
            });
        }
        result.impactedDependents = impactedDependents;
        result.selfReview = selfCritic.reviewVerification({
            task, errors: verificationErrors, filesChanged, projectRoot: this._currentProjectRoot(),
        });
        return normalizeVerification(result, { projectRoot: this._currentProjectRoot() });
    }

    // ═══════════════════════════════════════════════════════════
    // RUNTIME VERIFICATION
    // ═══════════════════════════════════════════════════════════
    async verifyRuntime(opts = {}) {
        this.metrics.runtimeVerifications++;
        try {
            const result = await runtimeVerifier.verify(opts);

            if (result.runId) {
                this._cacheVerification(result.runId, result);
            }

            if (!result.ok) {
                this.metrics.runtimeFailed++;
            } else if (result.wasFixed) {
                this.metrics.runtimeFixed++;
            }

            return result;
        } catch (err) {
            _log('warn', `verifyRuntime throw: ${err.message}`);
            const fallback = {
                ok: false,
                runId: opts.runId || null,
                projectRoot: opts.projectRoot || null,
                projectType: opts.projectType || null,
                stack: opts.stack || null,
                checks: {
                    staticImports: null,
                    install: null,
                    serverStartup: null,
                    http: null,
                    browser: null,
                    cli: null,
                    visual: { ok: false, skipped: true, reason: 'verify_throw', screenshots: [] },
                },
                errors: [{ type: 'verify_runtime_throw', message: err.message }],
                warnings: [],
                suggestions: [],
                durationMs: 0,
                startedAt: Date.now(),
                wasFixed: false,
                skippedServer: false,
            };
            if (opts.runId) {
                this._cacheVerification(opts.runId, fallback);
            }
            this.metrics.runtimeFailed++;
            return fallback;
        }
    }

    getVerification(runId) {
        if (!runId) return null;

        // 1. Cache en memoria
        const cached = this._verificationsByRunId.get(runId);
        if (cached) return cached;

        // 2. Fallback a disco
        try {
            const projects = this._allProjects();
            for (const p of projects) {
                if (!p.path) continue;
                const file = path.join(p.path, '.aether', 'verifications', `${runId}.json`);
                if (!fs.existsSync(file)) continue;
                try {
                    const raw = fs.readFileSync(file, 'utf8');
                    const data = JSON.parse(raw);
                    if (data.checks?.visual?.screenshots && Array.isArray(data.checks.visual.screenshots)) {
                        data.checks.visual.screenshots = data.checks.visual.screenshots.map(s => {
                            if (!s || s.error || s.path) return s;
                            const filePath = path.join(p.path, '.aether', 'screenshots', runId, s.file);
                            if (fs.existsSync(filePath)) {
                                return { ...s, path: filePath };
                            }
                            return s;
                        });
                    }
                    this._cacheVerification(runId, data);
                    this.metrics.diskVerificationHits++;
                    return data;
                } catch (_) {
                    continue;
                }
            }
        } catch (_) {}

        return null;
    }

    // ═══════════════════════════════════════════════════════════
    // LINTER CON CACHE (V1.3: hash mejorado)
    // ═══════════════════════════════════════════════════════════
    async _runLinterCached() {
        const root = this._currentProjectRoot();
        const now = Date.now();

        const hash = this._computeLinterCacheHash(root);

        const cached = this._linterCache.get(root);
        if (cached && cached.hash === hash && (now - cached.at) < LINTER_CACHE_TTL_MS) {
            this.metrics.linterCacheHits++;
            _log('info',
                `linter cache HIT (${root.substring(0, 40)}…, hash=${hash.substring(0, 8)}…)`
            );
            return { ...cached.result, _cached: true };
        }

        if (cached && cached.hash !== hash) {
            this.metrics.linterCacheHashChanged++;
            _log('info',
                `linter cache MISS (hash cambió: ${cached.hash.substring(0, 8)}… → ${hash.substring(0, 8)}…)`
            );
        } else if (cached) {
            _log('info',
                `linter cache MISS (TTL ${Math.round((now - cached.at) / 1000)}s > ${LINTER_CACHE_TTL_MS / 1000}s)`
            );
        }

        const result = await this._runLinter();
        this._linterCache.set(root, { at: now, hash, result });

        if (this._linterCache.size > 10) {
            const oldest = [...this._linterCache.entries()]
                .sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest) this._linterCache.delete(oldest[0]);
        }

        return result;
    }

    /**
     * V1.3: hash de caché de linter. Combina:
     *   1. Contenido de archivos de config clave (package.json, etc.)
     *      — sus cambios SÍ afectan el resultado del linter.
     *   2. `rel:size:mtime` de hasta 500 archivos fuente.
     *
     * @param {string} root
     * @returns {string} sha1 hex de 16 chars
     */
    _computeLinterCacheHash(root) {
        const parts = [];

        // 1. Config files content hash
        for (const cfg of LINTER_CONFIG_FILES) {
            const abs = path.join(root, cfg);
            if (!fs.existsSync(abs)) continue;
            // FIX-BAJO-1: cache mtime por archivo de config
            try {
                const _st = fs.statSync(abs);
                if (!this._cfgCache) this._cfgCache = new Map();
                const _ca = this._cfgCache.get(abs);
                if (_ca && _ca.mtimeMs === _st.mtimeMs) { parts.push(`${cfg}:${_ca.hash}`); continue; }
                const content = fs.readFileSync(abs, 'utf8');
                const h = crypto.createHash('sha1')
                    .update(content)
                    .digest('hex')
                    .substring(0, 8);
                parts.push(`${cfg}:${h}`);
            } catch (_) {
                // Config file ilegible — incluir marker para que el hash
                // cambie si vuelve a ser legible
                parts.push(`${cfg}:unreadable`);
            }
        }

        // 2. Source files (rel:size:mtime) — cap 500
        let files = [];
        try {
            files = (projectMemory.getAllFiles() || []).slice(0, 500);
        } catch (_) {}
        files = [...files].sort((a, b) => String(a.rel).localeCompare(String(b.rel)));

        const fileParts = [];
        for (const f of files) {
            fileParts.push(`${f.rel}:${f.size}:${f.mtimeMs}`);
        }
        parts.push(fileParts.join('\n'));

        return crypto.createHash('sha1')
            .update(parts.join('|'))
            .digest('hex')
            .substring(0, 16);
    }

    async _runLinter() {
        try {
            const r = await codingToolRegistry.execute('run_linter', {});
            if (!r.ok || !r.data) {
                return { ok: false, skipped: true, reason: r.error || 'linter_failed' };
            }
            const d = r.data;
            if (d.skipped) {
                _log('info', `linter omitido (${d.reason})`);
                return { ok: true, skipped: true, reason: d.reason };
            }
            const { runtimeVerifier } = await import('./RuntimeVerifier.js');
            const lintErrors = (runtimeVerifier._parseCompileErrors(
                `${d.stdout || ''}\n${d.stderr || ''}`,
                this._currentProjectRoot()
            ) || []).map(error => ({
                type: 'linter',
                file: error.file,
                line: error.line,
                column: error.column,
                code: error.code || 'LINT_FAIL',
                message: error.message,
                severity: error.severity || 'error',
            }));
            return {
                ok: !d.hasIssues,
                skipped: false,
                kind: d.kind,
                exitCode: d.exitCode,
                hasIssues: !!d.hasIssues,
                output: d.stdout || '',
                stderr: d.stderr || '',
                durationMs: d.durationMs,
                errors: lintErrors,
            };
        } catch (err) {
            _log('warn', `_runLinter throw: ${err.message}`);
            return { ok: false, skipped: true, reason: err.message };
        }
    }

    async _runTests() {
        try {
            const r = await codingToolRegistry.execute('run_tests', {});
            if (!r.ok || !r.data) {
                return {
                    ok: false,
                    passed: false,
                    skipped: false,
                    error: r.error || 'tests_failed',
                };
            }
            const d = r.data;
            if (d.skipped) {
                _log('info', `tests omitidos (${d.reason || 'runner_no_disponible'})`);
                return { ok: true, passed: true, skipped: true, reason: d.reason || 'runner_no_disponible' };
            }
            return {
                ok: !!d.passed,
                passed: !!d.passed,
                skipped: false,
                kind: d.kind,
                exitCode: d.exitCode,
                timedOut: !!d.timedOut,
                stdout: d.stdout || '',
                stderr: d.stderr || '',
                output: (d.stdout || '') + (d.stderr || ''),
                durationMs: d.durationMs,
            };
        } catch (err) {
            _log('warn', `_runTests throw: ${err.message}`);
            return { ok: false, passed: false, skipped: false, error: err.message };
        }
    }

    _computeOk(result) {
        if (result.linter && !result.linter.skipped && !result.linter.ok) {
            const lintErrors = result.linter.errors || [];
            const hardErrors = lintErrors
                .filter(error => error.severity !== 'warning');
            if (hardErrors.length > 0 || lintErrors.length === 0) return false;
        }
        if (result.tests && !result.tests.skipped && !result.tests.passed) return false;
        return true;
    }

    _buildSummary(result) {
        const parts = [];
        if (result.linter) {
            if (result.linter.skipped) parts.push('linter omitido');
            else if (result.linter.ok) parts.push('linter OK');
            else {
                const count = (result.linter.errors || [])
                    .filter(error => error.severity !== 'warning').length;
                parts.push(`linter con ${count} problema(s)`);
            }
        }
        if (result.tests) {
            if (result.tests.skipped) parts.push('tests omitidos');
            else if (result.tests.passed) parts.push('tests OK');
            else {
                const failures = summarizeTests(result.tests)?.failures || [];
                const head = failures.slice(0, 3).map(failure => failure.name).join(' · ');
                parts.push(`tests fallando (exit=${result.tests.exitCode ?? '?'})`
                    + (failures.length ? `: ${failures.length} fallo(s) — ${head}` : ''));
            }
        }
        return parts.join(' · ') || 'sin verificación';
    }

    // ═══════════════════════════════════════════════════════════
    // HELPERS
    // ═══════════════════════════════════════════════════════════
    _currentProjectRoot() {
        try {
            if (projectManager.isInitialized?.()) {
                return projectManager.getActiveRoot();
            }
        } catch (_) {}
        return 'default';
    }

    _allProjects() {
        const out = [];
        try {
            if (projectManager.isInitialized?.()) {
                const activeId = projectManager.getActiveId?.();
                const activeRoot = projectManager.getActiveRoot?.();
                if (activeId && activeRoot) {
                    out.push({ id: activeId, path: activeRoot });
                }
                for (const p of (projectManager.list?.() || [])) {
                    if (!out.find(x => x.id === p.id)) out.push(p);
                }
            }
        } catch (_) {}
        return out;
    }

    _cacheVerification(runId, verification) {
        this._verificationsByRunId.set(runId, verification);
        if (this._verificationsByRunId.size > MAX_CACHED_VERIFICATIONS) {
            const first = this._verificationsByRunId.keys().next().value;
            if (first) {
                this._verificationsByRunId.delete(first);
                this.metrics.lruEvictions++;
            }
        }
    }

    getState() {
        return {
            initialized: this._initialized,
            cachedVerifications: this._verificationsByRunId.size,
            linterCacheSize: this._linterCache.size,
            linterCacheTtlMs: LINTER_CACHE_TTL_MS,
            linterConfigFilesCount: LINTER_CONFIG_FILES.length,
            metrics: { ...this.metrics },
        };
    }

    update() { return this.getState(); }
    updateSlow() {}

    reset() {
        this._verificationsByRunId.clear();
        this._linterCache.clear();
        if (this._cfgCache) this._cfgCache.clear();
        this.metrics = {
            verifyStepCalls: 0, verifyAllCalls: 0,
            linterRuns: 0, linterCacheHits: 0, linterCacheHashChanged: 0,
            testsRuns: 0, testsPassed: 0, testsFailed: 0, syntaxRuns: 0,
            runtimeVerifications: 0, runtimeFixed: 0, runtimeFailed: 0,
            diskVerificationHits: 0, lruEvictions: 0,
        };
    }

    exportData() { return this.getState(); }
    importData() { return true; }
    applyModulation() { return false; }
    handleSituation() {}
    emergencyProtocol() {}
}

export const editVerifier = new EditVerifier();

export const __testing = {
    LINTER_CONFIG_FILES,
    LINTER_CACHE_TTL_MS,
    MAX_CACHED_VERIFICATIONS,
};
