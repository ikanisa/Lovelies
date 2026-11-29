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

/** The older product schema shares version numbers with the hosted lineage. */
export async function productSchemaReadiness(db: Database): Promise<{version: number | null; ready: boolean}> {
  const row = await db.one<{version:number|null; canonical:boolean}>(`
    SELECT MAX(version) AS version,
      array_agg(version ORDER BY version) IS NOT DISTINCT FROM ARRAY(SELECT generate_series(7::bigint,19::bigint))
      AND to_regclass('lovelies_private.managed_auth_bindings') IS NOT NULL
      AND to_regclass('lovelies_private.privacy_export_chunks') IS NOT NULL
      AND to_regclass('lovelies_private.operator_capability_grants') IS NOT NULL
      AND to_regclass('lovelies_private.download_v2_operations') IS NULL AS canonical
    FROM lovelies_private.schema_versions`);
  return {version:row?.version??null,ready:row?.version===19 && row.canonical===true};
}
