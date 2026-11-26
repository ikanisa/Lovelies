import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture, seedAccount, asBackend, controlRow, privateRows, intent, insertAccount } from './restore-database-fixture.mjs';
import { migrationLineages } from './consolidation/migration-lineages.mjs';
import { downloadReservationInput } from '../../restore-journal/test/download-issuance.fixture.mjs';
import { env, event } from '../../restore-journal/test/fixtures.mjs';

async function combined(t,{sessions=false,face=false,guardian=false,sharing=false,privacy=false,retention=false,beforeBridge}={}) {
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
  if(sharing){
    f.recipient=await seedAccount(f.h);f.otherRecipient=await seedAccount(f.h);
    for(const field of ['asset','snapshot','preview','request','otherRequest','grant','otherGrant'])f[field]=randomUUID();
    await asBackend(f.h.engine,async()=>{
      await f.h.engine.query(`INSERT INTO lovelies_private.assets(id,owner_id,source,status,object_key,content_type,byte_size,version)
        VALUES($1,$2,'personal','ready','synthetic/a','image/jpeg',1,'v1')`,[f.asset,f.target]);
      await f.h.engine.query(`INSERT INTO lovelies_private.sharing_snapshots(id,owner_id,source,version,graph_json,created_at,expires_at)
        VALUES($1,$2,'personal','v1','{}',1,10000)`,[f.snapshot,f.target]);
      await f.h.engine.query(`INSERT INTO lovelies_private.sharing_previews(id,owner_id,snapshot_id,source,version,draft_version,pairs_json,manifest_json,created_at,expires_at)
        VALUES($1,$2,$3,'personal','v1',1,'[{}]','{}',1,10000)`,[f.preview,f.target,f.snapshot]);
      await f.h.engine.query(`INSERT INTO lovelies_private.sharing_requests(id,preview_id,sender_id,recipient_id,source,asset_ids_json,status,created_at,expires_at,updated_at)
        VALUES($1,$3,$4,$5,'personal',$7,'accepted',1,10000,1),($2,$3,$4,$6,'personal',$7,'accepted',1,10000,1)`,
        [f.request,f.otherRequest,f.preview,f.target,f.recipient,f.otherRecipient,JSON.stringify([f.asset])]);
      await f.h.engine.query(`INSERT INTO lovelies_private.media_grants(id,request_id,owner_id,recipient_id,asset_id,active,created_at)
        VALUES($1,$3,$5,$6,$8,1,1),($2,$4,$5,$7,$8,1,1)`,[f.grant,f.otherGrant,f.request,f.otherRequest,f.target,f.recipient,f.otherRecipient,f.asset]);
    });
  }
  if(privacy){
    f.privacyRequest=randomUUID();
    await asBackend(f.h.engine,()=>f.h.engine.query(`INSERT INTO lovelies_private.privacy_requests(id,subject_id,requested_by,request_type,status,created_at,expires_at)
      VALUES($1,$2,$2,'delete','pending_approval',1,10000)`,[f.privacyRequest,f.target]));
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
  if(retention){
    await asBackend(f.h.engine,async()=>{
      await f.h.engine.query(`INSERT INTO lovelies_private.retention_settings(id,version,raw_days,preview_days,face_crop_days,free_cache_days,audit_days,updated_at)
        VALUES('default',1,60,60,14,2,30,1)`);
      await f.h.engine.query(`INSERT INTO lovelies_private.asset_retention(asset_id,raw_expires_at,preview_expires_at,updated_at)
        VALUES($1,50000,70000,1)`,[f.asset]);
    });
  }
  if(beforeBridge)await beforeBridge(f);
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
  const op=intent([retirement(target),event('privacy-hold-ended',{account_id:target,request_id:randomUUID(),hold_id:randomUUID()})]);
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

test('sharing recovery revokes one exact recipient request and does not revoke another recipient of the same asset',async t=>{
  const f=await combined(t,{sharing:true});
  await prepare(f,[event('sharing-request-retired',{sender_id:f.target,recipient_id:f.recipient,request_id:f.request})]);
  await f.db.all('SELECT id FROM accounts');
  const requests=await privateRows(f.h,'SELECT id,status FROM lovelies_private.sharing_requests');
  assert.equal(requests.find(row=>row.id===f.request).status,'revoked');
  assert.equal(requests.find(row=>row.id===f.otherRequest).status,'accepted');
  const grants=await privateRows(f.h,'SELECT id,active FROM lovelies_private.media_grants');
  assert.equal(grants.find(row=>row.id===f.grant).active,0);
  assert.equal(grants.find(row=>row.id===f.otherGrant).active,1);
});

test('a conflicting media grant scope stays fenced and does not change either recipient',async t=>{
  const f=await combined(t,{sharing:true});
  const op=await prepare(f,[event('media-grant-retired',{owner_id:f.target,recipient_id:f.otherRecipient,grant_id:f.grant,request_id:f.request,asset_id:f.asset})]);
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  const grants=await privateRows(f.h,'SELECT active FROM lovelies_private.media_grants');
  assert.ok(grants.every(row=>row.active===1));
  assert.equal((await f.journal.lookup(op.plan.operation_id)).status,'pending');
  assert.deepEqual(await witnesses(f),[]);
});

test('privacy recovery reimposes only the exact hold and cannot report erasure',async t=>{
  const f=await combined(t,{privacy:true}),hold=randomUUID();
  await prepare(f,[event('privacy-hold-started',{account_id:f.target,request_id:f.privacyRequest,hold_id:hold})]);
  await f.db.all('SELECT id FROM accounts');
  const rows=await privateRows(f.h,'SELECT legal_hold,restore_hold_episode_id,status,completed_at FROM lovelies_private.privacy_requests');
  assert.deepEqual(rows,[{legal_hold:1,restore_hold_episode_id:hold,status:'pending_approval',completed_at:null}]);
});

test('an exact grant withdrawal leaves the accepted request and other recipient intact',async t=>{
  const f=await combined(t,{sharing:true});
  await prepare(f,[event('media-grant-retired',{owner_id:f.target,recipient_id:f.recipient,grant_id:f.grant,request_id:f.request,asset_id:f.asset})]);
  await f.db.all('SELECT id FROM accounts');
  const grants=await privateRows(f.h,'SELECT id,active FROM lovelies_private.media_grants');
  assert.equal(grants.find(row=>row.id===f.grant).active,0);
  assert.equal(grants.find(row=>row.id===f.otherGrant).active,1);
  const requests=await privateRows(f.h,'SELECT status FROM lovelies_private.sharing_requests');
  assert.ok(requests.every(row=>row.status==='accepted'));
});

test('global and asset retention replay takes new holds without changing deadlines or rewriting an existing hold',async t=>{
  const f=await combined(t,{sharing:true,retention:true}),global=randomUUID(),asset=randomUUID();
  const events=[event('global-retention-hold-started',{hold_id:global}),event('asset-retention-hold-started',{owner_id:f.target,asset_id:f.asset,hold_id:asset})];
  await prepare(f,events);
  await f.db.all('SELECT id FROM accounts');
  assert.deepEqual(await privateRows(f.h,'SELECT legal_hold,restore_hold_episode_id,version,raw_days FROM lovelies_private.retention_settings'),
    [{legal_hold:1,restore_hold_episode_id:global,version:2,raw_days:60}]);
  const assetRows=()=>privateRows(f.h,'SELECT legal_hold,restore_hold_episode_id,version,raw_expires_at,preview_expires_at FROM lovelies_private.asset_retention');
  assert.deepEqual(await assetRows(),[{legal_hold:1,restore_hold_episode_id:asset,version:2,raw_expires_at:50000,preview_expires_at:70000}]);
  const expected=(await f.journal.control()).marker,op=intent([event('asset-retention-hold-started',{owner_id:f.target,asset_id:f.asset,hold_id:randomUUID()})]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected,...op});
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  assert.equal((await assetRows())[0].restore_hold_episode_id,asset);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
});

async function privacyExportFixture(t,pointer='synthetic/old') {
  const request=randomUUID(),publication=randomUUID(),replacement=randomUUID(),grant=randomUUID(),otherGrant=randomUUID();
  const f=await combined(t,{sessions:true,beforeBridge: f=>asBackend(f.h.engine,async()=>{
    await f.h.engine.query(`INSERT INTO lovelies_private.privacy_requests
      (id,subject_id,requested_by,request_type,status,created_at,expires_at,export_key,export_sha256,export_bytes,export_expires_at)
      VALUES($1,$2,$2,'export','completed',1,10000,$3,'fixture-digest',1,9000)`,[request,f.target,pointer]);
    await f.h.engine.query(`INSERT INTO lovelies_private.privacy_exports
      (id,request_id,subject_id,object_key,sha256,bytes,expires_at,status,created_at)
      VALUES($1,$3,$4,'synthetic/old','fixture-digest',1,9000,'published',10),
      ($2,$3,$4,'synthetic/new','fixture-digest',1,9000,'published',20)`,[publication,replacement,request,f.target]);
    await f.h.engine.query(`INSERT INTO lovelies_private.privacy_export_grants
      (id,request_id,subject_id,session_id,token_hash,expires_at,created_at)
      VALUES($1,$3,$4,$5,'fixture-grant',9000,10),
      ($2,$3,$4,$6,'fixture-other-grant',9000,20)`,[grant,otherGrant,request,f.target,f.session,f.otherSession]);
  })});
  await f.db.transaction(()=>f.db.run(`INSERT INTO privacy_export_snapshots
      (id,request_id,subject_id,generated_at,status,hash_state_json,chain_sha256,expires_at)
      VALUES(?,?,?,10,'building','{}',repeat('0',64),9000)`,publication,request,f.target));
  f.marker=(await f.journal.control()).marker;
  return {...f,request,publication,replacement,grant,otherGrant,
    publicationFact:event('privacy-export-publication-retired',{account_id:f.target,request_id:request,publication_id:publication}),
    grantFact:event('privacy-export-grant-retired',{account_id:f.target,request_id:request,grant_id:grant,session_id:f.session}),
  };
}

test('privacy export rollback recovers both retirements from the actual SQL transaction',async t=>{
  const f=await privacyExportFixture(t),op=intent();let callbacks=0;
  f.faults.beforeCommit=true;
  await assert.rejects(f.db.transaction(async()=>{
    callbacks++;
    await f.db.run('UPDATE privacy_export_grants SET consumed_at=? WHERE id=?',30,f.grant);
    await f.db.run("UPDATE privacy_exports SET status='retired' WHERE id=?",f.publication);
  },op));
  assert.deepEqual((await f.journal.lookup(op.operation_id)).plan.events.map(({kind})=>kind).sort(),
    ['privacy-export-grant-retired','privacy-export-publication-retired']);
  await f.db.all('SELECT id FROM accounts');
  const publications=await privateRows(f.h,'SELECT object_key,status FROM lovelies_private.privacy_exports ORDER BY created_at');
  assert.deepEqual(publications,[{object_key:'synthetic/old',status:'retired'},{object_key:'synthetic/new',status:'published'}]);
  const grants=await privateRows(f.h,'SELECT consumed_at FROM lovelies_private.privacy_export_grants ORDER BY created_at');
  assert.ok(Number(grants[0].consumed_at)>0);
  assert.equal(grants[1].consumed_at,null);
  assert.deepEqual(await privateRows(f.h,'SELECT status,export_key,export_expires_at FROM lovelies_private.privacy_requests'),
    [{status:'completed',export_key:'synthetic/old',export_expires_at:null}]);
  assert.deepEqual(await privateRows(f.h,'SELECT status FROM lovelies_private.privacy_export_snapshots'),[{status:'retired'}]);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.cleanup_intents'),[]);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'recovered');
  assert.equal(callbacks,1);
});

test('recovering an older publication preserves a replacement; conflicting grant scope rolls back the plan',async t=>{
  const f=await privacyExportFixture(t,'synthetic/new');
  await prepare(f,[f.publicationFact]);
  await f.db.all('SELECT id FROM accounts');
  const requestRows=()=>privateRows(f.h,'SELECT export_key,export_expires_at FROM lovelies_private.privacy_requests');
  assert.deepEqual((await requestRows()).map(r=>[r.export_key,Number(r.export_expires_at)]),[['synthetic/new',9000]]);
  const op=intent([retirement(f.target),event('privacy-export-grant-retired',{...f.grantFact.scope,session_id:f.otherSession})]);
  const expected=(await f.journal.control()).marker;
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected,...op});
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  assert.equal((await accounts(f))[0].disabled_at,null);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'pending');
  assert.deepEqual(await privateRows(f.h,'SELECT consumed_at FROM lovelies_private.privacy_export_grants ORDER BY created_at'),
    [{consumed_at:null},{consumed_at:null}]);
});

