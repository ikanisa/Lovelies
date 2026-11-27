import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import { fixture, seedAccount, privateRows, intent } from './restore-database-fixture.mjs';
import { migrationLineages } from './consolidation/migration-lineages.mjs';
import { createSyntheticManagedAuthCustody } from '../src/managed-auth-custody.ts';
import { managedRefreshEffectID, managedSignupEffectID } from '../src/managed-auth-signup-fence.ts';
import { createApp, createCombinedQualificationHandler, createHandler } from '../src/index.ts';
import { insertPreparedSession, prepareSession } from '../src/auth.ts';
import { restoreOperationID } from '../src/restore-transaction.ts';
import { LoveliesBackendClient } from '../../../clients/backend/client.mjs';
import { SupabaseManagedAuth } from '../src/managed-auth-provider.ts';
import { captureProofs, enroll, faceVerifierFixture, fixturePng, sign, encode } from './runtime-harness.mjs';

async function setup(t,{timeout=false,refreshMode='success',validityMs=180000,refreshValidityMs,beforeBridge}={}){
  const f=await fixture(t),account=await seedAccount(f.h),other=await seedAccount(f.h),attempt=randomUUID(),session=randomUUID();
  const now=Date.now(),clock={at:now};let calls=0,refreshCalls=0;
  if(beforeBridge)await beforeBridge(f);
  await f.h.engine.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
  for(const {sql} of migrationLineages().main.bridge)await f.h.engine.exec(sql);
  const tokens={user_id:randomUUID(),session_id:randomUUID(),access_token:'sample-volatile-access',
    refresh_token:'sample-volatile-refresh',expires_at:now+validityMs};
  const bindings=()=>privateRows(f.h,'SELECT * FROM lovelies_private.managed_auth_bindings');
  const config={db:f.db,journal:f.journal,environment:'test',now:()=>clock.at,key:Buffer.alloc(32,2).toString('base64url'),provider:{
    async signUp(marker){
      calls++;
      assert.equal((await bindings())[0].creation_marker,marker);
      assert.equal((await bindings())[0].state,'creating');
      await f.h.engine.query('INSERT INTO auth.users(id,is_anonymous) VALUES($1,true)',[tokens.user_id]);
      await f.h.engine.query('INSERT INTO auth.sessions(id,user_id,created_at) VALUES($1,$2,to_timestamp($3::double precision/1000.0))',[tokens.session_id,tokens.user_id,clock.at]);
      if(timeout)throw new Error('simulated provider timeout after external effect');
      return tokens;
    },
    async refresh(previous){
      refreshCalls++;
      assert.equal(previous,tokens.refresh_token);
      if(refreshMode==='timeout')throw new Error('synthetic rotation reply lost');
      return {...tokens,session_id:refreshMode==='wrong-session'?randomUUID():tokens.session_id,
        user_id:refreshMode==='wrong-user'?randomUUID():tokens.user_id,refresh_token:'synthetic-refresh-after-rotation',
        expires_at:refreshValidityMs===undefined?tokens.expires_at:clock.at+refreshValidityMs};
    }
  }};
  const custody=await createSyntheticManagedAuthCustody(config);
  const appSession=(id=session,owner=account)=>f.db.run(`INSERT INTO sessions
    (id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,auth_method,created_at)
    VALUES(?,?,?, ?,?,1,'anonymous',?)`,id,owner,'fixture-hash-'+id,now+120000,now+120000,now);
  return {...f,config,custody,account,other,attempt,session,appSession,tokens,bindings,clock,calls:()=>calls,refreshCalls:()=>refreshCalls};
}

test('custody is opt-in and the provider result is encrypted and bound in the exact anonymous local transaction',async t=>{
  const f=await setup(t);
  await assert.rejects(createSyntheticManagedAuthCustody({...f.config,environment:'production'}),{code:'managed_auth_qualification_only'});
  await assert.rejects(createSyntheticManagedAuthCustody({...f.config,signingSecrets:[f.config.key]}),{code:'managed_auth_encryption_configuration'});
  await assert.rejects(f.db.transaction(()=>f.custody.prepareAnonymousSignup(f.account,f.attempt)),{code:'database_transaction_scope_invalid'});
  assert.equal(f.calls(),0);
  const id=await f.custody.prepareAnonymousSignup(f.account,f.attempt);
  assert.equal(await f.custody.prepareAnonymousSignup(f.account,f.attempt),id);
  assert.equal(f.calls(),1);
  const [prepared]=await f.bindings();
  assert.equal(prepared.local_session_id,null);
  assert.equal(prepared.state,'prepared');
  assert(!JSON.stringify(prepared).includes(f.tokens.access_token));
  assert(!JSON.stringify(prepared).includes(f.tokens.refresh_token));
  await assert.rejects(f.custody.bindAnonymousSession(id,f.account,f.session),{code:'database_commit_guard_invalid'});
  await f.db.transaction(async()=>{await f.appSession();await f.custody.bindAnonymousSession(id,f.account,f.session);});
  await f.custody.assertAnonymousSession(f.account,f.session);
  await assert.rejects(f.custody.assertAnonymousSession(f.other,f.session),{code:'managed_auth_session_invalid'});
  await f.h.engine.query('UPDATE auth.users SET deleted_at=now() WHERE id=$1',[f.tokens.user_id]);
  await assert.rejects(f.custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_session_invalid'});
});

test('ambiguous successful signup remains quarantined and the original attempt never calls the provider again',async t=>{
  const f=await setup(t,{timeout:true});
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_result_unresolved'});
  assert.equal((await f.bindings())[0].state,'ambiguous');
  assert.equal((await f.bindings())[0].auth_user_id,null);
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_preparation_unavailable'});
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,randomUUID()),{code:'managed_auth_signup_already_reserved'});
  assert.equal(f.calls(),1);
  await assert.rejects(f.custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_session_invalid'});
});

test('a different key cannot bind and the final guard rolls back a same-transaction local revocation',async t=>{
  const f=await setup(t),id=await f.custody.prepareAnonymousSignup(f.account,f.attempt);
  const wrong=await createSyntheticManagedAuthCustody({...f.config,key:Buffer.alloc(32,3).toString('base64url')});
  await assert.rejects(f.db.transaction(async()=>{await f.appSession();await wrong.bindAnonymousSession(id,f.account,f.session);}),
    {code:'managed_auth_credential_invalid'});
  const operation=intent();
  await assert.rejects(f.db.transaction(async()=>{
    await f.appSession();await f.custody.bindAnonymousSession(id,f.account,f.session);
    await f.db.run('UPDATE sessions SET revoked_at=? WHERE id=?',f.clock.at,f.session);
  },operation),{code:'restore_reconciliation_required'});
  const pending=await f.journal.lookup(operation.operation_id);
  assert.equal(pending.status,'pending');
  assert.deepEqual(pending.plan.events.map(({kind})=>kind),['session-retired']);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.sessions'),[]);
  assert.equal((await f.bindings())[0].state,'prepared');
});

test('expired or foreign-incarnation material cannot be reused with the same attempt',async t=>{
  const f=await setup(t),id=await f.custody.prepareAnonymousSignup(f.account,f.attempt);
  const initial=(await f.bindings())[0].incarnation_id;
  await f.db.transaction(()=>f.db.run('UPDATE managed_auth_bindings SET incarnation_id=? WHERE id=?',randomUUID(),id));
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_preparation_unavailable'});
  assert.equal(f.calls(),1);
  await f.db.transaction(()=>f.db.run('UPDATE managed_auth_bindings SET incarnation_id=? WHERE id=?',initial,id));
  f.clock.at+=60001;
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_preparation_unavailable'});
  assert.equal(f.calls(),1);
});

