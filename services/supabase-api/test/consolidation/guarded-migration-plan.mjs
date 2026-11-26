/** Offline-only SQL artifact. Imported by the rehearsal and optional exporter.
 * This is deliberately not in the active Supabase CLI migration directory. */
import { createHash } from 'node:crypto';
import { migrationLineages } from './migration-lineages.mjs';

const lock = 'SELECT pg_catalog.pg_advisory_xact_lock(704536419730718193::bigint);';
const mainTables = ['retention_schedule_commands','retention_schedule_items','retention_schedule_commit_guards','download_v2_operations','download_v2_tickets'];
const candidateTables = ['privacy_export_deliveries','restore_transaction_facts','restore_replay_facts','restore_recovered_operations','privacy_export_chunks','operator_capability_grants','audience_review_retirements','managed_auth_bindings'];
const combined = [...mainTables,...candidateTables];
const pins = ['restore_control','account_audience','retention_scan_cursors'];
function guard(version, required, forbidden) {
  const clauses = [
    `(SELECT array_agg(version ORDER BY version) FROM lovelies_private.schema_versions) IS DISTINCT FROM ARRAY(SELECT generate_series(7::bigint,${version}::bigint))`,
    ...required.map(name => `NOT EXISTS(SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='lovelies_private' AND c.relname='${name}' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity
      AND NOT pg_catalog.has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      AND NOT pg_catalog.has_table_privilege('authenticated',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))`),
    ...(version===13?['media_tickets','download_tickets'].map(name=>`NOT EXISTS(
      SELECT FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_constraint k ON k.conrelid=a.attrelid
      WHERE a.attrelid='lovelies_private.${name}'::pg_catalog.regclass AND a.attname='authority_json'
      AND a.atttypid='pg_catalog.text'::pg_catalog.regtype AND NOT a.attisdropped AND NOT a.attnotnull
      AND k.contype='c' AND k.convalidated AND k.conkey=ARRAY[a.attnum]
      AND pg_catalog.pg_get_constraintdef(k.oid)='CHECK (((authority_json IS NULL) OR (jsonb_typeof((authority_json)::jsonb) = ''object''::text)))')`):[]),
    ...forbidden.map(name => `pg_catalog.to_regclass('lovelies_private.${name}') IS NOT NULL`),
  ];
  return `DO $lovelies_lineage_guard$ BEGIN
  IF ${clauses.join('\n  OR ')} THEN RAISE EXCEPTION 'lovelies_lineage_guard_failed'; END IF;
END $lovelies_lineage_guard$;`;
}

export const migrationLanes = Object.freeze(['fresh','historical-v8','historical-v12','hosted-v13','main-v15','draft-v19']);
export function guardedMigrationPlan(lane) {
  if (!migrationLanes.includes(lane)) throw new Error('unknown_lovelies_migration_lane');
  const histories=migrationLineages();
  const canonical=[...histories.common,...histories.main.original,...histories.main.bridge];
  const choices={
    fresh:{migrations:canonical, expected:0, required:[], forbidden:[]},
    'historical-v8':{migrations:canonical.slice(2), expected:8, required:[], forbidden:[...pins,...combined]},
    'historical-v12':{migrations:canonical.slice(6), expected:12, required:pins, forbidden:combined},
    'hosted-v13':{migrations:[...histories.main.original,...histories.main.bridge], expected:13,
      required:[...pins,'media_tickets','download_tickets'], forbidden:combined},
    'main-v15':{migrations:histories.main.bridge, expected:15, required:[...pins,...mainTables], forbidden:candidateTables},
    'draft-v19':{migrations:histories.candidate.bridge, expected:19, required:[...pins,...candidateTables], forbidden:mainTables},
  };
  const choice=choices[lane];
  const preflight=choice.expected ? guard(choice.expected,['accounts','schema_versions',...choice.required],choice.forbidden)
    : `DO $lovelies_lineage_guard$ BEGIN IF pg_catalog.to_regnamespace('lovelies_private') IS NOT NULL
      THEN RAISE EXCEPTION 'lovelies_lineage_guard_failed'; END IF; END $lovelies_lineage_guard$;`;
  const body=[
    '-- REHEARSAL CANDIDATE ONLY. Not registered in the Supabase CLI ledger.',
    `-- Lovelies offline lineage: ${lane}; expected application version ${choice.expected}.`,
    lock, preflight,
    ...choice.migrations.map(({file,sql})=>`\n-- SHA-256-pinned source: ${file}\n${sql}`),
    guard(21,['accounts','schema_versions',...pins,...combined],[]),
  ].join('\n');
  const sql=`BEGIN;\n${body}\nCOMMIT;\n`;
  return { body, sql, lane, migrations:choice.migrations.map(x=>x.file), sha256:createHash('sha256').update(sql).digest('hex') };
}
