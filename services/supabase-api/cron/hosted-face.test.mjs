import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from './hosted-face.mjs';

test('the scheduler sends its narrow credential to the normal production function and requires an acknowledgement', async t => {
  const env = {LOVELIES_FACE_RECONCILE_TOKEN: 'x'.repeat(43)};
  let reply = () => Response.json({reconciled: true});
  const calls = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-api/_internal/hosted-face/maintain');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.deepEqual(options.headers, {Authorization: 'Bearer ' + env.LOVELIES_FACE_RECONCILE_TOKEN});
    return reply();
  });
  await assert.rejects(worker.scheduled({}, {}), /credential unavailable/);
  assert.equal(calls.mock.callCount(), 0);
  await worker.scheduled({}, env);
  for (const status of [302, 503]) {
    reply = () => new Response(null, {status});
    await assert.rejects(worker.scheduled({}, env), new RegExp('HTTP ' + status));
  }
  reply = () => Response.json({reconciled: false});
  await assert.rejects(worker.scheduled({}, env), /not acknowledged/);
  assert.equal(calls.mock.callCount(), 4);
});
