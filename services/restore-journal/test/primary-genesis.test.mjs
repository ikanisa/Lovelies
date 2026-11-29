import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { qualifyJournal } from '../operator/primary-genesis.mjs';
import { installPrimaryGenesis } from '../operator/primary-marker.mjs';
import { applyFixtureMigrations } from '../../supabase-api/test/schema-fixture.mjs';
import { isolatedPostgres } from '../../supabase-api/test/postgres-harness.mjs';
import { PRIMARY_ORIGIN, PrimaryRestoreJournal, protectedStorage } from '../src/primary-worker.mjs';
import { MemoryStorage, env } from './fixtures.mjs';

async function fixture() {
  const keys = {runtime:env.RESTORE_JOURNAL_TOKEN, health:'fixture-private-health-token-32-bytes-only',
    bootstrap:'fixture-independent-operator-bootstrap-credential', databaseId:randomUUID(), bootstrapId:randomUUID()};
  const store = new MemoryStorage();
  store.sql = {exec: () => ({one: () => ({ ready:1 })})};
  const journal = new PrimaryRestoreJournal({storage:store,id:'fixture-id'}, {
    ...env, RESTORE_JOURNAL_BOOTSTRAP_TOKEN:keys.bootstrap, CUSTODY_HEALTH_TOKEN:keys.health,
    RESTORE_JOURNAL_OBSERVER_TOKEN:'fixture-narrow-observer-token-32-bytes-only',
    PRIMARY_JOURNAL:{jurisdiction: () => ({idFromName: () => 'fixture-id'})},
  });
  const call = async (path, key, body) => {
    const response = await journal.fetch(new Request(PRIMARY_ORIGIN + path, {method:body === undefined ? 'GET':'POST',
      headers:{authorization:'Bearer ' + key,'content-type':'application/json','X-Lovelies-Writer-Protocol':'lovelies-api-v15'},
      body:body === undefined ? undefined : JSON.stringify(body)}));
    return {status:response.status, body:await response.json()};
  };
  return {keys,call};
}

test('the storage port preserves immutable facts, rolls back conflicting batches and exposes no deletion', async () => {
  const native = new MemoryStorage(), store = protectedStorage(native);
  await store.transaction(async tx => { await tx.put({'binding:v1':{x:1}, 'control:v1':{revision:0}}); assert.equal(tx.delete, undefined); });
  await store.transaction(tx => tx.put({'binding:v1':{x:1}, 'control:v1':{revision:1}}));
  await assert.rejects(store.transaction(tx => tx.put({'control:v1':{revision:2}, 'binding:v1':{x:2}})), /journal_integrity_failed/);
  assert.deepEqual(native.rows.get('control:v1'), {revision:1});
  assert.deepEqual(native.rows.get('binding:v1'), {x:1});
});

test('native main-lineage v15 installs only the exact independent genesis in an empty primary and verifies retries', {
  skip:!process.env.TEST_DATABASE_URL,
}, async t => {
  const {keys,call} = await fixture(t);
  const receipt = await qualifyJournal('bootstrap', keys, call);
  const readControl = async () => (await call('/v1/control', keys.runtime)).body.control;
  const {engine:primary} = await isolatedPostgres(process.env.TEST_DATABASE_URL);
  t.after(() => primary.close());
  await applyFixtureMigrations(primary);
  await primary.exec('CREATE SCHEMA auth; CREATE TABLE auth.users(id text); CREATE SCHEMA storage; CREATE TABLE storage.objects(id text)');
  await primary.exec("INSERT INTO auth.users VALUES('fixture')");
  await assert.rejects(installPrimaryGenesis(primary, receipt, readControl), /empty_provider_state_unverified/);
  await primary.exec("DELETE FROM auth.users WHERE id='fixture'");
  assert.deepEqual(await installPrimaryGenesis(primary, receipt, readControl), {initial_marker:receipt.marker, inserted:true});
  assert.equal((await installPrimaryGenesis(primary, receipt, readControl)).inserted, false);
  const mismatch = {...receipt,marker:{...receipt.marker,incarnation_id:randomUUID()}};
  await assert.rejects(installPrimaryGenesis(primary, mismatch, readControl), /independent_genesis_readback_changed/);
  await primary.exec(`UPDATE lovelies_private.restore_control SET checkpoint_hash=repeat('a',64)`);
  await assert.rejects(installPrimaryGenesis(primary, receipt, readControl), /existing_primary_marker_requires_recovery/);
});
