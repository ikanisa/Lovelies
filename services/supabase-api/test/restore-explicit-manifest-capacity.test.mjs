import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {RESTORE_REQUEST_BYTES} from '../src/restore-journal.ts';
import {event} from '../../restore-journal/test/fixtures.mjs';
import {fixture as hostedFixture} from './restore-database-fixture.mjs';
import {fixture as productFixture,controlRow,insertAccount,intent,privateRows,seedAccount} from './restore-product-database-fixture.mjs';

const sessionEvents=(account,count)=>Array.from({length:count},()=>event('session-retired',{account_id:account,session_id:randomUUID()}));
async function register(restore,operation){
  const {events,...identity}=operation;
  restore.operation(identity);
  for(const item of events)await restore.restrict(item.kind,item.scope);
}

test('v19 commits 33 explicit consent withdrawals with their captured SQL facts in one two-chunk journal operation',async t=>{
  const f=await productFixture(t),account=await seedAccount(f.h);
  const consents=Array.from({length:33},()=>randomUUID());
  await f.h.db.transaction(async()=>{
    for(const consent of consents)await f.h.db.run("INSERT INTO consents(id,account_id,purpose,policy_version,status,created_at) VALUES(?,?,'photo_matching','synthetic','granted',1000)",consent,account);
  });
  const operation=intent(consents.map(consent_id=>event('consent-withdrawn',{account_id:account,consent_id,purpose:'photo_matching'})));
  await f.db.transaction(async restore=>{
    await register(restore,operation);
    await f.db.run("UPDATE consents SET status='revoked',revoked_at=2000 WHERE account_id=?",account);
  });
  const {plan,status}=await f.journal.lookup(operation.operation_id);
  assert.equal(status,'committed');assert.equal(plan.version,2);
  assert.equal(plan.event_manifest.count,33);assert.equal(plan.event_manifest.chunks,2);
  const first=await f.journal.restrictionPage(plan.expected.cursor,plan.next.cursor);
  const last=first.at(-1),second=await f.journal.restrictionPage({sequence:last.sequence,hash:last.hash},plan.next.cursor);
  assert.equal(first.length,32);assert.equal(second.length,1);
  assert.deepEqual([...first,...second].map(row=>row.event.scope.consent_id),consents);
  assert.equal(new Set([...first,...second].map(row=>row.event.operation_id)).size,33);
  const row=await controlRow(f.h);
  assert.equal(row.last_operation_id,operation.operation_id);assert.equal(row.journal_hash,plan.next.cursor.hash);
  assert.equal((await f.db.one("SELECT count(*) AS n FROM consents WHERE status='revoked'")).n,33);
});

test('v19 admits bounded multi-request manifests and rolls back excess collected, raw or combined restrictions',async t=>{
  const f=await productFixture(t),account=await seedAccount(f.h),events=sessionEvents(account,257);
  const maximum=intent(events.slice(0,256));
  assert.ok(Buffer.byteLength(JSON.stringify(maximum))>RESTORE_REQUEST_BYTES);
  await f.db.transaction(restore=>register(restore,maximum));
  const {plan,status}=await f.journal.lookup(maximum.operation_id);
  assert.equal(status,'committed');assert.equal(plan.event_manifest.count,256);assert.equal(plan.event_manifest.chunks,8);
  const raw=intent(events.slice(0,33));
  await f.db.transaction(()=>{},raw);
  assert.equal((await f.journal.lookup(raw.operation_id)).plan.event_manifest.count,33);

  const before=await f.journal.control(),witness=randomUUID(),extraConsent=randomUUID();
  await privateRows(f.h,"INSERT INTO lovelies_private.consents(id,account_id,purpose,policy_version,status,created_at) VALUES($1,$2,'photo_matching','synthetic','granted',1000)",[extraConsent,account]);
  for(const source of ['collected','raw','combined']){
    const operation=intent(source==='combined'?events.slice(0,256):events);
    await assert.rejects(()=>f.db.transaction(async restore=>{
      await insertAccount(f.db,witness);
      if(source==='collected')await register(restore,operation);
      if(source==='combined')await f.db.run("UPDATE consents SET status='revoked',revoked_at=2000 WHERE id=?",extraConsent);
    },source==='collected'?undefined:operation),{code:source==='collected'?'restore_operation_invalid':'restore_reconciliation_required'});
    assert.equal(await f.journal.lookup(operation.operation_id),null);
    assert.deepEqual(await f.journal.control(),before);
    assert.equal(await f.db.one('SELECT id FROM accounts WHERE id=?',witness),null);
  }
  assert.equal((await f.db.one('SELECT status FROM consents WHERE id=?',extraConsent)).status,'granted');
});

test('hosted v15 rejects a 33rd explicit restriction for both collector and raw transaction intents',async t=>{
  const f=await hostedFixture(t),account=await seedAccount(f.h),witness=randomUUID();
  const before=await f.journal.control();
  for(const raw of [false,true]){
    const operation=intent(sessionEvents(account,33));
    await assert.rejects(()=>f.db.transaction(async restore=>{
      await insertAccount(f.db,witness);
      if(!raw)await register(restore,operation);
    },raw?operation:undefined),{code:raw?'restore_journal_unavailable':'restore_operation_invalid'});
    assert.equal(await f.journal.lookup(operation.operation_id),null);
    assert.deepEqual(await f.journal.control(),before);
    assert.equal(await f.db.one('SELECT id FROM accounts WHERE id=?',witness),null);
  }
});
