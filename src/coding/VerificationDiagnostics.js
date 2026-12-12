import { redactSecrets } from './SecretPolicy.js';

const MAX_ERRORS = 15;
const MAX_EXCERPT = 4000;

const PATTERNS = [
    { re: /^\s*not ok \d+ - (.+)$/gm, kind: 'name' },
    { re: /^\s*(?:●|×|FAIL)\s+(.+?)(?:\s+›\s+(.+))?$/gm, kind: 'name' },
    { re: /^FAILED\s+(\S+?)::(\S+).*$/gm, kind: 'pytest' },
    { re: /^test (.+?) \.\.\. FAILED$/gm, kind: 'name' },
];

export function parseTestOutput(stdout = '', stderr = '') {
    const text = `${stdout}\n${stderr}`;
    const failures = [];
    const seen = new Set();
    for (const { re, kind } of PATTERNS) {
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(text)) !== null) {
            const label = (kind === 'pytest'
                ? `${match[1]} › ${match[2]}`
                : match[2] ? `${match[1]} › ${match[2]}` : match[1]).trim();
            if (!label || seen.has(label)) continue;
            seen.add(label);
            failures.push({ name: label.substring(0, 200) });
            if (failures.length >= MAX_ERRORS) break;
        }
        if (failures.length >= MAX_ERRORS) break;
    }
    return failures;
}

export function summarizeTests(tests) {
    if (!tests) return null;
    return {
        passed: tests.passed === true,
        skipped: tests.skipped === true,
        kind: tests.kind || null,
        exitCode: tests.exitCode ?? null,
        timedOut: tests.timedOut === true,
        durationMs: tests.durationMs ?? null,
        failures: tests.skipped ? [] : parseTestOutput(tests.stdout, tests.stderr),
    };
}

export function normalizeVerification(verification, { projectRoot = null } = {}) {
    if (!verification) return verification;
    if (Array.isArray(verification.errors) && verification.errors.length > 0
        && verification.errorCodes) {
        return verification;
    }

    const errors = Array.isArray(verification.errors) ? [...verification.errors] : [];
    for (const lintError of (verification.linter?.errors || [])) {
        if (lintError.severity === 'warning') continue;
        errors.push({
            type: 'linter',
            file: lintError.file || null,
            line: lintError.line ?? null,
            column: lintError.column ?? null,
            code: lintError.code || 'LINT_FAIL',
            message: String(lintError.message || '').substring(0, 500),
        });
    }

    const testsSummary = summarizeTests(verification.tests);
    if (verification.tests && verification.tests.passed === false && !verification.tests.skipped) {
        const failures = testsSummary?.failures || [];
        if (failures.length === 0) {
            errors.push({
                type: 'test',
                file: null,
                line: null,
                code: 'TEST_FAILURE',
                message: String(
                    verification.tests.stderr || verification.tests.stdout || 'tests fallaron'
                ).substring(0, 1000),
            });
        } else {
            for (const failure of failures) {
                errors.push({
                    type: 'test',
                    file: null,
                    line: null,
                    code: 'TEST_FAILURE',
                    name: failure.name,
                    message: failure.name.substring(0, 500),
                });
            }
        }
    }

    const rawExcerpt = redactSecrets([
        verification.linter && !verification.linter.skipped
            ? `[LINTER ${verification.linter.kind || '?'}] exit=${verification.linter.exitCode}\n` +
              String(verification.linter.output || verification.linter.stderr || '').slice(-2000)
            : '',
        verification.tests && !verification.tests.skipped && verification.tests.passed === false
            ? `[TESTS ${verification.tests.kind || '?'}] exit=${verification.tests.exitCode}\n` +
              String(verification.tests.stderr || verification.tests.stdout || '').slice(-2000)
            : '',
    ].filter(Boolean).join('\n\n---\n\n')).substring(0, MAX_EXCERPT);

    return {
        ...verification,
        errors: errors.slice(0, MAX_ERRORS),
        errorCount: errors.length,
        errorCodes: [...new Set(errors.map(error => error.code).filter(Boolean))].slice(0, 12),
        tests: verification.tests ? { ...verification.tests, summary: testsSummary } : null,
        testsSummary,
        rawExcerpt: rawExcerpt || null,
        projectRoot,
    };
}

export const __testing = { parseTestOutput, MAX_ERRORS, MAX_EXCERPT };
