import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyGraph } from '../../src/coding/DependencyGraph.js';

test('medium project symbol graph indexes 50 files', () => {
    for (let index = 0; index < 50; index++) {
        dependencyGraph.setSymbols(`src/module-${index}.js`, [
            { kind: 'function', name: `moduleFunction${index}`, line: 1 },
        ]);
    }
    assert.equal(dependencyGraph.findSymbol('moduleFunction49')[0]?.file, 'src/module-49.js');
    for (let index = 0; index < 50; index++) dependencyGraph.setSymbols(`src/module-${index}.js`, []);
});
