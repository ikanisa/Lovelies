import { accountRoles, authenticate, assertEnrollmentActor, assertRefreshActor, insertPreparedSession, prepareSession, type AccountRow, type SessionRow, type SessionSpec } from './auth.ts';
import { ApiError, digest, jsonBody, ok, stable, type AppContext, type Actor } from './types.ts';

import type { RestoreTransactionScope } from './restore-transaction.ts';

export type CandidateAuth={
  prepareRegisteredRefresh?(account:string,predecessor:string,attempt:string,authorize:()=>Promise<void>):Promise<string>;
  bindRegisteredRefresh?(binding:string,account:string,predecessor:string,successor:string):Promise<void>;
  managedReturningPredecessor?(account:string,device:string):Promise<string>;
  stageManagedReturning?(input:Readonly<{account:string;session:string;challenge:string;successor:string;manifestHash:string;device:string}>,restore:RestoreTransactionScope):Promise<void>;
  bindManagedReturning?(account:string,predecessor:string,successor:string,device:string):Promise<void>;
  assertManagedEnrollmentStatus?(account:string,registered:boolean):Promise<void>;
  stageManagedEnrollment?(input:Readonly<{account:string;session:string;challenge:string;successor:string;manifestHash:string}>,restore:RestoreTransactionScope):Promise<void>;
  bindManagedEnrollment?(account:string,predecessor:string,successor:string):Promise<void>;
  assertManagedRegisteredSession?(account:string,session:string):Promise<void>;
  assertAnonymousSession(account:string,session:string):Promise<void>;
  prepareAnonymousSignup?(account:string,attempt:string):Promise<string>;
  bindAnonymousSession?(binding:string,account:string,session:string):Promise<void>;
  prepareAnonymousRefresh?(account:string,predecessor:string,attempt:string):Promise<string>;
  bindAnonymousRefresh?(binding:string,account:string,predecessor:string,successor:string):Promise<void>;
  retireRegisteredSession?(actor:Actor,ctx:AppContext,operationID:string):Promise<void>;
  retireAnonymousSession?(account:string,session:string,operationID:string):Promise<void>;
};
const encoder=new TextEncoder();
const retry=()=>new ApiError(503,'managed_auth_signup_outcome_unresolved');
function exactOperationKey(input:Record<string,unknown>,expected=['operation_key']):string{
  const key=input.operation_key;
  if(Object.keys(input).length!==expected.length||!expected.every(field=>Object.hasOwn(input,field))||typeof key!=='string'||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key))
    throw new ApiError(400,expected.length===1?'managed_auth_signup_input_invalid':'managed_auth_refresh_input_invalid');
  return key;
}
async function stableID(ctx:AppContext,kind:string,attempt:string):Promise<string>{
  const secret=ctx.env.AUTH_SIGNING_SECRET;
  if(!secret||secret.length<32)throw retry();
  const input=encoder.encode(secret);
  try{
    const key=await crypto.subtle.importKey('raw',input,{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const signed=new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(stable({namespace:'lovelies-local-combined-signup-v1',kind,attempt}))));
    const hex=Array.from(signed.slice(0,16),x=>x.toString(16).padStart(2,'0')).join('').split('');
    signed.fill(0);hex[12]='8';hex[16]=((Number.parseInt(hex[16],16)&3)|8).toString(16);
    const value=hex.join('');
    return [value.slice(0,8),value.slice(8,12),value.slice(12,16),value.slice(16,20),value.slice(20)].join('-');
  }finally{input.fill(0);}
}

/** A single explicitly opted-in test route. Repetition never returns old
 * credentials or creates another provider identity; recovery of a lost local
 * sign-in reply is not qualified as successful delivery. */
export async function qualifyAnonymousSignup(request:Request,ctx:AppContext,custody:CandidateAuth):Promise<Response>{
  if(ctx.env.APP_ENV!=='test'||!custody.prepareAnonymousSignup||!custody.bindAnonymousSession)
    throw new ApiError(503,'combined_route_unqualified');
  const attempt=exactOperationKey(await jsonBody(request,1024));
  const accountId=await stableID(ctx,'account',attempt),operation_id=await stableID(ctx,'operation',attempt);
  const input_hash=await digest(stable({route:'managed-anonymous-signup-v1',accountId,operation_id}));
  if(await ctx.db.one('SELECT id FROM accounts WHERE id=?',accountId))throw retry();
  let binding:string;
  try{binding=await custody.prepareAnonymousSignup(accountId,attempt);}
  catch{throw retry();}
  const prepared=await prepareSession({accountId,roles:['user'],authEpoch:1,authMethod:'anonymous'},ctx);
  const bind=custody.bindAnonymousSession;
  try{
    await ctx.db.transaction(async()=>{
      if(await ctx.db.one('SELECT id FROM accounts WHERE id=?',accountId))throw retry();
      await ctx.db.run(`INSERT INTO accounts(id,name,roles_json,auth_epoch,identity_state,created_at) VALUES(?,'','["user"]',1,'anonymous',?)`,accountId,ctx.now());
      await ctx.db.run('INSERT INTO account_preferences(account_id,updated_at) VALUES(?,?)',accountId,ctx.now());
      await insertPreparedSession(prepared,ctx,true);
      await bind(binding,accountId,prepared.id);
    },{operation_id,input_hash,allocations:{id_0:accountId},events:[]});
    await custody.assertAnonymousSession(accountId,prepared.id);
  }catch{throw retry();}
  return ok(prepared.credentials,201);
}

