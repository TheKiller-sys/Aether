import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyGraph } from '../../src/coding/DependencyGraph.js';

test('large project symbol graph indexes 200 files', () => {
    for (let index = 0; index < 200; index++) {
        dependencyGraph.setSymbols(`src/large-${index}.js`, [
            { kind: 'class', name: `LargeModule${index}`, line: index + 1 },
        ]);
    }
    assert.equal(dependencyGraph.findSymbol('LargeModule199')[0]?.file, 'src/large-199.js');
    for (let index = 0; index < 200; index++) dependencyGraph.setSymbols(`src/large-${index}.js`, []);
});
