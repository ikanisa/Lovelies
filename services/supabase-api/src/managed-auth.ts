import { ApiError, type AppContext } from './types.ts';
import { importManagedAuthCustodyKey, decryptManagedAuthBinding } from './managed-auth-custody.ts';

export const managedAuthSchemaStatements: readonly string[] = [
    `CREATE TABLE IF NOT EXISTS managed_auth_bindings(
      id TEXT PRIMARY KEY,account_id TEXT NOT NULL,local_session_id TEXT UNIQUE,predecessor_session_id TEXT UNIQUE,
      incarnation_id TEXT NOT NULL,operation TEXT NOT NULL CHECK(operation IN('signup','refresh')),
      state TEXT NOT NULL CHECK(state IN('creating','prepared','bound','superseded','ambiguous','retiring','retired')),
      creation_marker TEXT NOT NULL UNIQUE CHECK(length(creation_marker)=64),
      auth_user_id TEXT,auth_session_id TEXT,ciphertext TEXT,iv TEXT,tokens_expires_at INTEGER,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,retire_after INTEGER NOT NULL,
      logout_verified_at INTEGER,user_deleted_at INTEGER,failure_code TEXT,reconcile_page INTEGER NOT NULL DEFAULT 1 CHECK(reconcile_page BETWEEN 1 AND 1000000),
      CHECK((ciphertext IS NULL)=(iv IS NULL)),
      CHECK(state NOT IN('prepared','bound') OR(auth_user_id IS NOT NULL AND auth_session_id IS NOT NULL AND ciphertext IS NOT NULL AND tokens_expires_at IS NOT NULL)),
      CHECK(state<>'bound' OR local_session_id IS NOT NULL),
      CHECK(state<>'retired' OR ciphertext IS NULL))`,
    `CREATE INDEX IF NOT EXISTS managed_auth_account ON managed_auth_bindings(account_id,state,created_at)`,
    `CREATE INDEX IF NOT EXISTS managed_auth_identity ON managed_auth_bindings(auth_user_id,state)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS managed_auth_current_session ON managed_auth_bindings(auth_session_id) WHERE state='bound'`,
];
type Row = {
    id: string; account_id: string; local_session_id: string | null; predecessor_session_id: string | null;
    incarnation_id: string; operation: 'signup' | 'refresh'; state: string; creation_marker: string;
    auth_user_id: string | null; auth_session_id: string | null; ciphertext: string | null; iv: string | null;
    tokens_expires_at: number | null; created_at: number; updated_at: number; retire_after: number;
    logout_verified_at: number | null; user_deleted_at: number | null; failure_code: string | null; reconcile_page: number;
};
const unavailable = (code: string): never => { throw new ApiError(503, code); };

export function managedAuthEnabled(ctx: AppContext): boolean {
    if (ctx.productSchema !== 19) return false;
    if (ctx.env.MANAGED_AUTH && ctx.env.MANAGED_AUTH_ENCRYPTION_KEY) return true;
    if (ctx.env.APP_ENV === 'test' && !ctx.env.MANAGED_AUTH && !ctx.env.MANAGED_AUTH_ENCRYPTION_KEY) return false;
    return unavailable('managed_auth_configuration_required');
}
function externalBoundary(ctx: AppContext): void {
    if (ctx.db.inTransaction?.() !== false) return unavailable('managed_auth_transaction_boundary');
}
function custodyKey(ctx: AppContext): Promise<CryptoKey> {
    const key = ctx.env.MANAGED_AUTH_ENCRYPTION_KEY;
    if (!key) return unavailable('managed_auth_encryption_configuration');
    return importManagedAuthCustodyKey(key, [ctx.env.AUTH_SIGNING_SECRET, ctx.env.MEDIA_SIGNING_SECRET]
        .filter((value): value is string => typeof value === 'string'));
}
export async function validateManagedAuthConfiguration(ctx: AppContext): Promise<void> {
    if (managedAuthEnabled(ctx)) await custodyKey(ctx);
}
async function incarnation(ctx: AppContext): Promise<string> {
    const row = await ctx.db.one<{ incarnation_id: string }>('SELECT incarnation_id FROM restore_control WHERE singleton=1');
    if (!row) return unavailable('managed_auth_restore_binding_required');
    return row.incarnation_id;
}
async function localBindingCurrent(ctx: AppContext, row: Row): Promise<boolean> {
    if (row.state !== 'bound' || row.incarnation_id !== await incarnation(ctx) || !row.local_session_id) return false;
    return !!await ctx.db.one(`SELECT s.id FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.id=? AND s.account_id=? AND s.revoked_at IS NULL AND s.refresh_consumed_at IS NULL AND s.refresh_expires_at>?
      AND a.disabled_at IS NULL AND s.auth_epoch=a.auth_epoch AND s.auth_method=a.identity_state
      AND (s.auth_method='anonymous' OR EXISTS(SELECT 1 FROM auth_devices d WHERE d.id=s.device_id AND d.account_id=s.account_id AND d.revision=s.device_revision AND d.status='active'))`, row.local_session_id, row.account_id, ctx.now());
}

