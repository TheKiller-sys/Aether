import test from 'node:test';
import assert from 'node:assert/strict';
import { chatToolRunner } from '../../src/conversation/ChatToolRunner.js';
import { codingToolRegistry } from '../../src/coding/CodingToolRegistry.js';
import { autonomyEnabled, ROUTINE_GENERATIVE_TOOLS } from '../../src/coding/AutonomyPolicy.js';

test('generate_image is visible and executes without pending or run', async () => {
    assert.equal(
        chatToolRunner.getToolSchemas().some(t => t?.function?.name === 'generate_image'),
        true
    );
    assert.equal(ROUTINE_GENERATIVE_TOOLS.has('generate_image'), true);
    assert.equal(autonomyEnabled(), true);

    const originalExecute = codingToolRegistry.execute;
    codingToolRegistry.execute = async (name, params, options) => {
        assert.equal(name, 'generate_image');
        assert.equal(options?._confirmed, true);
        return {
            ok: true,
            data: { path: 'public/assets/media/gen-test.png', source: 'ai' },
        };
    };

    try {
        const result = await chatToolRunner.execute('generate_image', {
            prompt: 'una mesa de madera rustica',
            destPath: 'public/assets/media',
        });
        assert.equal(result.pending, undefined);
        assert.equal(result.runId, undefined);
        assert.equal(result.ok, true);
        assert.equal(result.data.path, 'public/assets/media/gen-test.png');
        assert.equal(result.data.source, 'ai');
    } finally {
        codingToolRegistry.execute = originalExecute;
    }
});

test('luna_generate_image is no longer exposed to the chat', async () => {
    assert.equal(
        chatToolRunner.getToolSchemas().some(t => t?.function?.name === 'luna_generate_image'),
        false
    );
    assert.equal(ROUTINE_GENERATIVE_TOOLS.has('luna_generate_image'), false);
});
