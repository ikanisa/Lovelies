import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createRequire} from 'node:module';
import {randomBytes} from 'node:crypto';
import {generateConfiguration,envText,parseEnv} from './local-supabase-configure.mjs';
import {validateValues} from './local-supabase-check.mjs';
import {encryptStream,decryptStream} from './local-supabase-backup.mjs';
import {LOCAL_SCHEMA_VERSION,LOCAL_MIGRATION_SHA256,checkLocalSource,localMigrationInventory,localHealth,observedDependencies,requireAppliedPrefix,requireRotationSource} from './local-supabase-schema.mjs';
import {migrationTransaction} from './local-supabase-operate.mjs';

const fixture=()=>generateConfiguration({host:'api.example.test',email:'operator@example.test',runtimeDirectory:'/tmp/lovelies-private-test',publicSiteRoot:'/tmp/lovelies-public-test/public',uid:1000,gid:1000});
test('generated service credentials bind exact private/public authorities and preserve the NOLOGIN role boundary',()=>{
 const value=fixture();assert.deepEqual(validateValues(value).errors,[]);
 assert.equal(new URL(value.api.LOVELIES_DATABASE_URL).username,'lovelies_runtime');
 assert.equal(value.app.API_EXTERNAL_URL,value.config.public_supabase_url+'/auth/v1');
 assert.equal(value.api.PUBLIC_API_BASE_URL,value.config.public_supabase_url+'/functions/v1/lovelies-api');
 assert.equal(value.ml.ML_INFERENCE_SECRET,value.api.ML_INFERENCE_SECRET);
 assert.equal(value.push.PUSH_PROVIDER_SEND_ENABLED,'false');
 assert.notEqual(value.api.MANAGED_AUTH_ENCRYPTION_KEY,value.api.AUTH_SIGNING_SECRET);
 assert.throws(()=>generateConfiguration({host:'oldproject.supabase.co',email:'operator@example.test',runtimeDirectory:'/tmp/new',publicSiteRoot:'/tmp/public'}));
});
test('hosted fallback, token aliasing, incorrect JWT role, and application-held bootstrap authority are rejected',()=>{
 for(const [change,expected] of [
  [value=>{value.api.INTERNAL_SUPABASE_URL='https://old.supabase.co';},'internal_gateway_mismatch'],
  [value=>{value.api.AUTH_SIGNING_SECRET=value.api.MEDIA_SIGNING_SECRET;},'secret_strength_or_separation_invalid'],
  [value=>{value.app.ANON_KEY=value.app.SERVICE_ROLE_KEY;},'supabase_anon_key_invalid_or_expiring'],
  [value=>{value.api.RESTORE_JOURNAL_BOOTSTRAP_TOKEN=value.custody.RESTORE_JOURNAL_BOOTSTRAP_TOKEN;},'operator_secret_exposed_to_api'],
 ]){const value=fixture();change(value);assert.ok(validateValues(value).errors.includes(expected),expected);}
});
test('environment serialization is data-only and rejects ambiguous duplicate keys',()=>{
 const value={VALUE:'literal "quote" and backslash \\',SECOND:'alpha-beta_0'};
 assert.deepEqual(parseEnv(envText(value)),value);
 assert.throws(()=>envText({VALUE:'bad\nline'}));assert.throws(()=>parseEnv('VALUE=a\nVALUE=b\n'));
});
test('encrypted snapshot stream detects ciphertext tampering and component substitution',async t=>{
 const directory=await fs.mkdtemp('/tmp/lovelies-backup-crypto-');t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const key=randomBytes(32),file=path.join(directory,'storage.tar.enc'),bytes=randomBytes(8192);
 const record=await encryptStream(Readable.from([bytes]),file,key,{protocol:'lovelies-local-supabase-snapshot-v1',snapshot_id:'controlled',component:'storage.tar',created_at:Date.now()});
 assert.equal((await decryptStream(directory,record,key)).bytes,8192);
 await assert.rejects(()=>decryptStream(directory,{...record,aad:{...record.aad,component:'application.dump'}},key));
 await assert.rejects(()=>decryptStream(directory,record,randomBytes(32)));
 const encrypted=await fs.readFile(file);encrypted[23]^=1;await fs.writeFile(file,encrypted);
 await assert.rejects(()=>decryptStream(directory,record,key));
});

