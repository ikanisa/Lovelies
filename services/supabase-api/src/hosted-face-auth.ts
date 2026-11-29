import { assertAudienceCapability, audienceContext } from './audience.ts';
import {
    accountRoles, assertEnrollmentActor, authenticate, insertPreparedSession, opaque, prepareSession,
    retireCurrentAppSession, type AccountRow,
} from './auth.ts';
import { policy, publicKey, validImage, verifyKey, type Profile } from './face-auth.ts';
import {
    abandonHostedEnrollment, activateHostedEnrollment, beginHostedEnrollment, captureHostedEnrollment,
    lookupHostedFace,
} from './hosted-face-database.ts';
import { UploadBodyReader } from './upload-body.ts';
import { ApiError, digest, jsonBody, ok, record, stable, uuid, type Actor, type AppContext } from './types.ts';

export const HOSTED_AUTH_MODEL = 'openface-hosted-auth-v1';
const PROTOCOL = 'lovelies-hosted-face-v1';
const DEVICE_PROTOCOL = 'lovelies-hosted-face-device-v1';
const MAX_BYTES = 4 * 1024 * 1024;
const CHALLENGE_MS = 120_000;
type Purpose = 'enroll' | 'identify';

type Attempt = {
    id: string; tenant: string; purpose: Purpose; guest_account_id: string; guest_session_id: string;
    nonce: string; public_jwk: string; policy_version: string; consent_id: string | null;
    expires_at: number; status: string;
};

function service(ctx: AppContext) {
    const client = ctx.env.HOSTED_OPENFACE;
    if (!client || client.app !== 'lovelies') throw new ApiError(503, 'hosted_face_unavailable');
    return client;
}

export function assertHostedConsent(value: unknown, ctx: AppContext): void {
    const consent = record(value);
    if (Object.keys(consent).sort().join(',') !== 'granted,policy_version,purpose' ||
        consent.granted !== true || consent.purpose !== 'face_authentication' ||
        consent.policy_version !== policy(ctx)) throw new ApiError(400, 'explicit_auth_consent_required');
}

function deviceProof(attempt: Attempt) {
    return { protocol: DEVICE_PROTOCOL, purpose: attempt.purpose, challenge_id: attempt.id, nonce: attempt.nonce,
        policy_version: attempt.policy_version, guest_account_id: attempt.guest_account_id, guest_session_id: attempt.guest_session_id };
}

const unavailableAttempt = () => new ApiError(409, 'challenge_unavailable');
const unrecognized = () => new ApiError(401, 'face_not_recognized');

async function guestAuthority(ctx: AppContext, actor: Actor, purpose: Purpose): Promise<void> {
    if (actor.authMethod !== 'anonymous') throw new ApiError(403, 'anonymous_session_required');
    await assertEnrollmentActor(actor, ctx);
    // A returning account is unknown before identification. Its current audience
    // is checked before grant exchange and again at session commit. An existing
    // restriction on this guest cannot be evaded by entering the returning route.
    if (purpose === 'enroll' || await ctx.db.one('SELECT account_id FROM account_audience WHERE account_id=?', actor.accountId)) {
        await assertAudienceCapability(ctx, actor.accountId, 'face_authentication');
    }
    if (await ctx.db.one(`SELECT id FROM privacy_requests WHERE subject_id=? AND request_type='delete'
        AND status IN('pending_approval','approved','queued','processing','failed') LIMIT 1`, actor.accountId)) {
        throw new ApiError(403, 'face_authentication_restricted');
    }
}

