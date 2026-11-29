import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {startHarness} from './runtime-harness.mjs';
import {openFacePilotMigrations} from '../../../scripts/stage-openface-pilot-schema.mjs';
import {abandonHostedEnrollment, activateHostedEnrollment, beginHostedEnrollment, captureHostedEnrollment,
  lookupHostedFace, maintainHostedFaces} from '../src/hosted-face-database.ts';

const migration = await readFile(new URL('../../../supabase/operations/20261129120000_lovelies_hosted_openface.sql', import.meta.url), 'utf8');
const uuid = () => crypto.randomUUID();
const tenant = 'lovelies', policy = 'face-policy-fixture-v1', model = 'openface-hosted-auth-v1';
const faceRecord = 'ofr1.fixture.1.AAAAAAAAAAAAAAAA.c2VhbGVk';
const clock = 1_990_000_000_000;

function clientFixture() {
  const calls = [];
  return {app: tenant, calls, unavailable: false,
    async cancelEnrollment(attempt) { calls.push(['cancel', attempt]); },
    async withdraw(subject, attempt) {
      calls.push(['withdraw', subject, attempt]);
      if (this.unavailable) throw Error('synthetic upstream outage');
    }};
}

async function owner(ctx, kind='hosted', lifetime=120_000) {
  const accountId = uuid(), consentId = uuid(), sessionId = uuid(), challengeId = uuid(), subject = uuid();
  const profileId = uuid(), profileRevision = uuid(), now = ctx.now();
  await ctx.db.transaction(async () => {
    await ctx.db.run('INSERT INTO accounts(id,created_at) VALUES(?,?)', accountId, now);
    await ctx.db.run(`INSERT INTO sessions(id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,auth_method,created_at)
      VALUES(?,?,?,?,?,1,'anonymous',?)`, sessionId, accountId, uuid(), now+300_000, now+300_000, now);
    await ctx.db.run(`INSERT INTO consents(id,account_id,purpose,policy_version,status,created_at)
      VALUES(?,?,'face_authentication',?,'granted',?)`, consentId, accountId, policy, now);
    if (kind === 'hosted') {
      await ctx.db.run(`INSERT INTO hosted_face_login_attempts
        (tenant,id,purpose,guest_account_id,guest_session_id,public_jwk,nonce,policy_version,consent_id,expires_at,status,created_at)
        VALUES(?,?,'enroll',?,?,'{}',?,?,?,?,'verifying',?)`,
      tenant, challengeId, accountId, sessionId, uuid(), policy, consentId, now+lifetime, now);
    } else {
      await ctx.db.run(`INSERT INTO auth_challenges
        (id,account_id,purpose,nonce,policy_version,expires_at,status,created_at,consent_id,session_id)
        VALUES(?,?,?,?,?,?,'verifying',?,?,?)`,
      challengeId, accountId, kind, uuid(), policy, now+lifetime, now, consentId, sessionId);
    }
  });
  return {tenant, accountId, consentId, sessionId, challengeId, subject, faceRecord, profileId, profileRevision};
}

async function hostProfile(ctx, f, modelId=model) {
  await ctx.db.run(`INSERT INTO face_profiles(account_id,id,revision,model_id,template_key,template_digest,status,auth_enabled,auth_epoch,auth_consent_id)
    VALUES(?,?,?,?,?,?,'active',1,1,?)`, f.accountId, f.profileId, f.profileRevision, modelId, 'fixture/'+f.profileId, 'a'.repeat(64), f.consentId);
  await ctx.db.run('UPDATE consents SET profile_revision=? WHERE id=?', f.profileRevision, f.consentId);
  await ctx.db.run("UPDATE accounts SET identity_state='registered_face' WHERE id=?", f.accountId);
}

async function enroll(ctx, f) {
  await beginHostedEnrollment(ctx, f);
  await captureHostedEnrollment(ctx, f);
  await ctx.db.transaction(async () => {
    await hostProfile(ctx, f);
    await activateHostedEnrollment(ctx, f);
  });
}

const enrolledRow = (ctx, f) => ctx.db.one('SELECT * FROM hosted_face_enrollments WHERE tenant=? AND challenge_id=?', tenant, f.challengeId);
const changed = error => error.code === 'hosted_enrollment_changed';

