import assert from 'node:assert/strict';
import {access, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {startGalleryObserver} from './hosted-openface-gallery-observer.mjs';
import {createHandler,normalizedRequest} from '../src/index.ts';
import {maintainHostedFaces} from '../src/hosted-face-database.ts';
import {ApiError} from '../src/types.ts';
import {deployedClient, runHostedJourney} from './hosted-openface-journey.mjs';
import {startHarness} from './runtime-harness.mjs';

const prod = 'https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-api';
const stage = prod.replace(/lovelies-api$/, 'lovelies-openface-staging');
const migration = new URL('../../../supabase/operations/20261129120000_lovelies_hosted_openface.sql',import.meta.url);
const fixtures = process.env.OPENFACE_QUALIFICATION_FIXTURES ?? fileURLToPath(new URL('../../../../OpenFace/tools/still_runtime/fixtures/',import.meta.url));
const available = await access(join(fixtures,'mannequin.jpg')).then(()=>true,()=>false);
const unexpected = () => { throw Error('no network transport allowed'); };

test('explicit normal function permits exactly one production target and sends no pilot or broker credential',async()=>{
  for(const origin of [stage,prod+'/',prod+'/nested',prod+'?staging=1',prod+'#fragment',prod.replace('.co','.com'),prod.replace('https://','https://wrong@')])
    assert.throws(()=>deployedClient(origin,true,unexpected),/exact_lovelies_production_function_required/);
  assert.throws(()=>deployedClient(prod,false,unexpected),/dedicated_lovelies_staging_function_required/);
  const first=process.env.LOVELIES_OPENFACE_PILOT_ACCESS;
  process.env.LOVELIES_OPENFACE_PILOT_ACCESS='x'.repeat(43);
  try {
    const sent=[];
    const fetcher=(url,init)=>{sent.push([url,new Headers(init.headers),init.redirect]);return Response.json({ok:true});};
    await deployedClient(prod,true,fetcher)('/auth/face/hosted/policy');
    await deployedClient(stage,false,fetcher)('/auth/face/hosted/policy');
    assert.equal(sent[0][0],prod+'/auth/face/hosted/policy');
    assert.deepEqual([...sent[0][1]],[]);
    assert.equal(sent[0][2],'error');
    assert.equal(sent[1][1].get('x-lovelies-pilot-access'),'x'.repeat(43));
  }finally{if(first===undefined)delete process.env.LOVELIES_OPENFACE_PILOT_ACCESS;else process.env.LOVELIES_OPENFACE_PILOT_ACCESS=first;}
  for(const args of [['--production'],['--production','--lovelies-api',prod,'--recover-fixture'],
    ['--production','--lovelies-api',prod,'--server-env','/unused'],['--production','--lovelies-api',prod,'--service-binding','http://127.0.0.1:3000']])
    await assert.rejects(runHostedJourney(args,unexpected),/required|disallowed|must_not_receive/);
});

test('normal gateway prefix, per-function prefix and bare path preserve signed capture bytes and adjacent slugs',async()=>{
  const path='/auth/face/enroll/01234567-89ab-cdef-0123-456789abcdef/complete';
  for(const prefix of ['/functions/v1/lovelies-api','/lovelies-api','']) {
    const body=new Uint8Array([7,9,11]);
    const request=normalizedRequest(new Request('https://example.invalid'+prefix+path,
      {method:'POST',headers:{'X-Lovelies-Device-Signature':'signed-fixture'},body}));
    assert.equal(new URL(request.url).pathname,path);
    assert.equal(request.headers.get('X-Lovelies-Device-Signature'),'signed-fixture');
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()),body);
  }
  const adjacent='/functions/v1/lovelies-api-other'+path;
  assert.equal(new URL(normalizedRequest(new Request('https://example.invalid'+adjacent)).url).pathname,adjacent);
});