async function readAttempt(ctx: AppContext, id: string, purpose: Purpose, actor: Actor, status: string): Promise<Attempt> {
    const row = await ctx.db.one<Attempt>(`SELECT * FROM hosted_face_login_attempts WHERE id=? AND tenant=?
        AND purpose=? AND guest_account_id=? AND guest_session_id=? AND status=?`,
        id, service(ctx).app, purpose, actor.accountId, actor.sessionId, status);
    if (!row || row.expires_at <= ctx.now() || row.policy_version !== policy(ctx)) throw unavailableAttempt();
    await guestAuthority(ctx, actor, purpose);
    if (purpose === 'enroll') {
        const consent = await ctx.db.one(`SELECT id FROM consents WHERE id=? AND account_id=? AND purpose='face_authentication'
            AND policy_version=? AND status='granted' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)`,
            row.consent_id, actor.accountId, row.policy_version, ctx.now());
        if (!consent || await ctx.db.one('SELECT id FROM face_profiles WHERE account_id=?', actor.accountId)) throw unavailableAttempt();
    }
    return row;
}

async function challenge(request: Request, ctx: AppContext, purpose: Purpose): Promise<Response> {
    const tenant = service(ctx).app;
    const actor = await authenticate(request, ctx);
    const input = await jsonBody(request, 2048);
    if (Object.keys(input).sort().join(',') !== 'consent,device_public_jwk') throw new ApiError(400, 'challenge_scope_invalid');
    assertHostedConsent(input.consent, ctx);
    const jwk = await publicKey(input.device_public_jwk);
    const attempt = await ctx.db.transaction(async () => {
        await guestAuthority(ctx, actor, purpose);
        const now = ctx.now();
        const pending = await ctx.db.one<{ n: number }>(`SELECT COUNT(*) n FROM hosted_face_login_attempts
            WHERE guest_account_id=? AND status IN('pending','verifying') AND expires_at>?`, actor.accountId, now);
        const recent = await ctx.db.one<{ n: number }>(`SELECT COUNT(*) n FROM hosted_face_login_attempts
            WHERE guest_account_id=? AND created_at>?`, actor.accountId, now - 900_000);
        if (Number(pending?.n) >= 3 || Number(recent?.n) >= 10) throw new ApiError(429, 'face_attempt_limit');
        const row: Attempt = { id: crypto.randomUUID(), purpose, tenant, guest_account_id: actor.accountId,
            guest_session_id: actor.sessionId, nonce: opaque('lfn_'), public_jwk: stable(jwk), policy_version: policy(ctx),
            expires_at: now + CHALLENGE_MS, consent_id: purpose === 'enroll' ? crypto.randomUUID() : null, status: 'pending' };
        if (row.consent_id) await ctx.db.run(`INSERT INTO consents(id,account_id,purpose,policy_version,status,created_at,expires_at)
            VALUES(?,?,'face_authentication',?,'granted',?,?)`, row.consent_id, actor.accountId, row.policy_version, now, row.expires_at);
        await ctx.db.run(`INSERT INTO hosted_face_login_attempts(id,tenant,purpose,guest_account_id,guest_session_id,
            public_jwk,nonce,consent_id,policy_version,expires_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?)`,
            row.id, tenant, purpose, actor.accountId, actor.sessionId, row.public_jwk, row.nonce, row.consent_id, row.policy_version, row.expires_at, now);
        return row;
    });
    return ok({ protocol: PROTOCOL, purpose, challenge_id: attempt.id, nonce: attempt.nonce,
        policy_version: attempt.policy_version, expires_at: new Date(attempt.expires_at).toISOString(),
        required_captures: 1, maximum_capture_bytes: MAX_BYTES, device_proof: deviceProof(attempt) }, 201);
}