test('a missing publication cannot silently clear a legacy-only export pointer',async t=>{
  const f=await privacyExportFixture(t,'synthetic/legacy');
  const op=await prepare(f,[event('privacy-export-publication-retired',{...f.publicationFact.scope,publication_id:randomUUID()})]);
  await assert.rejects(f.db.all('SELECT id FROM accounts'),{code:'restore_reconciliation_required'});
  assert.equal((await f.journal.lookup(op.plan.operation_id)).status,'pending');
  assert.deepEqual(await facts(f),[]);
  assert.equal((await privateRows(f.h,'SELECT export_key FROM lovelies_private.privacy_requests'))[0].export_key,'synthetic/legacy');
});

test('retiring an old store entitlement version removes its legacy ticket but keeps the newer version active',async t=>{
  const sub=randomUUID(),oldTicket=randomUUID(),newTicket=randomUUID();
  const f=await combined(t,{sessions:true,sharing:true,beforeBridge: f=>asBackend(f.h.engine,async()=>{
    await f.h.engine.query(`INSERT INTO lovelies_private.store_subscriptions
      (id,account_id,provider,app_identity,original_id,product_id,billing_environment,active,starts_at,expires_at,observed_at,transaction_id,version)
      VALUES($1,$2,'apple','fixture','fixture','fixture','sandbox',1,10,10000,10,'fixture',2)`,[sub,f.target]);
    await f.h.engine.query(`INSERT INTO lovelies_private.download_tickets
      (id,account_id,session_id,asset_id,asset_version,source_checksum,subscription_id,subscription_version,expires_at,created_at)
      VALUES($1,$3,$4,$5,'v1','fixture',$6,1,10000,10),($2,$3,$4,$5,'v1','fixture',$6,2,10000,20)`,
      [oldTicket,newTicket,f.target,f.session,f.asset,sub]);
  })});
  const scope={account_id:f.target,subscription_id:sub,subscription_version:'1'};
  await prepare(f,[event('store-entitlement-retired',scope)]);
  await f.db.all('SELECT id FROM accounts');
  const subs=()=>privateRows(f.h,'SELECT active,version FROM lovelies_private.store_subscriptions');
  assert.deepEqual(await subs(),[{active:1,version:2}]);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.download_tickets'),[{id:newTicket}]);
  const op=intent([event('store-entitlement-retired',{...scope,subscription_version:'2'})]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:(await f.journal.control()).marker,...op});
  await f.db.all('SELECT id FROM accounts');
  assert.deepEqual(await subs(),[{active:0,version:2}]);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.download_tickets'),[]);
  assert.equal((await f.journal.lookup(op.operation_id)).status,'recovered');
});

