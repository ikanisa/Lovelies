import { currentSchemaVersion } from './schema.ts';
import type { Database } from './types.ts';

export async function databaseReadiness(db: Database): Promise<{version: number | null; ready: boolean}> {
  // The draft and main reused v14/v15 for different migrations. Probe the
  // discriminators in the same statement as the version, with fixed names.
  // This is a compatibility fence, not a full catalog attestation.
  const row = await db.one<{version: number | null; canonical: boolean}>(`
    SELECT MAX(version) AS version,
      pg_catalog.to_regclass('lovelies_private.retention_schedule_commands') IS NOT NULL
      AND pg_catalog.to_regclass('lovelies_private.retention_schedule_commit_guards') IS NOT NULL
      AND pg_catalog.to_regclass('lovelies_private.download_v2_operations') IS NOT NULL
      AND pg_catalog.to_regclass('lovelies_private.download_v2_tickets') IS NOT NULL
      AND pg_catalog.to_regclass('lovelies_private.restore_transaction_facts') IS NULL AS canonical
    FROM lovelies_private.schema_versions
  `);
  const version = row?.version ?? null;
  return {version, ready: version === currentSchemaVersion && row?.canonical === true};
}
