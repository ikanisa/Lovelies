import { ApiError, type Database, type QueueAdmission } from './types.ts';

/** Legacy in-process test/provider bindings return void. The production
 * PostgresJobQueue always returns a receipt, including an independently checked
 * domain disposition for a terminal queue row. Never resurrect a stopped job
 * merely because an outbox still contains its stable key. */
export function requireQueueAdmission(receipt: QueueAdmission | void): void {
    if (receipt === undefined) return;
    const runnable = ['pending', 'processing'].includes(receipt.state)
        && ['queued', 'existing'].includes(receipt.admission)
        && receipt.domain_terminal === false;
    const settled = ['completed', 'failed'].includes(receipt.state)
        && receipt.admission === 'terminal' && receipt.domain_terminal === true;
    if (!/^[0-9a-f]{64}$/.test(receipt.id) || (!runnable && !settled))
        throw new ApiError(503, 'job_queue_reconciliation_required');
}

export async function hasOutboxExaminationColumns(db: Database): Promise<boolean> {
    const result = await db.one<{ available: boolean }>(`SELECT
        (SELECT max(version) FROM lovelies_private.schema_versions) IN (19,21) AND
        (SELECT count(*) FROM information_schema.columns WHERE table_schema='lovelies_private' AND
          ((table_name IN ('outbox','photo_job_outbox') AND column_name='last_examined_at') OR
           (table_name='privacy_requests' AND column_name='last_recovery_scan_at'))) = 3 AS available`);
    return result?.available === true;
}
