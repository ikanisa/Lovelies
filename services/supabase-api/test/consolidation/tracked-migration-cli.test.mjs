import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolatedPostgres } from '../postgres-harness.mjs';
import { candidateUrl, trackedMigration } from '../../../../scripts/stage-lovelies-tracked-migration.mjs';

const exec=promisify(execFile);
const native=Boolean(process.env.TEST_DATABASE_URL&&process.env.LOVELIES_TEST_SUPABASE_CLI&&process.env.LOVELIES_TEST_PG_ROOTCERT);
const sqlSetup=`CREATE SCHEMA auth;
  CREATE TABLE auth.users(id uuid PRIMARY KEY,is_anonymous boolean,deleted_at timestamptz,banned_until timestamptz);
  CREATE TABLE auth.sessions(id uuid PRIMARY KEY,user_id uuid REFERENCES auth.users(id),not_after timestamptz,created_at timestamptz)`;
const ledger=async engine=>Array.from((await engine.query('SELECT version,name FROM supabase_migrations.schema_migrations ORDER BY version')).rows,row=>({...row}));
const application=async engine=>Number((await engine.query('SELECT max(version) v FROM lovelies_private.schema_versions')).rows[0].v);

test('staged migration is byte-exact, outside the active migrations and does not modify existing ledger entries',async()=>{
  const plan=trackedMigration();
  assert.equal(await readFile(candidateUrl,'utf8'),plan.sql);
  assert.match(candidateUrl.pathname,/\/supabase\/operations\/candidate-migrations\//);
  assert.equal(plan.prefix.length,9);
  assert(!/\b(?:insert into|delete from|update)\s+supabase_migrations\./i.test(plan.sql));
  assert(!/^BEGIN;|^COMMIT;/m.test(plan.sql));
});

async function setup(t){
  const local=await isolatedPostgres(process.env.TEST_DATABASE_URL);
  t.after(()=>local.engine.close());
  const directory=await mkdtemp(join(tmpdir(),'lovelies-cli-migration-'));
  const folder=join(directory,'supabase','migrations');
  t.after(()=>rm(directory,{recursive:true,force:true}));
  await mkdir(folder,{recursive:true,mode:0o700});
  await writeFile(join(directory,'supabase','config.toml'),'project_id = "lovelies_cli_fixture"\n');
  await local.engine.exec(sqlSetup);
  const {prefix,filename}=trackedMigration();
  const connection=new URL(local.url);
  assert.match(connection.pathname,/^\/lovelies_test_[a-f0-9]{32}$/);
  const password=decodeURIComponent(connection.password);
  connection.password='';
  connection.search='';
  connection.searchParams.set('sslmode','verify-full');
  connection.searchParams.set('sslrootcert',process.env.LOVELIES_TEST_PG_ROOTCERT);
  const run=()=>exec(process.env.LOVELIES_TEST_SUPABASE_CLI,
    ['migration','up','--workdir',directory,'--db-url',connection.href],
    {env:{PATH:process.env.PATH,HOME:directory,PGPASSWORD:password,LC_ALL:'C'},timeout:30_000,maxBuffer:262144});
  const copyPrefix=files=>Promise.all(files.map(({file,sql})=>writeFile(join(folder,file),sql)));
  const stage=async(endFailure=false)=>{
    const destination=join(folder,filename);
    if(endFailure)await writeFile(destination,trackedMigration().sql+"\nDO $$ BEGIN RAISE EXCEPTION 'synthetic_final_rollback'; END $$;\n");
    else await copyFile(candidateUrl,destination);
  };
  return {...local,run,stage,prefix,copyPrefix};
}

test('actual Supabase CLI upgrades a seven-entry v13 ledger and records the v21 bridge once', {skip:!native},async t=>{
  const f=await setup(t);
  await f.copyPrefix(f.prefix.slice(0,7));
  await f.run();
  const original=await ledger(f.engine);
  assert.equal(original.length,7);
  assert.equal(await application(f.engine),13);
  await f.copyPrefix(f.prefix.slice(7));
  await f.stage();
  await f.run();
  const expected=[...trackedMigration().rows,{version:'20261126203453',name:'lovelies_combined_v21'}];
  assert.deepEqual(await ledger(f.engine),expected);
  assert.equal(await application(f.engine),21);
  await f.run();
  assert.deepEqual(await ledger(f.engine),expected);
  assert.equal(await application(f.engine),21);
});

test('actual Supabase CLI cannot record or partially apply the bridge against a drifted migration ledger', {skip:!native},async t=>{
  const f=await setup(t);
  await f.copyPrefix(f.prefix);
  await f.run();
  await f.engine.exec("UPDATE supabase_migrations.schema_migrations SET name='drifted_fixture' WHERE version='20261029210000'");
  const before=await ledger(f.engine);
  await f.stage();
  await assert.rejects(f.run(),error=>error?.code===1&&/lovelies_cli_migration_ledger_mismatch/.test(error.stderr??''));
  assert.deepEqual(await ledger(f.engine),before);
  assert.equal(await application(f.engine),15);
  assert.equal((await f.engine.query("SELECT to_regclass('lovelies_private.managed_auth_bindings') IS NULL absent")).rows[0].absent,true);
});


test('actual Supabase CLI rolls back all six candidate migrations and does not record a failed final statement',
  {skip:!native},async t=>{
    const f=await setup(t);
    await f.copyPrefix(f.prefix);
    await f.run();
    const before=await ledger(f.engine);
    await f.stage(true);
    await assert.rejects(f.run(),error=>error?.code===1&&/synthetic_final_rollback/.test(error.stderr??''));
    assert.deepEqual(await ledger(f.engine),before);
    assert.equal(await application(f.engine),15);
    assert.equal((await f.engine.query("SELECT to_regclass('lovelies_private.managed_auth_bindings') IS NULL absent")).rows[0].absent,true);
  });
