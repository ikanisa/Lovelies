import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture, seedAccount, asBackend, controlRow, privateRows, intent, insertAccount } from './restore-database-fixture.mjs';
import { migrationLineages } from './consolidation/migration-lineages.mjs';
import { downloadReservationInput } from '../../restore-journal/test/download-issuance.fixture.mjs';
import { env, event } from '../../restore-journal/test/fixtures.mjs';

async function combined(t,{sessions=false,face=false,guardian=false}={}) {
  const f = await fixture(t);
  f.target = await seedAccount(f.h);
  if(sessions){
    f.session=randomUUID();f.otherSession=randomUUID();
    await asBackend(f.h.engine,()=>f.h.engine.query(`INSERT INTO lovelies_private.sessions
      (id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,auth_method,created_at)
      VALUES($1,$3,'fixture-one',9000,10000,1,'anonymous',1),
            ($2,$3,'fixture-two',9000,10000,1,'anonymous',1)`,[f.session,f.otherSession,f.target]));
  }
  if(sessions){
    f.device=randomUUID();
    await asBackend(f.h.engine,async()=>{
      await f.h.engine.query(`INSERT INTO lovelies_private.auth_devices(id,account_id,public_jwk,revision,status,created_at,face_handle)
         VALUES($1,$2,'{}','r2','active',1,'synthetic-handle')`,[f.device,f.target]);
      await f.h.engine.query(`UPDATE lovelies_private.sessions SET device_id=$1,device_revision=CASE WHEN id=$2 THEN 'r1' ELSE 'r2' END
         WHERE account_id=$3`,[f.device,f.session,f.target]);
    });
  }
  if(guardian){
    f.guardian=await seedAccount(f.h);f.guardianRequest=randomUUID();f.approval=randomUUID();f.otherApproval=randomUUID();
    await asBackend(f.h.engine,async()=>{
      await f.h.engine.query(`INSERT INTO lovelies_private.guardian_requests(id,child_account_id,guardian_account_id,state,child_audience_version,policy_version,created_at,expires_at)
        VALUES($1,$2,$3,'approved',1,'fixture',1,10000)`,[f.guardianRequest,f.target,f.guardian]);
      await f.h.engine.query(`INSERT INTO lovelies_private.guardian_purpose_approvals(id,request_id,child_account_id,guardian_account_id,guardian_audience_version,purpose,policy_version,status,created_at,expires_at)
        VALUES($1,$3,$4,$5,1,'face_authentication','fixture','approved',1,10000),
          ($2,$3,$4,$5,1,'photo_matching','fixture','approved',1,10000)`,[f.approval,f.otherApproval,f.guardianRequest,f.target,f.guardian]);
    });
  }
  if(face){
    f.consent=randomUUID();f.matchConsent=randomUUID();f.profile=randomUUID();
    f.challenge=randomUUID();f.otherChallenge=randomUUID();
    await asBackend(f.h.engine,async()=>{
      await f.h.engine.query(`INSERT INTO lovelies_private.consents(id,account_id,purpose,policy_version,status)
        VALUES($1,$3,'face_authentication','fixture','granted'),($2,$3,'photo_matching','fixture','granted')`,[f.consent,f.matchConsent,f.target]);
      await f.h.engine.query(`INSERT INTO lovelies_private.face_profiles(account_id,id,revision,model_id,template_key,
        template_digest,status,consent_id,auth_enabled,auth_epoch,auth_consent_id)
        VALUES($1,$2,'current-revision','fixture','private/fixture','fixture','active',$3,1,1,$4)`,
        [f.target,f.profile,f.matchConsent,f.consent]);
      await f.h.engine.query(`INSERT INTO lovelies_private.auth_challenges(id,account_id,purpose,nonce,profile_revision,
        profile_id,policy_version,expires_at,created_at,consent_id)
        VALUES($1,$3,'login','fixture-1','current-revision',$4,'fixture',10000,0,$5),
              ($2,$3,'login','fixture-2','other-revision',$4,'fixture',10000,0,$6)`,
        [f.challenge,f.otherChallenge,f.target,f.profile,f.consent,f.matchConsent]);
    });
  }
  await f.h.engine.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
  for (const {sql} of migrationLineages().main.bridge) await f.h.engine.exec(sql);
  assert.equal(Number((await privateRows(f.h,'SELECT max(version) v FROM lovelies_private.schema_versions'))[0].v),21);
  return f;
}

