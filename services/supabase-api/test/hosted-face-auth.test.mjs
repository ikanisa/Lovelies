import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ApiError } from '../src/types.ts';
import { captureProofs, deviceEnvelope, enroll, faceVerifierFixture, fixturePng, sha256, sign, startHarness } from './runtime-harness.mjs';

const extension = new URL('../../../supabase/operations/20261129120000_lovelies_hosted_openface.sql', import.meta.url);
const consent = { purpose: 'face_authentication', granted: true, policy_version: 'face-policy-fixture-v1' };
const marker = 'ofr1.fixture.1.AAAAAAAAAAAAAAAA.c2VhbGVk';
const makeKey = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

function engine() {
    const grants = new Map(), subjects = new Map();
    const issue = (kind, originalAttempt, subject) => {
        const grant = crypto.randomUUID();
        grants.set(grant, { kind, originalAttempt, subject });
        return { subject, grant, expiresAt: Math.ceil(Date.now() / 1000) + 60 };
    };
    return {
        app: 'lovelies', calls: [], captures: [], onExchange: null, unknownSubject: false,
        async enroll(input) {
            this.calls.push('enroll');
            assert.equal(input.consent, consent.policy_version);
            const key = await sha256(input.bytes);
            this.captures.push(key);
            if (subjects.has(key)) throw new ApiError(409, 'face_already_enrolled');
            const subject = crypto.randomUUID();
            subjects.set(key, subject);
            return { ...issue('enroll', input.attempt, subject), faceRecord: marker };
        },
        async identify(input) {
            this.calls.push('identify');
            const subject = this.unknownSubject ? crypto.randomUUID() : subjects.get(await sha256(input.bytes));
            if (!subject) throw new ApiError(401, 'face_not_recognized');
            return issue('identify', input.attempt, subject);
        },
        async exchange(input) {
            this.calls.push('exchange:' + input.kind);
            assert.notEqual(input.attempt, input.originalAttempt);
            assert.deepEqual(grants.get(input.grant), { subject: input.subject, kind: input.kind, originalAttempt: input.originalAttempt });
            grants.delete(input.grant);
            await this.onExchange?.(input);
        },
        async withdraw(subject) {
            this.calls.push('withdraw');
            for (const [key, value] of subjects) if (value === subject) subjects.delete(key);
        },
        async cancelEnrollment() { this.calls.push('cancel'); },
    };
}

async function harness(t, provider, legacyVerifier) {
    const h = await startHarness({ vars: { HOSTED_OPENFACE: provider }, faceVerifier: legacyVerifier, consumeQueue: false });
    t.after(() => h.close());
    await h.engine.exec(await readFile(extension, 'utf8'));
    return h;
}

async function start(h, purpose, guest, key = null) {
    key ??= await makeKey();
    const body = { consent, device_public_jwk: await crypto.subtle.exportKey('jwk', key.publicKey) };
    const challenge = await h.json('/auth/face/' + purpose + '/challenge', { token: guest.access_token, body }, 201);
    assert.equal(challenge.required_captures, 1);
    assert.equal(challenge.device_proof.guest_account_id, guest.account_id);
    return { guest, key, challenge, path: '/auth/face/' + purpose + '/' + challenge.challenge_id + '/complete' };
}

async function signed(attempt, image) {
    const fingerprint = await sha256(image);
    const signature = await sign(attempt.key.privateKey, { ...attempt.challenge.device_proof, step: 'complete',
        capture_sha256: fingerprint, byte_size: image.length, mime: 'image/png' });
    return { token: attempt.guest.access_token, raw: image, headers: { 'content-type': 'image/png',
        'x-lovelies-device-signature': signature, 'x-lovelies-capture-bytes': String(image.length),
        'x-lovelies-capture-sha256': fingerprint } };
}

async function oneStillSignup(h, label) {
    const image = fixturePng(label);
    const guest = await h.anonymous({ adult: true });
    const attempt = await start(h, 'enroll', guest);
    const credentials = await h.json(attempt.path, await signed(attempt, image));
    return { image, guest, credentials };
}