test('independent journal prevents redispatch when SQL no longer contains the original signup reservation',async t=>{
  const f=await setup(t,{timeout:true});
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_result_unresolved'});
  const effect=await (await f.rawJournal('/v1/effects/'+await managedSignupEffectID(f.account))).json();
  assert.equal(effect.effect.status,'dispatching');
  assert.deepEqual(effect.effect.descriptor.target,{service:'managed-auth',method:'POST',path:'/auth/v1/signup'});
  const [row]=await f.bindings(),external=JSON.stringify(effect);
  for(const privateValue of [f.account,row.creation_marker,f.tokens.access_token,f.tokens.refresh_token,f.tokens.user_id])
    assert(!external.includes(privateValue),'the external journal must not contain signup data or credentials');
  // Model the subset of a database restore that loses the SQL reservation;
  // leave the independent journal untouched.
  await f.db.transaction(()=>f.db.run('DELETE FROM managed_auth_bindings WHERE id=?',row.id));
  assert.deepEqual(await f.bindings(),[]);
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,randomUUID()),{code:'managed_auth_result_unresolved'});
  assert.equal(f.calls(),1);
  assert.equal((await f.bindings())[0].state,'ambiguous');
});

test('a stored dispatch whose acknowledgement is lost never reaches the provider and cannot be retried',async t=>{
  const f=await setup(t);
  const id=await managedSignupEffectID(f.account);
  f.faults.reply={path:'/v1/effects/'+id+'/dispatch',stage:'after'};
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_result_unresolved'});
  assert.equal(f.calls(),0);
  const response=await f.rawJournal('/v1/effects/'+id);
  assert.equal(response.status,200);
  assert.equal((await response.json()).effect.status,'dispatching');
  await assert.rejects(f.custody.prepareAnonymousSignup(f.account,f.attempt),{code:'managed_auth_preparation_unavailable'});
  assert.equal(f.calls(),0);
});

async function withPredecessor(t,options){
  const f=await setup(t,options),id=await f.custody.prepareAnonymousSignup(f.account,f.attempt);
  await f.db.transaction(async()=>{await f.appSession();await f.custody.bindAnonymousSession(id,f.account,f.session);});
  return {...f,oldBinding:id,rotation:randomUUID(),successor:randomUUID()};
}