const accounts = f => privateRows(f.h,'SELECT id,disabled_at FROM lovelies_private.accounts ORDER BY id');
const witnesses = f => privateRows(f.h,'SELECT operation_id,outcome FROM lovelies_private.restore_recovered_operations');
const facts = f => privateRows(f.h,'SELECT operation_id,kind FROM lovelies_private.restore_replay_facts');
const retirement = id => event('account-authority-retired',{account_id:id,auth_epoch:'1'});

test('original commit without journal acknowledgement is acknowledged as committed, not recovered', async t=>{
  const f=await combined(t),id=randomUUID(),op=intent();
  f.faults.reply={path:'/v1/operations/'+op.operation_id+'/acknowledge',stage:'before'};
  await assert.rejects(f.db.transaction(()=>insertAccount(f.db,id),op));
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
  assert.equal((await f.db.one('SELECT id FROM accounts WHERE id=?',id)).id,id);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'committed');
  assert.deepEqual(await witnesses(f),[]);
});

test('rolled-back write replays only retirement; lost recovery ack preserves one witness and forbids the original ID', async t=>{
  const f=await combined(t),target=f.target,newId=randomUUID();
  const restriction=retirement(target),op=intent([restriction]);let calls=0;
  f.faults.beforeCommit=true;
  await assert.rejects(f.db.transaction(async()=>{calls++;await insertAccount(f.db,newId);},op));
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
  assert.equal((await accounts(f))[0].disabled_at,null);
  f.faults.reply={path:'/v1/operations/'+op.operation_id+'/reconcile',stage:'before'};
  await assert.rejects(f.db.all('SELECT id FROM accounts'));
  assert.equal((await accounts(f)).length,1);
  assert.ok(Number((await accounts(f))[0].disabled_at)>0);
  assert.deepEqual(await witnesses(f),[{operation_id:op.operation_id,outcome:'restricted-abort'}]);
  assert.deepEqual(await facts(f),[{operation_id:restriction.operation_id,kind:'account-authority-retired'}]);
  const marker=await controlRow(f.h);
  assert.equal(marker.last_disposition,null);assert.equal(marker.last_receipt_hash,null);
  await assert.rejects(f.db.transaction(()=>{calls++;},op),{code:'operation_retired_by_recovery'});
  await assert.rejects(f.db.transaction(()=>{calls++;},{...op,input_hash:'f'.repeat(64)}),{code:'operation_key_conflict'});
  assert.equal(calls,1);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'recovered');
  assert.equal((await witnesses(f)).length,1);assert.equal((await facts(f)).length,1);
});

test('unsupported restriction leaves the entire plan pending without a partial retirement or witness', async t=>{
  const f=await combined(t),target=f.target;
  const op=intent([retirement(target),event('sharing-request-retired',{sender_id:target,recipient_id:randomUUID(),request_id:randomUUID()})]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:f.marker,...op});
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  assert.equal((await accounts(f))[0].disabled_at,null);
  assert.equal((await controlRow(f.h)).checkpoint_revision,0);
  assert.deepEqual(await witnesses(f),[]);assert.deepEqual(await facts(f),[]);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
});

test('typed download without verifiable proof never falls back to restrictive replay', async t=>{
  const f=await combined(t),op=await downloadReservationInput(f.marker);
  await f.journal.prepareDownload(op);
  await assert.rejects(f.db.all('SELECT id FROM accounts'));
  assert.equal((await controlRow(f.h)).checkpoint_revision,0);
  assert.deepEqual(await witnesses(f),[]);assert.deepEqual(await facts(f),[]);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
});