test('standalone extension applies on actual seven-migration v13 and v15 without enrolling existing records', async t => {
  for (const throughSchema of [13,15]) await t.test('core v'+throughSchema, async () => {
    const h = await startHarness({throughSchema,consumeQueue:false});
    try {
      const f = await owner(h.app,'registration');
      await h.db.transaction(() => hostProfile(h.app,f,'existing-photo-model'));
      if (throughSchema===13) {
        await assert.rejects(h.engine.exec(openFacePilotMigrations()[0]), /isolated_stage_database_required/);
        const wrapped=migration.replace(/^BEGIN;$/m,'').replace(/COMMIT;\s*$/,'');
        await h.engine.exec('BEGIN');
        try {
          await h.engine.exec(wrapped);
          await assert.rejects(h.engine.exec('SELECT 1/0'),/division by zero/);
        } finally { await h.engine.exec('ROLLBACK'); }
        assert.equal((await h.engine.query("SELECT to_regclass('lovelies_private.hosted_face_enrollments') AS name")).rows[0].name,null);
        await h.engine.exec('BEGIN'); await h.engine.exec(wrapped); await h.engine.exec('COMMIT');
      } else await h.engine.exec(migration);
      assert.equal((await h.db.one('SELECT max(version) v FROM schema_versions')).v,throughSchema);
      assert.equal((await h.db.one('SELECT count(*) n FROM hosted_face_enrollments')).n,0);
      assert.equal((await h.db.one('SELECT revision FROM face_profiles WHERE account_id=?',f.accountId)).revision,f.profileRevision);
      const tables = (await h.engine.query(`SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced,
        has_table_privilege('anon',c.oid,'SELECT') AS anon,has_table_privilege('authenticated',c.oid,'SELECT') AS signed,
        has_table_privilege('lovelies_api',c.oid,'SELECT,INSERT,UPDATE,DELETE') AS backend FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='lovelies_private'
        AND c.relname IN ('hosted_face_enrollments','hosted_face_login_attempts') ORDER BY c.relname`)).rows;
      assert.equal(tables.length,2);
      for(const table of tables) assert.deepEqual([table.rls,table.forced,table.anon,table.signed,table.backend],[true,true,false,false,true]);
    } finally { await h.close(); }
  });
});

