import test from 'node:test';
import assert from 'node:assert/strict';
import { reasoningTrace, STEP_TYPES } from '../../src/core/ReasoningTrace.js';
import { codingLoop } from '../../src/coding/CodingLoop.js';

test('STEP_TYPES declara los tipos de verificación y note', () => {
    assert.equal(STEP_TYPES.VERIFY, 'verify');
    assert.equal(STEP_TYPES.VERIFY_SYNTAX, 'verify_syntax');
    assert.equal(STEP_TYPES.VERIFY_LINTER, 'verify_linter');
    assert.equal(STEP_TYPES.VERIFY_TESTS, 'verify_tests');
    assert.equal(STEP_TYPES.NOTE, 'note');
});

test('_traceBegin desdobla verify según step.what', () => {
    const traceId = reasoningTrace.startTrace('test trace typing', 'plan');
    const casos = [
        [{ kind: 'verify', what: 'syntax' }, 'verify_syntax'],
        [{ kind: 'verify', what: 'linter' }, 'verify_linter'],
        [{ kind: 'verify', what: 'tests' }, 'verify_tests'],
        [{ kind: 'verify', what: 'both' }, 'verify'],
        [{ kind: 'verify' }, 'verify'],
    ];
    for (const [step, esperado] of casos) {
        const s = codingLoop._traceBegin({ traceId }, step, 0);
        assert.ok(s, 'beginStep debe devolver un Step');
        assert.equal(s.type, esperado, `what=${step.what}`);
        assert.equal(s.input.what, step.what);
        reasoningTrace.endStep(traceId, { output: { ok: true } });
    }
    reasoningTrace.concludeTrace(traceId, { conclusion: 'ok' });
});

test('_traceBegin preserva tipos no-verify y deja pasar kinds desconocidos', () => {
    const traceId = reasoningTrace.startTrace('test trace typing 2', 'plan');
    const mapa = [
        [{ kind: 'read' }, 'read_file'],
        [{ kind: 'task_done' }, 'done'],
        [{ kind: 'note' }, 'note'],
        [{ kind: 'custom_kind' }, 'custom_kind'],
    ];
    for (const [step, esperado] of mapa) {
        const s = codingLoop._traceBegin({ traceId }, step, 0);
        assert.equal(s.type, esperado);
        reasoningTrace.endStep(traceId, { output: {} });
    }
    reasoningTrace.concludeTrace(traceId, { conclusion: 'ok' });
});

test('_traceBegin devuelve null sin traceId (no lanza)', () => {
    assert.equal(codingLoop._traceBegin({ traceId: null }, { kind: 'verify', what: 'syntax' }, 0), null);
});
