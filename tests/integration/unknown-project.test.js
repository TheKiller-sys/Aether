import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectManifest } from '../../src/coding/ProjectManifest.js';

test('unknown project has no fabricated architectural contracts', () => {
    const manifest = new ProjectManifest();
    assert.equal(manifest.getContracts('unknown-project', 'Z:\\missing-aether-project'), null);
});