test('an authenticated provider refresh replaces the exact local session and destroys predecessor ciphertext atomically',async t=>{
  const f=await withPredecessor(t);
  const id=await f.custody.prepareAnonymousRefresh(f.account,f.session,f.rotation);
  assert.equal(await f.custody.prepareAnonymousRefresh(f.account,f.session,f.rotation),id);
  assert.equal(f.refreshCalls(),1);
  await assert.rejects(f.custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_refresh_unresolved'});
  const op=intent();
  await f.db.transaction(async()=>{
    await f.appSession(f.successor);
    await f.custody.bindAnonymousRefresh(id,f.account,f.session,f.successor);
  },op);
  await f.custody.assertAnonymousSession(f.account,f.successor);
  await assert.rejects(f.custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_session_invalid'});
  const rows=await f.bindings(),old=rows.find(r=>r.id===f.oldBinding),next=rows.find(r=>r.id===id);
  assert.equal(old.state,'superseded');
  assert.equal(old.ciphertext,null);
  assert.equal(old.iv,null);
  assert.equal(next.state,'bound');
  assert.equal(next.local_session_id,f.successor);
  assert.equal(next.auth_session_id,old.auth_session_id);
  const record=await f.journal.lookup(op.operation_id);
  assert.equal(record.status,'committed');
  assert.deepEqual(record.plan.events[0].scope,{account_id:f.account,session_id:f.session});
});

test('a failed atomic refresh write leaves no successor and the original retirement pending',async t=>{
  const f=await withPredecessor(t);
  const id=await f.custody.prepareAnonymousRefresh(f.account,f.session,f.rotation),op=intent();
  f.faults.beforeCommit=true;
  await assert.rejects(f.db.transaction(async()=>{
    await f.appSession(f.successor);
    await f.custody.bindAnonymousRefresh(id,f.account,f.session,f.successor);
  },op));
  const pending=await f.journal.lookup(op.operation_id);
  assert.equal(pending.status,'pending');
  assert.deepEqual(pending.plan.events[0].scope,{account_id:f.account,session_id:f.session});
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.sessions'),[{id:f.session}]);
  const rows=await f.bindings();
  assert.equal(rows.find(r=>r.id===id).state,'prepared');
  assert.equal(rows.find(r=>r.id===f.oldBinding).state,'bound');
  assert.equal(f.refreshCalls(),1);
});

test('uncertain refresh cannot resend under another key, even after losing the SQL reservation',async t=>{
  const f=await withPredecessor(t,{refreshMode:'timeout'});
  await assert.rejects(f.custody.prepareAnonymousRefresh(f.account,f.session,f.rotation),{code:'managed_auth_result_unresolved'});
  await assert.rejects(f.custody.prepareAnonymousRefresh(f.account,f.session,randomUUID()),{code:'managed_auth_refresh_already_reserved'});
  await assert.rejects(f.custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_refresh_unresolved'});
  const id=await managedRefreshEffectID(f.account,f.session);
  const record=await (await f.rawJournal('/v1/effects/'+id)).json();
  assert.equal(record.effect.status,'dispatching');
  assert.equal(record.effect.descriptor.target.path,'/auth/v1/token');
  for(const v of [f.session,f.account,f.tokens.refresh_token,f.tokens.session_id])assert(!JSON.stringify(record).includes(v));
  const row=(await f.bindings()).find(r=>r.operation==='refresh');
  await f.db.transaction(()=>f.db.run('DELETE FROM managed_auth_bindings WHERE id=?',row.id));
  await assert.rejects(f.custody.prepareAnonymousRefresh(f.account,f.session,randomUUID()),{code:'managed_auth_result_unresolved'});
  assert.equal(f.refreshCalls(),1);
});

for(const mode of ['wrong-session','wrong-user']){
  test('provider '+mode+' cannot create a replacement binding',async t=>{
    const f=await withPredecessor(t,{refreshMode:mode});
    await assert.rejects(f.custody.prepareAnonymousRefresh(f.account,f.session,f.rotation),{code:'managed_auth_result_unresolved'});
    const row=(await f.bindings()).find(r=>r.operation==='refresh');
    assert.equal(row.state,'ambiguous');
    assert.equal(row.ciphertext,null);
    assert.equal(row.local_session_id,null);
  });
}

test('v21 HTTP qualification admits healthy combined DB, but blocks the ordinary restored predecessor request before refresh retry',async t=>{
  const f=await setup(t,{refreshMode:'timeout',validityMs:1800000});
  const unusedProvider={fetch:async()=>assert.fail('read-only lane must not dispatch model work')};
  const context=createApp(f.db,{...f.context.env,FACE_AUTH_VERIFIER:unusedProvider,PHOTO_PROCESSOR:unusedProvider,
    MODEL_SERVICE_READINESS:async()=>true},f.config.now);
  const synthetic=createCombinedQualificationHandler(context,f.custody),normal=createHandler(context);
  const edge=(handler,path,method='GET',token)=>handler(new Request('https://fixture.invalid/functions/v1/lovelies-api'+path,
    {method,headers:token?{authorization:'Bearer '+token}:{}}));
  assert.throws(()=>createCombinedQualificationHandler({...context,env:{...context.env,APP_ENV:'production'}},f.custody),
    /test-only/);
  assert.equal((await edge(normal,'/health')).status,503);
  assert.equal((await edge(synthetic,'/health')).status,200);
  const ready=await edge(synthetic,'/ready');
  const readiness=await ready.json();
  assert.equal(ready.status,200,JSON.stringify(readiness));
  assert.equal(readiness.schema_version,21);
  assert.equal((await edge(synthetic,'/auth/session/refresh/cancel','POST')).status,503);
  assert.equal((await edge(synthetic,'/_internal/maintenance','POST')).status,503);
  assert.equal((await edge(synthetic,'/me')).status,401);
  const prepared=await prepareSession({accountId:f.account,roles:['user'],authEpoch:1,authMethod:'anonymous'},context);
  const binding=await f.custody.prepareAnonymousSignup(f.account,f.attempt);
  await f.db.transaction(async()=>{
    await insertPreparedSession(prepared,context,true);
    await f.custody.bindAnonymousSession(binding,f.account,prepared.id);
  });
  const request=()=>edge(synthetic,'/me','GET',prepared.credentials.access_token);
  const authorized=await request();
  assert.equal(authorized.status,200);
  assert.equal((await authorized.json()).user_id,f.account);
  assert.equal(authorized.headers.get('cache-control'),'no-store, private');
  await assert.rejects(f.custody.prepareAnonymousRefresh(f.account,prepared.id,randomUUID()),{code:'managed_auth_result_unresolved'});
  const reservation=(await f.bindings()).find(row=>row.operation==='refresh');
  await f.db.transaction(()=>f.db.run('DELETE FROM managed_auth_bindings WHERE id=?',reservation.id));
  const blocked=await request(); // Important: no refresh retry before protected GET.
  assert.equal(blocked.status,503);
  assert.deepEqual(await blocked.json(),{error:{code:'managed_auth_refresh_unresolved'}});
  assert.equal(f.refreshCalls(),1);
});

test('existing v15 handler remains available and the combined handler rejects the same database',async t=>{
  const f=await fixture(t);
  const live=createHandler(f.context),candidate=createCombinedQualificationHandler(f.context,{assertAnonymousSession:()=>assert.fail('v15 must not reach managed custody')});
  const request=()=>new Request('https://fixture.invalid/health');
  const healthy=await live(request()),blocked=await candidate(request());
  assert.equal(healthy.status,200);
  assert.equal((await healthy.json()).schema_version,15);
  assert.equal(blocked.status,503);
  assert.deepEqual((await blocked.json()).database_ready,false);
});

function signupHTTP(f,custody=f.custody) {
  const context=createApp(f.db,f.context.env,f.config.now);
  const handler=createCombinedQualificationHandler(context,custody);
  const create=(body)=>handler(new Request('https://fixture.invalid/functions/v1/lovelies-api/auth/anonymous',
    {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
  const read=(token)=>handler(new Request('https://fixture.invalid/functions/v1/lovelies-api/me',{headers:{authorization:'Bearer '+token}}));
  const rotate=(body)=>handler(new Request('https://fixture.invalid/auth/session/refresh',
    {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}));
  return {create,read,rotate};
}

test('managed signup delivers only the committed Lovelies credentials and does not redeliver them on a repeat',async t=>{
  const f=await setup(t,{validityMs:1800000}),http=signupHTTP(f),operation_key=randomUUID();
  const invalid=await http.create({operation_key,account_id:f.other});
  assert.equal(invalid.status,400);
  assert.equal(f.calls(),0);
  const res=await http.create({operation_key});
  assert.equal(res.status,201);
  assert.equal(res.headers.get('cache-control'),'no-store, private');
  const issued=await res.json();
  const raw=JSON.stringify(issued);
  assert(!raw.includes(f.tokens.access_token)&&!raw.includes(f.tokens.refresh_token));
  assert.equal(issued.auth_method,'anonymous');
  const caller=await http.read(issued.access_token);
  assert.equal(caller.status,200);
  assert.equal((await caller.json()).user_id,issued.account_id);
  const replay=await http.create({operation_key});
  assert.equal(replay.status,503);
  assert.deepEqual(await replay.json(),{error:{code:'managed_auth_signup_outcome_unresolved'}});
  const [bound]=await f.bindings();
  assert.equal(bound.account_id,issued.account_id);
  assert.equal(bound.state,'bound');
  assert.equal(f.calls(),1);
});

test('provider reply uncertainty never delivers credentials or creates a local signup account',async t=>{
  const f=await setup(t,{timeout:true,validityMs:1800000}),http=signupHTTP(f),operation_key=randomUUID();
  const before=await privateRows(f.h,'SELECT id FROM lovelies_private.accounts ORDER BY id');
  for(let n=0;n<2;n++){
    const denied=await http.create({operation_key});
    assert.equal(denied.status,503);
    assert.deepEqual(await denied.json(),{error:{code:'managed_auth_signup_outcome_unresolved'}});
  }
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.accounts ORDER BY id'),before);
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.sessions'),[]);
  assert.equal(f.calls(),1);
});

test('a failed local signup commit never releases credentials and a subsequent request never re-dispatches',async t=>{
  const f=await setup(t,{validityMs:1800000}),operation_key=randomUUID();
  let inject=true;
  const http=signupHTTP(f,{...f.custody,bindAnonymousSession:async(...args)=>{
    await f.custody.bindAnonymousSession(...args);
    if(inject){inject=false;f.faults.beforeCommit=true;}
  }});
  for(let n=0;n<2;n++){
    const denied=await http.create({operation_key});
    assert.equal(denied.status,503);
    assert.deepEqual(await denied.json(),{error:{code:'managed_auth_signup_outcome_unresolved'}});
  }
  assert.deepEqual(await privateRows(f.h,'SELECT id FROM lovelies_private.sessions'),[]);
  assert.equal(f.calls(),1);
});

test('managed refresh accepts only the app refresh credential, rotates an expired access session and denies predecessor reuse',async t=>{
  const f=await setup(t,{validityMs:3600000}),http=signupHTTP(f),operation_key=randomUUID();
  const initial=await http.create({operation_key:randomUUID()});
  assert.equal(initial.status,201);
  const prior=await initial.json();
  assert.equal((await http.rotate({operation_key,refresh_token:'lvs_'+'X'.repeat(43)})).status,401);
  assert.equal((await http.rotate({operation_key,refresh_token:prior.refresh_token,session_id:randomUUID()})).status,400);
  assert.equal(f.refreshCalls(),0);
  f.clock.at+=901000;
  assert.equal((await http.read(prior.access_token)).status,401);
  const result=await http.rotate({operation_key,refresh_token:prior.refresh_token});
  assert.equal(result.status,200,await result.clone().text());
  const successor=await result.json();
  assert.equal(result.headers.get('cache-control'),'no-store, private');
  assert.notEqual(successor.refresh_token,prior.refresh_token);
  assert(!JSON.stringify(successor).includes('synthetic-refresh-after-rotation'));
  assert.equal((await http.read(successor.access_token)).status,200);
  assert.equal((await http.rotate({operation_key,refresh_token:prior.refresh_token})).status,401);
  assert.equal(f.refreshCalls(),1);
  const bindings=await f.bindings(),before=bindings.find(b=>b.operation==='signup'),after=bindings.find(b=>b.operation==='refresh');
  assert.equal(before.state,'superseded');
  assert.equal(before.ciphertext,null);
  assert.equal(after.predecessor_session_id,before.local_session_id);
  assert.equal(after.state,'bound');
});

test('managed refresh uncertainty returns no app credentials, blocks protected old session and refuses duplicate dispatch',async t=>{
  const f=await setup(t,{refreshMode:'timeout',validityMs:3600000}),http=signupHTTP(f),operation_key=randomUUID();
  const initial=await http.create({operation_key:randomUUID()});
  assert.equal(initial.status,201);
  const prior=await initial.json();
  for(const key of [operation_key,operation_key,randomUUID()]){
    const result=await http.rotate({operation_key:key,refresh_token:prior.refresh_token});
    assert.equal(result.status,503);
    assert.deepEqual(await result.json(),{error:{code:'managed_auth_refresh_outcome_unresolved'}});
  }
  assert.equal((await http.read(prior.access_token)).status,503);
  assert.equal(f.refreshCalls(),1);
});

for(const loseReply of [false,true]){
  test('exact provider logout preserves the sibling with '+(loseReply?'an uncertain reply':'confirmed retirement'),async t=>{
    const f=await withPredecessor(t,{validityMs:3600000}),sibling=randomUUID(),localSibling=randomUUID(),operation=randomUUID();
    await f.h.engine.query('INSERT INTO auth.sessions(id,user_id,created_at) VALUES($1,$2,now())',[sibling,f.tokens.user_id]);
    await f.db.transaction(()=>f.appSession(localSibling));
    let calls=0;
    const client=new SupabaseManagedAuth('https://fixture.invalid','anonymous-fixture-key','server-fixture-key',
      async(url,init)=>{
        calls++;
        assert.equal(url,'https://fixture.invalid/auth/v1/logout?scope=local');
        assert.equal(init.method,'POST');
        assert.equal(init.headers.get('authorization'),'Bearer '+f.tokens.access_token);
        assert.equal(init.redirect,'manual');
        // Explicit synthetic provider models local retirement only, against the
        // credential mapped to the selected provider session.
        await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[f.tokens.session_id,f.tokens.user_id]);
        if(loseReply)throw Error('synthetic lost provider reply');
        return new Response(null,{status:204});
      });
    const custody=await createSyntheticManagedAuthCustody({...f.config,provider:{...f.config.provider,signOut:access=>client.signOut(access)}});
    const signOut=()=>custody.retireAnonymousSession(f.account,f.session,operation);
    if(loseReply)await assert.rejects(signOut(),{code:'managed_auth_logout_unresolved'});
    else await signOut();
    await assert.rejects(signOut());
    assert.equal(calls,1);
    const providerSessions=(await f.h.engine.query('SELECT id FROM auth.sessions WHERE user_id=$1',[f.tokens.user_id])).rows;
    assert.deepEqual(Array.from(providerSessions),[{id:sibling}]);
    const localSessions=await privateRows(f.h,'SELECT id,revoked_at FROM lovelies_private.sessions');
    assert.ok(Number(localSessions.find(row=>row.id===f.session).revoked_at)>0);
    assert.equal(localSessions.find(row=>row.id===localSibling).revoked_at,null);
    const [binding]=await f.bindings();
    assert.equal(binding.state,loseReply?'retiring':'retired');
    assert.equal(Boolean(binding.ciphertext),loseReply);
    assert.equal(Boolean(binding.logout_verified_at),!loseReply);
    await assert.rejects(custody.assertAnonymousSession(f.account,f.session),{code:'managed_auth_session_invalid'});
  });
}

test('test-only logout endpoint binds the signed app session and ignores no substituted account or session',async t=>{
  const f=await setup(t,{validityMs:3600000});
  let calls=0;
  const provider={...f.config.provider,signOut:async access=>{
    calls++;
    assert.equal(access,f.tokens.access_token);
    await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[f.tokens.session_id,f.tokens.user_id]);
  }};
  const custody=await createSyntheticManagedAuthCustody({...f.config,provider});
  const edge=createCombinedQualificationHandler(createApp(f.db,f.context.env,f.config.now),custody);
  const signup=await signupHTTP(f,custody).create({operation_key:randomUUID()});
  assert.equal(signup.status,201);
  const token=(await signup.json()).access_token,sibling=randomUUID();
  await f.h.engine.query('INSERT INTO auth.sessions(id,user_id,created_at) VALUES($1,$2,now())',[sibling,f.tokens.user_id]);
  const logout=(credential,body)=>edge(new Request('https://fixture.invalid/auth/logout',
    {method:'POST',headers:{...(credential?{authorization:'Bearer '+credential}:{}),...(body?{'content-type':'application/json'}:{})},body}));
  assert.equal((await logout(undefined)).status,401);
  assert.equal((await logout(token,JSON.stringify({session_id:sibling}))).status,400);
  assert.equal(calls,0);
  const success=await logout(token);
  assert.equal(success.status,200);
  assert.deepEqual(await success.json(),{status:'logged_out'});
  assert.equal(success.headers.get('cache-control'),'no-store, private');
  assert.equal((await logout(token)).status,401);
  assert.equal((await signupHTTP(f,custody).read(token)).status,401);
  assert.equal(calls,1);
  assert.equal(Number((await f.h.engine.query('SELECT count(*) AS n FROM auth.sessions WHERE id=$1',[sibling])).rows[0].n),1);
});

function faceHTTP(f,fetch=async()=>assert.fail('capture staging must not call inference'),custody=f.custody) {
  const ctx=createApp(f.db,{...f.context.env,FACE_AUTH_VERIFIER:{fetch}},f.config.now);
  const edge=createCombinedQualificationHandler(ctx,custody);
  return {json:async(path,{token,body,raw,method=body?'POST':'GET',headers={}}={},status=200)=>{
    const response=await edge(new Request('https://fixture.invalid'+path,{method,
      body:body?JSON.stringify(body):raw,headers:{...headers,...(body?{'content-type':'application/json'}:{}),
        ...(token?{authorization:'Bearer '+token}:{})}}));
    const payload=await response.json();
    assert([status].flat().includes(response.status),JSON.stringify(payload));
    return payload;
  }};
}

test('v21 stages three signed still captures and fails closed without enrollment custody',async t=>{
  const f=await setup(t,{validityMs:3600000}),local=faceHTTP(f),http=signupHTTP(f);
  const policy=await local.json('/auth/face/policy');
  assert.equal(policy.required_captures,3);
  assert.deepEqual(policy.poses,['front','left','right']);
  const signup=await (await http.create({operation_key:randomUUID()})).json(),token=signup.access_token;
  const key=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  await f.db.run(`INSERT INTO account_audience(account_id,age_band,status,version,declared_at,policy_version)
    VALUES(?,'18_plus','eligible',1,?,'audience-2026-10-24-v1')`,signup.account_id,f.config.now());
  const body={device_public_jwk:await crypto.subtle.exportKey('jwk',key.publicKey),
    consent:{purpose:'face_authentication',granted:true,policy_version:'face-policy-fixture-v1'}};
  await local.json('/auth/face/registration/challenge',{body},401);
  await local.json('/auth/face/registration/challenge',{body:{...body,enrollment_key:randomUUID()},token},400);
  const challenge=await local.json('/auth/face/registration/challenge',{body,token},201);
  assert.equal(challenge.required_captures,3);
  assert.equal(challenge.purpose,'registration');
  assert.equal(challenge.account_id,signup.account_id);
  const completion=await captureProofs(local,challenge,key.privateKey,{token});
  const stagingOnly=faceHTTP(f,undefined,{assertAnonymousSession:f.custody.assertAnonymousSession});
  await stagingOnly.json('/auth/face/registration/complete',{body:completion,token},503);
  const me=await (await http.read(token)).json();
  assert.equal(me.auth_method,'anonymous');
  assert.equal(me.authenticated,false);
});

test('v21 stages exactly one signed still capture for a returning registered reference without issuing a new session',async t=>{
  let registered;
  const f=await setup(t,{beforeBridge:async f=>{
    f.h.env.FACE_AUTH_VERIFIER={fetch:async request=>{const form=await request.formData();return Response.json(await faceVerifierFixture(JSON.parse(String(form.get('envelope'))),form));}};
    registered=await enroll(f.h);
  }});
  const local=faceHTTP(f);
  const body={face_handle:registered.faceHandle,device_id:registered.deviceId};
  const challenge=await local.json('/auth/face/challenge',{body},201);
  assert.equal(challenge.required_captures,1);
  assert.equal(challenge.purpose,'login');
  assert.equal(challenge.profile_id.length,36);
  await local.json('/auth/face/proof/'+challenge.challenge_id+'/1',{method:'PUT'},400);
  const completion=await captureProofs(local,challenge,registered.keys.privateKey);
  await local.json('/auth/face/complete',{body:completion},503);
});


async function managedEnrollment(f,{verdict,binding}={}){
  let calls=0;
  const local=faceHTTP(f,async request=>{
    calls++;
    const form=await request.formData(),envelope=JSON.parse(String(form.get('envelope')));
    const result={...await faceVerifierFixture(envelope,form),verified_at:f.clock.at};
    return Response.json(verdict ? verdict(result) : result);
  },binding||f.custody);
  const signup=await (await signupHTTP(f).create({operation_key:randomUUID()})).json();
  const token=signup.access_token;
  const key=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  await f.db.run(`INSERT INTO account_audience(account_id,age_band,status,version,declared_at,policy_version)
    VALUES(?,'18_plus','eligible',1,?,'audience-2026-10-24-v1')`,signup.account_id,f.config.now());
  const challenge=await local.json('/auth/face/registration/challenge',{token,body:{
    device_public_jwk:await crypto.subtle.exportKey('jwk',key.publicKey),
    consent:{purpose:'face_authentication',granted:true,policy_version:'face-policy-fixture-v1'}}},201);
  const body=await captureProofs(local,challenge,key.privateKey,{token});
  return {local,signup,token,challenge,key,calls:()=>calls,finish:status=>local.json('/auth/face/registration/complete',{token,body},status)};
}

test('v21 initial enrollment transfers exact managed custody and consumes its challenge without redispatch or credential replay',async t=>{
  const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f);
  assert.equal(flow.calls(),0);
  const [old]=await f.bindings(),reply=await flow.finish(200),[binding]=await f.bindings();
  assert.equal(reply.account_id,flow.signup.account_id);
  assert.equal(reply.auth_method,'registered_face');
  assert.equal(reply.status,'authenticated');
  assert.notEqual(reply.access_token,flow.token);
  assert(!JSON.stringify(reply).includes(f.tokens.refresh_token));
  assert.equal(binding.id,old.id);assert.equal(binding.ciphertext,old.ciphertext);
  assert.equal(binding.auth_user_id,old.auth_user_id);assert.equal(binding.auth_session_id,old.auth_session_id);
  assert.notEqual(binding.local_session_id,old.local_session_id);
  assert.equal((await flow.local.json('/me',{token:reply.access_token})).auth_method,'registered_face');
  await flow.local.json('/me',{token:flow.token},401);
  await flow.finish(409);
  assert.equal(flow.calls(),1);assert.equal(f.calls(),1);assert.equal(f.refreshCalls(),0);
  const op=await restoreOperationID(flow.signup.account_id,'managed-initial-enrollment-v1',flow.challenge.challenge_id);
  const record=await f.journal.lookup(op);
  assert.equal(record.status,'committed');
  assert.deepEqual(record.plan.events.map(x=>[x.kind,x.scope.session_id]),[['session-retired',old.local_session_id]]);
});

test('rejected enrollment verdict never transfers custody, activates a profile, or issues a successor',async t=>{
  const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f,{verdict:result=>({...result,identity_verified:false})});
  const [old]=await f.bindings();
  await flow.finish(401);
  assert.equal(flow.calls(),1);
  assert.equal((await f.bindings())[0].local_session_id,old.local_session_id);
  assert.equal((await flow.local.json('/me',{token:flow.token})).auth_method,'anonymous');
  assert.equal((await privateRows(f.h,'SELECT id FROM lovelies_private.face_profiles')).length,0);
});

test('provider loss at the final enrollment guard rolls back profile, successor and custody transfer',async t=>{
  const f=await setup(t,{validityMs:3600000});
  const binding={...f.custody,bindManagedEnrollment:async(...args)=>{
    await f.custody.bindManagedEnrollment(...args);
    f.clock.at=f.tokens.expires_at+1;
  }};
  const flow=await managedEnrollment(f,{binding}),[old]=await f.bindings();
  const reply=await flow.finish(503);
  assert.equal(reply.access_token,undefined);
  assert.equal((await f.bindings())[0].local_session_id,old.local_session_id);
  assert.equal((await privateRows(f.h,'SELECT id FROM lovelies_private.face_profiles')).length,0);
  assert.equal((await privateRows(f.h,"SELECT id FROM lovelies_private.sessions WHERE auth_method='registered_face'")).length,0);
  assert.equal(flow.calls(),1);
});


test('loss after SQL commit returns no credentials and never repeats the enrollment write',async t=>{
  const f=await setup(t,{validityMs:3600000});
  const binding={...f.custody,bindManagedEnrollment:async(...args)=>{
    await f.custody.bindManagedEnrollment(...args);
    f.faults.commitReply=true;
  }};
  const flow=await managedEnrollment(f,{binding}),[old]=await f.bindings();
  const response=await flow.finish(503);
  assert.equal(response.access_token,undefined);
  assert.equal(response.refresh_token,undefined);
  const [current]=await f.bindings();
  assert.notEqual(current.local_session_id,old.local_session_id);
  assert.equal(current.auth_session_id,old.auth_session_id);
  const profiles=await privateRows(f.h,'SELECT id,template_key FROM lovelies_private.face_profiles');
  assert.equal(profiles.length,1);
  assert(await f.context.env.PHOTOS.head(profiles[0].template_key),'committed reference remains in private Storage');
  // The independently journaled operation remains pending until readback.
  // In either case the original credential cannot start another enrollment.
  const repeat=await flow.finish([401,409,503]);
  assert.equal(repeat.access_token,undefined);
  assert.equal(flow.calls(),1);
});


test('native signed enrollment can recover start and commit receipts without replay or credential discovery',async t=>{
  const f=await setup(t,{validityMs:3600000});
  let calls=0;
  const custody={...f.custody,bindManagedEnrollment:async(...args)=>{
    await f.custody.bindManagedEnrollment(...args);
    f.faults.commitReply=true;
  }};
  const local=faceHTTP(f,async request=>{
    calls++;
    const form=await request.formData();
    return Response.json({...await faceVerifierFixture(JSON.parse(String(form.get('envelope'))),form),verified_at:f.clock.at});
  },custody);
  const signup=await (await signupHTTP(f).create({operation_key:randomUUID()})).json(),token=signup.access_token;
  await f.db.run(`INSERT INTO account_audience(account_id,age_band,status,version,declared_at,policy_version)
    VALUES(?,'18_plus','eligible',1,?,'audience-2026-10-24-v1')`,signup.account_id,f.clock.at);
  const protocol='lovelies-face-enrollment-device-v1',policy_version='face-policy-fixture-v1';
  const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  const device_public_jwk=await crypto.subtle.exportKey('jwk',keys.publicKey);
  const saved={account_id:signup.account_id,enrollment_key:randomUUID(),face_handle:'lfh_'+encode(crypto.getRandomValues(new Uint8Array(32)))};
  const startBody={...saved,device_public_jwk,consent:{purpose:'face_authentication',policy_version,granted:true},
    device_signature:await sign(keys.privateKey,{protocol,step:'start',...saved,policy_version,device_public_jwk})};
  const status=async (expected,{step='status',key=keys.privateKey,auth,fields={}}={})=>{
    const body={...saved,request_nonce:randomUUID(),request_expires_at:f.clock.at+45000,...fields};
    const result=await local.json('/auth/face/registration/'+(step==='status'?'recovery':'resume'),{token:auth,
      body:{...body,device_signature:await sign(key,{protocol,step,...body})}},expected);
    if(expected===200){
      assert.equal(result.request_nonce,body.request_nonce);assert.equal(result.authenticated,false);
      const raw=JSON.stringify(result);
      for(const denied of ['access_token','refresh_token','template','object_key','public_jwk',saved.face_handle])assert(!raw.includes(denied),denied);
    }
    return result;
  };
  assert.equal((await status(404,{auth:token})).error.code,'enrollment_not_found');
  assert.equal((await status(404)).error.code,'enrollment_recovery_unavailable');
  const first=await local.json('/auth/face/registration/challenge',{token,body:startBody},201);
  assert.equal((await local.json('/auth/face/registration/challenge',{token,body:startBody},201)).challenge_id,first.challenge_id);
  assert.equal((await status(200)).state,'pending');
  const unrelated=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
  assert.equal((await status(401,{key:unrelated.privateKey})).error.code,'device_proof_invalid');
  f.clock.at+=120001;
  assert.equal((await status(200)).state,'restart_required');
  const fields={resume_key:randomUUID(),expected_generation:first.enrollment_generation,expected_challenge_id:first.challenge_id};
  const challenge=await status(201,{step:'resume',auth:token,fields});
  assert.notEqual(challenge.challenge_id,first.challenge_id);
  assert.equal(challenge.enrollment_generation,2);
  assert.equal((await status(201,{step:'resume',auth:token,fields})).challenge_id,challenge.challenge_id);
  const completion=await captureProofs(local,challenge,keys.privateKey,{token});
  const failed=await local.json('/auth/face/registration/complete',{token,body:completion},503);
  assert.equal(failed.access_token,undefined);
  const recorded=await status(200,{auth:token});
  assert.equal(recorded.state,'registered');assert.equal(recorded.challenge_id,challenge.challenge_id);
  assert(recorded.profile?.id);
  const replay=await local.json('/auth/face/registration/complete',{token,body:completion},[401,409,503]);
  assert.equal(replay.access_token,undefined);
  assert.equal(calls,1);assert.equal(f.calls(),1);assert.equal(f.refreshCalls(),0);
  const lostSession=(await f.bindings())[0].local_session_id;
  f.clock.at+=900001; // the original app credential is expired, but provider custody is live
  const login=await local.json('/auth/face/challenge',{body:{face_handle:saved.face_handle,device_id:challenge.device_id}},201);
  assert.equal(login.required_captures,1);
  const proof=await captureProofs(local,login,keys.privateKey);
  await local.json('/auth/face/complete',{body:{...proof,device_signature:'invalid'}},401);
  assert.equal(calls,1);
  const recovered=await local.json('/auth/face/complete',{body:proof},200);
  assert.equal(recovered.account_id,signup.account_id);assert.equal(recovered.auth_method,'registered_face');
  assert.equal(recovered.profile_id,recorded.profile.id);
  assert.equal((await local.json('/me',{token:recovered.access_token})).authenticated,true);
  assert.equal((await privateRows(f.h,'SELECT id FROM lovelies_private.face_profiles')).length,1);
  assert.equal((await privateRows(f.h,"SELECT id FROM lovelies_private.sessions WHERE auth_method='registered_face' AND revoked_at IS NULL")).length,1);
  assert.notEqual((await f.bindings())[0].local_session_id,lostSession);
  const op=await restoreOperationID(signup.account_id,'managed-same-device-returning-v1',login.challenge_id);
  const durable=await f.journal.lookup(op);
  assert.equal(durable.status,'committed');
  assert.deepEqual(durable.plan.events.map(x=>[x.kind,x.scope.session_id]),[['session-retired',lostSession]]);
  await local.json('/auth/face/complete',{body:proof},409);
  assert.equal(calls,2);assert.equal(f.calls(),1);assert.equal(f.refreshCalls(),0);
  await f.db.run('UPDATE consents SET revoked_at=? WHERE id=(SELECT auth_consent_id FROM face_profiles WHERE account_id=?)',f.clock.at,signup.account_id);
  await status(404);
});

test('same-device returning expires closed when provider custody has ended',async t=>{
  const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f);
  const registered=await flow.finish(200),[binding]=await f.bindings();
  const login=await flow.local.json('/auth/face/challenge',{body:{face_handle:flow.challenge.face_handle,device_id:flow.challenge.device_id}},201);
  const proof=await captureProofs(flow.local,login,flow.key.privateKey);
  await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1',[binding.auth_session_id]);
  const result=await flow.local.json('/auth/face/complete',{body:proof},503);
  assert.equal(result.access_token,undefined);assert.equal(result.error.code,'managed_returning_predecessor_unavailable');
  assert.equal(flow.calls(),1,'do not send a capture to inference without current custody');
  assert.equal((await f.bindings())[0].local_session_id,binding.local_session_id);
  await flow.local.json('/me',{token:registered.access_token},401);
});


test('v21 registered refresh extends provider custody after expiry without changing device, profile or account',async t=>{
  const f=await setup(t,{validityMs:3600000,refreshValidityMs:3600000}),flow=await managedEnrollment(f);
  const original=await flow.finish(200),[previous]=await f.bindings(),http=signupHTTP(f);
  const [before]=await privateRows(f.h,"SELECT * FROM lovelies_private.sessions WHERE auth_method='registered_face'");
  f.clock.at=f.tokens.expires_at+1000;
  const response=await http.rotate({refresh_token:original.refresh_token,operation_key:randomUUID()});
  assert.equal(response.status,200);
  const rotated=await response.json(),bindings=await f.bindings();
  assert.equal(rotated.account_id,original.account_id);assert.equal(rotated.auth_method,'registered_face');
  assert(!JSON.stringify(rotated).includes(f.tokens.refresh_token));
  const after=(await privateRows(f.h,"SELECT * FROM lovelies_private.sessions WHERE auth_method='registered_face'")).find(x=>x.revoked_at===null);
  for(const field of ['account_id','auth_epoch','device_id','device_revision','face_profile_revision','face_profile_epoch','face_consent_id'])
    assert.equal(after[field],before[field],field);
  const active=bindings.find(x=>x.state==='bound'),old=bindings.find(x=>x.id===previous.id);
  assert.equal(active.auth_user_id,previous.auth_user_id);assert.equal(active.auth_session_id,previous.auth_session_id);
  assert.equal(active.local_session_id,after.id);assert.equal(old.ciphertext,null);
  assert.equal((await http.read(rotated.access_token)).status,200);
  assert.equal((await http.rotate({refresh_token:original.refresh_token,operation_key:randomUUID()})).status,401);
  assert.equal(f.refreshCalls(),1);assert.equal(f.calls(),1);
});

test('revoked consent prevents registered provider refresh before any dispatch',async t=>{
  const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f);
  const original=await flow.finish(200),http=signupHTTP(f);
  await f.db.run('UPDATE consents SET revoked_at=? WHERE id=(SELECT auth_consent_id FROM face_profiles WHERE account_id=?)',f.clock.at,original.account_id);
  assert.equal((await http.rotate({refresh_token:original.refresh_token,operation_key:randomUUID()})).status,401);
  assert.equal(f.refreshCalls(),0);
});