test('production requires both preapproved synthetic hashes before it contacts the service',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'lovelies-pinned-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['mannequin.jpg','mannequin-returning.jpg'])await writeFile(join(dir,name),'unapproved fixture');
  await assert.rejects(runHostedJourney(['--production','--lovelies-api',prod,'--fixtures',dir,'--policy','local',
    '--operator-receipt',join(dir,'receipt')],unexpected),/synthetic_fixture_hash_mismatch/);
  await assert.rejects(stat(join(dir,'receipt')),{code:'ENOENT'});
});

function syntheticEngine(){
  let subject;
  const grants=new Map();
  function issue(kind,attempt) {
    const grant=crypto.randomUUID();
    grants.set(grant,{kind,originalAttempt:attempt,subject});
    return {grant,subject,expiresAt:Math.floor(Date.now()/1000)+60};
  }
  return {app:'lovelies',
    async enroll({attempt}) {if(subject)throw new ApiError(409,'face_already_enrolled');
      subject=crypto.randomUUID();return {...issue('enroll',attempt),faceRecord:'ofr1.fixture.1.AAAAAAAAAAAAAAAA.c2VhbGVk'};},
    async identify({attempt}) {if(!subject)throw new ApiError(401,'face_not_recognized');return issue('identify',attempt);},
    async exchange({grant,kind,originalAttempt,subject}) {assert.deepEqual(grants.get(grant),{kind,originalAttempt,subject});grants.delete(grant);},
    async cancelEnrollment(){}, async withdraw(value){assert.equal(value,subject);subject=undefined;},
  };
}

