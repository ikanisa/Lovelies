import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from '../src/openface-staging-worker.mjs';

const env = {LOVELIES_PILOT_ACCESS: 'a'.repeat(43), LOVELIES_PILOT_MAINTENANCE: 'b'.repeat(43)};

test('the staging cron uses Workers manual redirects and requires an explicit reconciliation acknowledgement', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://ltqfplqevxztlswlzexn.supabase.co');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Authorization, 'Bearer ' + env.LOVELIES_PILOT_MAINTENANCE);
    return Response.json({reconciled: true});
  });
  await worker.scheduled({}, env);
  fetch.mock.mockImplementation(async () => Response.json({reconciled: false}));
  await assert.rejects(worker.scheduled({}, env), /not acknowledged/);
});

test('a redirect ends the staging cron without forwarding its credentials', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, {status: 307, headers: {Location: 'https://example.invalid'}});
  });
  await assert.rejects(worker.scheduled({}, env), /HTTP 307/);
  assert.equal(fetch.mock.callCount(), 1);
});
