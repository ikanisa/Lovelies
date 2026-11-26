import type { SqlConnection } from './database.ts';
import type { RestoreEventReceipt } from './restore-journal.ts';
import { ApiError, stable } from './types.ts';

const unavailable = (): never => { throw new ApiError(503, 'restore_reconciliation_required'); };

/** Intentionally narrow: a plan containing any unsupported restriction leaves
 * the whole transaction pending. No provider calls or positive mutations. */
export async function replayRestrictions(tx: SqlConnection, receipts: readonly RestoreEventReceipt[]): Promise<void> {
  if (receipts.some(({event}) => event.kind !== 'session-retired' && event.kind !== 'account-authority-retired')) return unavailable();
  await tx.query("SELECT set_config('lovelies.restore_replay','on',true)", []);
  for (const receipt of receipts) {
    const {event, recorded_at, sequence, hash} = receipt;
    const s = event.scope;
    const scope = stable(s);
    // Existing facts with a predecessor marker are inconsistent: facts and
    // their resulting marker are written in the same PostgreSQL transaction.
    await tx.query('INSERT INTO restore_replay_facts(sequence,hash,operation_id,kind,scope_json,applied_at) VALUES($1,$2,$3,$4,$5,$6)',
      [sequence, hash, event.operation_id, event.kind, scope, recorded_at]);
    if (event.kind === 'session-retired') {
      await tx.query('UPDATE sessions SET revoked_at=coalesce(revoked_at,$1),refresh_consumed_at=coalesce(refresh_consumed_at,$1) WHERE id=$2 AND account_id=$3', [recorded_at,s.session_id,s.account_id]);
      await tx.query('DELETE FROM media_tickets WHERE session_id=$1 AND account_id=$2', [s.session_id,s.account_id]);
      await tx.query('DELETE FROM download_tickets WHERE session_id=$1 AND account_id=$2', [s.session_id,s.account_id]);
      await tx.query('UPDATE privacy_export_grants SET consumed_at=coalesce(consumed_at,$1) WHERE session_id=$2 AND subject_id=$3', [recorded_at,s.session_id,s.account_id]);
    } else {
      await tx.query('UPDATE accounts SET disabled_at=coalesce(disabled_at,$1) WHERE id=$2 AND auth_epoch=$3', [recorded_at,s.account_id,Number(s.auth_epoch)]);
    }
  }
}
