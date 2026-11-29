import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {OperatorSession,OperatorVault,apiBase,operationBody} from './operator-session.mjs';
import {IDBFactory} from 'fake-indexeddb';
import {faceSigningBytes,toBase64url} from '../clients/backend/face-contracts.mjs';
import {startHarness,closeHarnesses,faceVerifierFixture,enroll} from '../services/supabase-api/test/runtime-harness.mjs';
import {AUDIENCE_POLICY,guardianReviewIntent} from './audience.mjs';
after(closeHarnesses);
class Vault {
 async load(){return this.value?structuredClone(this.value):null;}
 async create(){this.pair=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  const jwk=await crypto.subtle.exportKey('jwk',this.pair.publicKey);this.value={version:1,base:'http://localhost/functions/v1/lovelies-api',devicePublicJwk:jwk,reference:null,enrollment:null,anonymous:null,pendingAction:null};return structuredClone(this.value);}
 async save(value){this.value=structuredClone(value);}
 async sign(value){return toBase64url(new Uint8Array(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},this.pair.privateKey,faceSigningBytes(value))));}
}
async function fixture(){const h=await startHarness({faceVerifier:faceVerifierFixture});const vault=new Vault();
 const session=new OperatorSession({baseUrl:'http://localhost/functions/v1/lovelies-api',policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault,
  fetch:(url,init)=>h.request(url,{method:init.method,raw:init.body,headers:init.headers})});return {h,vault,session};}
