import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conversationalOrchestrator } from '../src/conversation/ConversationalOrchestrator.js';
import { llmBridge } from '../src/conversation/LLMBridge.js';

test('el default del router es chat ante un mensaje ambiguo', async () => {
    const originalCall = llmBridge.call;
    llmBridge.call = async () => ({ ok: false });

    try {
        const result = await conversationalOrchestrator.route({
            message: 'El monolito y los microservicios son opciones para el equipo.',
            hasActiveProject: false,
        });
        assert.equal(result.type, 'chat');
    } finally {
        llmBridge.call = originalCall;
        conversationalOrchestrator.reset();
    }
});