test('registered refresh uncertainty fences the predecessor even if its local dispatch reservation is lost',async t=>{
  const f=await setup(t,{validityMs:3600000,refreshMode:'timeout'}),flow=await managedEnrollment(f);
  const original=await flow.finish(200),[previous]=await f.bindings(),http=signupHTTP(f);
  const body={refresh_token:original.refresh_token,operation_key:randomUUID()};
  for(const attempt of [body,{...body,operation_key:randomUUID()}]){
    const result=await http.rotate(attempt);
    assert.equal(result.status,503);assert.equal((await result.json()).access_token,undefined);
    if(attempt===body){
      await f.db.run('DELETE FROM managed_auth_bindings WHERE predecessor_session_id=?',previous.local_session_id);
      assert.equal((await http.read(original.access_token)).status,503);
    }
  }
  assert.equal((await http.read(original.access_token)).status,503);
  assert.equal(f.refreshCalls(),1);
});

for(const mode of ['confirmed','reply-lost','not-retired']){
  test('v21 registered logout with native empty JSON: '+mode,async t=>{
    const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f);
    const original=await flow.finish(200),[before]=await f.bindings(),sibling=randomUUID();
    await f.h.engine.query('INSERT INTO auth.sessions(id,user_id,created_at) VALUES($1,$2,now())',[sibling,before.auth_user_id]);
    let calls=0;
    const provider=new SupabaseManagedAuth('https://fixture.invalid','anonymous-fixture-key','server-fixture-key',async(url,init)=>{
      calls++;
      assert.equal(url,'https://fixture.invalid/auth/v1/logout?scope=local');
      assert.equal(init.headers.get('authorization'),'Bearer '+f.tokens.access_token);
      assert.equal((await privateRows(f.h,'SELECT revoked_at FROM lovelies_private.sessions WHERE id=$1',[before.local_session_id]))[0].revoked_at!==null,true);
      if(mode!=='not-retired')await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[before.auth_session_id,before.auth_user_id]);
      if(mode==='reply-lost')throw Error('synthetic lost logout reply');
      return new Response(null,{status:204});
    });
    const custody=await createSyntheticManagedAuthCustody({...f.config,provider:{...f.config.provider,signOut:access=>provider.signOut(access)}});
    const local=faceHTTP(f,undefined,custody);
    const logout=(token,body,status)=>local.json('/auth/logout',{method:'POST',token,body},status);
    await logout(original.access_token,{session_id:sibling},400);
    await logout(flow.token,{},401);
    assert.equal(calls,0);
    const confirmed=mode==='confirmed';
    assert.deepEqual(await logout(original.access_token,{},confirmed?200:503),confirmed
      ?{status:'logged_out'}:{error:{code:'managed_auth_logout_outcome_unresolved'}});
    await logout(original.access_token,{},401);
    await local.json('/me',{token:original.access_token},401);
    const http=signupHTTP(f,custody);
    assert.equal((await http.rotate({refresh_token:original.refresh_token,operation_key:randomUUID()})).status,401);
    assert.equal(f.refreshCalls(),0);
    assert.equal(calls,1);
    assert.equal(Number((await f.h.engine.query('SELECT count(*) AS n FROM auth.sessions WHERE id=$1',[sibling])).rows[0].n),1);
    const [after]=await f.bindings();
    assert.equal(after.state,confirmed?'retired':'retiring');
    assert.equal(Boolean(after.ciphertext),!confirmed);
    assert.equal(Boolean(after.logout_verified_at),confirmed);
    assert.equal((await privateRows(f.h,"SELECT status FROM lovelies_private.face_profiles WHERE account_id=$1",[before.account_id]))[0].status,'active');
  });
}