test('a restriction captured by PostgreSQL survives rollback as an exact journal fact without replaying the callback', async t=>{
  const f=await combined(t),op=intent();let callbacks=0;
  f.faults.beforeCommit=true;
  await assert.rejects(f.db.transaction(async()=>{
    callbacks++;
    await f.db.run('UPDATE accounts SET disabled_at=? WHERE id=?',2000,f.target);
  },op));
  assert.equal((await accounts(f))[0].disabled_at,null);
  const pending=await f.journal.lookup(op.operation_id);
  assert.equal(pending.status,'pending');
  assert.equal(pending.plan.events.length,1);
  assert.deepEqual(pending.plan.events[0].scope,{account_id:f.target,auth_epoch:'1'});
  await f.db.all('SELECT id FROM accounts');
  assert.ok(Number((await accounts(f))[0].disabled_at)>0);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'recovered');
  assert.deepEqual(await facts(f),[{operation_id:pending.plan.events[0].operation_id,kind:'account-authority-retired'}]);
  assert.equal(callbacks,1);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.restore_transaction_facts'),[]);
});

test('a failed checkpoint write rolls back restrictions and witnesses together', async t=>{
  const f=await combined(t),restriction=retirement(f.target),op=intent([restriction]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:f.marker,...op});
  f.faults.controlUpdate=true;
  await assert.rejects(f.db.all('SELECT id FROM accounts'));
  assert.equal((await accounts(f))[0].disabled_at,null);
  assert.deepEqual(await facts(f),[]);assert.deepEqual(await witnesses(f),[]);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
  await f.db.all('SELECT id FROM accounts');
  assert.equal((await f.journal.lookup(op.operation_id)).status,'recovered');
});

test('paged recovery authenticates the complete v2 manifest before applying 33 retirements', async t=>{
  const f=await combined(t);
  const op=intent(Array.from({length:33},()=>retirement(f.target)));
  f.faults.reply={path:'/v1/manifests/'+op.operation_id+'/continue',stage:'before'};
  await assert.rejects(f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:f.marker,...op}));
  const pending=await f.journal.lookup(op.operation_id);
  assert.equal(pending.plan.version,2);
  assert.equal(pending.status,'preparing');
  await f.db.all('SELECT id FROM accounts');
  const outcome=await f.journal.lookup(op.operation_id);
  assert.equal(outcome.status,'recovered');
  assert.equal((await facts(f)).length,33);
  assert.ok(Number((await accounts(f))[0].disabled_at)>0);
});

test('session retirement affects only the original account and exact session', async t=>{
  const f=await combined(t,{sessions:true});
  const op=intent([event('session-retired',{account_id:f.target,session_id:f.session})]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:f.marker,...op});
  await f.db.all('SELECT id FROM accounts');
  const rows=await privateRows(f.h,'SELECT id,revoked_at,refresh_consumed_at FROM lovelies_private.sessions');
  const retired=rows.find(row=>row.id===f.session), other=rows.find(row=>row.id===f.otherSession);
  assert.ok(Number(retired.revoked_at)>0);
  assert.equal(retired.revoked_at,retired.refresh_consumed_at);
  assert.deepEqual(other,{id:f.otherSession,revoked_at:null,refresh_consumed_at:null});
});

const prepare = (f,events)=>f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:f.marker,...intent(events)});
const consentRows = f=>privateRows(f.h,'SELECT id,status,revoked_at FROM lovelies_private.consents');
const challengeRows = f=>privateRows(f.h,'SELECT id,status,used_at FROM lovelies_private.auth_challenges');
const profileRow = async f=>(await privateRows(f.h,'SELECT status,auth_enabled,revision FROM lovelies_private.face_profiles'))[0];

