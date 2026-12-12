import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeMediaRequirement,
    buildSearchQuery,
} from '../../src/coding/MediaRequirement.js';
import { evaluateVisual } from '../../src/coding/MediaEvaluator.js';

test('normaliza requisitos visuales y compone la búsqueda', () => {
    const requirement = normalizeMediaRequirement({
        subject: 'cafe interior',
        context: 'warm evening',
        requiredElements: ['bar', 'windows'],
        forbiddenElements: ['logo'],
        minWidth: 1000,
    });

    assert.equal(requirement.imageType, 'photo');
    assert.equal(buildSearchQuery(requirement), 'cafe interior warm evening');
    assert.deepEqual(requirement.requiredElements, ['bar', 'windows']);
});

test('rechaza imágenes visualmente menores al mínimo', () => {
    const requirement = normalizeMediaRequirement({ subject: 'office', minWidth: 800 });
    const result = evaluateVisual({ width: 640, height: 480 }, requirement);

    assert.equal(result.ok, false);
    assert.ok(result.fails.some(fail => fail.includes('minWidth')));
});