test('production smoke uses the real normal router locally and only its initial run-owned account can be modified',
  {skip:!available && 'set OPENFACE_QUALIFICATION_FIXTURES to the two pinned synthetic fixtures'},async t=>{
  for(const fault of ['none','foreign_signup','foreign_return','lost_signup_reply'])await t.test(fault,async()=>{
    const h=await startHarness({consumeQueue:false,vars:{HOSTED_OPENFACE:syntheticEngine()}});
    const dir=await mkdtemp(join(tmpdir(),'lovelies-owned-')), path=join(dir,'receipt');
    const args=['--production','--lovelies-api',prod,'--policy',h.env.FACE_AUTH_POLICY_VERSION,'--fixtures',fixtures,'--operator-receipt',path];
    try{
      await h.engine.exec(await readFile(migration,'utf8'));
      const handle=createHandler(h.app), controls=[], writes=[], tokens=[];
      let owner, foreignGrant;
      const local=async(url,init)=>{
        assert.equal(new URL(url).origin,new URL(prod).origin);
        assert.equal(url.startsWith(prod+'/'),true);
        const request=new Request(url,init);
        assert.equal(request.headers.has('x-lovelies-pilot-access'),false);
        if(request.headers.has('authorization'))tokens.push(request.headers.get('authorization').slice(7));
        const route=new URL(url).pathname.slice(new URL(prod).pathname.length);
        if(route==='/auth/face/profile/control'||route==='/auth/face/profile/action')controls.push((await request.clone().json()).account_id);
        if(request.method==='PATCH')writes.push(route);
        if(foreignGrant)assert.notEqual(request.headers.get('authorization'),'Bearer '+foreignGrant);
        const reply=await handle(request);
        if(route==='/auth/anonymous' && !owner)owner=(await reply.clone().json()).account_id;
        if(fault==='lost_signup_reply' && route.startsWith('/auth/face/enroll/') && route.endsWith('/complete'))throw Error('simulated transport loss');
        if(reply.ok && route.endsWith('/complete') && ((fault==='foreign_signup'&&route.includes('/enroll/')) ||
            (fault==='foreign_return'&&route.includes('/identify/')))) {
          const returned=await reply.json();
          foreignGrant=returned.access_token;
          return Response.json({...returned,account_id:crypto.randomUUID()});
        }
        return reply;
      };
      if(fault==='none'){
        const receipt=await runHostedJourney(args,local);
        assert.equal(receipt.supabase_api,'production_edge');
        assert.equal(receipt.engine_withdrawal,'operator_readback_required');
        assert.equal(receipt.signed_owner_withdrawal,true);
        assert.equal(receipt.withdrawn_return_denied,true);
        assert.equal(receipt.new_device_and_session,true);
        assert.equal(receipt.same_roles_and_entitlements,true);
        assert.match(receipt.enrollment_challenge_sha256,/^[0-9a-f]{64}$/);
        assert.deepEqual(controls,[owner,owner]);
        await assert.rejects(runHostedJourney(args,unexpected),/requires_new_writable_file/);
      }else{
        const reason={foreign_signup:/signup_changed_account/,foreign_return:/return_did_not_restore_original_profile/,
          lost_signup_reply:/simulated transport loss/}[fault];
        await assert.rejects(runHostedJourney(args,local),reason);
        assert.deepEqual(controls,fault==='foreign_return'?[owner,owner]:[]);
        assert.deepEqual(writes,fault==='foreign_return'?['/me/profile']:[]);
      }
      const data=await readFile(path,'utf8'), records=data.trim().split('\n').map(x=>JSON.parse(x));
      assert.equal((await stat(path)).mode&0o777,0o600);
      assert.equal(records[0].event,'started');
      const challenge=records.find(r=>r.event==='enrollment_challenge');
      assert.match(challenge.account_sha256,/^[0-9a-f]{64}$/);
      assert.ok(!data.includes(owner));
      assert.ok(tokens.every(token=>!data.includes(token)));
      const row=await h.db.one('SELECT status,face_record FROM hosted_face_enrollments WHERE tenant=? AND challenge_id=?','lovelies',challenge.challenge_id);
      assert.equal(row.status,['none','foreign_return'].includes(fault)?'retiring':'active');
      if(row.status==='retiring'){
        await maintainHostedFaces(h.app);
        assert.deepEqual(await h.db.one(`SELECT status,retired_at IS NOT NULL AS acknowledged,face_record IS NULL AS envelope_erased,
          account_id IS NULL AS account_unlinked FROM hosted_face_enrollments WHERE tenant='lovelies' AND challenge_id=?`,challenge.challenge_id),
          {status:'retired',acknowledged:true,envelope_erased:true,account_unlinked:true});
      }
      if(fault==='lost_signup_reply'){
        const prior=process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256, ticket=process.env.LOVELIES_OPENFACE_PILOT_ACCESS;
        const options=['--lovelies-api',stage,'--fixtures',fixtures,'--policy',h.env.FACE_AUTH_POLICY_VERSION,'--recover-fixture'];
        const targets=[];
        const staging=async(url,init)=>{
          assert.ok(url.startsWith(stage+'/'));
          const route=url.slice(stage.length);
          const req=new Request('http://isolated.test'+route,init);
          assert.equal(req.headers.get('x-lovelies-pilot-access'),'x'.repeat(43));
          if(route.endsWith('/control')||route.endsWith('/action'))targets.push((await req.clone().json()).account_id);
          return handle(req);
        };
        try {
          process.env.LOVELIES_OPENFACE_PILOT_ACCESS='x'.repeat(43);
          delete process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256;
          await assert.rejects(runHostedJourney(options,unexpected),/prior_staging_account_digest_required/);
          process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256='0'.repeat(64);
          await assert.rejects(runHostedJourney(options,staging),/fixture_recovery_owner_mismatch/);
          assert.deepEqual(targets,[]);
          process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256=challenge.account_sha256;
          const recovered=await runHostedJourney(options,staging);
          assert.equal(recovered.operation,'recovered_and_withdrew_pinned_pilot_identity');
          assert.deepEqual(targets,[owner,owner]);
        } finally {
          if(prior===undefined)delete process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256;else process.env.LOVELIES_OPENFACE_PILOT_ACCOUNT_SHA256=prior;
          if(ticket===undefined)delete process.env.LOVELIES_OPENFACE_PILOT_ACCESS;else process.env.LOVELIES_OPENFACE_PILOT_ACCESS=ticket;
        }
      }
      assert.equal(records.some(r=>r.event==='signed_withdrawal_applied'),['none','foreign_return'].includes(fault));
    }finally{await h.close();await rm(dir,{recursive:true,force:true});}
  });
});