test('Lovelies hosted binding authority, retirement and compensating actions run through PostgreSQL', async t => {
  const h = await startHarness({consumeQueue:false});
  let now = clock;
  const remote = clientFixture(), ctx = {...h.app, now:()=>now, env:{...h.env, HOSTED_OPENFACE:remote}};
  try {
    await h.engine.exec(migration);
    await t.test('retries reuse operation IDs, pending state cannot sign in, local grant and profile roll back atomically',async()=>{
      const f = await owner(ctx);
      const first = await beginHostedEnrollment(ctx,f);
      assert.equal(first.enrollAttempt,f.challengeId);
      assert.notEqual(first.exchangeAttempt,f.challengeId);
      assert.deepEqual(await beginHostedEnrollment(ctx,f),first);
      await assert.rejects(beginHostedEnrollment(ctx,{...f,consentId:uuid()}),changed);
      await assert.rejects(beginHostedEnrollment(ctx,{...f,accountId:uuid()}),changed);
      await assert.rejects(beginHostedEnrollment(ctx,{...f,tenant:'another-app'}),{code:'hosted_face_unavailable'});
      await captureHostedEnrollment(ctx,f);
      await captureHostedEnrollment(ctx,f);
      await assert.rejects(captureHostedEnrollment(ctx,{...f,subject:uuid()}),changed);
      assert.equal(await lookupHostedFace(ctx,tenant,f.subject),null);
      await assert.rejects(ctx.db.transaction(async()=>{
        await hostProfile(ctx,f); await activateHostedEnrollment(ctx,f); throw Error('simulated_session_failure');
      }),/simulated_session_failure/);
      assert.equal((await enrolledRow(ctx,f)).status,'enrolling');
      assert.equal(await ctx.db.one('SELECT id FROM face_profiles WHERE account_id=?',f.accountId),null);
      await ctx.db.transaction(async()=>{await hostProfile(ctx,f);await activateHostedEnrollment(ctx,f);});
      await abandonHostedEnrollment(ctx,tenant,f.challengeId);
      assert.deepEqual(await lookupHostedFace(ctx,tenant,f.subject),{accountId:f.accountId,profileId:f.profileId,profileRevision:f.profileRevision,consentId:f.consentId});
      assert.equal((await enrolledRow(ctx,f)).face_record,faceRecord);
      await assert.rejects(ctx.db.run('UPDATE face_profiles SET consent_id=? WHERE account_id=?',f.consentId,f.accountId),/hosted_auth_record_purpose/);
      const req=uuid();
      await ctx.db.run(`INSERT INTO privacy_requests(id,subject_id,requested_by,request_type,status,created_at,expires_at)
        VALUES(?,?,?,'delete','pending_approval',?,?)`,req,f.accountId,f.accountId,now,now+1_000);
      assert.equal(await lookupHostedFace(ctx,tenant,f.subject),null);
      await ctx.db.run("UPDATE privacy_requests SET status='cancelled' WHERE id=?",req);
      assert.ok(await lookupHostedFace(ctx,tenant,f.subject));
    });
    await t.test('foreign sessions and consents and terminal signed attempts cannot be reused',async()=>{
      const f=await owner(ctx), g=await owner(ctx);
      const add=(session,consent)=>ctx.db.run(`INSERT INTO hosted_face_login_attempts
        (tenant,id,purpose,guest_account_id,guest_session_id,public_jwk,nonce,policy_version,consent_id,expires_at,status,created_at)
        VALUES(?,?,'enroll',?,?,'{}',?,?,?,?,'pending',?)`,tenant,uuid(),f.accountId,session,uuid(),policy,consent,now+1000,now);
      await assert.rejects(add(g.sessionId,f.consentId),/invalid_hosted_face_attempt_owner/);
      await assert.rejects(add(f.sessionId,g.consentId),/invalid_hosted_face_attempt_owner/);
      await ctx.db.run("UPDATE hosted_face_login_attempts SET status='used' WHERE id=?",f.challengeId);
      await assert.rejects(ctx.db.run("UPDATE hosted_face_login_attempts SET status='verifying' WHERE id=?",f.challengeId),/immutable_hosted_face_attempt/);
      await assert.rejects(beginHostedEnrollment(ctx,f),changed);
    });
    await t.test('proven native registration and current device login can explicitly bind their own local profile',async()=>{
      for (const kind of ['registration','login']) {
        const f=await owner(ctx,kind);
        if(kind==='login') await ctx.db.transaction(async()=>{
          await hostProfile(ctx,f,'existing-photo-model');
          await ctx.db.run('UPDATE auth_challenges SET profile_id=?,profile_revision=?,profile_auth_epoch=1,reference_digest=? WHERE id=?',
            f.profileId,f.profileRevision,'a'.repeat(64),f.challengeId);
        });
        const receipt=await beginHostedEnrollment(ctx,f);
        assert.equal(receipt.enrollAttempt,f.challengeId);
        await captureHostedEnrollment(ctx,f);
        await ctx.db.transaction(async()=>{
          if(kind==='registration') await hostProfile(ctx,f);
          await activateHostedEnrollment(ctx,f);
        });
        assert.equal((await lookupHostedFace(ctx,tenant,f.subject)).accountId,f.accountId);
      }
    });
    await t.test('revocation removes the app link and envelope before remote I/O, with stable retry after outage',async()=>{
      const f=await owner(ctx);await enroll(ctx,f);
      await ctx.db.run("UPDATE consents SET status='revoked',revoked_at=? WHERE id=?",now,f.consentId);
      assert.equal(await lookupHostedFace(ctx,tenant,f.subject),null);
      const retiring=await enrolledRow(ctx,f);
      assert.deepEqual([retiring.status,retiring.account_id,retiring.consent_id,retiring.profile_id,retiring.face_record],['retiring',null,null,null,null]);
      remote.unavailable=true;
      await assert.rejects(maintainHostedFaces(ctx),{code:'hosted_face_cleanup_pending'});
      assert.equal((await enrolledRow(ctx,f)).status,'retiring');
      remote.unavailable=false;now+=120_001;
      await maintainHostedFaces(ctx);
      assert.equal((await enrolledRow(ctx,f)).status,'retired');
      assert.deepEqual(remote.calls.filter(x=>x[0]==='withdraw'&&x[1]===f.subject),
        [['withdraw',f.subject,retiring.withdraw_attempt],['withdraw',f.subject,retiring.withdraw_attempt]]);
      await ctx.db.run("UPDATE consents SET status='granted',revoked_at=NULL WHERE id=?",f.consentId);
      assert.equal(await lookupHostedFace(ctx,tenant,f.subject),null);
    });
    await t.test('replacement, face/profile deletion, account disablement and expired consent each retire the old subject',async()=>{
      for(const change of ['replace','delete','disable','expire']) {
        const f=await owner(ctx);await enroll(ctx,f);
        if(change==='replace') await ctx.db.run('UPDATE face_profiles SET revision=? WHERE account_id=?',uuid(),f.accountId);
        if(change==='delete') await ctx.db.run('DELETE FROM face_profiles WHERE account_id=?',f.accountId);
        if(change==='disable') await ctx.db.run('UPDATE accounts SET disabled_at=? WHERE id=?',now,f.accountId);
        if(change==='expire') await ctx.db.run('UPDATE consents SET expires_at=? WHERE id=?',now,f.consentId);
        assert.equal(await lookupHostedFace(ctx,tenant,f.subject),null);
        await maintainHostedFaces(ctx);
        assert.equal((await enrolledRow(ctx,f)).status,'retired');
        assert.ok(remote.calls.some(c=>c[0]==='withdraw'&&c[1]===f.subject));
      }
    });
    await t.test('orphaned original attempt cancels, known subject is withdrawn, expired commit rolls back',async()=>{
      const unknown=await owner(ctx,'hosted',5_000), known=await owner(ctx,'hosted',5_000);
      await beginHostedEnrollment(ctx,unknown);
      await beginHostedEnrollment(ctx,known);await captureHostedEnrollment(ctx,known);
      await assert.rejects(ctx.db.transaction(async()=>{
        await hostProfile(ctx,known);await activateHostedEnrollment(ctx,known);now+=5_000;
      }),changed);
      assert.equal(await lookupHostedFace(ctx,tenant,known.subject),null);
      await maintainHostedFaces(ctx);
      assert.equal((await enrolledRow(ctx,unknown)).status,'retired');
      assert.equal((await enrolledRow(ctx,known)).status,'retired');
      assert.ok(remote.calls.some(c=>c[0]==='cancel'&&c[1]===unknown.challengeId));
      assert.ok(remote.calls.some(c=>c[0]==='withdraw'&&c[1]===known.subject));
      assert.equal(await ctx.db.one('SELECT id FROM hosted_face_login_attempts WHERE id=?',unknown.challengeId),null);
    });
    await t.test('expiry purges acknowledged withdrawals without dropping unresolved delivery',async()=>{
      const delivered=await owner(ctx), uncertain=await owner(ctx);
      await enroll(ctx,delivered);await enroll(ctx,uncertain);
      await ctx.db.run("UPDATE consents SET status='revoked',revoked_at=? WHERE id=?",now,delivered.consentId);
      await maintainHostedFaces(ctx);
      assert.equal((await enrolledRow(ctx,delivered)).status,'retired');
      await ctx.db.run("UPDATE consents SET status='revoked',revoked_at=? WHERE id=?",now,uncertain.consentId);
      remote.unavailable=true;
      await assert.rejects(maintainHostedFaces(ctx),e=>e.code==='hosted_face_cleanup_pending');
      now+=36*24*60*60*1000;
      await assert.rejects(maintainHostedFaces(ctx),e=>e.code==='hosted_face_cleanup_pending');
      assert.equal(await enrolledRow(ctx,delivered),null);
      assert.equal((await enrolledRow(ctx,uncertain)).status,'retiring');
      remote.unavailable=false;
    });
  } finally { await h.close(); }
});
