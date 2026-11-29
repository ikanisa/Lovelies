import { PROTOCOL, PROJECT_ID, GENESIS_HASH, canonical } from '../src/journal.mjs';
import { validateMarker } from '../src/operations.mjs';

// Called by the primary database operator, on a single reserved PostgreSQL
// connection. The journal operator never opens this connection.
export async function installPrimaryGenesis(connection, receipt, readIndependentControl) {
  if (receipt?.protocol !== PROTOCOL || receipt.project_id !== PROJECT_ID || receipt.control_state !== 'serving' ||
      receipt.custody_health !== 'authenticated' || receipt.runtime_denied_health !== true || !/^[0-9a-f]{64}$/.test(receipt.binding_hash)) {
    throw Error('verified_journal_genesis_required');
  }
  const marker = validateMarker(receipt.marker);
  if (marker.checkpoint.revision !== 0 || marker.cursor.sequence !== 0 || marker.cursor.hash !== GENESIS_HASH) {
    throw Error('non_genesis_marker_requires_recovery');
  }
  const confirm = async () => {
    const active = await readIndependentControl();
    if (active?.state !== 'serving' || active.pending_operation_id !== null || active.recovery_generation_id !== null ||
        canonical(active.marker) !== canonical(marker)) throw Error('independent_genesis_readback_changed');
  };
  await confirm();
  const rows = async (text, values = []) => (await connection.query(text, values)).rows;
  const readMarker = () => rows(`SELECT singleton,project_id,database_id,incarnation_id,
    checkpoint_revision,checkpoint_hash,journal_sequence,journal_hash,last_operation_id,last_plan_hash,
    last_disposition,last_receipt_hash FROM lovelies_private.restore_control`);
  await connection.query('BEGIN');
  try {
    await connection.query('SELECT pg_advisory_xact_lock(704536419730718193::bigint)');
    await connection.query(`LOCK TABLE lovelies_private.accounts,lovelies_private.restore_control,
      auth.users,storage.objects IN SHARE ROW EXCLUSIVE MODE`);
    // PostgreSQL refuses the query when the caller would only see an RLS-filtered subset.
    await connection.query('SET LOCAL row_security=off');
    const [provider] = await rows(`SELECT EXISTS(SELECT FROM auth.users) AS users, EXISTS(SELECT FROM storage.objects) AS objects`);
    if (!provider || provider.users || provider.objects) throw Error('empty_provider_state_unverified');
    await connection.query('SET LOCAL row_security=on');
    await connection.query('SET LOCAL ROLE lovelies_api');
    const [app] = await rows(`SELECT (SELECT max(version) FROM lovelies_private.schema_versions) AS version,
      EXISTS(SELECT FROM lovelies_private.accounts) AS accounts,
      to_regclass('lovelies_private.retention_schedule_commands') IS NOT NULL
        AND to_regclass('lovelies_private.retention_schedule_commit_guards') IS NOT NULL
        AND to_regclass('lovelies_private.download_v2_operations') IS NOT NULL
        AND to_regclass('lovelies_private.download_v2_tickets') IS NOT NULL
        AND to_regclass('lovelies_private.restore_transaction_facts') IS NULL AS current_lineage`);
    if (!app || app.accounts || Number(app.version) !== 15 || app.current_lineage !== true) throw Error('empty_primary_v15_unverified');
    const before = await readMarker();
    if (before.length === 0) {
      await connection.query(`INSERT INTO lovelies_private.restore_control(singleton,project_id,database_id,incarnation_id,
        checkpoint_revision,checkpoint_hash,journal_sequence,journal_hash,last_operation_id,last_plan_hash,last_disposition,last_receipt_hash)
        VALUES(1,$1,$2,$3,0,$4,0,$5,NULL,NULL,NULL,NULL)`, [PROJECT_ID,marker.database_id,marker.incarnation_id,marker.checkpoint.hash,marker.cursor.hash]);
    }
    const after = await readMarker(), row = after[0];
    if (after.length !== 1 || Number(row.singleton) !== 1 || row.project_id !== PROJECT_ID ||
        row.last_operation_id !== null || row.last_plan_hash !== null || row.last_disposition !== null || row.last_receipt_hash !== null ||
        canonical({database_id:row.database_id,incarnation_id:row.incarnation_id,
          checkpoint:{revision:Number(row.checkpoint_revision),hash:row.checkpoint_hash},
          cursor:{sequence:Number(row.journal_sequence),hash:row.journal_hash}}) !== canonical(marker)) {
      throw Error('existing_primary_marker_requires_recovery');
    }
    await confirm();
    await connection.query('COMMIT');
    return {initial_marker:marker, inserted:before.length === 0};
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  }
}