test('consent recovery revokes only the exact purpose, disables its authentication and cancels only its challenge',async t=>{
  const f=await combined(t,{face:true});
  await prepare(f,[event('consent-withdrawn',{account_id:f.target,consent_id:f.consent,purpose:'face_authentication'})]);
  await f.db.all('SELECT id FROM accounts');
  const cs=await consentRows(f),ch=await challengeRows(f);
  assert.equal(cs.find(r=>r.id===f.consent).status,'revoked');
  assert.deepEqual(cs.find(r=>r.id===f.matchConsent),{id:f.matchConsent,status:'granted',revoked_at:null});
  assert.deepEqual(await profileRow(f),{status:'active',auth_enabled:0,revision:'current-revision'});
  assert.equal(ch.find(r=>r.id===f.challenge).status,'cancelled');
  assert.deepEqual(ch.find(r=>r.id===f.otherChallenge),{id:f.otherChallenge,status:'pending',used_at:null});
});

test('a contradictory consent identity fences recovery and rolls back other revocations',async t=>{
  const f=await combined(t,{face:true});
  const op=await prepare(f,[retirement(f.target),event('consent-withdrawn',{account_id:f.target,consent_id:f.consent,purpose:'photo_matching'})]);
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  assert.equal((await accounts(f))[0].disabled_at,null);
  assert.equal((await consentRows(f)).find(r=>r.id===f.consent).status,'granted');
  assert.deepEqual(await witnesses(f),[]);assert.deepEqual(await facts(f),[]);
  assert.equal((await f.journal.lookup(op.plan.operation_id)).status,'pending');
});

test('profile recovery retires only the exact revision and preserves unrelated challenge authority',async t=>{
  const f=await combined(t,{face:true});
  await prepare(f,[event('profile-retired',{account_id:f.target,profile_id:f.profile,profile_revision:'current-revision'})]);
  await f.db.all('SELECT id FROM accounts');
  assert.deepEqual(await profileRow(f),{status:'revoked',auth_enabled:0,revision:'current-revision'});
  const ch=await challengeRows(f);
  assert.equal(ch.find(r=>r.id===f.challenge).status,'cancelled');
  assert.equal(ch.find(r=>r.id===f.otherChallenge).status,'pending');
  assert.equal((await consentRows(f)).find(r=>r.id===f.matchConsent).status,'granted');
});

test('retiring a predecessor device revision invalidates its sessions but preserves the replacement revision',async t=>{
  const f=await combined(t,{sessions:true});
  await prepare(f,[event('device-retired',{account_id:f.target,device_id:f.device,device_revision:'r1'})]);
  await f.db.all('SELECT id FROM accounts');
  const [device]=await privateRows(f.h,'SELECT status,revision,face_handle FROM lovelies_private.auth_devices');
  assert.deepEqual(device,{status:'active',revision:'r2',face_handle:'synthetic-handle'});
  const sessions=await privateRows(f.h,'SELECT id,revoked_at FROM lovelies_private.sessions');
  assert.ok(Number(sessions.find(row=>row.id===f.session).revoked_at)>0);
  assert.equal(sessions.find(row=>row.id===f.otherSession).revoked_at,null);
});

test('guardian approval recovery retires the exact consent purpose, not the request or another approval',async t=>{
  const f=await combined(t,{guardian:true});
  await prepare(f,[event('guardian-approval-retired',{child_account_id:f.target,guardian_request_id:f.guardianRequest,guardian_approval_id:f.approval,purpose:'face_authentication'})]);
  await f.db.all('SELECT id FROM accounts');
  const rows=await privateRows(f.h,'SELECT id,status,revoked_at FROM lovelies_private.guardian_purpose_approvals');
  assert.equal(rows.find(row=>row.id===f.approval).status,'revoked');
  assert.deepEqual(rows.find(row=>row.id===f.otherApproval),{id:f.otherApproval,status:'approved',revoked_at:null});
  assert.equal((await privateRows(f.h,'SELECT state FROM lovelies_private.guardian_requests'))[0].state,'approved');
});