test('a private observer brackets each real Lovelies client HTTP completion and a failed count triggers known-owner cleanup',
  {skip:!available && 'set OPENFACE_QUALIFICATION_FIXTURES to the pinned captures'},async t=>{
  for(const phase of ['success','bad_before','bad_after','hold_cancelled'])await t.test(phase,async()=>{
    const h=await startHarness({consumeQueue:false,vars:{HOSTED_OPENFACE:syntheticEngine()}});
    const dir=await mkdtemp(join(tmpdir(),'gobs-')),socket=join(dir,'g.sock'),keyFile=join(dir,'admin');
    const key='local-scoped-gallery-admin-'+crypto.randomUUID(),events=[],requests=[],completes=[];
    const prev=process.env.LOVELIES_OPENFACE_PILOT_ACCESS;process.env.LOVELIES_OPENFACE_PILOT_ACCESS='x'.repeat(43);
    const engineOrigin='https://openface-engine-staging.ikanisa.workers.dev';
    let upstream,observer,readyRequests=0;
    try{
      await h.engine.exec(await readFile(migration,'utf8'));const handle=createHandler(h.app);
      await writeFile(keyFile,JSON.stringify({admin:key,origin:engineOrigin,app:'lovelies'}),{mode:0o600});
      // A loopback read-only test service stands in for the authenticated engine readiness API.
      // Only hosted runs can provide evidence of an actual 2,000-subject engine gallery.
      upstream=createServer(async(req,res)=>{
        assert.equal(req.url,'/v1/apps/lovelies/health/ready');assert.equal(req.method,'GET');
        assert.equal(req.headers.authorization,'Bearer '+key);
        const appLinks=await h.db.one("SELECT count(*) active FROM hosted_face_enrollments WHERE status='active'");
        const current=++readyRequests;
        const mismatch=phase==='bad_before'&&current===2||phase==='bad_after'&&current===3;
        res.setHeader('Content-Type','application/json');
        res.end(JSON.stringify({ready:true,auth_profiles:1999+appLinks.active-(mismatch?1:0),match_profiles:13,model:'fixture-model',fingerprint:'2'.repeat(64)}));
      });
      await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
      observer=await startGalleryObserver({socket,origin:engineOrigin,adminFile:keyFile,relay:'http://127.0.0.1:'+upstream.address().port,
        report(event){events.push(event);if(event.event==='gallery_hold_ready'){
          assert.equal(requests.filter(p=>p.includes('/identify/')).length,0);
          setImmediate(()=>phase==='hold_cancelled'?void observer.close():observer.resume());
        }}});
      const local=async(url,init)=>{
        assert.ok(url.startsWith(stage+'/'));const route=url.slice(stage.length);requests.push(route);
        const req=new Request('http://qualified-stage.test'+route,init);
        assert.equal(req.headers.get('x-lovelies-pilot-access'),'x'.repeat(43));
        assert.notEqual(req.headers.get('authorization'),'Bearer '+key);
        if(/\/auth\/face\/identify\/[^/]+\/complete$/.test(route))completes.push(route);
        return handle(req);
      };
      const args=['--lovelies-api',stage,'--policy',h.env.FACE_AUTH_POLICY_VERSION,'--fixtures',fixtures,'--gallery-observer',socket,
        '--fresh-logins','2','--hold-after-enroll'];
      if(phase==='success'){
        const result=await runHostedJourney(args,local);
        assert.equal(result.enrollment_complete_posts,1);assert.equal(result.successful_fresh_logins,2);assert.equal(result.withdrawn_negative_complete_posts,1);
        assert.equal(new Set(completes).size,3);
        assert.equal(result.operator_hold_observation.auth_profiles,2000);
        assert.ok(result.operator_hold_observation.released_at_ms>=result.operator_hold_observation.observed_at_ms);
        const [one,two]=result.fresh_login_samples;
        assert.notEqual(one.guest_account_sha256,two.guest_account_sha256);
        assert.notEqual(one.new_device_sha256,two.new_device_sha256);assert.notEqual(one.challenge_sha256,two.challenge_sha256);
        for(const sample of [one,two]){
          assert.equal(sample.account_sha256,result.original.account_sha256);assert.equal(sample.profile_sha256,result.original.profile_sha256);
          assert.equal(sample.profile_revision_sha256,result.original.profile_revision_sha256);
          assert.equal(sample.capture_posts,1);assert.ok(sample.complete_round_trip_ms>0);
          assert.equal(sample.before.auth_profiles,2000);assert.equal(sample.after.auth_profiles,2000);
          assert.equal(sample.before.readback.path,'/v1/apps/lovelies/health/ready');assert.equal(sample.after.readback.http_status,200);
          assert.equal(sample.before.readback.transport,'operator_loopback_service_binding');
          assert.equal(sample.before.match_profiles,13);assert.equal(sample.after.challenge_sha256,sample.challenge_sha256);
          assert.ok(sample.before.observed_at_ms<=Date.parse(sample.complete_start_utc)&&Date.parse(sample.complete_end_utc)<=sample.after.observed_at_ms);
          assert.ok(sample.saved_name_equal&&sample.roles_equal&&sample.entitlements_equal&&sample.session_refreshed&&sample.prior_guest_revoked);
        }
        assert.equal(result.signed_owner_withdrawal,true);assert.equal(readyRequests,5);
      }else{
        await assert.rejects(runHostedJourney(args,local),phase==='hold_cancelled'?/gallery_observation_unavailable/:/gallery_count_mismatch/);
        assert.equal(completes.length,phase==='bad_after'?1:0);
      }
      assert.equal((await h.db.one("SELECT count(*) active FROM hosted_face_enrollments WHERE status='active'")).active,0);
      const files=(await readdir(dir)).filter(name=>name.endsWith('.jsonl'));
      assert.equal(files.length,1);
      const receipt=await readFile(join(dir,files[0]),'utf8');
      assert.ok(!receipt.includes(key)&&!JSON.stringify(events).includes(key));assert.ok(receipt.includes('signed_withdrawal_applied'));
      if(phase==='bad_after')assert.ok(receipt.includes('identify_complete_unbracketed'));
    }finally{
      if(prev===undefined)delete process.env.LOVELIES_OPENFACE_PILOT_ACCESS;else process.env.LOVELIES_OPENFACE_PILOT_ACCESS=prev;
      await observer?.close();if(upstream)await new Promise(resolve=>upstream.close(resolve));await h.close();await rm(dir,{recursive:true,force:true});
    }
  });
});

test('gallery modes reject undersized samples, unscoped destinations and loose operator-file permissions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'gops-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'admin');await writeFile(file,'a'.repeat(43),{mode:0o644});const socket=join(dir,'f.sock');
  const origin='https://openface-engine-staging.ikanisa.workers.dev';
  await assert.rejects(startGalleryObserver({socket,origin,adminFile:file}),/private_admin_file/);
  await assert.rejects(startGalleryObserver({socket,origin:origin+'/x',adminFile:file}),/fixed_lovelies_engine_origin/);
  await assert.rejects(startGalleryObserver({socket,origin,adminFile:file,relay:'https://example.invalid'}),/invalid_observer_service_binding/);
  await assert.rejects(runHostedJourney(['--lovelies-api',stage,'--gallery-observer',socket,'--fresh-logins','1'],unexpected),/invalid_fresh_login_count/);
  await assert.rejects(runHostedJourney(['--gallery-observer',socket],unexpected),/normal_hosted_gallery_journey_required/);
  await assert.rejects(runHostedJourney(['--hold-after-enroll'],unexpected),/gallery_observer_required_for_hold/);
});
