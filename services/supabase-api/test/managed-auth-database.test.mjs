import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { fixture } from './restore-database-fixture.mjs';
import { migrationLineages } from './consolidation/migration-lineages.mjs';
import { validateManagedAuthDatabase } from '../src/managed-auth-database.ts';

test('managed Auth qualified predicates require exact, current provider identity with no direct API role access',async t=>{
  const f=await fixture(t),now=Date.now(),user=randomUUID(),other=randomUUID(),session=randomUUID();
  const ctx={db:f.db,now:()=>now};
  await assert.rejects(validateManagedAuthDatabase(ctx),{code:'managed_auth_database_boundary_invalid'});
  await f.h.engine.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
  for(const {sql} of migrationLineages().main.bridge)await f.h.engine.exec(sql);
  await validateManagedAuthDatabase(ctx);
  await f.h.engine.query('INSERT INTO auth.users(id,is_anonymous) VALUES($1,true),($2,true)',[user,other]);
  await f.h.engine.query("INSERT INTO auth.sessions(id,user_id,created_at,not_after) VALUES($1,$2,now(),now()+interval '1 minute')",[session,user]);
  const current=(u,s,at=now)=>f.db.one('SELECT managed_auth_session_current(?,?,?) AS current',u,s,at);
  const absent=u=>f.db.one('SELECT managed_auth_user_absent(?) AS absent',u);
  assert.deepEqual(await current(user,session),{current:true});
  assert.deepEqual(await current(other,session),{current:false});
  assert.deepEqual(await current(user,session,now+120000),{current:false});
  await f.h.engine.query('UPDATE auth.users SET deleted_at=now() WHERE id=$1',[user]);
  assert.deepEqual(await current(user,session),{current:false});
  assert.deepEqual(await absent(user),{absent:false});
  assert.deepEqual(await absent(randomUUID()),{absent:true});
  assert.deepEqual(await absent('invalid'),{absent:false});
});

test('managed Auth readiness fails on direct column access, public predicate execution or a permissive predicate',async t=>{
  const f=await fixture(t),ctx={db:f.db,now:Date.now};
  await f.h.engine.exec(`CREATE SCHEMA auth;
    CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
    CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`);
  for(const {sql} of migrationLineages().main.bridge)await f.h.engine.exec(sql);
  const denied={code:'managed_auth_database_boundary_invalid'};
  await f.h.engine.exec('GRANT SELECT(id) ON auth.users TO lovelies_api');
  await assert.rejects(validateManagedAuthDatabase(ctx),denied);
  await f.h.engine.exec('REVOKE SELECT(id) ON auth.users FROM lovelies_api');
  await f.h.engine.exec('GRANT EXECUTE ON FUNCTION lovelies_private.managed_auth_user_absent(text) TO PUBLIC');
  await assert.rejects(validateManagedAuthDatabase(ctx),denied);
  await f.h.engine.exec('REVOKE EXECUTE ON FUNCTION lovelies_private.managed_auth_user_absent(text) FROM PUBLIC');
  await validateManagedAuthDatabase(ctx);
  await f.h.engine.exec(`CREATE OR REPLACE FUNCTION lovelies_private.managed_auth_user_absent(user_key text)
    RETURNS boolean LANGUAGE sql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT true'`);
  await assert.rejects(validateManagedAuthDatabase(ctx),denied);
});
