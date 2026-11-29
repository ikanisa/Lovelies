import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { startHarness } from './product-harness.mjs';
import { startManagedAuthHTTPFixture } from './managed-auth-http-fixture.mjs';
import { SupabaseManagedAuth } from '../src/managed-auth-provider.ts';
import { assertManagedAccountRetired, maintainManagedAuth, retireManagedAccount,
    validateManagedAuthConfiguration } from '../src/managed-auth.ts';
import { stable } from '../src/types.ts';

async function fixture(t) {
    const h = await startHarness({consumeQueue: false});
    const server = await startManagedAuthHTTPFixture(h.engine);
    t.after(async () => { await server.close(); await h.close(); });
    const real = new SupabaseManagedAuth(server.url, 'synthetic-anon', 'synthetic-service-role', fetch,
        {trustedHttpOrigins: [server.url]});
    const calls = [], faults = {}, key = randomBytes(32), incarnation = randomUUID();
    await h.engine.exec("SET lovelies.writer_protocol='2'");
    await h.db.run(`INSERT INTO restore_control(singleton,project_id,database_id,incarnation_id,checkpoint_revision,checkpoint_hash,journal_sequence,journal_hash)
        VALUES(1,'ltqfplqevxztlswlzexn',?,?,0,?,0,?)`, randomUUID(), incarnation, '0'.repeat(64), '0'.repeat(64));
    const provider = {
        signUp: () => assert.fail('account cleanup must never dispatch a signup'),
        refresh: () => assert.fail('account cleanup must never dispatch a refresh'),
        signOut: (token) => real.signOut(token),
        deleteUser: (id) => faults.otherProvider ? undefined : real.deleteUser(id),
        userExists: (id) => faults.otherProvider ? false : faults.falsePresence || real.userExists(id),
        signupCandidates: (...args) => real.signupCandidates(...args),
        ready: () => real.ready(),
    };
    h.env.MANAGED_AUTH = Object.fromEntries(Object.entries(provider).map(([name, run]) =>
        [name, (...args) => {
            assert.equal(h.db.inTransaction(), false, name+' must run outside the application SQL transaction');
            calls.push(name); return run(...args);
        }]));
    h.env.MANAGED_AUTH_ENCRYPTION_KEY = key.toString('base64url');
    return {h, real, key, incarnation, calls, faults};
}

// Restore the historical AES-GCM envelope independently of the current decrypter.
async function seedBinding(f) {
    const id = randomUUID(), account = randomUUID(), localSession = randomUUID(), at = f.h.app.now();
    const marker = createHash('sha256').update(randomBytes(32)).digest('hex');
    const tokens = await f.real.signUp(marker);
    const scope = { protocol: 'lovelies-managed-auth-custody-v1', id, account_id: account,
        incarnation_id: f.incarnation, auth_user_id: tokens.user_id, auth_session_id: tokens.session_id };
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', f.key, iv);
    cipher.setAAD(Buffer.from(stable(scope)));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens)), cipher.final(), cipher.getAuthTag()]).toString('base64url');
    await f.h.db.run('INSERT INTO accounts(id,name,created_at) VALUES(?,?,?)', account, 'Synthetic restore subject', at);
    await f.h.db.run(`INSERT INTO sessions(id,account_id,refresh_hash,expires_at,refresh_expires_at,auth_epoch,auth_method,created_at)
       VALUES(?,?,?,?,?,1,'anonymous',?)`, localSession, account, randomUUID(), at+600000, at+3600000, at);
    await f.h.db.run(`INSERT INTO managed_auth_bindings(id,account_id,local_session_id,incarnation_id,operation,state,creation_marker,auth_user_id,
       auth_session_id,ciphertext,iv,tokens_expires_at,created_at,updated_at,retire_after) VALUES(?,?,?,?,'signup','bound',?,?,?,?,?,?,?,?,?)`,
       id, account, localSession, f.incarnation, marker, tokens.user_id, tokens.session_id, ciphertext, iv.toString('base64url'), tokens.expires_at, at, at, at+3600000);
    const binding = () => f.h.db.one('SELECT * FROM managed_auth_bindings WHERE id=?', id);
    return {id, account, localSession, tokens, ciphertext, binding};
}

test('qualified recovery preserves live bindings and requires independent custody for positive public authentication', async t => {
    const f = await fixture(t), seeded = await seedBinding(f);
    assert.deepEqual(await maintainManagedAuth(f.h.app), {retired: 0, unresolved: 0});
    const result = await f.h.json('/auth/anonymous', {body:{}}, 503);
    assert.equal(result.error.code, 'independent_managed_auth_custody_required');
    assert.equal((await seeded.binding()).state, 'bound');
    assert.deepEqual(f.calls, []);
    assert.equal((await f.h.db.one('SELECT count(*) n FROM accounts')).n, 1);
});