test('one signed still upgrades a real guest, then a pristine client signs into the same current account and refreshes', async t => {
    const provider = engine(), h = await harness(t, provider);
    const { image, guest, credentials } = await oneStillSignup(h, 'hosted-main');
    assert.deepEqual(provider.calls, ['enroll', 'exchange:enroll']);
    assert.equal(credentials.account_id, guest.account_id);
    assert.equal(credentials.auth_method, 'registered_face');
    assert.equal(credentials.model_id, 'openface-hosted-auth-v1');
    assert.equal(h.env.PHOTOS.rows.size + h.env.QUARANTINE.rows.size, 0);
    const [link] = await h.storage.exec("SELECT * FROM hosted_face_enrollments WHERE status='active'");
    assert.equal(link.face_record, marker);
    assert.equal(link.account_id, credentials.account_id);
    for (const privateValue of [marker, link.subject]) assert.ok(!JSON.stringify(credentials).includes(privateValue));
    await h.json('/me', { token: guest.access_token }, 401);
    await h.storage.exec('UPDATE accounts SET name=? WHERE id=?', 'Original fixture account', guest.account_id);
    const before = await h.json('/me/entitlements', { token: credentials.access_token });
    const newGuest = await h.anonymous();
    assert.notEqual(newGuest.account_id, guest.account_id);
    const returning = await start(h, 'identify', newGuest);
    const fields = await signed(returning, image);
    const result = await h.json(returning.path, fields);
    assert.equal(result.account_id, credentials.account_id);
    assert.equal(result.profile_id, credentials.profile_id);
    assert.equal(result.profile_revision, credentials.profile_revision);
    assert.notEqual(result.device_id, credentials.device_id);
    assert.deepEqual(result.roles, credentials.roles);
    assert.deepEqual(await h.json('/me/entitlements', { token: result.access_token }), before);
    const me = await h.json('/me', { token: result.access_token });
    assert.equal(me.user_id, credentials.account_id);
    assert.equal(me.name, 'Original fixture account');
    await h.json('/me', { token: newGuest.access_token }, 401);
    const refreshed = await h.json('/auth/session/refresh', { body: { refresh_token: result.refresh_token } });
    assert.equal((await h.json('/me', { token: refreshed.access_token })).user_id, credentials.account_id);
    assert.equal((await h.request(returning.path, fields)).ok, false);
    assert.equal(provider.calls.filter(call => call === 'identify').length, 1);
    const prefs = await h.json('/me/photo-preferences', { token: refreshed.access_token,
        body: { photo_matching_consent: true, receive_matches: true, policy_version: 'photo-policy-fixture-v1',
            operation_key: crypto.randomUUID() } }, 409);
    assert.equal(prefs.error.code, 'photo_profile_required');
});

test('malformed scope, wrong signed capture, no-match and unmapped subjects cannot create sessions', async t => {
    const provider = engine(), h = await harness(t, provider);
    const guest = await h.anonymous(), key = await makeKey();
    const device_public_jwk = await crypto.subtle.exportKey('jwk', key.publicKey);
    await h.json('/auth/face/enroll/challenge', { token: guest.access_token, body: { consent, device_public_jwk } }, 403);
    await h.json('/auth/face/identify/challenge', { token: guest.access_token, body: {
        consent: { ...consent, purpose: 'photo_matching' }, device_public_jwk } }, 400);
    await h.json('/auth/face/identify/challenge', { token: guest.access_token, body: { consent, device_public_jwk, account_id: crypto.randomUUID() } }, 400);
    const attempt = await start(h, 'identify', guest, key), image = fixturePng('no-enrollment');
    const options = await signed(attempt, image);
    await h.json(attempt.path, { ...options, raw: fixturePng('no-enrollmenx') }, 400);
    assert.deepEqual(provider.calls, []);
    const failure = { error: { code: 'face_not_recognized' } };
    assert.deepEqual(await h.json(attempt.path, options, 401), failure);
    await h.json(attempt.path, options, 409);
    provider.unknownSubject = true;
    const unknown = await start(h, 'identify', guest, key);
    assert.deepEqual(await h.json(unknown.path, await signed(unknown, image), 401), failure);
    assert.deepEqual(provider.calls, ['identify', 'identify']);
    assert.equal((await h.storage.exec("SELECT count(*) n FROM sessions WHERE auth_method='registered_face'"))[0].n, 0);
});

