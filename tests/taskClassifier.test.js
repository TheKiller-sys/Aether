// tests/taskClassifier.test.js
import { test } from 'node:test';
import assert from 'node:assert';
import { taskClassifier, TASK_KINDS } from '../src/coding/TaskClassifier.js';

test('clasifica fix_bug', async () => {
    const r = await taskClassifier.classify('arregla el test que falla en foo.test.js');
    assert.strictEqual(r.kind, TASK_KINDS.FIX_BUG);
    assert.ok(r.confidence >= 0.7);
});

test('clasifica add_feature', async () => {
    const r = await taskClassifier.classify('añade un endpoint /api/users');
    assert.strictEqual(r.kind, TASK_KINDS.ADD_FEATURE);
});

test('clasifica refactor', async () => {
    const r = await taskClassifier.classify('refactoriza la función processData en helpers');
    assert.strictEqual(r.kind, TASK_KINDS.REFACTOR);
});

test('clasifica explain', async () => {
    const r = await taskClassifier.classify('explícame qué hace la función parseInvoice');
    assert.strictEqual(r.kind, TASK_KINDS.EXPLAIN);
});

test('clasifica write_test', async () => {
    const r = await taskClassifier.classify('escribe tests para el módulo de auth');
    assert.strictEqual(r.kind, TASK_KINDS.WRITE_TEST);
});

test('extrae rutas de archivo', async () => {
    const r = await taskClassifier.classify('arregla src/foo/bar.js');
    assert.ok(r.hints.filesMentioned.includes('src/foo/bar.js'));
});
