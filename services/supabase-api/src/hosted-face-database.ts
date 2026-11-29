import {ApiError, uuid, type AppContext} from './types.ts';

type EnrollmentKey = {tenant: string; challengeId: string};
type EnrollmentOwner = EnrollmentKey & {accountId: string; consentId: string};
type HostedProfile = {accountId: string; profileId: string; profileRevision: string; consentId: string};

const noPendingDeletion = `NOT EXISTS (SELECT FROM privacy_requests d WHERE d.subject_id=a.id
  AND d.request_type='delete' AND d.status IN ('pending_approval','approved','queued','processing','failed'))`;

const currentBinding = `FROM hosted_face_enrollments b
  JOIN accounts a ON a.id=b.account_id
  JOIN face_profiles p ON p.account_id=a.id AND p.id=b.profile_id AND p.revision=b.profile_revision
  JOIN consents c ON c.id=b.consent_id AND c.account_id=a.id AND c.profile_revision=p.revision
  WHERE b.status='active' AND a.disabled_at IS NULL AND a.identity_state='registered_face'
    AND p.status='active' AND p.auth_enabled=1 AND p.auth_consent_id=c.id
    AND c.purpose='face_authentication' AND c.status='granted' AND c.revoked_at IS NULL`;

const retire = `UPDATE hosted_face_enrollments SET status='retiring', account_id=NULL, consent_id=NULL,
  profile_id=NULL, profile_revision=NULL, face_record=NULL, retry_at=?`;

function activeTenant(ctx: AppContext, tenant: string): void {
  if (tenant !== 'lovelies' || ctx.env.HOSTED_OPENFACE?.app !== tenant || !ctx.env.FACE_AUTH_POLICY_VERSION)
    throw new ApiError(503, 'hosted_face_unavailable');
}

const invalidEnrollment = () => new ApiError(409, 'hosted_enrollment_changed');

/** Reserve the remote operation before sending any capture. A retry reuses both UUIDs. */
export async function beginHostedEnrollment(ctx: AppContext, input: EnrollmentOwner):
Promise<{enrollAttempt: string; exchangeAttempt: string}> {
  const {tenant, accountId, consentId} = input, challenge = uuid(input.challengeId);
  activeTenant(ctx, tenant);
  ctx.db.requireTransactionBoundary();
  return ctx.db.transaction(async () => {
    const now = ctx.now();
    const source = await ctx.db.one<{expires_at: number}>(`SELECT s.expires_at FROM (
      SELECT h.account_id, h.consent_id, h.policy_version, h.expires_at FROM auth_challenges h
        WHERE h.id=? AND h.purpose IN ('registration','login') AND h.status='verifying' AND h.used_at IS NULL
          AND (h.purpose='registration' OR EXISTS (SELECT FROM face_profiles p WHERE p.account_id=h.account_id
            AND p.id=h.profile_id AND p.revision=h.profile_revision AND p.status='active' AND p.auth_enabled=1
            AND p.auth_epoch=h.profile_auth_epoch AND p.auth_consent_id=h.consent_id AND p.template_digest=h.reference_digest))
      UNION ALL
      SELECT h.guest_account_id, h.consent_id, h.policy_version, h.expires_at FROM hosted_face_login_attempts h
        JOIN sessions g ON g.id=h.guest_session_id AND g.account_id=h.guest_account_id
        JOIN accounts guest ON guest.id=g.account_id
        WHERE h.id=? AND h.tenant=? AND h.purpose='enroll' AND h.status='verifying' AND g.auth_method='anonymous'
          AND g.revoked_at IS NULL AND g.expires_at>? AND g.auth_epoch=guest.auth_epoch AND guest.identity_state='anonymous'
    ) s JOIN accounts a ON a.id=s.account_id JOIN consents c ON c.id=s.consent_id AND c.account_id=a.id
    WHERE a.id=? AND a.disabled_at IS NULL AND c.id=? AND c.purpose='face_authentication'
      AND c.status='granted' AND c.revoked_at IS NULL AND c.policy_version=s.policy_version AND c.policy_version=?
      AND (c.expires_at IS NULL OR c.expires_at>?) AND s.expires_at>? AND ${noPendingDeletion}`,
    challenge, challenge, tenant, now, accountId, consentId, ctx.env.FACE_AUTH_POLICY_VERSION!, now, now);
    if (!source) throw invalidEnrollment();
    await ctx.db.run(`INSERT INTO hosted_face_enrollments
      (tenant,challenge_id,exchange_attempt,withdraw_attempt,account_id,consent_id,status,expires_at,retry_at)
      VALUES(?,?,?,?,?,?,'enrolling',?,?) ON CONFLICT DO NOTHING`,
    tenant, challenge, crypto.randomUUID(), crypto.randomUUID(), accountId, consentId, source.expires_at, source.expires_at);
    const row = await ctx.db.one<{exchange_attempt: string}>(`SELECT exchange_attempt FROM hosted_face_enrollments
      WHERE tenant=? AND challenge_id=? AND account_id=? AND consent_id=? AND status='enrolling' AND expires_at>?`,
    tenant, challenge, accountId, consentId, now);
    if (!row) throw invalidEnrollment();
    return {enrollAttempt: challenge, exchangeAttempt: row.exchange_attempt};
  });
}

