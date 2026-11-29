import assert from 'node:assert/strict';
import test from 'node:test';
import {rotateManagedAuth} from './local-supabase-rotate-managed-auth.mjs';
import {runWorker} from './local-supabase-managed-auth-rotation-worker.mjs';
import {recoveryCommand} from './local-supabase-operator-entry.mjs';
import {operate} from './local-supabase-operate.mjs';
import {localOperatorStatus} from './local-supabase-schema.mjs';

test('source-only status requires no runtime, provider or database access',async()=>{
 const status=await localOperatorStatus();
 assert.equal(status.evidence,'source_only');assert.equal(status.schema_version,15);assert.equal(status.migrations,9);
 assert.equal(status.managed_auth_rotation_available,false);assert.equal(status.restore_controller_available,false);
 assert.deepEqual(await rotateManagedAuth(null,'status'),status);
 assert.deepEqual(await recoveryCommand('status'),status);
 assert.deepEqual(await operate('status',null),status);
});
test('v15 refuses unsupported host actions before accessing the runtime, secrets or any mutation',async()=>{
 const unused=new Proxy({}, {get(){throw Error('protected_runtime_was_read');}});
 for(const action of ['rotate','verify','abort','resume','resume-aborted'])
  await assert.rejects(rotateManagedAuth(unused,action),/managed_auth_rotation_unavailable/);
 await assert.rejects(runWorker(unused),/managed_auth_rotation_unavailable/);
 for(const action of ['begin','step'])await assert.rejects(recoveryCommand(action),/restore_controller_unavailable/);
 for(const action of ['initialize','scheduler','publish'])
  await assert.rejects(operate(action,unused),/local_edge_transport_unavailable/);
});
