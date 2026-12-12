import test from 'node:test';
import assert from 'node:assert/strict';
import { registerTaskRoute } from '../../src/server/routes/task.js';

test('aether_info persiste [SISTEMA] si el texto afirma un lanzamiento', async () => {
    let handler;
    const persisted = [];
    const app = { post: (_path, _limiter, callback) => { handler = callback; } };
    const dependencies = {
        heavyLimiter: () => {},
        tuning: (_key, fallback) => fallback,
        _logHttp: () => {},
        _checkModuleMethods: () => ({ ok: true }),
        aetherPersona: {
            ensureHistory: async () => {},
            reply: async () => ({ text: '🚀 Run lanzado: run_x', source: 'llm' }),
        },
        chatSessionManager: {
            getSession: async () => ({ id: 's1', messageCount: 1 }),
            appendMessage: async (_id, message) => { persisted.push(message); },
            getPersonaHistory: async () => [],
        },
        projectManager: { getActiveId: () => null, getActiveRoot: () => null, list: () => [] },
        projectContextLoader: { load: async () => null },
        projectManifest: {},
        conversationalOrchestrator: { route: async () => ({ type: 'aether_info', reason: 'test' }) },
        peekPendingRun: () => null,
        peekPendingPhase: () => null,
        clearPendingRun: () => {},
        clearPendingPhase: () => {},
        codingLoop: { isBusy: () => false },
        llmBridge: { isConfigured: () => true },
        systemCore: { dispatchEvent: () => {}, logSystem: () => {} },
    };
    registerTaskRoute(app, dependencies, 1);
    const response = {
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; return this; },
    };
    await handler({ body: { sessionId: 's1', message: 'quién eres' } }, response);
    const assistant = persisted.find(message => message.role === 'assistant');
    assert.ok(assistant.content.startsWith('[SISTEMA]'));
    assert.equal(assistant.metadata.systemNotice.kind, 'hallucinated_launch');
});