/** Persist the subject before exchange. A late/abandoned attempt may never install a link. */
export async function captureHostedEnrollment(ctx: AppContext, input: EnrollmentKey & {subject: string; faceRecord: string}): Promise<void> {
  activeTenant(ctx, input.tenant);
  ctx.db.requireTransactionBoundary();
  const subject = uuid(input.subject);
  if (typeof input.faceRecord !== 'string' || input.faceRecord.length>8192 ||
      !/^ofr1\.[A-Za-z0-9_-]{1,64}\.[1-9]\d*\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/.test(input.faceRecord))
    throw new ApiError(503, 'invalid_hosted_face_record');
  const captured = await ctx.db.transaction(() => ctx.db.one(`UPDATE hosted_face_enrollments SET subject=?,face_record=?
    WHERE tenant=? AND challenge_id=? AND status='enrolling' AND expires_at>?
      AND (subject IS NULL OR (subject=? AND face_record=?))
      AND NOT EXISTS (SELECT FROM hosted_face_enrollments old WHERE old.tenant=? AND old.subject=? AND old.challenge_id<>?)
    RETURNING challenge_id`,
  subject, input.faceRecord, input.tenant, uuid(input.challengeId), ctx.now(), subject, input.faceRecord, input.tenant, subject, uuid(input.challengeId)));
  if (!captured) throw invalidEnrollment();
}

/** Called inside the same commit as the Lovelies face profile and registered session. */
export async function activateHostedEnrollment(ctx: AppContext, input: EnrollmentOwner & {
  profileId: string; profileRevision: string; subject: string;
}): Promise<void> {
  activeTenant(ctx, input.tenant);
  const {tenant, accountId, consentId, profileId, profileRevision} = input;
  let deadline = 0;
  // Enforce a caller-owned transaction before issuing the activation write.
  ctx.db.beforeCommit(() => { if (deadline <= ctx.now()) throw invalidEnrollment(); });
  const expires = await ctx.db.one<{expires_at: number; consent_expires: number | null}>(`UPDATE hosted_face_enrollments b
    SET profile_id=p.id,profile_revision=p.revision,status='active'
    FROM accounts a JOIN face_profiles p ON p.account_id=a.id JOIN consents c ON c.id=p.auth_consent_id AND c.account_id=a.id
    WHERE b.tenant=? AND b.challenge_id=? AND b.status='enrolling' AND b.subject=? AND b.face_record IS NOT NULL
      AND b.account_id=a.id AND a.id=? AND b.consent_id=c.id AND c.id=? AND p.id=? AND p.revision=?
      AND a.identity_state='registered_face' AND a.disabled_at IS NULL AND p.status='active' AND p.auth_enabled=1
      AND c.purpose='face_authentication' AND c.status='granted' AND c.revoked_at IS NULL AND c.profile_revision=p.revision
      AND c.policy_version=? AND b.expires_at>? AND (c.expires_at IS NULL OR c.expires_at>?) AND ${noPendingDeletion}
    RETURNING b.expires_at,c.expires_at AS consent_expires`,
  tenant, uuid(input.challengeId), uuid(input.subject), accountId, consentId, profileId, profileRevision,
  ctx.env.FACE_AUTH_POLICY_VERSION!, ctx.now(), ctx.now());
  if (!expires) throw invalidEnrollment();
  deadline = Math.min(expires.expires_at, expires.consent_expires ?? expires.expires_at);
}

export async function lookupHostedFace(ctx: AppContext, tenant: string, subject: string): Promise<HostedProfile | null> {
  activeTenant(ctx, tenant);
  const row = await ctx.db.one<{account_id: string; profile_id: string; profile_revision: string; consent_id: string}>(
    `SELECT b.account_id,b.profile_id,b.profile_revision,b.consent_id ${currentBinding}
      AND b.tenant=? AND b.subject=? AND c.policy_version=? AND (c.expires_at IS NULL OR c.expires_at>?) AND ${noPendingDeletion}`,
    tenant, uuid(subject), ctx.env.FACE_AUTH_POLICY_VERSION!, ctx.now());
  return row && {accountId: row.account_id, profileId: row.profile_id, profileRevision: row.profile_revision, consentId: row.consent_id};
}

/** A lost COMMIT response is safe: a completed enrollment never enters compensation. */
export async function abandonHostedEnrollment(ctx: AppContext, tenant: string, challengeId: string): Promise<void> {
  activeTenant(ctx, tenant);
  ctx.db.requireTransactionBoundary();
  await ctx.db.run(`${retire} WHERE tenant=? AND challenge_id=? AND status='enrolling'`, ctx.now(), tenant, uuid(challengeId));
}

