#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { canonical, exact, GENESIS_HASH, PROJECT_ID, PROTOCOL, sha256, uuidPattern } from '../src/journal.mjs';
import { validateMarker } from '../src/operations.mjs';

function expect(condition, code) {
  if (!condition) throw new Error(code);
}

/** Output contains public operational metadata only. Never surface an upstream error body. */
function httpsClient(origin, ca) {
  return (path, credential, body) => new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    let timer;
    const request = https.request(new URL(path, origin), {
      ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', method: bytes ? 'POST' : 'GET',
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'X-Lovelies-Writer-Protocol': 'lovelies-api-v15',
        ...(credential ? { Authorization: 'Bearer ' + credential } : {}),
        ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}) },
    }, response => {
      if (response.headers['content-encoding'] || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
        response.destroy(); reject(Error('unexpected_journal_response')); return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        if ((length += chunk.length) > 16384) { response.destroy(); return; }
        chunks.push(chunk);
      });
      response.once('aborted', () => reject(Error('journal_response_incomplete')));
      response.once('error', () => reject(Error('journal_response_incomplete')));
      response.once('end', () => {
        try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { reject(Error('unexpected_journal_response')); }
      });
    });
    timer = setTimeout(() => request.destroy(Error('journal_request_timed_out')), 12_000);
    request.once('close', () => clearTimeout(timer));
    request.once('error', () => reject(Error('trusted_journal_connection_failed')));
    request.end(bytes);
  });
}

const envelope = body => body?.project_id === PROJECT_ID && body.protocol === PROTOCOL;
const same = (left, right) => canonical(left) === canonical(right);
const genesis = { sequence: 0, hash: GENESIS_HASH };

