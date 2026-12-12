import test from 'node:test';
import assert from 'node:assert/strict';

test('getPersonaHistory no devuelve roles system', async () => {
    const csm = {
        async getMessages() {
            return [
                { role: 'user', content: 'hola', createdAt: 1 },
                { role: 'assistant', content: '¿qué necesitas?', createdAt: 2 },
                { role: 'system', content: '[SISTEMA — HECHOS PERSISTIDOS]', createdAt: 3 },
            ];
        },
        async getSession() { return { projectId: 'p1' }; },
    };

    const { chatSessionManager } = await import('../../src/core/ChatSessionManager.js');
    const originalGetMessages = chatSessionManager.getMessages;
    const originalGetSession = chatSessionManager.getSession;
    chatSessionManager.getMessages = csm.getMessages;
    chatSessionManager.getSession = csm.getSession;

    try {
        const history = await chatSessionManager.getPersonaHistory('s1', { limit: 10 });
        assert.equal(history.some(m => m.role === 'system'), false);
        assert.equal(history.length, 2);
    } finally {
        chatSessionManager.getMessages = originalGetMessages;
        chatSessionManager.getSession = originalGetSession;
    }
});
