import test from 'node:test';
import assert from 'node:assert/strict';
import { autonomyEnabled, ROUTINE_WRITE_TOOLS, ROUTINE_EXEC_TOOLS } from '../../src/coding/AutonomyPolicy.js';
import { codingToolRegistry } from '../../src/coding/CodingToolRegistry.js';
import { chatToolRunner } from '../../src/conversation/ChatToolRunner.js';

test('autonomy policy exposes routine file and execution tools', () => {
    assert.equal(autonomyEnabled(), true);
    assert.equal(ROUTINE_WRITE_TOOLS.has('write_file'), true);
    assert.equal(ROUTINE_EXEC_TOOLS.has('run_shell'), true);
});

test('chat exposes routine tools when autonomy is enabled', () => {
    const names = new Set(
        chatToolRunner.getToolSchemas()
            .map(schema => schema?.function?.name)
            .filter(Boolean)
    );

    assert.equal(names.has('run_shell'), true);
    assert.equal(names.has('write_file'), true);
    assert.equal(names.has('run_tests'), true);
    assert.equal(names.has('run_linter'), true);
});

test('multiple routine writes do not create pending actions', async () => {
    const paths = ['__autonomy_a.txt', '__autonomy_b.txt', '__autonomy_c.txt'];
    try {
        for (const filePath of paths) {
            const result = await codingToolRegistry.execute('write_file', {
                path: filePath,
                content: 'ok',
            }, {});
            assert.equal(result.pending, undefined);
            assert.equal(result.ok, true);
        }
    } finally {
        for (const filePath of paths) {
            await codingToolRegistry.execute('delete_file', { path: filePath }, {});
        }
    }
});

test('outside-workspace writes are rejected by sandbox', async () => {
    const result = await codingToolRegistry.execute('write_file', {
        path: '../__outside_autonomy_probe__.txt',
        content: 'blocked',
    }, {});
    assert.notEqual(result.ok, true);
});

test('registry reports no pending action for routine writes in autonomy mode', async () => {
    const tool = codingToolRegistry.tools?.get('write_file');
    assert.equal(Boolean(tool?.write), true);

    const result = await codingToolRegistry.execute('write_file', {
        path: '__autonomy_probe__.txt',
        content: 'ok',
    }, {});

    assert.equal(result.pending, undefined);
    assert.equal(result.ok, true);
    await codingToolRegistry.execute('delete_file', {
        path: '__autonomy_probe__.txt',
    }, {});
});
