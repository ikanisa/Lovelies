import assert from 'node:assert/strict';
import { test } from 'node:test';
import { databaseReadiness } from '../../src/schema-readiness.ts';
import { PGlite } from '@electric-sql/pglite';
import { isolatedPostgres } from '../postgres-harness.mjs';
import { migrationLineages } from './migration-lineages.mjs';
import { guardedMigrationPlan } from './guarded-migration-plan.mjs';

const initial = `
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY, is_anonymous boolean, deleted_at timestamptz, banned_until timestamptz
  );
  CREATE TABLE auth.sessions (
    id uuid PRIMARY KEY, user_id uuid REFERENCES auth.users(id), not_after timestamptz, created_at timestamptz
  );
`;

async function withEngine(run) {
  const local = process.env.TEST_DATABASE_URL ? await isolatedPostgres(process.env.TEST_DATABASE_URL) : null;
  const engine = local?.engine ?? await PGlite.create();
  try {
    if (!local) await engine.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
    await engine.exec(initial);
    return await run(engine, Boolean(local));
  } finally {
    await engine.close();
  }
}

async function apply(engine, migrations, realDatabase) {
  await engine.exec('BEGIN');
  try {
    for (const { file, sql } of migrations) {
      const source = realDatabase ? sql : sql.replaceAll('PERFORM pg_advisory_xact_lock(704536419730718193::bigint);', '')
        .replaceAll('SELECT pg_catalog.pg_advisory_xact_lock(704536419730718193::bigint);','');
      try { await engine.exec(source); }
      catch (cause) { throw Error(`${file}: ${cause.message}`, { cause }); }
    }
    await engine.exec('COMMIT');
  } catch (error) {
    await engine.exec('ROLLBACK');
    throw error;
  }
}

async function version(engine) {
  return Number((await engine.query('SELECT max(version) v FROM lovelies_private.schema_versions')).rows[0].v);
}

const catalog = `
  SELECT 'table' kind, c.relname name, jsonb_build_array(c.relrowsecurity, c.relforcerowsecurity, c.relacl::text) definition
    FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname='lovelies_private' AND c.relkind='r'
  UNION ALL
  SELECT 'column', table_name||'.'||column_name, jsonb_build_array(data_type, is_nullable, column_default)
    FROM information_schema.columns WHERE table_schema='lovelies_private'
  UNION ALL
  SELECT 'constraint', c.relname||'.'||k.conname, to_jsonb(pg_get_constraintdef(k.oid))
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname='lovelies_private'
  UNION ALL
  SELECT 'index', indexname, to_jsonb(indexdef)
    FROM pg_indexes WHERE schemaname='lovelies_private'
  UNION ALL
  SELECT 'function', p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
      jsonb_build_array(pg_get_functiondef(p.oid), p.proacl::text)
    FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid
    WHERE n.nspname='lovelies_private'
  UNION ALL
  SELECT 'trigger', c.relname||'.'||t.tgname, jsonb_build_array(pg_get_triggerdef(t.oid), t.tgenabled)
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON c.relnamespace=n.oid
    WHERE n.nspname='lovelies_private' AND NOT t.tgisinternal
  UNION ALL
  SELECT 'policy', tablename||'.'||policyname, jsonb_build_array(permissive,roles,cmd,qual,with_check)
    FROM pg_policies WHERE schemaname='lovelies_private'
  ORDER BY 1,2,3
`;

async function inspect(engine) {
  const result = (await engine.query(catalog)).rows;
  const privateTables = result.filter(row => row.kind === 'table');
  assert.ok(privateTables.length > 74);
  assert.ok(privateTables.every(row => row.definition[0] && row.definition[1]));
  for (const role of ['anon', 'authenticated']) {
    const { rows: [permissions] } = await engine.query(`
      SELECT has_schema_privilege($1,'lovelies_private','USAGE') AS schema_access,
        has_function_privilege($1,'lovelies_private.managed_auth_session_current(text,text,bigint)','EXECUTE') AS auth_probe,
        EXISTS(SELECT FROM pg_tables WHERE schemaname='lovelies_private'
          AND has_table_privilege($1,format('%I.%I',schemaname,tablename),'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) AS table_access
    `, [role]);
    assert.deepEqual(permissions, { schema_access: false, auth_probe: false, table_access: false });
  }

  // Managed Auth reads are tested against a deliberately small synthetic auth
  // catalog, not a live GoTrue instance.
  await engine.exec(`
    INSERT INTO auth.users(id,is_anonymous) VALUES('00000000-0000-0000-0000-000000000001',true);
    INSERT INTO auth.sessions(id,user_id,not_after,created_at) VALUES
      ('00000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001',to_timestamp(3),to_timestamp(1));
    SET ROLE lovelies_api;
  `);
  try {
    const { rows: [values] } = await engine.query(`
      SELECT lovelies_private.managed_auth_session_current($1,$2,2000) active,
        lovelies_private.managed_auth_session_current($1,$2,3000) stale,
        lovelies_private.managed_auth_user_absent($1) absent,
        lovelies_private.managed_auth_user_absent('00000000-0000-0000-0000-000000000003') missing
    `, ['00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002']);
    assert.deepEqual(values, { active: true, stale: false, absent: false, missing: true });
    await assert.rejects(engine.query('SELECT * FROM auth.sessions'), /permission denied/);
  } finally {
    await engine.exec('RESET ROLE');
  }
  return result;
}

const lineages = migrationLineages();