test('concurrent completions dispatch once and eligibility changing during exchange prevents a Lovelies session', async t => {
    const provider = engine(), h = await harness(t, provider);
    const { image, credentials } = await oneStillSignup(h, 'concurrent');
    const attempt = await start(h, 'identify', await h.anonymous());
    const options = await signed(attempt, image);
    let entered, release;
    const inExchange = new Promise(resolve => { entered = resolve; }), resume = new Promise(resolve => { release = resolve; });
    provider.onExchange = async () => { entered(); await resume; };
    const completing = h.json(attempt.path, options, 401);
    await inExchange;
    try {
        await h.json(attempt.path, options, 409);
        await h.storage.exec("UPDATE account_audience SET status='suspended' WHERE account_id=?", credentials.account_id);
    } finally { release(); }
    assert.deepEqual(await completing, { error: { code: 'face_not_recognized' } });
    assert.equal(provider.calls.filter(call => call === 'identify').length, 1);
    assert.equal((await h.storage.exec("SELECT count(*) n FROM sessions WHERE auth_method='registered_face'"))[0].n, 1);
});

test('failed signup is compensable after exchange and the guest remains anonymous', async t => {
    const provider = engine(), h = await harness(t, provider);
    provider.onExchange = async () => { throw new ApiError(503, 'hosted_face_unavailable'); };
    const guest = await h.anonymous({ adult: true }), attempt = await start(h, 'enroll', guest);
    await h.json(attempt.path, await signed(attempt, fixturePng('lost-exchange')), 503);
    const [entry] = await h.storage.exec('SELECT * FROM hosted_face_enrollments');
    assert.equal(entry.status, 'retiring');
    assert.equal(entry.face_record, null);
    assert.equal(entry.account_id, null);
    assert.equal((await h.json('/me', { token: guest.access_token })).auth_method, 'anonymous');
    await h.alarm();
    assert.ok(provider.calls.includes('withdraw') && provider.calls.includes('cancel'));
    assert.equal((await h.storage.exec('SELECT count(*) n FROM face_profiles'))[0].n, 0);
});

test('verified legacy enrollment links its front capture; an existing legacy profile can explicitly link with its current key and session', async t => {
    const provider = engine(), verifiedManifest = [];
    const h = await harness(t, provider, async (envelope, form) => {
        if (envelope.required_captures === 3) verifiedManifest.push(envelope.capture_manifest);
        return faceVerifierFixture(envelope, form);
    });
    const automatic = await enroll(h);
    assert.equal(verifiedManifest[0].length, 3);
    assert.equal(provider.captures[0], verifiedManifest[0][0].sha256);
    assert.equal(automatic.accountId, (await h.storage.exec("SELECT account_id FROM hosted_face_enrollments WHERE status='active'"))[0].account_id);
    delete h.env.HOSTED_OPENFACE;
    const old = await enroll(h);
    const original = (await h.storage.exec('SELECT * FROM face_profiles WHERE account_id=?', old.accountId))[0];
    h.env.HOSTED_OPENFACE = provider;
    const challenge = await h.json('/auth/face/challenge', { body: { face_handle: old.faceHandle, device_id: old.deviceId } }, 201);
    const seed = 'explicit-legacy-link', image = fixturePng(seed + ':0');
    const regular = await captureProofs(h, challenge, old.keys.privateKey, { seed });
    await h.json('/auth/face/link/complete', { token: old.token, body: { ...regular, consent } }, 401);
    const device_signature = await sign(old.keys.privateKey, { ...deviceEnvelope(challenge), step: 'link_hosted', consent,
        capture_manifest: [{ index: 0, sha256: await sha256(image), byte_size: image.length, mime: 'image/png' }] });
    const linked = await h.json('/auth/face/link/complete', { token: old.token, body: { challenge_id: challenge.challenge_id, consent, device_signature } });
    assert.equal(linked.account_id, old.accountId);
    assert.deepEqual((await h.storage.exec('SELECT * FROM face_profiles WHERE account_id=?', old.accountId))[0], original);
    const returning = await start(h, 'identify', await h.anonymous());
    const result = await h.json(returning.path, await signed(returning, image));
    assert.equal(result.account_id, old.accountId);
    assert.equal(result.profile_id, original.id);
});
