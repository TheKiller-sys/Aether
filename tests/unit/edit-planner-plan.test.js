import test from 'node:test';
import assert from 'node:assert/strict';
import { editPlanner } from '../../src/coding/EditPlanner.js';
import { llmBridge } from '../../src/conversation/LLMBridge.js';

test('EditPlanner.plan builds a prompt and validates synthetic LLM JSON', async t => {
    const originalCall = llmBridge.call;
    let request;
    llmBridge.call = async options => {
        request = options;
        return {
            ok: true,
            text: JSON.stringify({
                reasoning: 'Create the requested module.',
                confidence: 0.9,
                steps: [{
                    kind: 'write',
                    path: 'src/example.js',
                    content: 'export const value = 1;',
                    reason: 'Add the requested module.',
                }],
            }),
            finishReason: 'stop',
        };
    };
    t.after(() => {
        llmBridge.call = originalCall;
    });

    const result = await editPlanner.plan({
        task: 'Create a small example module.',
        classification: { kind: 'add_feature', confidence: 0.9, complexity: 0.1 },
        exploration: { files: [] },
    });

    assert.match(request.messages[0].content, /Create a small example module\./);
    assert.deepEqual(result.steps.map(step => step.kind), ['write']);
    assert.equal(result.steps[0].path, 'src/example.js');
    assert.equal(result.confidence, 0.9);
});
