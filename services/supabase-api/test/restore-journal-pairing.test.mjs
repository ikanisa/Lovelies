import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {PostgresDatabase} from '../src/database.ts';
import {RestoreDatabaseFence} from '../src/restore-database.ts';
import {RestoreRecoveryController} from '../src/restore-recovery.ts';
import {RESTORE_PROJECT_ID} from '../src/restore-journal.ts';
import {event} from '../../restore-journal/test/fixtures.mjs';
import {fixture as hostedFixture} from './restore-database-fixture.mjs';
import {fixture as productFixture,input,installMarker,intent,rowCount} from './restore-product-database-fixture.mjs';

test('v19 runtime and recovery leave an independently configured journal serving or pending',async t=>{
  const local=await productFixture(t),remote=await hostedFixture(t);
  const runtime=new PostgresDatabase(local.openConnection(),new RestoreDatabaseFence(remote.journal,{},19));
  const recovery=new RestoreRecoveryController(local.openConnection(),remote.journal,{});
  const recoveryID=randomUUID();
  async function assertUnchanged(state,pendingId=null){
    const before=await remote.journal.control(),stored=structuredClone(remote.storage.rows);
    assert.equal(before.state,state);
    assert.equal(before.pending_operation_id,pendingId);
    await assert.rejects(()=>recovery.begin(recoveryID),{code:'restore_database_identity_changed'});
    await assert.rejects(()=>runtime.one('SELECT 1 AS value'),{code:'restore_reconciliation_required'});
    assert.deepEqual(await remote.journal.control(),before);
    assert.deepEqual(remote.storage.rows,stored);
    assert.equal(await rowCount(local.h,'restore_recovery_runs'),0);
  }

  // Exercise both halves of the pairing even when one identifier happens to match.
  await installMarker(local.h,{...remote.marker,database_id:local.marker.database_id});
  await assertUnchanged('serving');
  await installMarker(local.h,{...remote.marker,incarnation_id:local.marker.incarnation_id});
  await assertUnchanged('serving');

  // Lose the reply after the independent service reserves a real manifest, before it appends receipts.
  const operation=intent(Array.from({length:33},()=>event()));
  remote.faults.reply={path:'/v1/manifests/'+operation.operation_id+'/prepare',stage:'after'};
  await assert.rejects(()=>remote.journal.prepare(input({...operation,expected:remote.marker})),{code:'restore_journal_unavailable'});
  const preparing=await remote.journal.lookup(operation.operation_id);
  assert.equal(preparing.status,'preparing');
  await assertUnchanged('pending',operation.operation_id);
  assert.equal((await remote.journal.finishPreparation(preparing)).status,'pending');
  await assertUnchanged('pending',operation.operation_id);

  // A generation already started by the journal's own operator also stays untouched.
  assert.equal((await remote.rawJournal('/v1/recovery/begin-v2',{
    version:2,project_id:RESTORE_PROJECT_ID,recovery_id:recoveryID,expected:remote.marker,
  })).status,200);
  const stored=structuredClone(remote.storage.rows);
  for(const method of ['read','begin','step']){
    await assert.rejects(()=>recovery[method](recoveryID),{code:'restore_database_identity_changed'});
  }
  assert.deepEqual(remote.storage.rows,stored);
  assert.equal(await rowCount(local.h,'restore_recovery_runs'),0);
});
