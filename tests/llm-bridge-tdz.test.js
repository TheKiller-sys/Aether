import test from 'node:test';
import assert from 'node:assert/strict';
import { LLMBridge } from '../src/conversation/LLMBridge.js';

test('LLMBridge: texto vacío + tool_calls nativos no lanza TDZ', async () => {
    const bridge = new LLMBridge();
    const endpoint = {
        name: 'stub', provider: 'openai', model: 'stub',
        baseUrl: 'http://127.0.0.1:1', apiKey: 'k',
        recordSuccess() {}, recordFailure() {},
    };
    bridge.endpoints = [endpoint];
    bridge.isConfigured = () => true;
    bridge._selectEndpointOrder = () => [endpoint];
    bridge._callEndpoint = async () => ({
        text: '',
        toolCalls: [{ id: 'c1', type: 'function', function: { name: 'x', arguments: '{}' } }],
        finishReason: 'tool_calls',
    });

    const res = await bridge.call({ messages: [{ role: 'user', content: 'hola' }] });
    assert.equal(res.ok, true, String(res.error || ''));
    assert.equal(res.toolCallFormat, 'native');
    assert.equal(res.toolCalls.length, 1);
});
