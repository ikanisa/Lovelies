import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LoveliesIdentificationClient} from '../src/openface-identification-client.ts';

const secret='t'.repeat(43), origin='https://fixture-openface.invalid';
const vector=[1,...Array(127).fill(0)];
const input={fingerprint:'a'.repeat(64),query:vector,references:[{subjectId:'stored-subject',embedding:vector}]};
function fixture(out=(p)=>Response.json({...bound(p),status:'match',subject_id:'stored-subject'})){
 let calls=0;
 return {client:new LoveliesIdentificationClient(origin,secret,async req=>{
  calls++;
  assert.equal(req.method,'POST');assert.equal(req.redirect,'manual');
  assert.equal(req.url,origin+'/internal/app-identification/v1');
  assert.equal(req.headers.get('authorization'),'Bearer '+secret);
  const p=await req.json();assert.equal(p.app_id,'lovelies');
  assert.equal(p.processing_fingerprint,input.fingerprint);
  assert.deepEqual(p.references,[{app_id:'lovelies',subject_id:'stored-subject',processing_fingerprint:input.fingerprint,embedding:vector}]);
  return out(p);
 }), count:()=>calls};
}
function bound(p){return {contract:'openface-app-identification-v1',app_id:'lovelies',request_id:p.request_id};}
test('routes only prepared embeddings to app-private destination and returns scoped result',async()=>{
 const f=fixture();assert.deepEqual(await f.client.identify(input),{status:'match',subjectId:'stored-subject'});
 assert.equal(f.count(),1);
});
for(const status of ['ambiguous','no_match'])test(status+' never returns a subject',async()=>{
 const f=fixture(p=>Response.json({...bound(p),status}));assert.deepEqual(await f.client.identify(input),{status});
});
for(const [label,reply] of [
 ['redirect',()=>Response.redirect('https://other.invalid',307)],
 ['service unavailable',()=>new Response('',{status:503})],
 ['wrong app',p=>Response.json({...bound(p),app_id:'other',status:'no_match'})],
 ['wrong request',p=>Response.json({...bound(p),request_id:'old-request',status:'no_match'})],
 ['unknown subject',p=>Response.json({...bound(p),status:'match',subject_id:'not-supplied'})],
 ['unexpected credential',p=>Response.json({...bound(p),status:'match',subject_id:'stored-subject',session:'fixture-only'})],
 ['oversized response',()=>new Response(' '.repeat(4097),{headers:{'Content-Type':'application/json'}})],
])test(label+' refuses with a bounded error and no retry',async()=>{
 const f=fixture(reply);await assert.rejects(f.client.identify(input),{code:'identification_unavailable'});
 assert.equal(f.count(),1);
});
test('unqualified references never dispatch',async()=>{
 const f=fixture();
 await assert.rejects(f.client.identify({...input,references:Array(257).fill(input.references[0])}),{code:'identification_inputs_not_ready'});
 await assert.rejects(f.client.identify({...input,query:[1]}),{code:'identification_inputs_not_ready'});
 assert.equal(f.count(),0);
});
test('pre-cancelled request and insecure configured endpoint stay offline',async()=>{
 const f=fixture();const done=new AbortController();done.abort();
 await assert.rejects(f.client.identify({...input,signal:done.signal}),{code:'identification_unavailable'});
 assert.equal(f.count(),0);
 assert.throws(()=>new LoveliesIdentificationClient('http://fixture-openface.invalid',secret));
});