test('full registered logout leaves no same-account authority for a fresh signed selfie',async t=>{
  const f=await setup(t,{validityMs:3600000});
  let logoutCalls=0;
  const custody=await createSyntheticManagedAuthCustody({...f.config,provider:{...f.config.provider,signOut:async access=>{
    assert.equal(access,f.tokens.access_token);logoutCalls++;
    await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[f.tokens.session_id,f.tokens.user_id]);
  }}});
  const flow=await managedEnrollment(f,{binding:custody});
  const original=await flow.finish(200);
  const returning=async()=>flow.local.json('/auth/face/challenge',{
    body:{face_handle:flow.challenge.face_handle,device_id:flow.challenge.device_id}
  },201);
  // Demonstrate that the exact device/reference can return before logout.
  const before=await returning();
  const authenticated=await flow.local.json('/auth/face/complete',{body:await captureProofs(flow.local,before,flow.key.privateKey)},200);
  assert.equal(authenticated.account_id,original.account_id);
  await flow.local.json('/auth/logout',{token:authenticated.access_token,body:{}},200);
  await flow.local.json('/me',{token:authenticated.access_token},401);
  const fresh=await returning();
  assert.notEqual(fresh.challenge_id,before.challenge_id);
  const refused=await flow.local.json('/auth/face/complete',{body:await captureProofs(flow.local,fresh,flow.key.privateKey)},503);
  assert.deepEqual(refused,{error:{code:'managed_returning_predecessor_unavailable'}});
  assert.equal(flow.calls(),2,'post-logout proof must not reach inference');
  assert.equal(logoutCalls,1);assert.equal(f.calls(),1);assert.equal(f.refreshCalls(),0);
  const [binding]=await f.bindings();
  assert.equal(binding.state,'retired');assert.equal(binding.ciphertext,null);
  assert.equal(Number((await f.h.engine.query('SELECT count(*) AS n FROM auth.sessions WHERE id=$1',[binding.auth_session_id])).rows[0].n),0);
  assert.equal((await privateRows(f.h,'SELECT id FROM lovelies_private.sessions WHERE account_id=$1 AND revoked_at IS NULL',[original.account_id])).length,0);
  assert.equal((await privateRows(f.h,"SELECT id FROM lovelies_private.face_profiles WHERE account_id=$1 AND status='active'",[original.account_id])).length,1);
});

