import test from 'node:test';
import assert from 'node:assert/strict';
import { projectArchitect } from '../../src/coding/ProjectArchitect.js';

test('architect is skipped when a plan already exists', () => {
    assert.equal(
        projectArchitect.shouldRun({ kind: 'add_feature', complexity: 0.9 }, { hasPlan: true }),
        false
    );
});

test('simple add_feature does not force architect', () => {
    assert.equal(
        projectArchitect.shouldRun({ kind: 'add_feature', complexity: 0.2 }),
        false
    );
});