test('provider absence cannot retire a physically present identity and physical absence alone cannot clear retained custody', async t => {
    const f = await fixture(t);
    for (const [name, change] of [
        ['missing session', row => f.h.engine.query('DELETE FROM auth.sessions WHERE id=$1',[row.tokens.session_id])],
        ['banned user', row => f.h.engine.query('UPDATE auth.users SET banned_until=$1 WHERE id=$2',[new Date(Date.now()+3600000),row.tokens.user_id])],
        ['soft-deleted user', row => f.h.engine.query('UPDATE auth.users SET deleted_at=$1 WHERE id=$2',[new Date(),row.tokens.user_id])],
    ]) await t.test(name, async () => {
        const s = await seedBinding(f); await change(s);
        assert.equal((await f.h.db.one('SELECT managed_auth_session_current(?,?,?) AS current',s.tokens.user_id,s.tokens.session_id,f.h.app.now())).current, false);
        let authorized = 0;
        const retire = () => retireManagedAccount(f.h.app,s.account,async () => { authorized++; });
        f.faults.otherProvider = true;
        await assert.rejects(retire,{code:'managed_auth_account_cleanup_required'});
        assert.equal((await s.binding()).ciphertext, s.ciphertext);
        assert.equal((await f.h.db.one('SELECT managed_auth_user_absent(?) AS absent',s.tokens.user_id)).absent, false);
        f.faults.otherProvider = false; f.faults.falsePresence = true;
        await assert.rejects(retire,{code:'managed_auth_account_cleanup_required'});
        assert.equal((await s.binding()).user_deleted_at, null);
        assert.equal((await f.h.db.one('SELECT managed_auth_user_absent(?) AS absent',s.tokens.user_id)).absent, true);
        f.faults.falsePresence = false;
        await retire(); await assertManagedAccountRetired(f.h.app,s.account);
        const row = await s.binding();
        assert.equal(authorized, 3); assert.equal(row.state,'retired'); assert.equal(row.ciphertext,null);
        assert.equal(row.iv,null); assert.ok(row.user_deleted_at); assert.ok(row.logout_verified_at);
    });
});

test('uncertain signup can be reconciled only for retirement and cannot manufacture app authority', async t => {
    const f = await fixture(t), marker = createHash('sha256').update(randomBytes(32)).digest('hex');
    const account = randomUUID(), id = randomUUID(), createdAt = f.h.app.now();
    await f.real.signUp(marker);
    await f.h.db.run(`INSERT INTO managed_auth_bindings(id,account_id,incarnation_id,operation,state,creation_marker,created_at,updated_at,retire_after)
        VALUES(?,?,?,'signup','ambiguous',?,?,?,?)`,id,account,f.incarnation,marker,createdAt,createdAt,createdAt+60000);
    f.h.app.now = () => createdAt+61000;
    await assert.rejects(() => assertManagedAccountRetired(f.h.app,account),{code:'managed_auth_account_cleanup_required'});
    assert.deepEqual(await maintainManagedAuth(f.h.app),{retired:1,unresolved:0});
    assert.deepEqual(f.calls,['signupCandidates','deleteUser','userExists']);
    await assertManagedAccountRetired(f.h.app,account);
    assert.equal(await f.h.db.one('SELECT id FROM accounts WHERE id=?',account),null);
    assert.equal(await f.h.db.one('SELECT id FROM sessions WHERE account_id=?',account),null);
});

test('a missing provider, a failed erasure guard or an existing SQL transaction preserves outstanding custody', async t => {
    const f = await fixture(t), s = await seedBinding(f);
    await assert.rejects(() => retireManagedAccount(f.h.app,s.account,async () => { throw Error('hold_changed'); }),/hold_changed/);
    assert.equal((await s.binding()).state,'bound');
    await assert.rejects(() => f.h.db.transaction(() => maintainManagedAuth(f.h.app)),{code:'managed_auth_transaction_boundary'});
    f.h.env.AUTH_SIGNING_SECRET = 'a'.repeat(32);
    f.h.env.MANAGED_AUTH_ENCRYPTION_KEY = Buffer.from(f.h.env.AUTH_SIGNING_SECRET).toString('base64url');
    await assert.rejects(() => validateManagedAuthConfiguration(f.h.app),{code:'managed_auth_encryption_configuration'});
    delete f.h.env.MANAGED_AUTH;
    await assert.rejects(() => validateManagedAuthConfiguration(f.h.app),{code:'managed_auth_configuration_required'});
    delete f.h.env.MANAGED_AUTH_ENCRYPTION_KEY;
    await assert.rejects(() => retireManagedAccount(f.h.app,s.account,async () => {}),{code:'managed_auth_account_cleanup_required'});
    assert.deepEqual(await maintainManagedAuth(f.h.app),{retired:0,unresolved:1});
    assert.deepEqual(f.calls,[]);
});