test('shared JavaScript client completes signed v21 returning login and exact logout using the actual handler',async t=>{
  const f=await setup(t,{validityMs:3600000}),flow=await managedEnrollment(f);
  await flow.finish(200);
  let logoutCalls=0;
  const custody=await createSyntheticManagedAuthCustody({...f.config,provider:{...f.config.provider,signOut:async access=>{
    assert.equal(access,f.tokens.access_token);
    await f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1 AND user_id=$2',[f.tokens.session_id,f.tokens.user_id]);
  }}});
  const handler=createCombinedQualificationHandler(createApp(f.db,{...f.context.env,FACE_AUTH_VERIFIER:{fetch:async request=>{
    const form=await request.formData(),envelope=JSON.parse(String(form.get('envelope')));
    return Response.json({...await faceVerifierFixture(envelope,form),verified_at:f.clock.at});
  }}},f.config.now),custody);
  const client=new LoveliesBackendClient({baseUrl:'https://fixture.invalid/functions/v1/lovelies-api',now:f.config.now,
    fetch:async (url,init)=>{
      if(new URL(url).pathname.endsWith('/auth/logout')){
        logoutCalls++;
        assert.equal(client.session,null);
        assert.deepEqual(JSON.parse(init.body),{});
      }
      return handler(new Request(url,init));
    }});
  const challenge=await client.startFaceLogin({faceHandle:flow.challenge.face_handle,deviceId:flow.challenge.device_id,accountId:flow.signup.account_id});
  const signer=async data=>new Uint8Array(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},flow.key.privateKey,data));
  await client.uploadFaceCapture(challenge,{bytes:fixturePng('shared-js-logout'),mime:'image/png',index:0,sign:signer});
  await client.completeFaceLogin(challenge,{sign:signer});
  assert.equal((await client.current()).user_id,flow.signup.account_id);
  await client.logout();
  assert.equal(client.session,null);
  await client.logout();
  assert.equal(logoutCalls,1);
  assert.equal((await f.bindings())[0].state,'retired');
});