async function signedImage(request: Request, attempt: Attempt) {
    const contentType = request.headers.get('content-type') ?? '';
    const lengthText = request.headers.get('x-lovelies-capture-bytes') ?? '';
    const sha256 = request.headers.get('x-lovelies-capture-sha256') ?? '';
    if (!['image/jpeg', 'image/png'].includes(contentType)) throw new ApiError(415, 'capture_format_invalid');
    if (!/^[1-9][0-9]{0,7}$/.test(lengthText) || !/^[0-9a-f]{64}$/.test(sha256)) throw new ApiError(400, 'capture_format_invalid');
    const size = Number(lengthText);
    if (size > MAX_BYTES) throw new ApiError(413, 'capture_too_large');
    if (request.headers.has('content-length') && request.headers.get('content-length') !== lengthText) {
        throw new ApiError(400, 'capture_format_invalid');
    }
    await verifyKey(JSON.parse(attempt.public_jwk), { ...deviceProof(attempt), step: 'complete',
        capture_sha256: sha256, mime: contentType, byte_size: size }, request.headers.get('x-lovelies-device-signature'));
    const reader = new UploadBodyReader(request, 60_000);
    const bytes = new Uint8Array(size);
    try {
        let offset = 0;
        for (;;) {
            const part = await reader.readInto(bytes, offset, 'capture_too_large');
            if (part.done) break;
            offset += part.length;
        }
        if (offset !== size || !validImage(bytes, contentType)) throw new ApiError(400, 'capture_format_invalid');
        if (await digest(bytes) !== sha256) throw new ApiError(400, 'capture_digest_mismatch');
        return { bytes, contentType };
    } catch (error) {
        bytes.fill(0);
        throw error;
    } finally {
        reader.close();
    }
}

type EnrollmentInput = { challengeId: string; accountId: string; consentId: string; consentVersion: string;
    bytes: Uint8Array; contentType: string; signal?: AbortSignal };

/** The operation is durable before dispatch; the exact subject is recoverable before exchange. */
export async function stageHostedEnrollment(ctx: AppContext, input: EnrollmentInput, check: () => Promise<void>) {
    const client = service(ctx);
    const scope = { tenant: client.app, challengeId: input.challengeId, accountId: input.accountId, consentId: input.consentId };
    await check();
    const { enrollAttempt, exchangeAttempt } = await beginHostedEnrollment(ctx, scope);
    await check();
    const enrolled = await client.enroll({ bytes: input.bytes, contentType: input.contentType, attempt: enrollAttempt,
        consent: input.consentVersion, signal: input.signal });
    await captureHostedEnrollment(ctx, { ...scope, subject: enrolled.subject, faceRecord: enrolled.faceRecord });
    await check();
    await client.exchange({ grant: enrolled.grant, attempt: exchangeAttempt, originalAttempt: enrollAttempt,
        subject: enrolled.subject, kind: 'enroll', signal: input.signal });
    await check();
    return { ...scope, subject: enrolled.subject, recordDigest: await digest(enrolled.faceRecord) };
}

export async function abandonFaceEnrollment(ctx: AppContext, challengeId: string): Promise<void> {
    await abandonHostedEnrollment(ctx, service(ctx).app, challengeId);
}

type HostedStage = Awaited<ReturnType<typeof stageHostedEnrollment>>;

export function bindFaceEnrollment(ctx: AppContext, stage: HostedStage, profileId: string, profileRevision: string) {
    return activateHostedEnrollment(ctx, { ...stage, profileId, profileRevision });
}

async function issueDevice(ctx: AppContext, account: string, jwk: string) {
    const id = crypto.randomUUID(), revision = crypto.randomUUID(), handle = opaque('lfh_');
    // Current Lovelies device/recovery controls require a handle-bearing device.
    // Only its digest is retained, and a future hosted sign-in needs neither value.
    await ctx.db.run(`INSERT INTO auth_devices(id,account_id,public_jwk,revision,status,created_at,face_handle)
        VALUES(?,?,?,?,'active',?,?)`, id, account, jwk, revision, ctx.now(), await digest(handle));
    return { id, revision, handle };
}

