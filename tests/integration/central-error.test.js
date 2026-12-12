import test from 'node:test';
import assert from 'node:assert/strict';
import { dependencyGraph } from '../../src/coding/DependencyGraph.js';
import { predictImpact } from '../../src/coding/ChangeImpactPredictor.js';

test('central file impact reports direct dependents', () => {
    const previous = dependencyGraph.dependents.get('src/core.js');
    dependencyGraph.dependents.set('src/core.js', new Set(['src/app.js', 'src/worker.js']));
    try {
        const [impact] = predictImpact('unused-root', ['src/core.js']);
        assert.deepEqual(impact.directDependents.sort(), ['src/app.js', 'src/worker.js']);
        assert.equal(impact.estimatedScope, 'small');
    } finally {
        if (previous) dependencyGraph.dependents.set('src/core.js', previous);
        else dependencyGraph.dependents.delete('src/core.js');
    }
});