test('managed JS bootstrap survives a lost HTTP reply without a second identity or credential delivery',async t=>{
  const f=await setup(t,{validityMs:1800000});
  const baseUrl='https://fixture.invalid/functions/v1/lovelies-api';
  const handler=createCombinedQualificationHandler(createApp(f.db,f.context.env,f.config.now),f.custody);
  const attempts=new Map(),wire=[];
  const managedSignupJournal={async loadOrCreate(api){
    assert.equal(api,baseUrl);
    if(!attempts.has(api))attempts.set(api,randomUUID());
    return attempts.get(api);
  }};
  let lost=true;
  const transport=async(url,init)=>{
    const request=new Request(url,init);
    const body=await request.clone().json();
    assert.equal(body.operation_key,attempts.get(baseUrl));
    assert.equal(request.headers.get('authorization'),null);
    wire.push(body.operation_key);
    const response=await handler(request);
    if(lost){
      lost=false;
      assert.equal(response.status,201);
      await response.body.cancel();
      throw new Error('simulated lost HTTP response');
    }
    return response;
  };
  const client=()=>new LoveliesBackendClient({baseUrl,managedSignupJournal,fetch:transport});
  const before=await privateRows(f.h,'SELECT id FROM lovelies_private.accounts');
  const first=client();
  await assert.rejects(first.startAnonymous(),{code:'network_unavailable'});
  assert.equal(first.session,null);
  const restarted=client();
  await assert.rejects(restarted.startAnonymous(),{code:'managed_auth_signup_outcome_unresolved'});
  assert.equal(restarted.session,null);
  assert.equal(wire.length,2);
  assert.equal(wire[0],wire[1]);
  const after=await privateRows(f.h,'SELECT id FROM lovelies_private.accounts');
  assert.equal(after.length,before.length+1);
  assert.equal(f.calls(),1);
});