async function retireIdentity(ctx: AppContext, candidate: Row): Promise<boolean> {
    const selected = await ctx.db.transaction(async () => {
        if (!candidate.auth_user_id) return null;
        const rows = await ctx.db.all<Row>('SELECT * FROM managed_auth_bindings WHERE auth_user_id=? ORDER BY created_at DESC,id', candidate.auth_user_id);
        if (rows.some(row => row.account_id !== candidate.account_id)) return unavailable('managed_auth_identity_mapping_conflict');
        for (const row of rows) {
            if (await localBindingCurrent(ctx, row)) return null;
            if (['creating','prepared'].includes(row.state) && row.retire_after > ctx.now() && row.incarnation_id === await incarnation(ctx) &&
                !await ctx.db.one('SELECT id FROM accounts WHERE id=? AND disabled_at IS NOT NULL', row.account_id)) return null;
        }
        await ctx.db.run("UPDATE managed_auth_bindings SET state='retiring',updated_at=? WHERE auth_user_id=? AND user_deleted_at IS NULL", ctx.now(), candidate.auth_user_id);
        return rows.find(row => row.ciphertext !== null) ?? rows[0];
    });
    if (!selected) return false;
    externalBoundary(ctx);
    // Expired JWTs may prevent logout. Require both supported provider deletion
    // evidence and physical absence in the application deployment's Auth DB.
    if (selected.ciphertext) try {
        await ctx.env.MANAGED_AUTH!.signOut((await decryptManagedAuthBinding(await custodyKey(ctx), selected)).access_token);
        await ctx.db.run('UPDATE managed_auth_bindings SET logout_verified_at=? WHERE auth_user_id=?', ctx.now(), selected.auth_user_id);
    } catch { /* Keep deletion pending until the independent absence check. */ }
    await ctx.env.MANAGED_AUTH!.deleteUser(selected.auth_user_id!);
    if (await ctx.env.MANAGED_AUTH!.userExists(selected.auth_user_id!)) return unavailable('managed_auth_delete_unconfirmed');
    await ctx.db.transaction(async () => {
        const local = await ctx.db.one<{ absent: boolean }>('SELECT managed_auth_user_absent(?) AS absent', selected.auth_user_id);
        if (local?.absent !== true) return unavailable('managed_auth_delete_unconfirmed');
        await ctx.db.run("UPDATE managed_auth_bindings SET state='retired',ciphertext=NULL,iv=NULL,user_deleted_at=?,failure_code=NULL,updated_at=? WHERE auth_user_id=? AND state='retiring'", ctx.now(), ctx.now(), selected.auth_user_id);
    });
    return true;
}
async function reconcileSignupForRetirement(ctx: AppContext, row: Row): Promise<Row | null> {
    if (row.auth_user_id || row.operation !== 'signup' || row.created_at + 60_000 > ctx.now()) return null;
    externalBoundary(ctx);
    const result = await ctx.env.MANAGED_AUTH!.signupCandidates(row.creation_marker, row.created_at, row.reconcile_page);
    if (result.userIds.length > 1 || !Number.isSafeInteger(result.nextPage) || result.nextPage < 1 || result.nextPage > 1_000_000)
        return unavailable('managed_auth_lookup_ambiguous');
    return ctx.db.transaction(async () => {
        const current = await ctx.db.one<Row>('SELECT * FROM managed_auth_bindings WHERE id=?', row.id);
        if (!current || current.auth_user_id || current.creation_marker !== row.creation_marker ||
            !['creating', 'ambiguous', 'retiring'].includes(current.state)) return null;
        const userId = result.userIds[0];
        if (userId) {
            // A private, random marker locates the orphan created by this
            // already-retired attempt. It cannot reconstruct a token, turn a
            // user into a face-registered account, or authorize any app action.
            // Refuse even cleanup if this identity belongs to another attempt.
            if (await ctx.db.one('SELECT id FROM managed_auth_bindings WHERE auth_user_id=? AND id<>? LIMIT 1', userId, row.id))
                return unavailable('managed_auth_identity_mapping_conflict');
            await ctx.db.run("UPDATE managed_auth_bindings SET auth_user_id=?,state='retiring',failure_code=NULL,updated_at=? WHERE id=?", userId, ctx.now(), row.id);
            return await ctx.db.one<Row>('SELECT * FROM managed_auth_bindings WHERE id=?', row.id);
        }
        await ctx.db.run("UPDATE managed_auth_bindings SET state='ambiguous',reconcile_page=?,failure_code='managed_auth_signup_unresolved',updated_at=? WHERE id=?", result.nextPage, ctx.now(), row.id);
        return null;
    });
}
export async function maintainManagedAuth(ctx: AppContext, maximum = 8, accountId?: string): Promise<{ retired: number; unresolved: number }> {
    if (ctx.productSchema !== 19) return { retired: 0, unresolved: 0 };
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > 100) return unavailable('managed_auth_cleanup_limit_invalid');
    if (!managedAuthEnabled(ctx)) {
        const pending = await ctx.db.one<{ n: number }>(`SELECT count(*) n FROM managed_auth_bindings WHERE user_deleted_at IS NULL
            ${accountId === undefined ? '' : 'AND account_id=?'}`, ...(accountId === undefined ? [] : [accountId]));
        return {retired: 0, unresolved: Number(pending?.n ?? 0)};
    }
    externalBoundary(ctx);
    const rows = await ctx.db.all<Row>(`SELECT * FROM managed_auth_bindings WHERE user_deleted_at IS NULL
      ${accountId === undefined ? '' : 'AND account_id=?'} ORDER BY updated_at,id LIMIT ?`, ...(accountId === undefined ? [] : [accountId]), maximum);
    let retired = 0;
    const seen = new Set<string>();
    for (const row of rows) {
        if (row.auth_user_id && !seen.has(row.auth_user_id)) {
            seen.add(row.auth_user_id);
            try { if (await retireIdentity(ctx, row)) retired++; }
            catch (error) {
                await ctx.db.run("UPDATE managed_auth_bindings SET failure_code='managed_auth_cleanup_unresolved',updated_at=? WHERE auth_user_id=? AND user_deleted_at IS NULL", ctx.now(), row.auth_user_id);
                if (!(error instanceof ApiError) || !error.code.startsWith('managed_auth_')) throw error;
            }
        } else if (!row.auth_user_id && row.created_at + 60_000 <= ctx.now()) {
            try {
                const found = await reconcileSignupForRetirement(ctx, row);
                if (found && await retireIdentity(ctx, found)) retired++;
            } catch (error) {
                await ctx.db.run("UPDATE managed_auth_bindings SET state='ambiguous',failure_code='managed_auth_signup_unresolved',updated_at=? WHERE id=? AND auth_user_id IS NULL", ctx.now(), row.id);
                if (!(error instanceof ApiError) || !error.code.startsWith('managed_auth_')) throw error;
            }
        }
        // Fair examination: a live identity cannot monopolize bounded cleanup.
        await ctx.db.run('UPDATE managed_auth_bindings SET updated_at=? WHERE id=?', Math.max(ctx.now(), row.updated_at + 1), row.id);
    }
    const count = await ctx.db.one<{ n: number }>(`SELECT count(*) n FROM managed_auth_bindings WHERE state IN('ambiguous','retiring') ${accountId === undefined ? '' : 'AND account_id=?'}`, ...(accountId === undefined ? [] : [accountId]));
    return { retired, unresolved: Number(count?.n ?? 0) };
}
/** Approved deletion admits a deny-only local transition before network work.
 * Its caller supplies the existing exact execution/hold guard. Completion is
 * forbidden until every managed user has independently verified absence. */
