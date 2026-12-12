import test from 'node:test';
import assert from 'node:assert/strict';
import { editPlanner } from '../../src/coding/EditPlanner.js';
import { dependencyGraph } from '../../src/coding/DependencyGraph.js';
import { proactiveCritic } from '../../src/coding/ProactiveCritic.js';
import { projectManifest } from '../../src/coding/ProjectManifest.js';

test('_reviewPlan acepta todos los kinds mutantes y excluye los no mutantes', t => {
    const originalGetContracts = projectManifest.getContracts;
    projectManifest.getContracts = () => null;
    t.after(() => {
        projectManifest.getContracts = originalGetContracts;
    });

    const steps = [
        { kind: 'write', path: 'src/a.js' },
        { kind: 'edit', path: 'src/b.js' },
        { kind: 'edit_by_range', path: 'src/c.js' },
        { kind: 'delete', path: 'src/d.js' },
        { kind: 'shell', command: 'npm test' },
        { kind: 'read', path: 'src/e.js' },
        { kind: 'verify', what: 'syntax' },
    ];

    const review = editPlanner._reviewPlan('regresión de kinds', steps, {
        projectRoot: process.cwd(),
    });

    assert.equal(review.ok, true);
    const files = (review.impact || []).map(entry => entry.file);
    assert.deepEqual(files.sort(), [
        'src/a.js',
        'src/b.js',
        'src/c.js',
        'src/d.js',
    ].sort());
    assert.equal(review.contractCheck.contractsAvailable, false);
    assert.deepEqual(review.repairContract.problem.files.sort(), files.sort());
});

test('_reviewPlan no propaga fallos de componentes advisory', t => {
    const originalReviewPlan = proactiveCritic.reviewPlan;
    const originalGetContracts = projectManifest.getContracts;
    const originalDependentsOf = dependencyGraph.dependentsOf;

    proactiveCritic.reviewPlan = () => {
        throw new Error('critic failure');
    };
    projectManifest.getContracts = () => {
        throw new Error('contract failure');
    };
    dependencyGraph.dependentsOf = () => {
        throw new Error('impact failure');
    };

    t.after(() => {
        proactiveCritic.reviewPlan = originalReviewPlan;
        projectManifest.getContracts = originalGetContracts;
        dependencyGraph.dependentsOf = originalDependentsOf;
    });

    const review = editPlanner._reviewPlan('robustez', [
        { kind: 'write', path: 'src/x.js' },
    ], { projectRoot: process.cwd() });

    assert.equal(review.ok, true);
    assert.equal(review.contractCheck.contractsAvailable, false);
    assert.deepEqual(review.impact, []);
    assert.match(review.warnings[0], /critic failure/);
});