for(const loseReply of [false,true])test(`managed JS refresh ${loseReply?'fails closed after a lost success':'rotates an expired predecessor'} without a second provider call`,async t=>{
  const f=await setup(t,{validityMs:3600000});
  const baseUrl='https://fixture.invalid/functions/v1/lovelies-api';
  const handler=createCombinedQualificationHandler(createApp(f.db,f.context.env,f.config.now),f.custody);
  const reservations=new Map(),signupKey=randomUUID();
  let initial,rotations=0;
  const fetch=async(url,init)=>{
    const request=new Request(url,init);
    const path=new URL(url).pathname;
    if(path.endsWith('/auth/anonymous')){
      const response=await handler(request);
      initial=await response.clone().json();
      return response;
    }
    if(path.endsWith('/auth/session/refresh')){
      assert.equal(request.headers.get('authorization'),null);
      const body=await request.clone().json();
      assert.equal(body.refresh_token,initial.refresh_token);
      assert.deepEqual(Object.keys(body).sort(),['operation_key','refresh_token']);
      assert.equal(body.operation_key,[...reservations.values()][0].operationKey);
      rotations++;
      const response=await handler(request);
      assert.equal(response.status,200);
      if(loseReply){await response.body.cancel();throw new Error('lost response');}
      return response;
    }
    return handler(request);
  };
  const client=new LoveliesBackendClient({baseUrl,fetch,now:()=>f.clock.at,
    managedSignupJournal:{async loadOrCreate(){return signupKey;}},
    managedRefreshJournal:{async reserve(intent){
      const token=JSON.parse(Buffer.from(initial.access_token.split('.')[1],'base64url').toString());
      assert.deepEqual(Object.keys(intent).sort(),['accountId','apiUrl','operationKey','predecessorRefreshSha256','predecessorSessionId']);
      assert.equal(intent.accountId,initial.account_id);
      assert.equal(intent.predecessorSessionId,token.jti);
      assert.equal(intent.apiUrl,baseUrl);
      assert.match(intent.predecessorRefreshSha256,/^[a-f0-9]{64}$/);
      assert(!JSON.stringify(intent).includes(initial.refresh_token));
      if(reservations.has(intent.predecessorRefreshSha256))return false;
      reservations.set(intent.predecessorRefreshSha256,intent);
      return true;
    }}});
  const original=await client.startAnonymous();
  f.clock.at+=901000;
  if(loseReply){
    await assert.rejects(client.refresh(),{code:'network_unavailable'});
    assert.equal(client.session,null);
    await assert.rejects(client.refresh(),{code:'authentication_required'});
  }else{
    assert.equal((await client.refresh()).accountId,original.accountId);
    assert.equal((await client.current()).user_id,original.accountId);
  }
  assert.equal(rotations,1);
  assert.equal(f.refreshCalls(),1);
});

const swiftJourney=process.env.LOVELIES_SWIFT_MANAGED_HTTP_BIN;
const androidJourney=process.env.LOVELIES_ANDROID_MANAGED_HTTP_RUNNER;
for(const [consumer,runner] of [['Swift',swiftJourney],['Android',androidJourney]])
for(const mode of ['acknowledged','lost'])test(`native ${consumer} v21 TCP HTTP refresh: ${mode}`,{
  skip:!(runner&&process.env.TEST_DATABASE_URL)
},async t=>{
  assert.equal(process.platform,'darwin');
  assert(isAbsolute(runner));
  const f=await setup(t,{validityMs:3600000});
  const handler=createCombinedQualificationHandler(createApp(f.db,f.context.env,f.config.now),f.custody);
  if(consumer==='Android')f.clock.at-=880000;
  const arrivals={signup:0,refresh:0},admissions={signup:0,refresh:0};let discarded=0,bridgeFailure=false;
  const server=createServer(async(incoming,outgoing)=>{
    const path=incoming.url;
    const route=path==='/auth/anonymous'?'signup':path==='/auth/session/refresh'?'refresh':null;
    if(route)arrivals[route]++;
    try{
      let size=0;const chunks=[];
      for await(const chunk of incoming){size+=chunk.length;if(size>1024)throw Error('oversized_fixture_request');chunks.push(chunk);}
      const headers=new Headers();
      for(const [key,value] of Object.entries(incoming.headers))if(value!==undefined)headers.set(key,Array.isArray(value)?value.join(','):value);
      const request=new Request('http://127.0.0.1'+path,{method:incoming.method,headers,...(size?{body:Buffer.concat(chunks)}:{})});
      if(route)admissions[route]++;
      if(route==='refresh'&&consumer==='Android')f.clock.at=Date.now();
      const reply=await handler(request);
      const data=Buffer.from(await reply.arrayBuffer());
      if(route==='refresh'&&mode==='lost'&&discarded===0&&reply.ok){
        assert.equal(reply.status,200);discarded++;outgoing.destroy();return;
      }
      outgoing.writeHead(reply.status,Object.fromEntries(reply.headers));
      outgoing.end(data);
    }catch{
      bridgeFailure=true;outgoing.destroy();
    }
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  try{
    const origin='http://127.0.0.1:'+server.address().port;
    const android=consumer==='Android';
    await promisify(execFile)(runner,android?[]:[origin,mode],{
      timeout:android?180000:45000,env:android?{...process.env,TEST_DATABASE_URL:undefined,
        LOVELIES_ANDROID_MANAGED_HTTP_ORIGIN:origin,LOVELIES_ANDROID_MANAGED_HTTP_MODE:mode}:{PATH:process.env.PATH},maxBuffer:65536
    });
    const bindings=await f.bindings();
    assert.deepEqual(arrivals,{signup:1,refresh:1});
    assert.deepEqual(admissions,{signup:1,refresh:1});
    assert.equal(f.calls(),1);
    assert.equal(f.refreshCalls(),1);
    assert.equal(discarded,mode==='lost'?1:0);
    assert.equal(bridgeFailure,false);
    assert.equal(bindings.filter(row=>row.state==='bound').length,1);
    assert.equal(bindings.filter(row=>row.state==='superseded'&&row.ciphertext===null).length,1);
    t.diagnostic(JSON.stringify({arrivals,admissions,provider:{signup:f.calls(),refresh:f.refreshCalls()},discarded}));
  }finally{
    server.closeAllConnections();
    await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }
});
