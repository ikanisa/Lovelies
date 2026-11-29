import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {notificationRosterFixture} from './notification-roster-fixture.mjs';
import {startHarness as startHostedHarness} from './runtime-harness.mjs';
import {SupabaseManagedAuth} from '../src/managed-auth-provider.ts';
import {pushRosterReady,requiresPushRoster} from '../src/push-roster.ts';

test('hosted v15 ignores roster settings and does not expose session-bound export deliveries',async t=>{
  let calls=0;
  const h=await startHostedHarness({consumeQueue:false,vars:{
    PUSH_LEDGER_ID:crypto.randomUUID(),PUSH_LEDGER_BOOTSTRAP_ID:crypto.randomUUID(),PUSH_PROVIDER_GENERATION:'a'.repeat(64)
  },pushService:async()=>{calls++;throw Error('unexpected roster request');}});
  t.after(()=>h.close());
  const id=crypto.randomUUID();
  assert.equal(await pushRosterReady(h.app),false);
  assert.equal(await requiresPushRoster(h.app,id),false);
  const health=await h.json('/health');
  assert.equal(health.database_ready,true);
  assert.equal(health.schema_version,15);
  const response=await h.json(`/privacy-exports/${id}/deliveries`,{body:{operation_key:crypto.randomUUID()}},404);
  assert.equal(response.error.code,'route_not_found');
  assert.equal(calls,0);
});

test('push readiness requires serving exact bootstrap and actual provider generation',{timeout:40000},async t=>{
  const f=await notificationRosterFixture(t,{devices:0});assert.equal(await pushRosterReady(f.h.app),true);
  const unusedInference={fetch:async()=>{throw Error('Readiness must not run inference');}};
  f.h.env.FACE_AUTH_VERIFIER=unusedInference;f.h.env.PHOTO_PROCESSOR=unusedInference;
  f.h.env.MODEL_SERVICE_READINESS=async()=>true;
  let settingsReads=0;
  f.h.env.MANAGED_AUTH_ENCRYPTION_KEY=randomBytes(32).toString('base64url');
  f.h.env.MANAGED_AUTH=new SupabaseManagedAuth('http://127.0.0.1:54321','synthetic-anon','synthetic-service',async(input,init)=>{
    assert.equal(new URL(input).pathname,'/auth/v1/settings');
    assert.equal(init.method,'GET');
    settingsReads++;
    return Response.json({disable_signup:false,external:{anonymous_users:true}});
  });
  const healthy=await f.h.json('/ready');
  assert.equal(healthy.push_roster_ready,true);assert.equal(healthy.database_ready,true);
  assert.equal(healthy.inference_ready,true);
  assert.equal(healthy.managed_auth_ready,true);assert.equal(settingsReads,1);
  const auth=f.h.env.MANAGED_AUTH;
  delete f.h.env.MANAGED_AUTH;
  const missingAuth=await f.h.json('/ready',{},503);
  assert.equal(missingAuth.managed_auth_ready,false);assert.equal(missingAuth.push_roster_ready,true);
  f.h.env.MANAGED_AUTH=auth;
  f.h.env.PUSH_LEDGER_BOOTSTRAP_ID=crypto.randomUUID();assert.equal(await pushRosterReady(f.h.app),false);
  const wrongBootstrap=await f.h.json('/ready',{},503);
  assert.equal(wrongBootstrap.push_roster_ready,false);assert.equal(wrongBootstrap.database_ready,true);
  assert.equal((await f.h.json('/health')).status,'ok');
  f.h.env.PUSH_LEDGER_BOOTSTRAP_ID=f.provider.bootstrap;f.h.env.PUSH_PROVIDER_GENERATION='a'.repeat(64);assert.equal(await pushRosterReady(f.h.app),false);
  f.h.env.PUSH_PROVIDER_GENERATION=f.provider.generation;
  const service=f.h.env.PUSH_SERVICE;delete f.h.env.PUSH_SERVICE;
  const missing=await f.h.json('/ready',{},503);
  assert.equal(missing.push_roster_ready,false);assert.ok(missing.missing.includes('PUSH_SERVICE'));
  f.h.env.PUSH_SERVICE=service;
  await f.provider.send('/v2/fence',f.provider.envelope({reason:'storage_integrity_unconfirmed'}));
  assert.equal(await pushRosterReady(f.h.app),false);
  assert.equal((await f.h.json('/ready',{},503)).push_roster_ready,false);
});
