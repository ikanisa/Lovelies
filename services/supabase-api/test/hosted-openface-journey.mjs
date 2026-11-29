/** One disposable Lovelies enrollment, returning sign-in, then signed withdrawal.
 * Run explicitly with Node's --experimental-transform-types. --fixtures points to
 * OpenFace/tools/still_runtime/fixtures; only the two pinned mannequin JPEGs pass.
 * Local handler: --server-env <private dotenv> [--service-binding http://127.0.0.1:<port>].
 * Hosted handler: --lovelies-api <project staging function URL> --policy <published version>.
 * TEST_DATABASE_URL optionally selects a loopback PostgreSQL server, using its own new DB.
 */
import {readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {sign, sha256, encode, startHarness} from './runtime-harness.mjs';
import {HostedOpenFaceClient} from '../src/hosted-openface-client.ts';
import {maintainHostedFaces} from '../src/hosted-face-database.ts';

const FIXTURES = [
  ['mannequin.jpg', 'ad650b10b168f75a2f99fdf300ac034ba6f4f8c64b31ba06c56af308e9ea2e8c'],
  ['mannequin-returning.jpg', '08ba23e54e17c01282fda0c43319dd225949b2451a16709ce5a34d9f8ebc9a07'],
];
const STAGING_ORIGIN = 'https://openface-engine-staging.ikanisa.workers.dev';
const PRIVATE_FIELDS = new Set(['subject', 'embedding', 'fingerprint', 'grant', 'face_record', 'device_public_jwk']);
const KNOWN_ERRORS = new Set(['authentication_required','bad_token','session_revoked','face_not_recognized',
  'hosted_face_unavailable','face_already_enrolled','challenge_unavailable','invalid_token','face_capture_rejected',
  'photo_policy_unavailable','restore_reconciliation_required','restore_quarantined','restore_journal_unavailable','explicit_auth_consent_required','face_rate_limited',
  'face_attempt_limit','internal_error','rate_limit_exceeded','face_profile_scope_invalid','face_authentication_restricted']);
class JourneyError extends Error {}
function check(condition, code) { if (!condition) throw new JourneyError(code); }
function validToken(value) { return typeof value === 'string' && value.length >= 32; }
function containsPrivateField(value) {
  return value !== null && typeof value === 'object' && Object.entries(value).some(([key, nested]) =>
    PRIVATE_FIELDS.has(key) || containsPrivateField(nested));
}
function jsonClient(request) {
  return async function call(step, path, options, expected = 200) {
    const reply = await request(path, options);
    const result = await reply.json().catch(() => null);
    const code = result?.error?.code;
    check(reply.status === expected, `${step}_http_${reply.status}_${KNOWN_ERRORS.has(code) ? code : 'unexpected'}`);
    check(result && typeof result === 'object' && !Array.isArray(result), `${step}_invalid_json`);
    check(!containsPrivateField(result), `${step}_exposed_engine_fields`);
    return result;
  };
}
async function photos(directory) {
  check(typeof directory === 'string', 'fixtures_directory_required');
  return Promise.all(FIXTURES.map(async ([name, hash]) => {
    const bytes = await readFile(join(directory, name));
    check(await sha256(bytes) === hash, 'synthetic_fixture_hash_mismatch');
    return {bytes, hash};
  }));
}
async function config(file) {
  check(typeof file === 'string', 'private_server_env_required');
  const mode = await stat(file);
  check(mode.isFile() && (mode.mode & 0o077) === 0, 'server_env_must_be_owner_only');
  const allowed = new Set(['LOVELIES_OPENFACE_URL','LOVELIES_OPENFACE_AUTH_KEY','LOVELIES_OPENFACE_ADMIN_KEY','FACE_AUTH_POLICY_VERSION']);
  const values = new Map();
  for (const line of (await readFile(file, 'utf8')).split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const m = /^([A-Z_]+)=([^\s]+)$/.exec(line);
    check(m && allowed.has(m[1]) && !values.has(m[1]), 'invalid_staging_env');
    values.set(m[1], m[2]);
  }
  check(values.size === allowed.size && values.get('LOVELIES_OPENFACE_URL') === STAGING_ORIGIN, 'incorrect_staging_target');
  return Object.fromEntries(values);
}
function serviceFetch(endpoint) {
  if (endpoint === undefined) return fetch;
  const target = new URL(endpoint);
  check(target.protocol === 'http:' && target.hostname === '127.0.0.1' && target.port &&
    target.pathname === '/' && !(target.username || target.password || target.search || target.hash), 'invalid_loopback_service_binding');
  return async request => {
    const source = new URL(request.url);
    check(source.origin === STAGING_ORIGIN && source.pathname.startsWith('/v1/apps/lovelies/') &&
      !source.search && !source.hash, 'unexpected_engine_request');
    return fetch(new URL(source.pathname, target), {method:request.method, headers:request.headers,
      body:request.body, duplex:'half', signal:request.signal, redirect:'error'});
  };
}
function deployedClient(origin) {
  const base = new URL(origin);
  check(base.origin === 'https://ltqfplqevxztlswlzexn.supabase.co' &&
    /^\/functions\/v1\/lovelies-[a-z0-9-]+-staging\/?$/.test(base.pathname) &&
    !(base.username || base.password || base.search || base.hash), 'dedicated_lovelies_staging_function_required');
  const prefix = base.href.replace(/\/$/,'');
  const ticket = process.env.LOVELIES_OPENFACE_PILOT_ACCESS;
  check(typeof ticket === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(ticket), 'pilot_access_required');
  return (path, {method, token, body, raw, headers = {}} = {}) => fetch(prefix + path, {
    method:method ?? (raw === undefined && body === undefined ? 'GET' : 'POST'),
    headers:{'X-Lovelies-Pilot-Access':ticket, ...(body === undefined ? {} : {'Content-Type':'application/json'}),
      ...(token ? {Authorization:'Bearer ' + token} : {}), ...headers},
    body:body === undefined ? raw : JSON.stringify(body), redirect:'error', signal:AbortSignal.timeout(90_000),
  });
}
async function device() {
  const keys = await crypto.subtle.generateKey({name:'ECDSA', namedCurve:'P-256'}, false, ['sign','verify']);
  return {public:await crypto.subtle.exportKey('jwk',keys.publicKey), private:keys.privateKey};
}
async function capture(call, purpose, guest, key, image, policy, onChallenge, expected = 200) {
  const route = '/auth/face/' + purpose;
  const challenge = await call(purpose+'_challenge', route+'/challenge', {token:guest.access_token, body:{
    device_public_jwk:key.public, consent:{purpose:'face_authentication',policy_version:policy,granted:true},
  }}, 201);
  check(challenge.protocol === 'lovelies-hosted-face-v1' && challenge.purpose === purpose &&
    challenge.required_captures === 1 && challenge.maximum_capture_bytes === 4 * 1024 * 1024 &&
    challenge.policy_version === policy && challenge.device_proof?.protocol === 'lovelies-hosted-face-device-v1' &&
    challenge.device_proof?.purpose === purpose && challenge.device_proof?.challenge_id === challenge.challenge_id &&
    challenge.device_proof?.guest_account_id === guest.account_id && typeof challenge.device_proof?.guest_session_id === 'string' &&
    challenge.device_proof?.nonce === challenge.nonce && challenge.device_proof?.policy_version === policy &&
    Date.parse(challenge.expires_at) > Date.now(), purpose+'_challenge_binding_invalid');
  onChallenge?.(challenge.challenge_id);
  const signature = await sign(key.private, {...challenge.device_proof,step:'complete',capture_sha256:image.hash,
    mime:'image/jpeg',byte_size:image.bytes.length});
  return call(purpose+'_complete', route+'/'+challenge.challenge_id+'/complete', {token:guest.access_token,raw:image.bytes,
    headers:{'Content-Type':'image/jpeg','X-Lovelies-Capture-SHA256':image.hash,'X-Lovelies-Capture-Bytes':String(image.bytes.length),
      'X-Lovelies-Device-Signature':signature}}, expected);
}
async function checkProfile(call, session) {
  check(session.auth_method === 'registered_face' && session.token_type === 'Bearer' && validToken(session.access_token) &&
    validToken(session.refresh_token) && typeof session.profile_id === 'string' && typeof session.profile_revision === 'string' &&
    typeof session.device_id === 'string', 'registered_credentials_invalid');
  const me = await call('registered_profile','/me',{token:session.access_token});
  check(me.authenticated === true && me.auth_method === 'registered_face' && me.user_id === session.account_id &&
    me.profile_id === session.profile_id && me.profile_revision === session.profile_revision, 'registered_profile_binding_invalid');
}
async function withdraw(call, session, key) {
  const owner = {account_id:session.account_id, device_id:session.device_id, control_key:'lfl_'+encode(crypto.getRandomValues(new Uint8Array(32)))};
  async function signed(step, fields) {
    const body = {...owner,...fields};
    return {...body, device_signature:await sign(key.private, {protocol:'lovelies-face-profile-device-v1',step,...body})};
  }
  const control = await call('profile_control','/auth/face/profile/control',{token:session.access_token,
    body:await signed('control',{control_operation_key:crypto.randomUUID()})},201);
  const result = await call('profile_withdrawal','/auth/face/profile/action',{body:await signed('action',{
    request_nonce:crypto.randomUUID(), request_expires_at:Date.now()+45_000, operation_key:crypto.randomUUID(),
    expected_version:control.version, action:'withdraw_authentication',
  })});
  check(result.operation?.state === 'applied' && result.operation?.action === 'withdraw_authentication','withdrawal_not_applied');
}
async function run() {
  const {values} = parseArgs({options:{fixtures:{type:'string'},'server-env':{type:'string'},
    'service-binding':{type:'string'},'lovelies-api':{type:'string'},policy:{type:'string'},'recover-fixture':{type:'boolean'}}});
  const [enrollment, returning] = await photos(values.fixtures);
  const external = values['lovelies-api'] !== undefined;
  let h, adapter, call, policy, enrollmentId, guest, registered, registeredDevice, cleaned = false;
  try {
    if (external) {
      check(!values['server-env'] && !values['service-binding'],'remote_client_must_not_receive_broker_credentials');
      policy = values.policy;
      call = jsonClient(deployedClient(values['lovelies-api']));
    } else {
      check(values.policy === undefined,'local_policy_must_come_from_server_env');
      const vars = await config(values['server-env']);
      policy = vars.FACE_AUTH_POLICY_VERSION;
      adapter = new HostedOpenFaceClient(STAGING_ORIGIN,vars.LOVELIES_OPENFACE_AUTH_KEY,vars.LOVELIES_OPENFACE_ADMIN_KEY,
        serviceFetch(values['service-binding']));
      h = await startHarness({vars:{HOSTED_OPENFACE:adapter,FACE_AUTH_POLICY_VERSION:policy},consumeQueue:false});
      await h.engine.exec(await readFile(new URL('../../../supabase/operations/20261129120000_lovelies_hosted_openface.sql',import.meta.url),'utf8'));
      call = jsonClient(h.request);
    }
    check(typeof policy === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(policy),'consent_policy_required');
    const currentPolicy = await call('published_notice', '/auth/face/hosted/policy', {});
    check(currentPolicy.policy_version === policy && currentPolicy.required_captures === 1 &&
      currentPolicy.liveness_required === false, 'hosted_policy_changed');
    async function anonymous() {
      const value = await call('anonymous','/auth/anonymous',{body:{}},201);
      check(value.auth_method === 'anonymous' && typeof value.account_id === 'string' && validToken(value.access_token),'anonymous_session_invalid');
      return value;
    }
    guest = await anonymous();
    if (values['recover-fixture']) {
      check(external, 'staging_recovery_only');
      const recoveryDevice = await device();
      const existing = await capture(call,'identify',guest,recoveryDevice,returning,policy);
      await checkProfile(call,existing);
      await withdraw(call,existing,recoveryDevice);
      await call('withdrawal_revokes_recovered_session','/me',{token:existing.access_token},401);
      return {status:'passed',operation:'recovered_and_withdrew_pinned_pilot_identity'};
    }
    await call('adult_audience','/me/audience',{method:'PUT',token:guest.access_token,body:{
      age_band:'18_plus',policy_version:'audience-2026-10-24-v1',expected_version:0,operation_key:crypto.randomUUID(),
    }});
    registeredDevice = await device();
    registered = await capture(call,'enroll',guest,registeredDevice,enrollment,policy,id => {enrollmentId=id;});
    await checkProfile(call,registered);
    const name = 'Lovelies pilot ' + crypto.randomUUID().slice(0,8);
    await call('save_profile_name','/me/profile',{method:'PATCH',token:registered.access_token,body:{name,operation_key:crypto.randomUUID()}});
    const originalEntitlements = await call('original_entitlements','/me/entitlements',{token:registered.access_token});
    check(registered.account_id === guest.account_id,'signup_changed_account');
    const cleanGuest = await anonymous(), returningDevice = await device();
    check(cleanGuest.account_id !== registered.account_id && cleanGuest.access_token !== registered.access_token &&
      returningDevice.public.x !== registeredDevice.public.x,'new_install_isolation_failed');
    const restored = await capture(call,'identify',cleanGuest,returningDevice,returning,policy);
    await checkProfile(call,restored);
    const profile = await call('restored_profile_details','/me/profile',{token:restored.access_token});
    check(profile.name === name && profile.user_id === registered.account_id,'profile_details_changed');
    const sameEntitlements = await call('returning_entitlements','/me/entitlements',{token:restored.access_token});
    check(JSON.stringify(registered.roles) === JSON.stringify(restored.roles) &&
      JSON.stringify(originalEntitlements) === JSON.stringify(sameEntitlements),'account_entitlements_changed');
    const refreshed = await call('refresh_returning_session','/auth/session/refresh',{body:{refresh_token:restored.refresh_token}});
    check(refreshed.account_id === registered.account_id && validToken(refreshed.access_token), 'refresh_changed_account');
    check(restored.account_id === registered.account_id && restored.profile_id === registered.profile_id &&
      restored.profile_revision === registered.profile_revision && restored.device_id !== registered.device_id &&
      restored.access_token !== registered.access_token && restored.refresh_token !== registered.refresh_token, 'return_did_not_restore_original_profile');
    await call('old_anon_rejected','/me',{token:cleanGuest.access_token},401);
    await withdraw(call,{...restored,access_token:refreshed.access_token},returningDevice);
    cleaned = true;
    if (h) await maintainHostedFaces(h.app);
    await call('withdrawn_session_rejected','/me',{token:refreshed.access_token},401);
    const fresh = await anonymous();
    const absent = await capture(call,'identify',fresh,await device(),returning,policy,undefined,401);
    check(absent.error?.code === 'face_not_recognized','withdrawn_profile_error_invalid');
    if (adapter) {
      let absentInEngine = false;
      try { await adapter.identify({bytes:returning.bytes,contentType:'image/jpeg',attempt:crypto.randomUUID()}); }
      catch (error) { absentInEngine = error?.code === 'face_not_recognized'; }
      check(absentInEngine,'engine_withdrawal_unconfirmed');
    }
    return {supabase_api:external?'staging_edge':'normal_local_handler',
      postgres:external?'hosted':(h.databaseUrl?'loopback_postgres':'embedded_postgres'),
      cloudflare_transport:external?'hosted_server':(values['service-binding']?'worker_service_binding':'direct_https'),
      input:'two_hash_pinned_mannequin_captures',signup:'one_signed_capture',returning:'new_guest_new_key_one_signed_capture',
      original_account_profile_and_revision:true,saved_profile_name_restored:true,same_roles_and_entitlements:true,returning_session_refreshed:true,new_device_and_session:true,old_guest_revoked:true,
      signed_owner_withdrawal:true,withdrawn_session_rejected:true,withdrawn_return_denied:true,
      ...(adapter?{engine_subject_absence_proved:true}:{}),status:'passed'};
  } finally {
    try {
      if (!cleaned && registered && registeredDevice) await withdraw(call,registered,registeredDevice);
    } finally {
      if (h) {
        try {
          if (enrollmentId && guest) {
            // Compensate only the subject allocated to this run’s challenge. A duplicate signup cannot select a prior profile.
            const row = await h.db.one("SELECT subject,status FROM hosted_face_enrollments WHERE tenant='lovelies' AND challenge_id=?",enrollmentId);
            if (row && row.subject && row.status !== 'retired') await adapter.withdraw(row.subject, crypto.randomUUID());
            if (row && row.status !== 'retired') await adapter.cancelEnrollment(enrollmentId);
          }
        } finally { await h.close(); }
      }
    }
  }
}
try { console.log(JSON.stringify(await run())); }
catch (error) { console.error(JSON.stringify({status:'failed',step:error instanceof JourneyError?error.message:'host_or_runtime_error'})); process.exitCode=1; }
