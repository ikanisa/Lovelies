import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {createApp,createHandler} from '../src/index.ts';
import {ApiError} from '../src/types.ts';
import {startHarness} from './runtime-harness.mjs';

const path='/functions/v1/lovelies-api/_internal/hosted-face/maintain';
const scoped='test-only-face-reconciliation-'+crypto.randomUUID();
const migration=new URL('../../../supabase/operations/20261129120000_lovelies_hosted_openface.sql',import.meta.url);
const configured={app:'lovelies',async withdraw(){throw Error('unexpected withdraw');},async cancelEnrollment(){throw Error('unexpected cancel');}};

async function request(handle,{route=path,method='POST',token=scoped,body,signal}={}) {
  const response=await handle(new Request('https://fixture.invalid'+route,{method,
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},
    ...(body===undefined?{}:{body}),signal}));
  assert.equal(response.headers.get('cache-control'),'no-store, private');
  return {status:response.status,body:await response.json()};
}

async function queueWithdrawal(db){
  const original=crypto.randomUUID(),subject=crypto.randomUUID(),withdraw=crypto.randomUUID(),exchange=crypto.randomUUID();
  await db.run(`INSERT INTO hosted_face_enrollments(tenant,challenge_id,exchange_attempt,withdraw_attempt,subject,status,expires_at,retry_at)
    VALUES('lovelies',?,?,?,?,'retiring',?,0)`,original,exchange,withdraw,subject,Date.now());
  return {original,subject,withdraw};
}

test('the normal route requires a dedicated POST credential and cannot dispatch other maintenance',async t=>{
  const h=await startHarness({consumeQueue:false,vars:{HOSTED_OPENFACE:configured,LOVELIES_FACE_RECONCILE_TOKEN:scoped}});
  t.after(()=>h.close());
  const handle=createHandler(h.app);
  for(const options of [{token:null},{token:'wrong-token'},{token:h.env.INTERNAL_MAINTENANCE_SECRET},
    {route:'/_internal/maintenance'}, {method:'GET'},{method:'DELETE'},
    {route:'/_internal/hosted-face/maintain-other'}])
    assert.deepEqual(await request(handle,options),{status:404,body:{error:{code:'route_not_found'}}});
  const guest=await h.anonymous();
  assert.equal((await request(handle,{token:guest.access_token})).status,404);
  for(const value of [undefined,'short',h.env.INTERNAL_MAINTENANCE_SECRET]){
    const config={...h.env,LOVELIES_FACE_RECONCILE_TOKEN:value}, invalid=createHandler(createApp(h.db,config));
    assert.equal((await request(invalid,{token:value})).status,404);
    if(value===h.env.INTERNAL_MAINTENANCE_SECRET)assert.equal((await request(invalid,{route:'/_internal/maintenance',token:value})).status,404);
  }
  await h.engine.exec(await readFile(migration,'utf8'));
  for(const options of [{body:'{"category":"photo"}'},{route:path+'?all=1'},{body:'[]'}])
    assert.deepEqual(await request(handle,options),{status:400,body:{error:{code:'unexpected_maintenance_arguments'}}});
  assert.equal((await request(handle,{body:'x'.repeat(33)})).status,413);
  for(const options of [{},{body:new Uint8Array(0)},{body:'{}'},{route:'/lovelies-api/_internal/hosted-face/maintain',body:' { } '}])
    assert.deepEqual(await request(handle,options),{status:200,body:{reconciled:true}});
});

