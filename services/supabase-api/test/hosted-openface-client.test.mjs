import test from 'node:test';
import assert from 'node:assert/strict';
import {configuredHostedFace, HostedOpenFaceClient} from '../src/hosted-openface-client.ts';

const origin = 'https://openface.example';
const auth = 'a'.repeat(43), admin = 'b'.repeat(43);
const attempt = crypto.randomUUID(), subject = crypto.randomUUID(), exchange = crypto.randomUUID();
const grant = 'ofg1_'+'a'.repeat(43), expires_at = () => Math.floor(Date.now()/1000)+120;
const face_record = 'ofr1.stage-1.1.'+'a'.repeat(16)+'.sealed';
const photo = {bytes:new Uint8Array([255,216,255,217]),contentType:'image/jpeg',attempt};
const enroll = () => ({subject,grant,expires_at:expires_at(),face_record});
const proof = {grant,subject,originalAttempt:attempt,attempt:exchange,kind:'identify'};
const stub = handler => new HostedOpenFaceClient(origin,auth,admin,handler);
const rejectsCode = (promise,code) => assert.rejects(promise,e=>e.code === code);

test('routes enrollment, identification, bound exchange and cleanup with separate backend roles', async () => {
  const paths = [];
  const client = stub(async request => {
    assert.equal(request.redirect,'manual');
    const url = new URL(request.url);
    assert.equal(url.origin,origin);
    const path = url.pathname.replace('/v1/apps/lovelies/','');
    paths.push(path);
    assert.equal(request.headers.get('authorization'),'Bearer '+(request.method === 'DELETE' ? admin : auth));
    if (path === 'exchange') {
      assert.deepEqual(await request.json(),{grant});
      assert.equal(request.headers.get('idempotency-key'),exchange);
      return Response.json({subject,kind:'identify',attempt});
    }
    if (request.method === 'DELETE') {
      if (path.endsWith(subject)) assert.equal(request.headers.get('idempotency-key'),exchange);
      return Response.json(path.startsWith('enrollments/') ? {pending:false} : {withdrawn:true});
    }
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()),photo.bytes);
    assert.equal(request.headers.get('content-type'), 'image/jpeg');
    assert.equal(request.headers.get('idempotency-key'),attempt);
    assert.equal(request.headers.get('x-openface-consent'),path === 'enroll' ? 'policy-v1' : null);
    const data=enroll();
    if (path==='identify') delete data.face_record;
    return Response.json(data,{status:path === 'enroll' ? 201 : 200});
  });
  assert.equal((await client.enroll({...photo,consent:'policy-v1'})).faceRecord, face_record);
  assert.equal((await client.identify(photo)).subject,subject);
  await client.exchange(proof);
  await client.cancelEnrollment(attempt);
  await client.withdraw(subject,exchange);
  assert.deepEqual(paths,['enroll','identify','exchange','enrollments/'+attempt,'profiles/'+subject]);
});
test('requires a fresh strictly shaped grant and checks every binding on redemption',async()=>{
  for (const change of [{grant:'invalid'},{expires_at:0},{face_record:'ofr1.invalid'},{embedding:[.5]},{subject:'other'}])
    await rejectsCode(stub(async()=>Response.json({...enroll(),...change},{status:201})).enroll({...photo,consent:'policy-v1'}),'hosted_face_unavailable');
  for (const change of [{kind:'enroll'},{attempt:exchange},{subject:crypto.randomUUID()},{extra:0}])
    await rejectsCode(stub(async()=>Response.json({subject,kind:'identify',attempt,...change})).exchange(proof),'hosted_face_unavailable');
});
test('maps expected denials without passing through service or model details',async()=>{
  for (const [error,status,code] of [['no_match',401,'face_not_recognized'],['already_enrolled',409,'face_already_enrolled'],
    ['no_face',422,'face_capture_rejected'],['rate_limited',429,'face_rate_limited'],['unauthorized',401,'hosted_face_unavailable']])
    await rejectsCode(stub(async()=>Response.json({error},{status})).identify(photo),code);
  for (const response of [new Response('bad'),new Response(null,{status:302,headers:{location:'https://elsewhere.example'}}),
    new Response('a'.repeat(17*1024),{headers:{'content-type':'application/json'}})])
    await rejectsCode(stub(async()=>response).identify(photo),'hosted_face_unavailable');
});
test('requires bounded stills, independent origins/credentials, explicit config and server-generated UUIDs',async()=>{
  let calls=0;
  const c=stub(async()=>{calls++;throw Error('unexpected');});
  await rejectsCode(c.enroll({...photo,consent:''}), 'explicit_auth_consent_required');
  await rejectsCode(c.identify({...photo,contentType:'image/webp'}),'face_capture_rejected');
  await rejectsCode(c.identify({...photo,bytes:new Uint8Array(4*1024*1024+1)}),'face_capture_rejected');
  await rejectsCode(c.withdraw('../other',attempt),'hosted_face_unavailable');
  await rejectsCode(c.exchange({...proof,attempt}),'hosted_face_unavailable');
  assert.equal(calls,0);
  for(const u of ['http://openface.example','https://user@openface.example','https://openface.example/v1','https://openface.example/?a=b'])
    assert.throws(()=>new HostedOpenFaceClient(u,auth,admin));
  assert.throws(()=>new HostedOpenFaceClient(origin,auth,auth));
  assert.equal(configuredHostedFace(()=>undefined),undefined);
  assert.throws(()=>configuredHostedFace(name=>name.endsWith('URL')?origin:undefined));
});