const captures=async session=>{for(let i=0;i<3;i++)await session.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,1,2,3,i]));};
test('operator URL confinement and guarded review body reject malformed inputs',async()=>{
 for(const base of ['https://example.com/prefix','https://u:p@example.com','http://example.com','https://example.com/?token=1'])assert.throws(()=>apiBase(base));
 let calls=0;const s=new OperatorSession({baseUrl:'https://example.com/functions/v1/lovelies-api',fetch:()=>{calls++;throw Error();}});
 for(const path of ['/../secret','/%2e%2e/secret','/auth/../secret','//evil.com','/health#fragment','/a%2fb'])await assert.rejects(s.request(path),{code:'invalid_api_path'});
 assert.equal(calls,0);assert.throws(()=>operationBody('disable',{id:'invalid',revision:1},'reason',crypto.randomUUID()),{code:'invalid_review'});
});
test('a terminal restrictive recovery retires only its original action and never auto-submits a replacement',async()=>{
 const vault=new Vault();let sends=0;
 const session=new OperatorSession({baseUrl:'http://localhost',vault,fetch:async()=>{sends++;return Response.json({error:{code:'operation_recovered_without_result'}},{status:409});}});
 session.state=await vault.create();session.operator={user_id:crypto.randomUUID(),roles:['admin']};session.credentials={access_token:'synthetic-token'};
 const body={operation_key:crypto.randomUUID(),reason:'Review the original request'};
 await assert.rejects(session.action('/privacy-requests/'+crypto.randomUUID()+'/reject',body),{code:'operation_recovered_without_result',status:409});
 assert.equal(sends,1);assert.equal(session.state.pendingAction,null);assert.equal(vault.value.pendingAction,null);
});
test('three signed captures enroll same account; admin role is never self-granted',async()=>{
 const {h,session}=await fixture();await session.startEnrollment(true,'18_plus',true);const account=session.state.anonymous.account_id;await captures(session);
 await assert.rejects(session.complete(),{code:'operator_provisioning_required'});assert.equal(session.credentials,null);assert.equal(session.operator,null);
 assert.equal(session.state.reference.accountId,account);const row=await h.db.one('SELECT roles_json FROM accounts WHERE id=?',account);assert.deepEqual(JSON.parse(row.roles_json),['user']);await h.close();
});
test('lost capture reply recovers durable manifest and registered authority without bootstrap',async()=>{
 const {h,vault,session}=await fixture();await session.startEnrollment(true,'18_plus',true);await session.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,7]));
 const restored=new OperatorSession({baseUrl:session.base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault,fetch:session.fetch});
 assert.deepEqual(await restored.restore(),{registered:false,pending:true});await restored.recoverEnrollment();assert.equal(restored.captures.length,1);
 for(let i=1;i<3;i++)await restored.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,7+i]));
 // Test-only controlled provisioning; there is no client role-grant endpoint.
 await assert.rejects(restored.complete(),{code:'operator_provisioning_required'});
 const id=restored.state.reference.accountId;
 await h.db.run('UPDATE accounts SET roles_json=? WHERE id=?',JSON.stringify(['user','admin']),id);
 await restored.logout();assert.equal(restored.operator,null);await restored.startLogin();await restored.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,11]));await restored.complete();assert.equal(restored.operator.user_id,id);await h.close();
});
test('logout during device signing prevents subsequent capture dispatch',async()=>{
 const {h,vault,session}=await fixture();await session.startEnrollment(true,'18_plus',true);let release,entered;
 const waiting=new Promise(resolve=>entered=resolve);const sign=vault.sign.bind(vault);vault.sign=async value=>{entered();await new Promise(resolve=>release=resolve);return sign(value);};
 const upload=session.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,9]));await waiting;await session.logout();release();await assert.rejects(upload,{code:'session_changed'});
 assert.equal((await h.db.one('SELECT count(*) n FROM auth_capture_proofs')).n,0);await h.close();
});
test('uncertain operator action retains original key and blocks a conflicting retry',async()=>{
 const vault=new Vault();await vault.create();const s=new OperatorSession({baseUrl:vault.value.base,policyVersion:'x',vault,fetch:async()=>{throw new Error('reply_lost');}});
 s.state=await vault.load();s.operator={user_id:crypto.randomUUID()};s.credentials={access_token:'fixture'};
 const body={operation_key:crypto.randomUUID(),reason:'Review the request'};await assert.rejects(s.action('/admin/privacy-requests/'+crypto.randomUUID()+'/review',body),/reply_lost/);
 assert.equal(vault.value.pendingAction.body.operation_key,body.operation_key);await assert.rejects(s.action('/admin/other',{operation_key:crypto.randomUUID()}),{code:'reconcile_previous_action'});
});
test('lost guardian review reply replays the exact operator intent without restoring withdrawn authority',async()=>{
 const {h,session,vault}=await fixture();try{
  await session.startEnrollment(true,'18_plus',true);await captures(session);
  await assert.rejects(session.complete(),{code:'operator_provisioning_required'});
  const operator=session.state.reference.accountId;await h.db.run('UPDATE accounts SET roles_json=? WHERE id=?','["user","admin"]',operator);
  await session.startLogin();await session.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,92]));await session.complete();
  const child=await h.anonymous(),key=()=>crypto.randomUUID();
  const initial=await h.json('/me/audience',{token:child.access_token});
  const childDecision=initial.protocol==='lovelies-audience-v1'?{age_band:'13_17'}:{at_least_13:true,guardian_required:true};
  await h.json('/me/audience',{method:'PUT',token:child.access_token,body:{...childDecision,policy_version:AUDIENCE_POLICY,expected_version:0,operation_key:key()}});
  const created=await h.json('/me/guardian-requests',{token:child.access_token,body:{policy_version:AUDIENCE_POLICY,expected_version:1,operation_key:key()}},201);
  const guardian=await enroll(h);await h.json(`/guardian-requests/${created.guardian_request.id}/claim`,{token:guardian.token,body:{expected_revision:1,policy_version:AUDIENCE_POLICY,relationship_attested:true,purposes:['face_authentication'],operation_key:key()}});
  const row=(await session.request('/admin/guardian-requests')).guardian_requests.find(row=>row.id===created.guardian_request.id);
  const fields=new Map([['decision','approve'],['evidence_method','independent_live_review'],['evidence_reference','controlled-review-'+key()],['adult_verified','on'],['parental_responsibility_verified','on']]);
  const intent=guardianReviewIntent(row,fields,key()),fetch=session.fetch;let lose=true;
  session.fetch=async(url,options)=>{const response=await fetch(url,options);if(new URL(url).pathname.endsWith('/review')&&response.ok&&lose){lose=false;await response.body.cancel();throw Error('committed_review_reply_lost');}return response;};
  await assert.rejects(session.action(intent.path,intent.body),/committed_review_reply_lost/);assert.deepEqual(vault.value.pendingAction,{...intent,accountId:operator});
  const current=(await h.json(`/me/guardian-requests/${row.id}`,{token:child.access_token})).guardian_request;
  await h.json(`/guardian-requests/${row.id}/withdraw`,{token:child.access_token,body:{expected_revision:current.revision,operation_key:key()}});
  const replay=await session.action(intent.path,intent.body);assert.equal(replay.guardian_request.state,'withdrawn');assert.equal(session.state.pendingAction,null);
  const audience=await h.json('/me/audience',{token:child.access_token});assert.equal(audience.capabilities.face_authentication,false);
  assert.equal((await h.db.one('SELECT count(*) n FROM media_grants WHERE recipient_id=?',child.account_id)).n,0);
 }finally{await h.close();}
});
test('lost committed enrollment renewal replays its saved key and original successor session',async()=>{
 const h=await startHarness({faceVerifier:faceVerifierFixture,consumeQueue:false}),base='http://localhost';
 const idb=new IDBFactory();let loseReply=true,refreshes=0;
 const fetch=async(url,init)=>{const path=new URL(url).pathname;
   if(path==='/auth/session/refresh')refreshes++;
   const reply=await h.request(path,{method:init.method,raw:init.body,headers:init.headers});
   if(path==='/auth/face/registration/resume'&&reply.ok&&loseReply){loseReply=false;await reply.body.cancel();throw new Error('lost_committed_resume_reply');}return reply;
 };
 const original=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});
 await original.startEnrollment(true,'18_plus',true);const predecessor=original.challenge.challenge_id;
 await h.db.run('UPDATE auth_challenges SET created_at=?,expires_at=? WHERE id=?',Date.now()-130000,Date.now()-1000,predecessor);
 await assert.rejects(original.restartEnrollment(),/lost_committed_resume_reply/);
 const intent=await h.db.one('SELECT * FROM face_enrollment_intents WHERE account_id=?',original.state.anonymous.account_id);assert.equal(intent.generation,2);
 const restored=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});
 await restored.restore();await restored.restartEnrollment();assert.equal(refreshes,1);assert.equal(restored.challenge.challenge_id,intent.challenge_id);
 const bound=await h.db.one('SELECT s.revoked_at FROM auth_challenges c JOIN sessions s ON s.id=c.session_id WHERE c.id=?',intent.challenge_id);assert.equal(bound.revoked_at,null);
 await restored.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,90]));assert.equal(restored.captures.length,1);await h.close();
});
test('lost committed refresh reply survives encrypted vault reload without a second rotation',async()=>{
 const h=await startHarness({faceVerifier:faceVerifierFixture,consumeQueue:false}),base='http://localhost',idb=new IDBFactory();let lose=true,refreshPosts=0;
 const fetch=async(url,init)=>{const path=new URL(url).pathname;const reply=await h.request(path,{method:init.method,raw:init.body,headers:init.headers});
   if(path==='/auth/session/refresh'){refreshPosts++;if(lose&&reply.ok){lose=false;await reply.body.cancel();throw new Error('lost_committed_refresh_reply');}}return reply;};
 const original=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});
 await original.startEnrollment(true,'18_plus',true);const account=original.state.anonymous.account_id;
 await h.db.run('UPDATE auth_challenges SET created_at=?,expires_at=? WHERE id=?',Date.now()-130000,Date.now()-1000,original.challenge.challenge_id);
 await assert.rejects(original.restartEnrollment(),/lost_committed_refresh_reply/);const key=original.state.refreshDelivery.rotation_key;
 const restored=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});
 await restored.restore();assert.equal(restored.state.refreshDelivery.rotation_key,key);await restored.restartEnrollment();
 assert.equal(refreshPosts,2);assert.equal(restored.state.refreshDelivery,null);assert.equal((await h.db.one('SELECT count(*) n FROM sessions WHERE account_id=?',account)).n,2);
 await restored.useCapture(new Uint8Array([0xff,0xd8,0xff,0xe0,91]));assert.equal(restored.captures.length,1);await h.close();
});
test('logout cancels a prepared refresh before its delayed first dispatch and never restores authority',async()=>{
 const h=await startHarness({faceVerifier:faceVerifierFixture,consumeQueue:false}),base='http://localhost',idb=new IDBFactory();let release,entered;
 const ready=new Promise(resolve=>entered=resolve);
 const fetch=async(url,init)=>{const path=new URL(url).pathname;
   if(path==='/auth/session/refresh'){entered();await new Promise(resolve=>release=resolve);}
   return h.request(path,{method:init.method,raw:init.body,headers:init.headers});};
 const session=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});
 await session.startEnrollment(true,'18_plus',true);const rotating=session.refreshAnonymous();await ready;await session.logout();release();await assert.rejects(rotating,{code:'session_changed'});
 assert.equal(session.credentials,null);assert.equal(session.operator,null);assert.equal(session.state.refreshDelivery.retired,true);assert.equal(session.state.refreshDelivery.cancelled,true);
 const restored=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});await restored.restore();
 await assert.rejects(restored.refreshAnonymous(),{code:'refresh_delivery_scope_changed'});assert.equal((await h.db.one('SELECT count(*) n FROM sessions WHERE account_id=?',session.state.anonymous.account_id)).n,1);await h.close();
});
test('logout during successor vault encryption retires the visible attempt and revokes its successor',async()=>{
 const h=await startHarness({faceVerifier:faceVerifierFixture,consumeQueue:false}),base='http://localhost',idb=new IDBFactory();let release,entered,gate=true,successor,cancels=0;
 const fetch=async(url,init)=>{const path=new URL(url).pathname;if(path.endsWith('/refresh/cancel'))cancels++;
   const response=await h.request(path,{method:init.method,raw:init.body,headers:init.headers});
   if(path==='/auth/session/refresh'&&response.ok)successor=await response.clone().json();return response;};
 const session=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});await session.startEnrollment(true,'18_plus',true);
 const ready=new Promise(resolve=>entered=resolve),encrypt=crypto.subtle.encrypt.bind(crypto.subtle);
 crypto.subtle.encrypt=async(...args)=>{let value;try{value=JSON.parse(new TextDecoder().decode(args[2]));}catch{}
   if(gate&&value?.refreshDelivery===null&&value?.anonymous?.protocol==='lovelies-refresh-delivery-v1'){gate=false;entered();await new Promise(resolve=>release=resolve);}return encrypt(...args);};
 try{
   const rotating=session.refreshAnonymous().then(()=>null,error=>error);await ready;await session.logout();release();assert(['private_state_changed','session_changed'].includes((await rotating).code));
   const restored=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});await restored.restore();
   assert.equal(cancels,1);assert.equal(restored.state.refreshDelivery.retired,true);assert.equal(restored.state.refreshDelivery.cancelled,true);assert.equal(restored.credentials,null);
   assert.equal((await h.request('/me',{token:successor.access_token})).status,401);
 }finally{release?.();crypto.subtle.encrypt=encrypt;await h.close();}
});
test('stale logout and later signed recovery preserve a newer tab session and enrollment generation',async()=>{
 const h=await startHarness({faceVerifier:faceVerifierFixture,consumeQueue:false}),base='http://localhost',idb=new IDBFactory();let release,entered,gate=true;
 const fetch=(url,init)=>h.request(new URL(url).pathname,{method:init.method,raw:init.body,headers:init.headers});
 const original=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});await original.startEnrollment(true,'18_plus',true);
 await h.db.run('UPDATE auth_challenges SET created_at=?,expires_at=? WHERE id=?',Date.now()-130000,Date.now()-1000,original.challenge.challenge_id);
 const ready=new Promise(resolve=>entered=resolve),encrypt=crypto.subtle.encrypt.bind(crypto.subtle);
 crypto.subtle.encrypt=async(...args)=>{let value;try{value=JSON.parse(new TextDecoder().decode(args[2]));}catch{}
   if(gate&&value?.refreshDelivery===null&&value?.anonymous?.protocol==='lovelies-refresh-delivery-v1'){gate=false;entered();await new Promise(resolve=>release=resolve);}return encrypt(...args);};
 try{
   const rotating=original.refreshAnonymous().then(()=>null,error=>error);await ready;
   const newer=new OperatorSession({baseUrl:base,policyVersion:h.env.FACE_AUTH_POLICY_VERSION,vault:new OperatorVault(base,idb),fetch});await newer.restore();
   await newer.refreshAnonymous();await newer.restartEnrollment();
   const latest=await new OperatorVault(base,idb).load();assert.equal(latest.enrollment.challenge.enrollment_generation,2);
   await assert.rejects(original.logout(),{code:'private_state_changed'});release();assert(['private_state_changed','session_changed'].includes((await rotating).code));
   await original.recoverEnrollment();const saved=await new OperatorVault(base,idb).load();
   assert.equal(saved.anonymous.refresh_token,latest.anonymous.refresh_token);assert.equal(saved.refreshDelivery,null);
   assert.equal(saved.enrollment.challenge.enrollment_generation,2);assert.equal((await h.request('/me',{token:saved.anonymous.access_token})).status,200);
   assert.equal(original.credentials,null);assert.equal(original.operator,null);
 }finally{release?.();crypto.subtle.encrypt=encrypt;await h.close();}
});

