import { readFileSync, readdirSync } from 'node:fs';

const folder = new URL('../../../supabase/migrations/', import.meta.url);
const ordered = [
  '20261023162016_lovelies_private_core.sql',
  '20261023210000_refresh_delivery.sql',
  '20261024170000_audience_retention.sql',
  '20261024180000_inference_generation.sql',
  '20261024190000_retention_scan_cursors.sql',
  '20261026132612_restore_control.sql',
  '20261026224211_lovelies_media_authority.sql',
  '20261029190000_retention_schedule_saga.sql',
  '20261029210000_download_issuance_v15.sql',
];
const firstVersion = 7;
const lastVersion = firstVersion + ordered.length - 1;

export function fixtureMigrationNames(through = lastVersion) {
  if (!Number.isInteger(through) || through < firstVersion || through > lastVersion) {
    throw Error('invalid_fixture_schema_version');
  }
  const actual = readdirSync(folder).filter(name => name.endsWith('.sql')).sort();
  if (actual.length !== ordered.length || actual.some((name, index) => name !== ordered[index])) {
    throw Error('fixture_schema_lineage_changed');
  }
  return ordered.slice(0, through - firstVersion + 1);
}

export async function applyFixtureMigrations(engine, { through, withAdvisoryLock = true } = {}) {
  for (const name of fixtureMigrationNames(through)) {
    const sql = readFileSync(new URL(name, folder), 'utf8');
    // PGlite's single backend does not implement PostgreSQL advisory locks.
    await engine.exec(withAdvisoryLock ? sql : sql.replace('PERFORM pg_advisory_xact_lock(704536419730718193::bigint);', ''));
  }
}
