import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { qualifyJournal } from '../operator/primary-genesis.mjs';
import { PRIMARY_ORIGIN } from '../src/primary-worker.mjs';
import { PROJECT_ID } from '../src/journal.mjs';
import { downloadReservationInput } from './download-issuance.fixture.mjs';
import { event } from './fixtures.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { Miniflare } = require('miniflare'), { build } = require('esbuild');
const header = 'lovelies-api-v15';
const keys = Object.fromEntries(['runtime','bootstrap','observer','health'].map(role => [role, randomUUID()+randomUUID()]));
const bindings = {SUPABASE_PROJECT_ID:PROJECT_ID, RESTORE_JOURNAL_TOKEN:keys.runtime,
  RESTORE_JOURNAL_BOOTSTRAP_TOKEN:keys.bootstrap, RESTORE_JOURNAL_OBSERVER_TOKEN:keys.observer, CUSTODY_HEALTH_TOKEN:keys.health};
const input = fields => ({version:1, project_id:PROJECT_ID, ...fields});

// Miniflare has one local location. Both hops still derive the real fixed object name.
const entry = `import primary,{PrimaryRestoreJournal} from './src/primary-worker.mjs';
const local = env => ({...env, PRIMARY_JOURNAL:{jurisdiction(region){if(region!=='eu')throw Error();return env.PRIMARY_JOURNAL;}}});
export class LocalPrimary extends PrimaryRestoreJournal { constructor(ctx,env){ super(ctx,local(env)); } }
export default {fetch(request,env){return primary.fetch(request,local(env));}};`;

test('primary Worker and real SQLite DO scope roles, bind once, commit a write, settle a typed download and survive restart', {timeout:90_000}, async t => {
  const bundle = await build({stdin:{contents:entry,resolveDir:new URL('../',import.meta.url).pathname},bundle:true,write:false,
    format:'esm', platform:'browser',target:'es2022',logLevel:'silent'});
  const directory = await mkdtemp(join(tmpdir(), 'lovelies-primary-journal-'));
  let runtime;
  t.after(async () => {await runtime?.dispose(); await rm(directory,{recursive:true,force:true});});
  async function open() {
    runtime = new Miniflare({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-07-21',
      durableObjects:{PRIMARY_JOURNAL:{className:'LocalPrimary',useSQLite:true}},durableObjectsPersist:directory,bindings});
    await runtime.ready;
  }
  async function send(path, token, body, writer = header, origin = PRIMARY_ORIGIN) {
    const result = await runtime.dispatchFetch(origin+path, {method:body === undefined ? 'GET' : 'POST',
      headers:{...(token ? {authorization:'Bearer '+token}:{}), ...(writer ? {'X-Lovelies-Writer-Protocol':writer}:{}),
        ...(body === undefined ? {}:{'content-type':'application/json'})},
      ...(body === undefined ? {}:{body:JSON.stringify(body)})});
    assert.match(result.headers.get('cache-control'),/no-store/);
    return {status:result.status, body:await result.json()};
  }
  async function accepted(path, token, body) {
    const result = await send(path,token,body); assert.equal(result.status,200,JSON.stringify(result.body)); return result.body;
  }
  await open();
  for (const token of [undefined,keys.bootstrap,keys.observer,keys.health]) assert.equal((await send('/v1/head',token)).status,401);
  for (const token of [undefined,keys.runtime,keys.observer,keys.bootstrap]) assert.equal((await send('/healthz',token)).status,401);
  for (const token of [keys.runtime,keys.observer,keys.health]) assert.equal((await send('/v1/control/bootstrap',token,{})).status,401);
  for (const token of [keys.runtime,keys.bootstrap,keys.health]) assert.equal((await send('/v3/inventory/late-observations',token,{})).status,401);
  assert.equal((await send('/v3/inventory/late-observations',keys.observer,{})).status,400);
  assert.equal((await send('/v1/recovery/begin',keys.runtime,{})).status,401);
  assert.equal((await send('/v1/head',keys.runtime,undefined,header,'https://arbitrary.invalid')).status,400);
  const config = {...keys,databaseId:randomUUID(),bootstrapId:randomUUID()};
  assert.equal((await qualifyJournal('probe',config,send)).control_state,'uninitialized');
  const initial = await qualifyJournal('bootstrap',config,send);
  assert.equal((await qualifyJournal('bootstrap',config,send)).binding_hash,initial.binding_hash);
  assert.equal((await send('/v1/control/bootstrap',keys.bootstrap,input({database_id:randomUUID(),bootstrap_id:randomUUID()}))).status,409);
  for (const path of ['/v1/admission','/v1/operations/prepare','/v1/download-operations/prepare',
    '/v1/operations/'+randomUUID()+'/acknowledge','/v1/download-operations/'+randomUUID()+'/settle']) {
    assert.deepEqual(await send(path,keys.runtime,{},''),{status:409,body:{error:'writer_protocol_unsupported'}});
    assert.equal((await send(path,keys.runtime,{},header)).status,400);
  }
  const mutation = input({operation_id:randomUUID(), input_hash:'a'.repeat(64), expected:initial.marker,
    allocations:{id_0:randomUUID()},events:[event()]});
  const prepared = (await accepted('/v1/operations/prepare',keys.runtime,mutation)).operation;
  await accepted('/v1/operations/'+mutation.operation_id+'/acknowledge',keys.runtime,input({plan_hash:prepared.plan_hash,marker:prepared.plan.next}));
  const download = await downloadReservationInput(prepared.plan.next);
  const next = (await accepted('/v1/download-operations/prepare',keys.runtime,download)).operation;
  const settlement = input({plan_hash:next.plan_hash, marker:next.plan.next});
  assert.equal((await send('/v1/operations/'+download.operation_id+'/acknowledge',keys.runtime,settlement)).status,409);
  const done = (await accepted('/v1/download-operations/'+download.operation_id+'/settle',keys.runtime,
    {...settlement,disposition:'not_issued',receipt_hash:download.download.not_issued.receipt_hash})).operation;
  await runtime.dispose(); runtime = undefined; await open();
  assert.deepEqual((await accepted('/v1/operations/'+download.operation_id,keys.runtime)).operation,done);
  assert.equal((await accepted('/v1/head',keys.runtime)).head.sequence,1);
  assert.equal((await accepted('/v1/admission',keys.runtime,input({marker:next.plan.next}))).control.marker.checkpoint.revision,2);
});
