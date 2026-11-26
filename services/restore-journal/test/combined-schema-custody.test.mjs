import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { migrationLineages } from '../../supabase-api/test/consolidation/migration-lineages.mjs';
import { createNativeCustodyFixture } from './native-custody-fixture.mjs';
import { createPostgresStorage } from '../src/postgres-storage.mjs';
import { bootstrapControl, prepareOperation, acknowledgeOperation, lookupOperation, handleOperationRequest } from '../src/operations.mjs';
import { RestoreJournalClient } from '../../supabase-api/src/restore-journal.ts';
import { env, event } from './fixtures.mjs';
import { PROJECT_ID } from '../src/journal.mjs';
import { downloadReservationInput } from './download-issuance.fixture.mjs';

test('standalone PostgreSQL preserves typed journal receipts through the combined application schema upgrade',
  {skip: !process.env.TEST_DATABASE_URL}, async t => {
    const pg = await createNativeCustodyFixture();
    t.after(() => pg.close());
    const lane = migrationLineages();
    for (const {sql} of [...lane.common, ...lane.main.original]) await pg.exec(sql);
    await pg.exec(await readFile(new URL('../../../deploy/local-supabase/custody-schema.sql', import.meta.url), 'utf8'));
    const transaction = callback => pg.transaction(async tx => {
      await tx.exec('SET LOCAL ROLE lovelies_journal');
      return callback({query: async (sql, values) => (await tx.query(sql, values)).rows});
    });
    const journal = createPostgresStorage({transaction, query: (...args) => transaction(tx => tx.query(...args))}, 'restore_journal');
    await journal.health();
    const base = {version:1, project_id:PROJECT_ID};
    const boot = await bootstrapControl(journal, {...base, database_id:randomUUID(), bootstrap_id:randomUUID()});
    const input = await downloadReservationInput(boot.control.marker);
    const prepared = await prepareOperation(journal, input, Date.now, true);
    const op = prepared.operation;
    const disposition = 'not_issued';
    const settled = await acknowledgeOperation(journal, input.operation_id, {
      ...base, plan_hash: op.plan_hash, marker:op.plan.next, disposition,
      receipt_hash:input.download.not_issued.receipt_hash,
    }, Date.now, true);

    await pg.exec(`CREATE SCHEMA auth;
      CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
      CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
    for (const {sql} of lane.main.bridge) await pg.exec(sql);
    const version = await pg.query('SELECT MAX(version) AS v FROM lovelies_private.schema_versions');
    assert.equal(Number(version.rows[0].v),21);
    await journal.health();
    assert.deepEqual(await lookupOperation(journal,input.operation_id),settled);
    const client = new RestoreJournalClient('https://journal.invalid', env.RESTORE_JOURNAL_TOKEN, {
      fetcher: async (url, init) => handleOperationRequest(new Request(url, init), env, journal),
    });
    const manifest = await client.prepare({
      ...base, operation_id:randomUUID(), input_hash:'a'.repeat(64),
      expected:settled.control.marker, allocations:{}, events:Array.from({length:33},()=>event()),
    });
    assert.equal(manifest.plan.version,2);
    const committed = await client.acknowledge(manifest.plan.operation_id,manifest.plan_hash,manifest.plan.next);
    assert.equal(committed.status,'committed');
    assert.equal(committed.plan.next.cursor.sequence,33);
    // A different journal protocol advances the head without changing the
    // typed historical outcome or turning it into an authorization token.
    const historical = await lookupOperation(journal,input.operation_id);
    assert.deepEqual(historical.operation,settled.operation);
    assert.deepEqual(historical.control.marker,manifest.plan.next);

    await pg.exec('SET ROLE lovelies_api');
    try { await assert.rejects(pg.query('SELECT * FROM restore_journal.kv'), error => error.code === '42501'); }
    finally { await pg.exec('RESET ROLE'); }
  });