export async function retireManagedAccount(ctx: AppContext, accountId: string, authorize: () => Promise<void>): Promise<void> {
    if (ctx.productSchema !== 19) return;
    if (!managedAuthEnabled(ctx)) return assertManagedAccountRetired(ctx, accountId);
    externalBoundary(ctx);
    await ctx.db.transaction(async () => {
        await authorize();
        await ctx.db.run('UPDATE accounts SET disabled_at=coalesce(disabled_at,?) WHERE id=?', ctx.now(), accountId);
        await ctx.db.run('UPDATE sessions SET revoked_at=coalesce(revoked_at,?),refresh_consumed_at=coalesce(refresh_consumed_at,?) WHERE account_id=?', ctx.now(), ctx.now(), accountId);
        await ctx.db.run("UPDATE managed_auth_bindings SET state='retiring',updated_at=? WHERE account_id=? AND user_deleted_at IS NULL", ctx.now(), accountId);
    });
    await maintainManagedAuth(ctx, 16, accountId);
    await assertManagedAccountRetired(ctx, accountId);
}
export async function assertManagedAccountRetired(ctx: AppContext, accountId: string): Promise<void> {
    if (ctx.productSchema !== 19) return;
    // This is a pure custody check, also used by quarantined restore replay.
    // Provider cleanup must finish outside the surrounding SQL transaction.
    if (await ctx.db.one('SELECT id FROM managed_auth_bindings WHERE account_id=? AND user_deleted_at IS NULL LIMIT 1', accountId))
        return unavailable('managed_auth_account_cleanup_required');
}