test('actual competing v15 histories are distinguished, including by a non-owner backend role', async () => {
  for (const [migrations, ready] of [[lineages.main.original, true], [lineages.candidate.original.slice(0, 2), false]]) {
    await withEngine(async (engine, realDatabase) => {
      await apply(engine, [...lineages.common, ...migrations], realDatabase);
      await engine.exec('SET ROLE lovelies_api');
      try {
        const db = { one: async sql => {
          const result = (await engine.query(sql)).rows[0];
          return { ...result, version: Number(result.version) };
        } };
        const state = await databaseReadiness(db);
        assert.deepEqual(state, { version: 15, ready });
      } finally {
        await engine.exec('RESET ROLE');
      }
    });
  }
});


test('unmodified competing migration fails closed; no partial schema/version advance', () =>
  withEngine(async (engine, realDatabase) => {
    await apply(engine, [...lineages.common, ...lineages.main.original], realDatabase);
    await assert.rejects(
      apply(engine, [lineages.candidate.original[0]], realDatabase), /delivery_reliability_requires_schema_v13/
    );
    assert.equal(await version(engine), 15);
    assert.equal((await engine.query("SELECT to_regclass('lovelies_private.privacy_export_deliveries') IS NULL absent")).rows[0].absent, true);
  }));

test('fresh rehearsal and upgrades from historical v8/v12, hosted v13, main v15 and draft v19 converge', async () => {
  const fresh = await withEngine(async (engine, realDatabase) => {
    const plan=guardedMigrationPlan('fresh');
    await apply(engine, [{file:plan.lane,sql:plan.body}], realDatabase);
    assert.equal(await version(engine), 21);
    return inspect(engine);
  });

  const historical = (version, count) => ({
    prefix: lineages.common.slice(0,count), original: [], version,
    bridge: [...lineages.common.slice(count), ...lineages.main.original, ...lineages.main.bridge],
  });
  const lanes = { 'historical-v8': historical(8,2), 'historical-v12': historical(12,6),
    'hosted-v13': historical(13,7), 'main-v15': lineages.main, 'draft-v19': lineages.candidate };
  for (const [name, lane] of Object.entries(lanes)) {
    const upgraded = await withEngine(async (engine, realDatabase) => {
      await apply(engine, [...(lane.prefix??lineages.common), ...lane.original], realDatabase);
      assert.equal(await version(engine), lane.version);
      await engine.exec(`
        SET ROLE lovelies_api;
        INSERT INTO lovelies_private.accounts (id,name) VALUES ('fixture-account','synthetic');
        ${lane.version>=9? `INSERT INTO lovelies_private.account_audience (account_id,age_band,status,version,declared_at,policy_version)
          VALUES ('fixture-account','18_plus','eligible',1,1000,'fixture-policy');`:''}
        RESET ROLE;
      `);
      const plan=guardedMigrationPlan(name);
      await apply(engine,[{file:plan.lane,sql:plan.body}],realDatabase);
      assert.equal(await version(engine), 21);
      const { rows: [audience] } = await engine.query(`
        SELECT a.name,d.age_band,d.status,d.decision_protocol,d.at_least_13
          FROM lovelies_private.accounts a LEFT JOIN lovelies_private.account_audience d ON d.account_id=a.id
          WHERE a.id='fixture-account'
      `);
      assert.deepEqual(audience, {
        name: 'synthetic', age_band: lane.version>=9?'18_plus':null, status: lane.version>=9?'eligible':null,
        decision_protocol: lane.version>=9?'legacy-v1':null, at_least_13:null,
      });
      return inspect(engine);
    });
    assert.deepEqual(upgraded, fresh, `${name} must preserve the same catalog and boundaries as fresh`);
  }
});


test('guarded candidate refuses the competing v15, missing history, and a public-table grant without changing the schema',async()=>{
  const plan=guardedMigrationPlan('main-v15');
  for(const condition of ['draft','gap','grant']){
    await withEngine(async(engine,realDatabase)=>{
      const history=condition==='draft'?lineages.candidate.original.slice(0,2):lineages.main.original;
      await apply(engine,[...lineages.common,...history],realDatabase);
      if(condition==='gap')await engine.exec('DELETE FROM lovelies_private.schema_versions WHERE version=8');
      if(condition==='grant')await engine.exec('GRANT SELECT ON lovelies_private.download_v2_operations TO anon');
      const before=(await engine.query(catalog)).rows;
      await assert.rejects(apply(engine,[{file:plan.lane,sql:plan.body}],realDatabase),/lovelies_lineage_guard_failed/);
      assert.equal(await version(engine),15);
      assert.deepEqual((await engine.query(catalog)).rows,before);
    });
  }
});


test('hosted v13 plan refuses a same-version ticket authority check that has drifted', () =>
  withEngine(async(engine,realDatabase)=>{
    await apply(engine,lineages.common,realDatabase);
    await engine.exec(`ALTER TABLE lovelies_private.download_tickets DROP CONSTRAINT download_tickets_authority_json_check;
      ALTER TABLE lovelies_private.download_tickets ADD CONSTRAINT download_tickets_authority_json_check CHECK (authority_json IS NULL OR length(authority_json)>0)`);
    const before=(await engine.query(catalog)).rows,plan=guardedMigrationPlan('hosted-v13');
    await assert.rejects(apply(engine,[{file:plan.lane,sql:plan.body}],realDatabase),/lovelies_lineage_guard_failed/);
    assert.equal(await version(engine),13);
    assert.deepEqual((await engine.query(catalog)).rows,before);
  }));
