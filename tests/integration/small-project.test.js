import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectManifest } from '../../src/coding/ProjectManifest.js';

test('small project manifest carries architectural contracts', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-small-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const manifest = new ProjectManifest();
    manifest.create({ projectId: 'small-project', projectRoot: root, userTask: 'integration scenario A' });
    const contracts = manifest.getContracts('small-project', root);
    assert.deepEqual(contracts, {
        responsibilities: {},
        publicInterfaces: {},
        allowedDeps: [],
        forbiddenDeps: [],
        conventions: [],
    });
});
