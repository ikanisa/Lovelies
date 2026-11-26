import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture, seedAccount, privateRows, intent } from './restore-database-fixture.mjs';
import { migrationLineages } from './consolidation/migration-lineages.mjs';
import { createSyntheticManagedAuthCustody } from '../src/managed-auth-custody.ts';
import { managedSignupEffectID } from '../src/managed-auth-signup-fence.ts';

async function setup(t,{timeout=false}={}){
  const f=await fixture(t),account=await seedAccount(f.h),other=await seedAccount(f.h),attempt=randomUUID(),session=randomUUID();
  const now=Date.now(),clock={at:now};let calls=0;
  await f.h.engine.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
  for(const {sql} of migrationLineages().main.bridge)await f.h.engine.exec(sql);
  const tokens={user_id:randomUUID(),session_id:randomUUID(),access_token:'sample-volatile-access',
    refresh_token:'sample-volatile-refresh',expires_at:now+180000};
  const bindings=()=>privateRows(f.h,'SELECT * FROM lovelies_private.managed_auth_bindings');
  const config={db:f.db,journal:f.journal,environment:'test',now:()=>clock.at,key:Buffer.alloc(32,2).toString('base64url'),provider:{
    async signUp(marker){
      calls++;
      assert.equal((await bindings())[0].creation_marker,marker);
      assert.equal((await bindings())[0].state,'creating');
      await f.h.engine.query('INSERT INTO auth.users(id,is_anonymous) VALUES($1,true)',[tokens.user_id]);
      await f.h.engine.query('INSERT INTO auth.sessions(id,user_id,created_at) VALUES($1,$2,now())',[tokens.session_id,tokens.user_id]);
      if(timeout)throw new Error('simulated provider timeout after external effect');
      return tokens;
    }
  }};
  const custody=await createSyntheticManagedAuthCustody(config);
  const appSession=(id=session,owner=account)=>f.db.run(`INSERT INTO sessions
    (id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,auth_method,created_at)
    VALUES(?,?,?, ?,?,1,'anonymous',?)`,id,owner,'fixture-hash-'+id,now+120000,now+120000,now);
  return {...f,config,custody,account,other,attempt,session,appSession,tokens,bindings,clock,calls:()=>calls};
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