async function actionStorageFixture({vault=new Vault(),status=200}={}) {
 const state=await vault.create(),account=crypto.randomUUID(),calls=[];
 state.reference={accountId:account,faceHandle:'lfh_'+'A'.repeat(43),deviceId:crypto.randomUUID(),profileId:crypto.randomUUID(),profileRevision:'fixture-v1',modelId:'fixture-model'};
 await vault.save(state);
 const session=new OperatorSession({baseUrl:state.base,policyVersion:'fixture-policy',vault,fetch:async(url,init)=>{
  calls.push({path:new URL(url).pathname,body:init.body?JSON.parse(init.body):null});
  if(new URL(url).pathname.endsWith('/auth/logout'))return Response.json({status:'logged_out'});
  return Response.json(status===200?{status:'confirmed'}:{error:{code:'review_revision_changed'}},{status});
 }});
 session.state=state;session.operator={user_id:account};session.credentials={access_token:'action-storage-fixture'};
 const operation={path:'/admin/support-requests/'+crypto.randomUUID()+'/start',body:{operation_key:crypto.randomUUID(),review_notes:'Reviewed current case',expected_revision:1},accountId:account};
 return {session,vault,calls,operation};
}
for(const status of [200,409])test(`operator action keeps its exact intent when ${status} cleanup cannot be saved`,async()=>{
 const {session,vault,calls,operation}=await actionStorageFixture({status}),save=vault.save.bind(vault);let failCleanup=true;
 vault.save=async value=>{if(value.pendingAction===null&&failCleanup)throw Object.assign(new Error('private_write_failed'),{code:'private_write_failed'});return save(value);};
 await assert.rejects(session.action(operation.path,operation.body),{code:'private_write_failed'});
 assert.deepEqual(session.state.pendingAction,operation);assert.deepEqual((await vault.load()).pendingAction,operation);
 await assert.rejects(session.action('/admin/another',{operation_key:crypto.randomUUID()}),{code:'reconcile_previous_action'});assert.equal(calls.length,1);
 failCleanup=false;
 if(status===200)assert.deepEqual(await session.action(operation.path,operation.body),{status:'confirmed'});
 else await assert.rejects(session.action(operation.path,operation.body),{code:'review_revision_changed',status});
 assert.deepEqual(calls.map(call=>call.body),[operation.body,operation.body]);
 assert.equal(session.state.pendingAction,null);assert.equal((await vault.load()).pendingAction,null);
});
test('logout during operator-action cleanup prevents late state publication and concurrent replacement',async()=>{
 const {session,vault,calls,operation}=await actionStorageFixture(),save=vault.save.bind(vault);let release,entered,gate=true;
 const ready=new Promise(resolve=>entered=resolve);
 vault.save=async value=>{if(gate&&value.pendingAction===null){gate=false;entered();await new Promise(resolve=>release=resolve);}return save(value);};
 const pending=session.action(operation.path,operation.body).then(()=>null,error=>error);
 try {
  await ready;const originalState=session.state;assert.deepEqual(originalState.pendingAction,operation);
  await assert.rejects(session.action('/admin/newer',{operation_key:crypto.randomUUID()}),{code:'operator_action_in_progress'});
  await session.logout();release();assert.equal((await pending).code,'session_changed');
  assert.equal(session.state,originalState);assert.deepEqual(session.state.pendingAction,operation);
  assert.equal(session.credentials,null);assert.equal(session.operator,null);
  assert.equal(calls.filter(call=>!call.path.endsWith('/auth/logout')).length,1);
 }finally{release?.();}
});
for(const change of ['pending action','registered reference'])test(`late cleanup acknowledgement preserves a newer durable ${change}`,async()=>{
 const base='https://operator-storage-fixture.invalid/functions/v1/lovelies-api',idb=new IDBFactory(),vault=new OperatorVault(base,idb);
 const {session,calls,operation}=await actionStorageFixture({vault}),save=vault.save.bind(vault);let release,entered,gate=true;
 const ready=new Promise(resolve=>entered=resolve);
 vault.save=async value=>{await save(value);if(gate&&value.pendingAction===null){gate=false;entered();await new Promise(resolve=>release=resolve);}};
 const pending=session.action(operation.path,operation.body).then(()=>null,error=>error);
 try {
  await ready;assert.deepEqual(session.state.pendingAction,operation);
  const other=new OperatorVault(base,idb),newer=await other.load();
  newer.pendingAction=structuredClone(operation);
  if(change==='pending action')newer.pendingAction={...newer.pendingAction,body:{...newer.pendingAction.body,operation_key:crypto.randomUUID()}};
  else newer.reference={...newer.reference,profileRevision:'fixture-v2'};
  await other.save(newer);await session.restore();const currentState=session.state;
  release();assert.equal((await pending).code,'private_state_changed');
  assert.equal(session.state,currentState);assert.deepEqual(session.state,newer);
  assert.deepEqual(await new OperatorVault(base,idb).load(),newer);assert.equal(calls.length,1);
 }finally{release?.();}
});
test('mutation of a caller body during intent persistence cannot change the dispatched or recoverable action',async()=>{
 const {session,vault,calls,operation}=await actionStorageFixture(),save=vault.save.bind(vault);let release,entered,gate=true;
 const ready=new Promise(resolve=>entered=resolve),body=structuredClone(operation.body);
 vault.save=async value=>{await save(value);if(gate&&value.pendingAction){gate=false;entered();await new Promise(resolve=>release=resolve);}};
 session.fetch=async(url,init)=>{calls.push({path:new URL(url).pathname,body:JSON.parse(init.body)});throw new Error('reply_lost');};
 const pending=session.action(operation.path,body).then(()=>null,error=>error);
 try {
  await ready;body.operation_key=crypto.randomUUID();body.review_notes='A different later form value';release();
  assert.equal((await pending).message,'reply_lost');assert.deepEqual(calls[0].body,operation.body);
  assert.deepEqual(session.state.pendingAction,operation);assert.deepEqual((await vault.load()).pendingAction,operation);
 }finally{release?.();}
});
