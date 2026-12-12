import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskClassifier, TASK_KINDS } from '../src/coding/TaskClassifier.js';
import { llmBridge } from '../src/conversation/LLMBridge.js';

test('clasifica diez prompts canónicos de forma determinística', async () => {
    const prompts = [
        ['Corrige el error de autenticación en src/auth.js', TASK_KINDS.FIX_BUG],
        ['Añade un endpoint de búsqueda /api/search', TASK_KINDS.ADD_FEATURE],
        ['Refactoriza la función processData en src/utils.js', TASK_KINDS.REFACTOR],
        ['Explícame qué hace la función parseInvoice', TASK_KINDS.EXPLAIN],
        ['Escribe tests para el módulo de pagos', TASK_KINDS.WRITE_TEST],
        ['Revisa la implementación de caché en src/cache.js', TASK_KINDS.REVIEW],
        ['Investiga dónde está definida la función parseInvoice', TASK_KINDS.INVESTIGATE],
        ['Documenta el módulo de facturación en README.md', TASK_KINDS.DOCS],
        ['Optimiza el rendimiento de la búsqueda en src/search.js', TASK_KINDS.PERF],
        ['Cuál es la hora actual', TASK_KINDS.OTHER],
    ];
    const originalCall = llmBridge.call;
    llmBridge.call = async () => ({ ok: false });
    taskClassifier.reset();

    try {
        for (const [prompt, expectedKind] of prompts) {
            const result = await taskClassifier.classify(prompt);
            assert.equal(result.kind, expectedKind, prompt);
        }
    } finally {
        llmBridge.call = originalCall;
        taskClassifier.reset();
    }
});