const batchSize = 8;
// The two independent private requests each have a 55-second transport deadline.
const leaseMs = 120_000;
const retiredRetentionMs = 35 * 24 * 60 * 60 * 1000;

/** Periodic, bounded reconciliation. Claim locally, call the engine outside SQL, then acknowledge. */
export async function maintainHostedFaces(ctx: AppContext): Promise<void> {
  const client = ctx.env.HOSTED_OPENFACE;
  if (!client) return;
  const tenant = client.app;
  activeTenant(ctx, tenant);
  ctx.db.requireTransactionBoundary();
  const now = ctx.now();
  // An idle poll must not advance the app's independent restore checkpoint.
  const pending = await ctx.db.one<{due: boolean}>(`SELECT (
    EXISTS (SELECT FROM hosted_face_enrollments WHERE tenant=? AND status IN ('enrolling','retiring') AND retry_at<=?) OR
    EXISTS (SELECT FROM hosted_face_login_attempts WHERE tenant=? AND expires_at<=?) OR
    EXISTS (SELECT FROM hosted_face_enrollments WHERE tenant=? AND status='retired' AND retired_at<?) OR
    EXISTS (SELECT FROM consents c JOIN hosted_face_enrollments b ON b.consent_id=c.id WHERE b.tenant=?
      AND b.status IN ('enrolling','active') AND c.purpose='face_authentication' AND c.status='granted' AND c.expires_at<=?)
    ) AS due`, tenant, now, tenant, now, tenant, now-retiredRetentionMs, tenant, now);
  if (!pending?.due) return;
  const due = await ctx.db.transaction(async () => {
    await ctx.db.run(`${retire} WHERE tenant=? AND challenge_id IN (
      SELECT challenge_id FROM hosted_face_enrollments WHERE tenant=? AND status='enrolling' AND retry_at<=?
      ORDER BY retry_at,challenge_id LIMIT ?)`, now, tenant, tenant, now, batchSize);
    await ctx.db.run(`${retire} WHERE tenant=? AND challenge_id IN (
      SELECT b.challenge_id FROM consents c JOIN hosted_face_enrollments b ON b.consent_id=c.id
      WHERE b.tenant=? AND b.status IN ('enrolling','active') AND c.purpose='face_authentication'
        AND c.status='granted' AND c.expires_at<=? ORDER BY c.expires_at,c.id LIMIT ?)`, now, tenant, tenant, now, batchSize);
    // Only acknowledged tombstones age out, after the engine's 30-day PITR window plus five days.
    await ctx.db.run(`DELETE FROM hosted_face_enrollments WHERE tenant=? AND challenge_id IN (
      SELECT challenge_id FROM hosted_face_enrollments WHERE tenant=? AND status='retired' AND retired_at<?
      ORDER BY retired_at,challenge_id LIMIT ?)`, tenant, tenant, now-retiredRetentionMs, batchSize);
    await ctx.db.run(`DELETE FROM hosted_face_login_attempts WHERE id IN (SELECT id FROM hosted_face_login_attempts
      WHERE tenant=? AND expires_at<=? ORDER BY expires_at,id LIMIT ?)`, tenant, now, batchSize);
    // Materialize a single locked batch. A rescan of the changing due index inside
    // UPDATE could otherwise advance the selection beyond the requested limit.
    return ctx.db.all<{challenge_id: string; subject: string | null; withdraw_attempt: string}>(`WITH chosen AS MATERIALIZED (
      SELECT tenant,challenge_id FROM hosted_face_enrollments WHERE tenant=? AND status='retiring' AND retry_at<=?
      ORDER BY retry_at,challenge_id LIMIT ? FOR UPDATE SKIP LOCKED)
      UPDATE hosted_face_enrollments b SET retry_at=? FROM chosen c WHERE b.tenant=c.tenant AND b.challenge_id=c.challenge_id
      RETURNING b.challenge_id,b.subject,b.withdraw_attempt`, tenant, now, batchSize, now+leaseMs);
  });
  // All calls use stable operation IDs. Distinct subjects can be reconciled in parallel.
  const outcomes = await Promise.all(due.map(async row => {
    try {
      if (row.subject !== null) await client.withdraw(row.subject, row.withdraw_attempt);
      await client.cancelEnrollment(row.challenge_id);
    } catch {
      return false;
    }
    await ctx.db.run(`UPDATE hosted_face_enrollments SET status='retired',retired_at=?
      WHERE tenant=? AND challenge_id=? AND status='retiring'`, ctx.now(), tenant, row.challenge_id);
    return true;
  }));
  if (outcomes.some(delivered => !delivered)) throw new ApiError(503, 'hosted_face_cleanup_pending');
}
