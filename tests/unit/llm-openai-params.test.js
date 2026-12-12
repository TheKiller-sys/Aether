import test from 'node:test';
import assert from 'node:assert/strict';

const calls = [];
globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (body.max_tokens !== undefined) {
        return new Response(JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. " +
                "Use 'max_completion_tokens' instead.", type: 'invalid_request_error' },
        }), { status: 400 });
    }
    return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }), { status: 200 });
};

const { LLMBridge } = await import('../../src/conversation/LLMBridge.js');

test('renegocia max_tokens → max_completion_tokens sin abrir circuito', async () => {
    process.env.LLM_PROVIDERS = JSON.stringify([{
        name: 'luna', provider: 'openai', baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini', apiKey: 'sk-test', roles: ['executor'],
    }]);
    const bridge = new LLMBridge();
    calls.length = 0;
    const r = await bridge.call({ messages: [{ role: 'user', content: 'hi' }], role: 'executor', jsonMode: false });
    assert.equal(r.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.max_completion_tokens > 0, true);
    assert.equal(calls[1].body.max_tokens, undefined);
});