export async function qualifyJournal(action, config, call) {
  const { runtime, bootstrap, health, databaseId, bootstrapId } = config;
  expect(['probe','bootstrap'].includes(action), 'journal_operator_action_invalid');
  const credentials = [runtime, health, ...(action === 'bootstrap' ? [bootstrap] : [])];
  expect(credentials.every(value => typeof value === 'string' && /^[!-~]{32,256}$/.test(value)) &&
    new Set(credentials).size === credentials.length, 'distinct_operator_credentials_required');
  if (action === 'bootstrap') expect(uuidPattern.test(databaseId) && uuidPattern.test(bootstrapId) && databaseId !== bootstrapId, 'invalid_sealed_genesis_ids');
  const [denied, healthy, head, current] = await Promise.all([
    call('/healthz', runtime), call('/healthz', health), call('/v1/head', runtime), call('/v1/control', runtime),
  ]);
  expect(denied.status === 401 && denied.body?.error === 'health_authentication_required' &&
    healthy.status === 200 && same(healthy.body, {status:'ok', schema_version:1}), 'private_journal_health_unverified');
  expect(head.status === 200 && envelope(head.body) && exact(head.body.head, ['sequence','hash']) &&
    Number.isSafeInteger(head.body.head.sequence) && head.body.head.sequence >= 0 &&
    /^[0-9a-f]{64}$/.test(head.body.head.hash) && (head.body.head.sequence !== 0 || head.body.head.hash === GENESIS_HASH), 'journal_head_unverified');
  const unbound = current.status === 409 && current.body?.error === 'control_uninitialized';
  expect(unbound || current.status === 200 && envelope(current.body) &&
    ['serving','pending','quarantined'].includes(current.body.control?.state), 'journal_control_unverified');
  const receipt = { protocol: PROTOCOL, project_id: PROJECT_ID, checked_at: new Date().toISOString(),
    custody_health: 'authenticated', runtime_denied_health: true, head: head.body.head,
    control_state: unbound ? 'uninitialized' : current.body.control.state };
  if (action === 'probe') return receipt;
  expect(same(head.body.head, genesis), 'journal_has_prior_restrictions');
  if (!unbound) {
    const before = current.body.control;
    expect(before.state === 'serving' && before.marker.database_id === databaseId && before.marker.checkpoint.revision === 0 &&
      same(before.marker.cursor, genesis) && before.pending_operation_id === null && before.recovery_generation_id === null,
      'journal_already_bound_or_advanced');
  }
  // Both authorization checks are side-effect free: GET cannot bootstrap and an empty payload cannot create a binding.
  const [adminRead, runtimeBootstrap] = await Promise.all([
    call('/v1/control', bootstrap), call('/v1/control/bootstrap', runtime, {}),
  ]);
  expect([adminRead, runtimeBootstrap].every(result =>
    result.status === 401 && result.body?.error === 'journal_authentication_required'), 'bootstrap_authority_not_separate');
  const bound = await call('/v1/control/bootstrap', bootstrap, { version:1, project_id:PROJECT_ID, database_id:databaseId, bootstrap_id:bootstrapId });
  expect(bound.status === 200 && envelope(bound.body), 'journal_binding_unconfirmed');
  const { binding, control } = bound.body;
  expect(exact(binding, ['version','project_id','database_id','bootstrap_id','initial_marker','created_at','binding_hash']) &&
    binding.version === 1 && binding.project_id === PROJECT_ID && binding.database_id === databaseId &&
    binding.bootstrap_id === bootstrapId && Number.isSafeInteger(binding.created_at) && binding.created_at > 0, 'journal_binding_invalid');
  const marker = validateMarker(binding.initial_marker);
  const { binding_hash, ...content } = binding;
  expect(marker.database_id === databaseId && marker.checkpoint.revision === 0 && same(marker.cursor, genesis) &&
    binding_hash === await sha256(canonical(content)) &&
    marker.checkpoint.hash === await sha256(canonical({ protocol: PROTOCOL, kind: 'database-bootstrap-v1',
      project_id: PROJECT_ID, database_id: databaseId, bootstrap_id: bootstrapId, incarnation_id: marker.incarnation_id, cursor: genesis })) &&
    control?.state === 'serving' && control.pending_operation_id === null && control.recovery_generation_id === null &&
    same(control.marker, marker), 'journal_genesis_invalid');
  const readback = await call('/v1/control', runtime);
  expect(readback.status === 200 && envelope(readback.body) && same(readback.body.control, control), 'journal_genesis_readback_failed');
  const admitted = await call('/v1/admission', runtime, {version:1, project_id:PROJECT_ID, marker});
  expect(admitted.status === 200 && admitted.body?.admitted === true && same(admitted.body.control, control), 'journal_genesis_admission_failed');
  return { ...receipt, control_state: 'serving', marker, binding_hash, binding_created_at: new Date(binding.created_at).toISOString(),
    database_id: databaseId, bootstrap_id: bootstrapId, admission_readback: true, primary_database_changed: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const action = process.argv[2], env = process.env;
    const origin = new URL(env.CUSTODY_SERVICE_ORIGIN);
    expect(process.argv.length === 3 && origin.protocol === 'https:' && origin.pathname === '/' && !origin.search &&
      !origin.hash && !origin.username && !origin.password && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'invalid_journal_operator_origin');
    const ca = env.CUSTODY_TLS_CA_FILE ? await readFile(env.CUSTODY_TLS_CA_FILE, 'utf8') : undefined;
    if (ca) expect(ca.includes('-----BEGIN CERTIFICATE-----') && !ca.includes('PRIVATE KEY'), 'invalid_journal_operator_ca');
    const result = await qualifyJournal(action, { runtime: env.RESTORE_JOURNAL_TOKEN, bootstrap: env.RESTORE_JOURNAL_BOOTSTRAP_TOKEN,
      health: env.CUSTODY_HEALTH_TOKEN, databaseId: env.RESTORE_DATABASE_ID, bootstrapId: env.RESTORE_BOOTSTRAP_ID }, httpsClient(origin, ca));
    process.stdout.write(JSON.stringify({ origin:origin.origin, ...result }, null, 2) + '\n');
  } catch (error) {
    const code = /^[a-z_]+$/.test(error?.message ?? '') ? error.message : 'journal_operator_failed';
    process.stderr.write(code + '\n'); process.exitCode = 1;
  }
}
