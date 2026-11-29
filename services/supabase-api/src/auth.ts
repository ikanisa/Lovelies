import { operatorCapabilities } from './operator-capabilities.ts';
import { assertAudienceCapability, audienceContext } from './audience.ts';
import { cancelDeviceLifecycle, unusedPendingConsents } from './face-profile.ts';
import { cancelRefreshDelivery, refreshWithDelivery } from './refresh-delivery.ts';
import { ApiError, digest, jsonBody, ok, stable, uuid, type Actor, type AppContext } from './types.ts';
import { restoreOperationID, type RestoreTransactionScope } from './restore-transaction.ts';
import { sessionRetirementScope, type RetirementSession } from './session-retirement.ts';
import { managedAuthEnabled, maintainManagedAuth } from './managed-auth.ts';
const ACCESS_MS = 900000;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
const ISSUER = 'lovelies-supabase';
const AUDIENCE = 'lovelies-clients';
const encoder = new TextEncoder();
export type AccountRow = {
    id: string;
    name: string;
    roles_json: string;
    disabled_at: number | null;
    auth_epoch: number;
    identity_state: 'anonymous' | 'registered_face';
};
export type SessionRow = {
    id: string;
    account_id: string;
    refresh_hash: string;
    expires_at: number;
    refresh_expires_at: number;
    revoked_at: number | null;
    auth_epoch: number;
    auth_method: 'anonymous' | 'registered_face';
    face_profile_revision: string | null;
    face_consent_id: string | null;
    device_id: string | null;
    created_at: number;
    refresh_consumed_at: number | null;
    face_profile_epoch: number | null;
    device_revision: string | null;
};
export type SessionSpec = {
    accountId: string;
    roles: string[];
    authEpoch: number;
    authMethod: 'anonymous' | 'registered_face';
    profileRevision?: string;
    profileEpoch?: number;
    consentId?: string;
    deviceId?: string;
    deviceRevision?: string;
};
export type PreparedSession = {
    spec: SessionSpec;
    id: string;
    refreshHash: string;
    createdAt: number;
    expiresAt: number;
    refreshExpiresAt: number;
    credentials: {
        access_token: string;
        refresh_token: string;
        expires_in: 900;
        token_type: 'Bearer';
        roles: string[];
        auth_method: 'anonymous' | 'registered_face';
        account_id: string;
    };
};
export function base64url(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes)
        binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function decodeBase64url(value: unknown, maximum: number): Uint8Array {
    if (typeof value !== 'string' || !value || value.length > Math.ceil(maximum * 4 / 3) + 4 || !/^[A-Za-z0-9_-]+$/.test(value))
        throw new ApiError(400, 'invalid_encoding');
    let binary: string;
    try {
        binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    }
    catch {
        throw new ApiError(400, 'invalid_encoding');
    }
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
    if (bytes.length > maximum || base64url(bytes) !== value)
        throw new ApiError(400, 'invalid_encoding');
    return bytes;
}
export const opaque = (prefix: string): string => `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
function readRoles(value: string, retiredStorage = false): string[] {
    let roles: unknown;
    try {
        roles = JSON.parse(value);
    }
    catch {
        throw new ApiError(401, 'session_invalid');
    }
    const allowed = retiredStorage ? ['user', 'admin', 'photographer'] : ['user', 'admin'];
    if (!Array.isArray(roles) || !roles.length || roles.length > allowed.length || new Set(roles).size !== roles.length || roles.some(role => !allowed.includes(role)))
        throw new ApiError(401, 'session_invalid');
    const active = roles.filter(role => role !== 'photographer');
    if (!active.length)
        throw new ApiError(401, 'session_invalid');
    return active as string[];
}
export function accountRoles(value: string): string[] {
    // Existing durable rows may retain this retired role. It grants no capability
    // and never enters newly issued credentials; old role-bearing tokens fail.
    return readRoles(value, true);
}
function sameRoles(left: string[], right: string[]): boolean {
    return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}
function secret(ctx: AppContext): Uint8Array {
    const value = ctx.env.AUTH_SIGNING_SECRET;
    if (typeof value !== 'string' || encoder.encode(value).length < 32)
        throw new ApiError(503, 'authentication_unavailable');
    return encoder.encode(value);
}
async function hmacKey(ctx: AppContext): Promise<CryptoKey> {
    const bytes = secret(ctx);
    try {
        return await crypto.subtle.importKey('raw', new Uint8Array(bytes).buffer, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    }
    finally {
        bytes.fill(0);
    }
}
/** Own status/privacy authority keeps the exact current session and device.
 * Loss of a biometric purpose does not confer product authority or prevent
 * access to the account's own restriction, erasure and security controls. */
export async function assertPrivacyActor(actor: Actor, ctx: AppContext, allowExpired = false): Promise<void> {
    const account = (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', actor.accountId));
    const session = (await ctx.db.one<SessionRow>('SELECT * FROM sessions WHERE id=? AND account_id=?', actor.sessionId, actor.accountId));
    const now = ctx.now();
    if (!account || !session || account.disabled_at !== null || session.revoked_at !== null ||
        session.auth_epoch !== account.auth_epoch || actor.authEpoch !== account.auth_epoch ||
        session.auth_method !== actor.authMethod || session.expires_at !== actor.expiresAt ||
        (!allowExpired && session.expires_at <= now) || session.refresh_expires_at <= now ||
        !sameRoles(accountRoles(account.roles_json), actor.roles))
        throw new ApiError(401, 'session_invalid');
    if(ctx.productSchema===19 && managedAuthEnabled(ctx))throw new ApiError(503,'independent_managed_auth_custody_required');
    if (actor.authMethod === 'anonymous') {
        if (account.identity_state !== 'anonymous' || !sameRoles(actor.roles, ['user']))
            throw new ApiError(401, 'session_invalid');
        return;
    }
    if (actor.authMethod !== 'registered_face' || account.identity_state !== 'registered_face')
        throw new ApiError(401, 'session_invalid');
    const device=await ctx.db.one("SELECT id FROM auth_devices WHERE id=? AND account_id=? AND status='active' AND revision=?",session.device_id,account.id,session.device_revision);
    if(!device)throw new ApiError(401,'session_invalid');
}
/** Product/enrollment authority includes the still-current face reference. Own
 * privacy/status/revocation deliberately use assertPrivacyActor instead. */
export async function assertEnrollmentActor(actor: Actor, ctx: AppContext, allowExpired = false): Promise<void> {
    await assertPrivacyActor(actor, ctx, allowExpired);
    if (actor.authMethod === 'anonymous') return;
    const session = (await ctx.db.one<SessionRow>('SELECT * FROM sessions WHERE id=? AND account_id=?', actor.sessionId, actor.accountId))!;
    const account = (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', actor.accountId))!;
    const now = ctx.now();
    const valid = (await ctx.db.one<{
        id: string;
    }>(`SELECT p.id FROM face_profiles p JOIN consents c ON c.id=p.auth_consent_id
     JOIN auth_devices d ON d.id=? AND d.account_id=p.account_id
     WHERE p.account_id=? AND p.status='active' AND p.auth_enabled=1
       AND p.revision=? AND p.auth_epoch=? AND p.auth_consent_id=?
       AND c.account_id=p.account_id AND c.purpose='face_authentication' AND c.status='granted'
       AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at>?)
       AND c.policy_version=? AND (c.profile_revision IS NULL OR c.profile_revision=p.revision)
       AND d.status='active' AND d.revision=?`, session.device_id, account.id, session.face_profile_revision, session.face_profile_epoch, session.face_consent_id, now, ctx.env.FACE_AUTH_POLICY_VERSION ?? '', session.device_revision));
    if (!valid)
        throw new ApiError(401, 'registered_face_session_invalid');
}
/** Refresh never repairs a changed registered reference or consent. A current
 * audience restriction is the explicit exception: the exact still-current
 * device/session may renew only the credential used by weak own controls.
 * Every product route continues to require current audience + face authority. */
export async function assertRefreshActor(actor: Actor, ctx: AppContext, allowExpired = false): Promise<void> {
    await assertPrivacyActor(actor,ctx,allowExpired);
    if(actor.authMethod==='registered_face'&&await audienceContext(ctx,actor.accountId,'face_authentication'))
        await assertEnrollmentActor(actor,ctx,allowExpired);
}
/** All protected product capabilities require a current verified face session. */
export async function assertActor(actor: Actor, ctx: AppContext): Promise<void> {
    await assertPrivacyActor(actor, ctx);
    await assertAudienceCapability(ctx, actor.accountId, 'face_authentication');
    (await assertEnrollmentActor(actor, ctx));
    if (actor.authMethod !== 'registered_face')
        throw new ApiError(403, 'registered_face_required');
}
export async function authenticate(request: Request, ctx: AppContext): Promise<Actor> {
    const authorization = request.headers.get('authorization');
    if (!authorization || !/^Bearer [A-Za-z0-9_.-]{1,8192}$/.test(authorization))
        throw new ApiError(401, 'authentication_required');
    const token = authorization.slice(7), parts = token.split('.');
    if (parts.length !== 3)
        throw new ApiError(401, 'session_invalid');
    let header: Record<string, unknown>, claims: Record<string, unknown>, signature: Uint8Array;
    try {
        header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64url(parts[0], 1024)));
        claims = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64url(parts[1], 4096)));
        signature = decodeBase64url(parts[2], 32);
    }
    catch {
        throw new ApiError(401, 'session_invalid');
    }
    if (!header || typeof header !== 'object' || Array.isArray(header) || !claims || typeof claims !== 'object' || Array.isArray(claims) || header.alg !== 'HS256' || header.typ !== 'JWT' || Object.keys(header).some(key => !['alg', 'typ'].includes(key)) || signature.length !== 32)
        throw new ApiError(401, 'session_invalid');
    const key = await hmacKey(ctx);
    const verified = await crypto.subtle.verify('HMAC', key, new Uint8Array(signature).buffer, encoder.encode(`${parts[0]}.${parts[1]}`).buffer);
    signature.fill(0);
    if (!verified || claims.iss !== ISSUER || claims.aud !== AUDIENCE ||
        !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        (claims.exp as number) - (claims.iat as number) !== 900 ||
        (claims.iat as number) * 1000 > ctx.now() + 5000 || (claims.exp as number) * 1000 <= ctx.now() ||
        !Number.isSafeInteger(claims.auth_epoch) || (claims.auth_epoch as number) < 1 ||
        !['anonymous', 'registered_face'].includes(claims.auth_method as string))
        throw new ApiError(401, 'session_invalid');
    let accountId: string, sessionId: string, roles: string[];
    try {
        accountId = uuid(claims.sub);
        sessionId = uuid(claims.jti);
        roles = readRoles(JSON.stringify(claims.roles));
    }
    catch {
        throw new ApiError(401, 'session_invalid');
    }
    const actor: Actor = { accountId, sessionId, roles, expiresAt: (claims.exp as number) * 1000,
        authEpoch: claims.auth_epoch as number, authMethod: claims.auth_method as Actor['authMethod'] };
    (await assertPrivacyActor(actor, ctx)); // Re-read durable authority after every crypto await.
    return actor;
}
/** Cryptography is prepared before a PostgreSQL transaction; no session yet exists. */
export async function prepareSession(spec: SessionSpec, ctx: AppContext): Promise<PreparedSession> {
    if(ctx.productSchema===19 && managedAuthEnabled(ctx))throw new ApiError(503,'independent_managed_auth_custody_required');
    readRoles(JSON.stringify(spec.roles));
    const createdAt = ctx.now(), issuedSeconds = Math.floor(createdAt / 1000);
    const id = crypto.randomUUID(), refreshToken = opaque('lvs_');
    const header = base64url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
    const body = base64url(encoder.encode(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: spec.accountId,
        jti: id, roles: spec.roles, auth_epoch: spec.authEpoch, auth_method: spec.authMethod,
        iat: issuedSeconds, exp: issuedSeconds + ACCESS_MS / 1000 })));
    const key = await hmacKey(ctx);
    const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${header}.${body}`).buffer));
    const accessToken = `${header}.${body}.${base64url(signature)}`;
    signature.fill(0);
    const refreshHash = await digest(refreshToken);

    return { spec, id, refreshHash, createdAt, expiresAt: (issuedSeconds + 900) * 1000,
        refreshExpiresAt: createdAt + REFRESH_MS,
        credentials: { access_token: accessToken, refresh_token: refreshToken, expires_in: 900,
            token_type: 'Bearer', roles: [...spec.roles], auth_method: spec.authMethod, account_id: spec.accountId } };
}
/** Caller must recheck its current authority in the same transaction before insertion. */
export async function insertPreparedSession(prepared: PreparedSession, ctx: AppContext, restrictedRefresh = false): Promise<void> {
    const { spec } = prepared;
    const account = (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', spec.accountId));
    if (!account || account.disabled_at !== null || account.auth_epoch !== spec.authEpoch ||
        account.identity_state !== spec.authMethod || !sameRoles(accountRoles(account.roles_json), spec.roles) ||
        prepared.expiresAt <= ctx.now())
        throw new ApiError(401, 'session_changed');
    (await ctx.db.run(`INSERT INTO sessions(id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,
    auth_method,face_profile_revision,face_consent_id,device_id,created_at,face_profile_epoch,device_revision)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, prepared.id, spec.accountId, prepared.refreshHash, prepared.expiresAt, prepared.refreshExpiresAt, spec.authEpoch, spec.authMethod, spec.profileRevision ?? null, spec.consentId ?? null, spec.deviceId ?? null, prepared.createdAt, spec.profileEpoch ?? null, spec.deviceRevision ?? null));
    (await (restrictedRefresh ? assertPrivacyActor : assertEnrollmentActor)({ accountId: spec.accountId, sessionId: prepared.id, roles: spec.roles,
        expiresAt: prepared.expiresAt, authEpoch: spec.authEpoch, authMethod: spec.authMethod }, ctx));
}
function actorForSession(session: SessionRow, account: AccountRow): Actor {
    return { accountId: account.id, sessionId: session.id, roles: accountRoles(account.roles_json),
        expiresAt: session.expires_at, authEpoch: session.auth_epoch, authMethod: session.auth_method };
}
/** Caller must establish revocation authority and hold the transaction. */
export async function revokeSessionAuthority(sessionId: string, accountId: string, ctx: AppContext,
    options: { cancelDeviceLifecycle?: boolean; cancelSessionChallenges?: boolean; clearDevicePush?: boolean } = {}): Promise<void> {
    const device = (await ctx.db.one<{device_id: string | null}>('SELECT device_id FROM sessions WHERE id=? AND account_id=?', sessionId, accountId))?.device_id ?? null;
    if (options.cancelDeviceLifecycle !== false) await cancelDeviceLifecycle(accountId, device, ctx);
    if (options.clearDevicePush !== false) {
        await ctx.db.run("UPDATE push_devices SET active=0,token_value='',updated_at=? WHERE account_id=? AND auth_device_id=?",ctx.now(),accountId,device);
        // Session retirement stops new dispatch, but cannot settle an already
        // attempted or uncertain provider operation on that device.
        await ctx.db.run("UPDATE notification_deliveries SET status='cancelled',updated_at=? WHERE device_id IN(SELECT id FROM push_devices WHERE account_id=? AND auth_device_id=?) AND status='queued' AND attempts=0 AND provider_receipt IS NULL AND lease_token IS NULL AND lease_until IS NULL",ctx.now(),accountId,device);
    }
    await ctx.db.run('UPDATE sessions SET revoked_at=coalesce(revoked_at,?),refresh_consumed_at=coalesce(refresh_consumed_at,?) WHERE id=? AND account_id=?',ctx.now(),ctx.now(),sessionId,accountId);
    if (options.cancelSessionChallenges !== false) await ctx.db.run("UPDATE auth_challenges SET status='cancelled',used_at=? WHERE account_id=? AND session_id=? AND used_at IS NULL",ctx.now(),accountId,sessionId);
}
type LogoutFact = { kind: 'session-retired' | 'consent-withdrawn'; scope: Record<string, string> };
type LogoutSession = RetirementSession;
async function logoutRetirement(actor: Actor, ctx: AppContext) {
    await assertPrivacyActor(actor, ctx);
    const session = await ctx.db.one<LogoutSession>(`SELECT id,account_id,auth_method,auth_epoch,device_id,device_revision,revoked_at,
        refresh_consumed_at,created_at FROM sessions WHERE id=? AND account_id=?`, actor.sessionId, actor.accountId);
    if (!session || session.revoked_at !== null) throw new ApiError(401, 'session_invalid');
    // An anonymous credential cannot establish authority over an attached
    // device's push registration; preserve anomalous bindings rather than
    // silently changing another lifecycle during logout.
    if (session.auth_method === 'anonymous' && session.device_id !== null) throw new ApiError(409, 'logout_authority_changed');
    const scope = await sessionRetirementScope(ctx, session);
    // Null means no device lifecycle work. Do not turn an anonymous logout into
    // the selector's optional all-device scope.
    const pending = !scope.cancelDeviceLifecycle || session.device_id === null ? [] : await unusedPendingConsents(actor.accountId, ctx, session.device_id);
    const facts: LogoutFact[] = [
        { kind: 'session-retired', scope: { account_id: actor.accountId, session_id: session.id } },
        ...pending.filter(row => row.status !== 'revoked').map<LogoutFact>(row => ({ kind: 'consent-withdrawn',
            scope: { account_id: row.account_id, consent_id: row.id, purpose: row.purpose } })),
    ];
    return { session, scope, pending: [...pending].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        facts: [...new Map(facts.map(fact => [stable(fact), fact])).entries()]
            .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, fact]) => fact) };
}
/** Apply the established app logout in the caller’s retirement transaction. */
export async function retireCurrentAppSession(actor: Actor, ctx: AppContext, restore: RestoreTransactionScope): Promise<void> {
    const selected = await logoutRetirement(actor, ctx);
    // One logout is atomic, including the session itself. Reject an
    // oversized manifest before the first lifecycle/push/session effect.
    if (selected.facts.length > 32) throw new ApiError(503, 'logout_restriction_capacity');
    restore.operation({ operation_id: await restoreOperationID(actor.accountId, 'auth.logout-v1', 'session.logout:' + actor.sessionId),
        input_hash: await digest(stable({ protocol: 'lovelies-auth-logout-v1', account_id: actor.accountId,
            session_id: selected.session.id, device_id: selected.session.device_id, device_revision: selected.session.device_revision })), allocations: {} });
    for (const fact of selected.facts) await restore.restrict(fact.kind, fact.scope);
    if (stable(await logoutRetirement(actor, ctx)) !== stable(selected)) throw new ApiError(409, 'logout_authority_changed');
    await revokeSessionAuthority(actor.sessionId,actor.accountId,ctx, selected.scope);
    // This terminal self-revocation cannot use a current-session postguard.
    // No private response or new credential is released by logout.
}
export async function handleAuth(request: Request, ctx: AppContext): Promise<Response | null> {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/auth/anonymous') {
        const body = await jsonBody(request, 1024);
        if (Object.keys(body).length)
            throw new ApiError(400, 'anonymous_scope_invalid');
        const accountId = crypto.randomUUID();
        const prepared = await prepareSession({ accountId, roles: ['user'], authEpoch: 1, authMethod: 'anonymous' }, ctx);
        (await ctx.db.transaction(async () => {
            (await ctx.db.run(`INSERT INTO accounts(id,name,roles_json,auth_epoch,identity_state,created_at) VALUES(?,'','["user"]',1,'anonymous',?)`, accountId, ctx.now()));
            (await ctx.db.run('INSERT INTO account_preferences(account_id,updated_at) VALUES(?,?)', accountId, ctx.now()));
            (await insertPreparedSession(prepared, ctx, true));
        }));
        return ok(prepared.credentials, 201);
    }
    if (request.method === 'GET' && path === '/me') {
        const actor = await authenticate(request, ctx);
        (await assertPrivacyActor(actor, ctx));
        const account = (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', actor.accountId))!;
        const profile = (await ctx.db.one<{
            id: string;
            revision: string;
        }>('SELECT id,revision FROM face_profiles WHERE account_id=? AND status=\'active\'', actor.accountId));
        return ok({ user_id: actor.accountId, name: account.name, roles: actor.roles,
            ...(ctx.productSchema===19 ? {operator_capabilities: actor.authMethod === 'registered_face' ? await operatorCapabilities(ctx, actor.accountId) : []} : {}),
            auth_method: actor.authMethod, authenticated: actor.authMethod === 'registered_face',
            profile_scope: actor.authMethod === 'registered_face' ? 'registered_face_profile' : 'anonymous_enrollment',
            ...(actor.authMethod === 'registered_face' && profile ? { profile_id: profile.id, profile_revision: profile.revision } : {}) });
    }
    if (request.method === 'POST' && path === '/auth/session/refresh/cancel')
        return cancelRefreshDelivery(await jsonBody(request,1024),ctx);
    if (request.method === 'POST' && path === '/auth/session/refresh') {
        const body = await jsonBody(request, 1024);
        if (body.protocol !== undefined || body.rotation_key !== undefined || body.delivery_secret !== undefined)
            return refreshWithDelivery(body, ctx);
        if (typeof body.refresh_token !== 'string' || !/^lvs_[A-Za-z0-9_-]{43}$/.test(body.refresh_token) || Object.keys(body).some(key => key !== 'refresh_token'))
            throw new ApiError(401, 'refresh_invalid');
        const hash = await digest(body.refresh_token);
        const old = (await ctx.db.one<SessionRow>('SELECT * FROM sessions WHERE refresh_hash=?', hash));
        const account = old && (await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?', old.account_id));
        if (!old || !account || old.refresh_consumed_at !== null)
            throw new ApiError(401, 'refresh_invalid');
        const actor = actorForSession(old, account);
        (await assertRefreshActor(actor, ctx, true));
        const prepared = await prepareSession({ accountId: actor.accountId, roles: actor.roles,
            authEpoch: actor.authEpoch, authMethod: old.auth_method, profileRevision: old.face_profile_revision ?? undefined,
            profileEpoch: old.face_profile_epoch ?? undefined, consentId: old.face_consent_id ?? undefined,
            deviceId: old.device_id ?? undefined, deviceRevision: old.device_revision ?? undefined }, ctx);
        (await ctx.db.transaction(async () => {
            (await assertRefreshActor(actor, ctx, true));
            const current = (await ctx.db.one<SessionRow>('SELECT * FROM sessions WHERE id=? AND refresh_hash=?', old.id, hash));
            if (!current || current.refresh_consumed_at !== null)
                throw new ApiError(401, 'refresh_invalid');
            (await ctx.db.run('UPDATE sessions SET revoked_at=?,refresh_consumed_at=? WHERE id=?', ctx.now(), ctx.now(), old.id));
            (await insertPreparedSession(prepared, ctx, true));
        }));
        return ok(prepared.credentials);
    }
    if (request.method === 'POST' && path === '/auth/logout') {
        const actor = await authenticate(request, ctx);
        (await ctx.db.transaction(async restore => {
            await retireCurrentAppSession(actor, ctx, restore);
        }));
        // The local revocation is already durable. Managed cleanup runs outside
        // its transaction and remains explicitly pending if GoTrue is unavailable.
        if(ctx.productSchema===19)await maintainManagedAuth(ctx, 8, actor.accountId);
        return ok({ status: 'logged_out' });
    }
    return null;
}