test('the restore-fenced handler acknowledges only the hosted withdrawal and retains failed or leased work',async t=>{
  const calls=[];
  let fail=true,now=Date.now();
  const engine={app:'lovelies',async withdraw(subject,attempt){
    calls.push(['withdraw',subject,attempt]);if(fail)throw new DOMException('fixture clock expired','TimeoutError');
  },async cancelEnrollment(original){calls.push(['cancel',original]);}};
  const h=await startHarness({consumeQueue:false,vars:{HOSTED_OPENFACE:engine,LOVELIES_FACE_RECONCILE_TOKEN:scoped}});
  t.after(()=>h.close());
  await h.engine.exec(await readFile(migration,'utf8'));
  const handle=createHandler(createApp(h.db,h.env,()=>now));
  const item=await queueWithdrawal(h.db);
  const unrelated=crypto.randomUUID();
  await h.db.run(`INSERT INTO job_queue(id,category,payload_json,state,available_at,created_at)
    VALUES(?,'privacy','{}','pending',0,0)`,unrelated);
  const pending={status:503,body:{error:{code:'hosted_face_cleanup_pending'}}};
  assert.deepEqual(await request(handle),pending);
  assert.deepEqual(calls,[['withdraw',item.subject,item.withdraw]]);
  assert.deepEqual(await request(handle),pending);
  assert.equal(calls.length,1);
  let entry=await h.db.one('SELECT status,retired_at FROM hosted_face_enrollments WHERE challenge_id=?',item.original);
  assert.deepEqual(entry,{status:'retiring',retired_at:null});
  now+=120_001;fail=false;
  assert.deepEqual(await request(handle,{body:'{}'}),{status:200,body:{reconciled:true}});
  assert.deepEqual(calls,[['withdraw',item.subject,item.withdraw],['withdraw',item.subject,item.withdraw],['cancel',item.original]]);
  entry=await h.db.one('SELECT status,retired_at FROM hosted_face_enrollments WHERE challenge_id=?',item.original);
  assert.deepEqual(entry,{status:'retired',retired_at:now});
  assert.deepEqual(await h.db.one('SELECT state,attempts FROM job_queue WHERE id=?',unrelated),{state:'pending',attempts:0});
});

test('missing engine, aborted request, incompatible schema or failed final restore admission cannot acknowledge',async t=>{
  const h=await startHarness({consumeQueue:false,vars:{HOSTED_OPENFACE:configured,LOVELIES_FACE_RECONCILE_TOKEN:scoped}});
  t.after(()=>h.close());
  await h.engine.exec(await readFile(migration,'utf8'));
  const missing=createHandler(createApp(h.db,{...h.env,HOSTED_OPENFACE:undefined}));
  assert.deepEqual(await request(missing),{status:503,body:{error:{code:'hosted_face_unavailable'}}});
  const stopped=AbortSignal.abort();
  assert.equal((await request(createHandler(h.app),{signal:stopped})).status,503);
  const denied=new Proxy(h.db,{get(target,key){
    if(key==='invocation')return callback=>target.invocation(async()=>{
      await callback();
      throw new ApiError(503,'restore_reconciliation_required');
    });
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
  }});
  const blocked=createHandler(createApp(denied,h.env));
  assert.deepEqual(await request(blocked),{status:503,body:{error:{code:'restore_reconciliation_required'}}});
  const old=await startHarness({throughSchema:13,consumeQueue:false,vars:{HOSTED_OPENFACE:configured,LOVELIES_FACE_RECONCILE_TOKEN:scoped}});
  t.after(()=>old.close());
  assert.deepEqual(await request(createHandler(old.app)),{status:503,body:{error:{code:'database_schema_not_ready'}}});
});

test('a second bounded pass drains a larger withdrawal backlog',async t=>{
  const h=await startHarness({consumeQueue:false,vars:{LOVELIES_FACE_RECONCILE_TOKEN:scoped,
    HOSTED_OPENFACE:{app:'lovelies',async withdraw(){},async cancelEnrollment(){}}}});
  t.after(()=>h.close());
  await h.engine.exec(await readFile(migration,'utf8'));
  for(let i=0;i<9;i++)await queueWithdrawal(h.db);
  const handle=createHandler(h.app);
  assert.deepEqual(await request(handle),{status:503,body:{error:{code:'hosted_face_cleanup_pending'}}});
  assert.deepEqual(await h.db.one("SELECT count(*) n FROM hosted_face_enrollments WHERE status='retired'"),{n:8});
  assert.deepEqual(await request(handle),{status:200,body:{reconciled:true}});
});