test('operator capability recovery retires the exact grant, advances its access version once and preserves other grants',async t=>{
  const f=await combined(t,{sharing:true}),grant=randomUUID(),otherGrant=randomUUID();
  await f.db.transaction(async()=>{
    await f.db.run(`INSERT INTO operator_capability_grants(id,account_id,capability,granted_by,operation_key,created_at,expires_at)
      VALUES(?,?,'privacy.read',?,'fixture',10,10000),(?,?,'retention.manage',?,'fixture',20,10000)`,
      grant,f.target,f.recipient,otherGrant,f.target,f.recipient);
    await f.db.run('INSERT INTO operator_access_versions(account_id,version) VALUES(?,5)',f.target);
  });
  f.marker=(await f.journal.control()).marker;
  const scope={account_id:f.target,capability:'privacy.read',grant_id:grant};
  await prepare(f,[event('operator-capability-retired',scope)]);
  await f.db.all('SELECT id FROM accounts');
  const versions=()=>privateRows(f.h,'SELECT version FROM lovelies_private.operator_access_versions');
  const grants=()=>privateRows(f.h,'SELECT capability,revoked_at,revoked_by FROM lovelies_private.operator_capability_grants ORDER BY created_at');
  assert.deepEqual(await versions(),[{version:6}]);
  const rows=await grants();
  assert.ok(Number(rows[0].revoked_at)>0);
  assert.equal(rows[0].revoked_by,null);
  assert.deepEqual(rows[1],{capability:'retention.manage',revoked_at:null,revoked_by:null});
  const op=intent([event('operator-capability-retired',scope)]);
  await f.journal.prepare({version:1,project_id:env.SUPABASE_PROJECT_ID,expected:(await f.journal.control()).marker,...op});
  await f.db.all('SELECT id FROM accounts');
  assert.deepEqual(await versions(),[{version:6}]);
  assert.deepEqual(await grants(),rows);
});