const refreshUnresolved=()=>new ApiError(503,'managed_auth_refresh_outcome_unresolved');
/** Test-only delivery of freshly committed credentials. Exact predecessor is
 * authorized by its own distinct app refresh credential, not caller IDs or a
 * provider JWT. Retry cannot get a second dispatch or old credentials. */
export async function qualifyManagedRefresh(request:Request,ctx:AppContext,custody:CandidateAuth):Promise<Response>{
  if(ctx.env.APP_ENV!=='test')throw new ApiError(503,'combined_route_unqualified');
  const body=await jsonBody(request,1024),attempt=exactOperationKey(body,['operation_key','refresh_token']);
  if(typeof body.refresh_token!=='string'||!/^lvs_[A-Za-z0-9_-]{43}$/.test(body.refresh_token))
    throw new ApiError(401,'refresh_invalid');
  const refreshHash=await digest(body.refresh_token);
  const demand=async()=>{
    const prior=await ctx.db.one<SessionRow>('SELECT * FROM sessions WHERE refresh_hash=?',refreshHash);
    if(!prior||!['anonymous','registered_face'].includes(prior.auth_method)||prior.refresh_consumed_at!==null)
      throw new ApiError(401,'refresh_invalid');
    const account=await ctx.db.one<AccountRow>('SELECT * FROM accounts WHERE id=?',prior.account_id);
    if(!account)throw new ApiError(401,'refresh_invalid');
    const method=prior.auth_method as SessionSpec['authMethod'];
    const actor={accountId:prior.account_id,sessionId:prior.id,roles:accountRoles(account.roles_json),expiresAt:prior.expires_at,
      authEpoch:prior.auth_epoch,authMethod:method};
    await assertRefreshActor(actor,ctx,true);
    const spec:SessionSpec={accountId:actor.accountId,roles:actor.roles,authEpoch:actor.authEpoch,authMethod:method};
    if(method==='registered_face'){
      // The combined fixture does not yet expose restricted/privacy-only refresh.
      await assertEnrollmentActor(actor,ctx,true);
      Object.assign(spec,{profileRevision:prior.face_profile_revision,profileEpoch:prior.face_profile_epoch,
        consentId:prior.face_consent_id,deviceId:prior.device_id,deviceRevision:prior.device_revision});
    }
    return {actor,spec};
  };
  const {actor,spec}=await ctx.db.read(demand);
  const registered=spec.authMethod==='registered_face';
  const prepare=registered?custody.prepareRegisteredRefresh:custody.prepareAnonymousRefresh;
  const bind=registered?custody.bindRegisteredRefresh:custody.bindAnonymousRefresh;
  const verify=registered?custody.assertManagedRegisteredSession:custody.assertAnonymousSession;
  if(!prepare||!bind||!verify)throw new ApiError(503,'combined_route_unqualified');
  const operation_id=await stableID(ctx,'rotation-operation',stable({account:actor.accountId,predecessor:actor.sessionId,attempt}));
  const input_hash=await digest(stable({route:registered?'managed-registered-rotation-v1':'managed-anonymous-rotation-v1',operation_id,predecessor:actor.sessionId}));
  const authorize=async()=>{
    const current=await demand();
    if(current.actor.sessionId!==actor.sessionId||stable(current.spec)!==stable(spec))throw refreshUnresolved();
  };
  try{
    const binding=await prepare(actor.accountId,actor.sessionId,attempt,authorize);
    const prepared=await prepareSession(spec,ctx);
    await ctx.db.transaction(async()=>{
      await authorize();
      await insertPreparedSession(prepared,ctx,!registered);
      await bind(binding,actor.accountId,actor.sessionId,prepared.id);
    },{operation_id,input_hash,allocations:{id_0:actor.sessionId},events:[]});
    await verify(actor.accountId,prepared.id);
    return ok(prepared.credentials);
  }catch{throw refreshUnresolved();}
}



/** Test-only terminal boundary. The authenticated bearer identifies the
 * session; accept the native clients' empty JSON but never a submitted ID. */
export async function qualifyManagedLogout(request:Request,ctx:AppContext,custody:CandidateAuth):Promise<Response>{
  if(ctx.env.APP_ENV!=='test')throw new ApiError(503,'combined_route_unqualified');
  if(request.body!==null&&Object.keys(await jsonBody(request,128)).length)
    throw new ApiError(400,'managed_auth_logout_input_invalid');
  const actor=await authenticate(request,ctx);
  const operation=await stableID(ctx,'logout-operation',stable({account:actor.accountId,session:actor.sessionId}));
  if(actor.authMethod==='registered_face'&&custody.retireRegisteredSession)
    await custody.retireRegisteredSession(actor,ctx,operation);
  else if(actor.authMethod==='anonymous'&&custody.retireAnonymousSession)
    await custody.retireAnonymousSession(actor.accountId,actor.sessionId,operation);
  else throw new ApiError(503,'combined_route_unqualified');
  return ok({status:'logged_out'});
}