test('local configuration binds the canonical source, complete migration inventory and mount paths',async t=>{
 const profile=fixture(),actual=await checkLocalSource(profile);
 assert.equal(profile.config.expected_schema_version,15);
 assert.equal(profile.config.migration_inventory_sha256,LOCAL_MIGRATION_SHA256);
 assert.equal(actual.length,9);
 for(const key of ['expected_schema_version','migration_inventory_sha256']){
  const changed=fixture();changed.config[key]=key==='expected_schema_version'?19:'0'.repeat(64);
  await assert.rejects(checkLocalSource(changed),/schema_pin_mismatch/);
 }
 const moved=fixture();moved.app.LOVELIES_REPOSITORY_ROOT=moved.config.deployment_root;
 await assert.rejects(checkLocalSource(moved),/repository_mismatch/);
 const root=await fs.mkdtemp('/tmp/lovelies-lineage-');t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const directory=path.join(root,'supabase/migrations');await fs.mkdir(directory,{recursive:true});
 await fs.cp(path.join(profile.config.repository_root,'supabase/migrations'),directory,{recursive:true});
 assert.equal((await localMigrationInventory(root)).length,9);
 const extra=path.join(directory,'20261101013223_managed_auth_session_custody.sql');
 await fs.writeFile(extra,'-- synthetic unapproved migration');
 await assert.rejects(localMigrationInventory(root),/lineage_mismatch/);await fs.unlink(extra);
 const first=path.join(directory,actual[0].name);
 await fs.appendFile(first,'-- changed bytes');await assert.rejects(localMigrationInventory(root),/lineage_mismatch/);
 await fs.unlink(first);await assert.rejects(localMigrationInventory(root),/lineage_mismatch/);
 await assert.rejects(requireRotationSource(),/managed_auth_rotation_unavailable/);
});

test('full local readiness requires the real service, matching database and three explicit dependency readbacks',()=>{
 const health={service:'lovelies-supabase-api',status:'ok',database_ready:true,schema_version:LOCAL_SCHEMA_VERSION};
 const full={...health,managed_auth_ready:true,inference_ready:true,push_roster_ready:true};
 assert.deepEqual(localHealth(true,health),{schema_version:LOCAL_SCHEMA_VERSION});
 assert.deepEqual(localHealth(true,full,true),{schema_version:LOCAL_SCHEMA_VERSION,...observedDependencies(full)});
 for(const key of ['managed_auth_ready','inference_ready','push_roster_ready']){
  const missing={...full};delete missing[key];
  assert.equal(observedDependencies(missing)[key],null);assert.throws(()=>localHealth(true,missing,true));
  assert.throws(()=>localHealth(true,{...full,[key]:false},true));
 }
 for(const stale of [{schema_version:19},{service:'other'},{database_ready:false},{status:'unavailable'}])
  assert.throws(()=>localHealth(true,{...full,...stale},true));
 assert.throws(()=>localHealth(false,full,true));
});

test('local migration transaction installs exactly v15 and rolls back any late failure or stale prefix',async t=>{
 const {PGlite}=createRequire(new URL('../services/supabase-api/package.json',import.meta.url))('@electric-sql/pglite');
 const db=await PGlite.create();t.after(()=>db.close());
 await db.exec('CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;');
 const source=await checkLocalSource(fixture()),inventory=source.map(({name,sha256})=>({name,sha256}));
 const version=async()=>Number((await db.query('SELECT max(version) AS n FROM lovelies_private.schema_versions')).rows[0].n);
 // The WASM engine has one connection and no advisory-lock implementation.
 // Exercise the actual transaction and SQL; real cross-connection locking needs PostgreSQL.
 const run=async sql=>db.exec(sql.replaceAll('SELECT pg_advisory_xact_lock(704536419730718193::bigint);','')
   .replaceAll('PERFORM pg_advisory_xact_lock(704536419730718193::bigint);',''));
 assert.throws(()=>requireAppliedPrefix(inventory.slice(1,2),source,7),/source_drift/);
 assert.throws(()=>requireAppliedPrefix(inventory.slice(0,2),source,19),/database_lineage/);
 const corrupted=source.map((row,i)=>i===source.length-1?{...row,source:row.source+"\nSELECT 1/0;"}:row);
 await assert.rejects(run(migrationTransaction(corrupted,[],null)),/division by zero/);
 await db.exec('ROLLBACK');
 const before=(await db.query("SELECT to_regnamespace('lovelies_private') AS app,to_regnamespace('lovelies_deployment') AS ledger")).rows[0];
 assert.deepEqual(before,{app:null,ledger:null});
 await run(migrationTransaction(source,[],null));assert.equal(await version(),15);
 const list=async()=>(await db.query('SELECT name,sha256 FROM lovelies_deployment.applied_migrations ORDER BY name')).rows;
 assert.deepEqual(await list(),inventory);
 await run(migrationTransaction(source,inventory,15));assert.equal(await version(),15);
 await assert.rejects(run(migrationTransaction(source,[],null)),/migration_source_drift/);await db.exec('ROLLBACK');
 await db.exec('CREATE TABLE lovelies_private.restore_transaction_facts(id int)');
 await assert.rejects(run(migrationTransaction(source,inventory,15)),/local_database_lineage_mismatch/);
 await db.exec('ROLLBACK');assert.deepEqual(await list(),inventory);
});
