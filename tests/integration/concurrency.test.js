import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyGraph } from '../../src/coding/DependencyGraph.js';

test('concurrent symbol registrations preserve each file entry', async () => {
    await Promise.all(Array.from({ length: 20 }, async (_, index) => {
        dependencyGraph.registerSymbol(`src/concurrent-${index}.js`, {
            kind: 'function',
            name: `concurrentFunction${index}`,
        });
    }));
    assert.equal(dependencyGraph.findSymbol('concurrentFunction19')[0]?.file, 'src/concurrent-19.js');
    for (let index = 0; index < 20; index++) dependencyGraph.setSymbols(`src/concurrent-${index}.js`, []);
});
