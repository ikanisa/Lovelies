import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createApp,createHandler} from '../src/index.ts';
import {fixture} from './restore-database-fixture.mjs';
import {enroll,captureProofs,faceVerifierFixture} from './runtime-harness.mjs';

test('hosted administrators retrieve only the selected case and redacted upload diagnostics', async t => {
  const f=await fixture(t,{harness:{faceVerifier:faceVerifierFixture}}),h=f.h;
  const owner=await enroll(h),admin=await enroll(h);
  await h.db.run('UPDATE accounts SET roles_json=? WHERE id=?','["user","admin"]',admin.accountId);
  const challenge=await h.json('/auth/face/challenge',{body:{face_handle:admin.faceHandle,device_id:admin.deviceId}},201);
  const {access_token:token}=await h.json('/auth/face/complete',{body:await captureProofs(h,challenge,admin.keys.privateKey)});
  const support=await h.json('/support/requests',{token:owner.token,body:{subject:'Delivery issue',details:'Private request history',operation_key:crypto.randomUUID()}},201);
  const detail='/admin/support-requests/'+support.id+'?limit=25';
  await h.json(detail,{token:owner.token},403);
  const selected=await h.json(detail,{token});
  assert.equal(selected.support_request.id,support.id);
  assert.equal(selected.page.total,1);
  assert.equal(selected.history[0].action,'support.create');
  await h.json('/admin/support-requests/'+crypto.randomUUID(),{token},404);
  const id=crypto.randomUUID(),version=crypto.randomUUID(),attempt=crypto.randomUUID();
  await h.db.run("INSERT INTO assets(id,owner_id,source,status,object_key,content_type,byte_size,version,title,created_at) VALUES(?,?,'personal','failed',?,'image/jpeg',10,?,'Private fixture',1000)",id,owner.accountId,'private-storage-key',version);
  await h.db.run("INSERT INTO processing_attempts(id,asset_id,source_version,source_checksum_sha256,model_version,status,captured_at,expires_at,error_code,lease_token) VALUES(?,?,?,?,'fixture-v1','failed',1000,2000,'inference_unavailable','private-lease-token')",attempt,id,version,'a'.repeat(64));
  const upload='/admin/uploads/'+id+'?limit=25';
  await h.json(upload,{token:owner.token},403);
  const observed=await h.json(upload,{token});
  assert.equal(observed.upload.id,id);
  assert.equal(observed.attempts[0].id,attempt);
  assert.equal(observed.diagnostics.retry_available,false);
  assert.equal(observed.attempts[0].recovery.eligible,false);
  assert(!JSON.stringify(observed).includes('private-storage-key'));
  assert(!JSON.stringify(observed).includes('private-lease-token'));
  await h.json('/admin/operators',{token},404);
  await h.json('/admin/queue-repairs',{token},404);
  assert.equal(Object.hasOwn(await h.json('/me',{token}),'operator_capabilities'),false);

  await t.test('unknown safety paths and unsupported methods cannot create reports', async () => {
    const reportCount=()=>h.db.one('SELECT count(*) n FROM safety_reports');
    const before=await reportCount();
    for(const path of ['/admin/safety/reports/unknown','/admin/matches/'+id+'/unknown','/me/blocks/'+id+'/unknown']){
      for(const method of ['GET','POST','DELETE']){
        const value=await h.json(path,{token:owner.token,method},404);
        assert.equal(value.error.code,'route_not_found');
      }
    }
    for(const [method,path] of [['DELETE','/safety/reports'],['POST','/me/blocks'],['POST','/admin/safety/reports'],
      ['DELETE','/matches/'+id+'/not-me'],['DELETE','/matches/'+id+'/review'],['DELETE','/admin/matches/'+id+'/resolve'],
      ['GET','/admin/safety/reports/'+id+'/resolve']]){
      const value=await h.json(path,{token,method},405);
      assert.equal(value.error.code,'method_not_allowed');
    }
    assert.deepEqual(await reportCount(),before);
  });

  await t.test('revoking the device during final admission suppresses a constructed support detail', async () => {
    const handler=createHandler(createApp(f.db,h.env,h.app.now));
    const invocation=f.db.invocation.bind(f.db),admission=f.journal.admission.bind(f.journal);
    let prepared=false,revoked=false,finalAdmission=false;
    f.db.invocation=callback=>invocation(async()=>{
      const response=await callback();
      prepared=response.status===200;
      return response;
    });
    f.faults.beforeBegin=async()=>{
      if(prepared&&!revoked){
        assert.equal(f.db.inTransaction(),false);
        revoked=true;
        await h.db.run("UPDATE auth_devices SET status='revoked' WHERE id=?",admin.deviceId);
      }
    };
    f.journal.admission=async(...args)=>{
      const value=await admission(...args);
      if(prepared&&revoked)finalAdmission=true;
      return value;
    };
    try{
      const denied=await handler(new Request('http://localhost'+detail,{headers:{authorization:'Bearer '+token}}));
      assert(prepared&&revoked&&finalAdmission);
      assert.equal(denied.status,401);
      assert.deepEqual(await denied.json(),{error:{code:'session_invalid'}});
    }finally{f.db.invocation=invocation;f.journal.admission=admission;delete f.faults.beforeBegin;}
  });
});
