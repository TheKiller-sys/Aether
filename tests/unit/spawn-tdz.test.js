import test from 'node:test';
import assert from 'node:assert/strict';
import { __testing } from '../../src/coding/AutoFixer.js';

test('_runProcess resuelve (no lanza ReferenceError) si spawn falla sincrónicamente', async () => {
    // `cwd` no-string fuerza un throw síncrono en spawn → el catch invoca a
    // finish(), que accede a `timer`. Antes de declararlo esto lanzaba ReferenceError (TDZ).
    const r = await __testing._runProcess(process.execPath, [], 123, 5000);
    assert.equal(typeof r.code, 'number');
    assert.equal(r.code, -1);
    assert.equal(typeof r.error, 'string');
});

test('_runProcess resuelve con un comando válido y devuelve el exit code', async () => {
    const r = await __testing._runProcess(process.execPath, ['--version'], process.cwd(), 5000);
    assert.equal(typeof r.code, 'number');
    assert.equal(r.code, 0);
    assert.equal(typeof r.out, 'string');
});