async function enroll(ctx: AppContext, actor: Actor, attempt: Attempt, image: { bytes: Uint8Array; contentType: string }, signal: AbortSignal) {
    const current = async () => { await readAttempt(ctx, attempt.id, 'enroll', actor, 'verifying'); };
    const stage = await stageHostedEnrollment(ctx, { challengeId: attempt.id, accountId: actor.accountId,
        consentId: attempt.consent_id!, consentVersion: attempt.policy_version, ...image, signal }, current);
    return ctx.db.transaction(async () => {
        await current();
        ctx.db.beforeCommit(async () => {
            if (Math.min(attempt.expires_at, actor.expiresAt) <= ctx.now()) throw unavailableAttempt();
            await assertAudienceCapability(ctx, actor.accountId, 'face_authentication');
        });
        const id = crypto.randomUUID(), revision = crypto.randomUUID();
        const device = await issueDevice(ctx, actor.accountId, attempt.public_jwk);
        const account = (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', actor.accountId))!;
        const prepared = await prepareSession({ accountId: actor.accountId, roles: accountRoles(account.roles_json),
            authEpoch: actor.authEpoch + 1, authMethod: 'registered_face', profileEpoch: 1, profileRevision: revision,
            consentId: attempt.consent_id!, deviceId: device.id, deviceRevision: device.revision }, ctx);
        // The sealed record lives in the private hosted link. The profile locator contains no image or template.
        await ctx.db.run(`INSERT INTO face_profiles(account_id,id,revision,model_id,template_key,template_digest,
            status,auth_enabled,auth_epoch,auth_consent_id,consent_id) VALUES(?,?,?,?,?,?,'active',1,1,?,NULL)`,
            actor.accountId, id, revision, HOSTED_AUTH_MODEL, 'hosted-auth-record/' + id, stage.recordDigest, attempt.consent_id);
        await ctx.db.run('UPDATE consents SET profile_revision=?,expires_at=NULL WHERE id=?', revision, attempt.consent_id);
        await ctx.db.run("UPDATE accounts SET identity_state='registered_face',auth_epoch=? WHERE id=?", prepared.spec.authEpoch, actor.accountId);
        await ctx.db.run('UPDATE sessions SET revoked_at=?,refresh_consumed_at=? WHERE account_id=? AND revoked_at IS NULL', ctx.now(), ctx.now(), actor.accountId);
        await ctx.db.run("UPDATE auth_challenges SET status='cancelled',used_at=? WHERE account_id=? AND used_at IS NULL", ctx.now(), actor.accountId);
        await bindFaceEnrollment(ctx, stage, id, revision);
        await ctx.db.run("UPDATE hosted_face_login_attempts SET status='used' WHERE id=?", attempt.id);
        await insertPreparedSession(prepared, ctx);
        return ok({ ...prepared.credentials, protocol: PROTOCOL, status: 'authenticated', profile_id: id,
            profile_revision: revision, model_id: HOSTED_AUTH_MODEL, device_id: device.id,
            device_revision: device.revision, face_handle: device.handle });
    });
}

async function matchedAccount(ctx: AppContext, subject: string) {
    const link = await lookupHostedFace(ctx, service(ctx).app, subject);
    if (!link || !await audienceContext(ctx, link.accountId, 'face_authentication')) throw unrecognized();
    const account = await ctx.db.one<AccountRow>("SELECT * FROM accounts WHERE id=? AND disabled_at IS NULL AND identity_state='registered_face'", link.accountId);
    const profile = await ctx.db.one<Profile>(`SELECT p.* FROM face_profiles p JOIN consents c ON c.id=p.auth_consent_id
        WHERE p.account_id=? AND p.id=? AND p.revision=? AND p.auth_consent_id=? AND p.status='active' AND p.auth_enabled=1
        AND c.account_id=p.account_id AND c.purpose='face_authentication' AND c.status='granted' AND c.revoked_at IS NULL
        AND (c.expires_at IS NULL OR c.expires_at>?) AND (c.profile_revision IS NULL OR c.profile_revision=p.revision)
        AND c.policy_version=?`, link.accountId, link.profileId, link.profileRevision, link.consentId, ctx.now(), policy(ctx));
    if (!account || !profile) throw unrecognized();
    return { account, profile };
}

async function identify(ctx: AppContext, actor: Actor, attempt: Attempt, image: { bytes: Uint8Array; contentType: string }, signal: AbortSignal) {
    const client = service(ctx);
    const found = await client.identify({ ...image, attempt: attempt.id, signal });
    await readAttempt(ctx, attempt.id, 'identify', actor, 'verifying');
    const offered = await matchedAccount(ctx, found.subject);
    await client.exchange({ grant: found.grant, subject: found.subject, kind: 'identify', originalAttempt: attempt.id,
        attempt: crypto.randomUUID(), signal });
    return ctx.db.transaction(async restore => {
        await readAttempt(ctx, attempt.id, 'identify', actor, 'verifying');
        const { account, profile } = await matchedAccount(ctx, found.subject);
        if (account.id !== offered.account.id || account.auth_epoch !== offered.account.auth_epoch ||
            profile.id !== offered.profile.id || profile.revision !== offered.profile.revision ||
            profile.auth_epoch !== offered.profile.auth_epoch || profile.auth_consent_id !== offered.profile.auth_consent_id) throw unrecognized();
        const device = await issueDevice(ctx, account.id, attempt.public_jwk);
        ctx.db.beforeCommit(async () => {
            if (Math.min(attempt.expires_at, actor.expiresAt) <= ctx.now()) throw unavailableAttempt();
            const final = await matchedAccount(ctx, found.subject);
            if (final.account.id !== account.id || final.account.auth_epoch !== account.auth_epoch ||
                final.profile.revision !== profile.revision || final.profile.auth_epoch !== profile.auth_epoch) throw unrecognized();
        });
        const prepared = await prepareSession({ accountId: account.id, roles: accountRoles(account.roles_json),
            authEpoch: account.auth_epoch, authMethod: 'registered_face', profileRevision: profile.revision,
            profileEpoch: profile.auth_epoch, consentId: profile.auth_consent_id!, deviceId: device.id, deviceRevision: device.revision }, ctx);
        await insertPreparedSession(prepared, ctx);
        await retireCurrentAppSession(actor, ctx, restore);
        await ctx.db.run("UPDATE hosted_face_login_attempts SET status='used' WHERE id=?", attempt.id);
        return ok({ ...prepared.credentials, protocol: PROTOCOL, status: 'authenticated', profile_id: profile.id,
            profile_revision: profile.revision, model_id: profile.model_id, device_id: device.id,
            device_revision: device.revision, face_handle: device.handle });
    });
}

async function complete(request: Request, ctx: AppContext, purpose: Purpose, id: string): Promise<Response> {
    const actor = await authenticate(request, ctx);
    const attempt = await readAttempt(ctx, id, purpose, actor, 'pending');
    const image = await signedImage(request, attempt);
    let claimed = false;
    try {
        await ctx.db.transaction(async () => {
            await readAttempt(ctx, id, purpose, actor, 'pending');
            const owned = await ctx.db.one("UPDATE hosted_face_login_attempts SET status='verifying' WHERE id=? AND status='pending' RETURNING id", id);
            if (!owned) throw unavailableAttempt();
        });
        claimed = true;
        return purpose === 'enroll' ? await enroll(ctx, actor, attempt, image, request.signal)
            : await identify(ctx, actor, attempt, image, request.signal);
    } catch (error) {
        if (claimed) {
            const failed = await ctx.db.transaction(() => ctx.db.one(
                "UPDATE hosted_face_login_attempts SET status='failed' WHERE id=? AND status='verifying' RETURNING id", id));
            if (failed && purpose === 'enroll') await abandonFaceEnrollment(ctx, id);
        }
        throw error;
    } finally { image.bytes.fill(0); }
}

export async function handleHostedFaceAuth(request: Request, ctx: AppContext): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/auth/face/hosted/policy') {
        service(ctx);
        return ok({ protocol: PROTOCOL, purpose: 'face_authentication', policy_version: policy(ctx),
            required_captures: 1, supported_media: ['image/jpeg', 'image/png'],
            maximum_capture_bytes: MAX_BYTES, liveness_required: false });
    }
    if (request.method !== 'POST') return null;
    const start = /^\/auth\/face\/(enroll|identify)\/challenge$/.exec(path);
    if (start) return challenge(request, ctx, start[1] as Purpose);
    const finish = /^\/auth\/face\/(enroll|identify)\/([0-9a-f-]{36})\/complete$/.exec(path);
    return finish ? complete(request, ctx, finish[1] as Purpose, uuid(finish[2])) : null;
}
