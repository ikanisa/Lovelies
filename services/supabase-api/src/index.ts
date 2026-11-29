import { handleAudience } from './audience.ts';
import { authenticate, assertActor, handleAuth } from './auth.ts';
import { handleFaceAuth } from './face-auth.ts';
import { handleHostedFaceAuth } from './hosted-face-auth.ts';
import { reconcileHostedFaceWithdrawals } from './hosted-face-maintenance.ts';
import { handleFaceProfile } from './face-profile.ts';
import { handleSharing } from './sharing.ts';
import { handleGallery } from './gallery.ts';
import { handleProfile } from './profile.ts';
import { handleIdentity } from './identity.ts';
import { handleEntitlements } from './entitlements.ts';
import { handleDownloadV2 } from './download-v2.ts';
import { handleOperatorAccess } from './operator-access.ts';
import { handleOperatorRecovery } from './operator-recovery.ts';
import { uploadBudgetConfiguration } from './upload-budgets.ts';
import { pushRosterReady } from './push-roster.ts';
import { managedAuthEnabled, validateManagedAuthConfiguration } from './managed-auth.ts';
import { validateManagedAuthDatabase } from './managed-auth-database.ts';
import { handleOperators } from './operators.ts';
import { handleAdminUsers } from './admin-users.ts';
import { handleNotifications } from './notifications.ts';
import { handleRetention } from './retention.ts';
import { handleProcessing } from './processing.ts';
import { handlePrivacy } from './privacy.ts';
import { ApiError, digest, ok, type AppContext, type Database, type SupabaseEnv } from './types.ts';
import { databaseReadiness, productSchemaReadiness } from './schema-readiness.ts';
import { isCombinedFaceCaptureRoute,qualifyFaceCapture } from './combined-face-qualification.ts';
import { combinedQualificationReadiness } from './combined-schema-qualification.ts';
import { qualifyManagedLogout,qualifyManagedRefresh,qualifyAnonymousSignup,type CandidateAuth } from './combined-anonymous-qualification.ts';
import { maintain } from './jobs.ts';

export function createApp(db:Database,env:SupabaseEnv,now=Date.now):AppContext {
  return applicationContext(db,env,now);
}
export function createProductQualificationApp(db:Database,env:SupabaseEnv,now=Date.now):AppContext {
  if(env.APP_ENV !== 'test')throw new Error('Schema 19 qualification requires a test environment');
  return applicationContext(db,env,now,19);
}
function applicationContext(db:Database,env:SupabaseEnv,now:()=>number,productSchema?:19):AppContext {
  const app:AppContext={db,env,now,...(productSchema ? {productSchema} : {}),authenticate:request=>authenticate(request,app),assertActor:actor=>assertActor(actor,app)};return app;
}
function failure(error:unknown):Response {
  if(error instanceof ApiError)return ok({error:{code:error.code}},error.status);
  console.error('lovelies_api_failure',error instanceof Error?error.name:'unknown');return ok({error:{code:'internal_error'}},500);
}
function cancelUnusedBody(body:ReadableStream<Uint8Array>|null|undefined):void {
  if(!body||body.locked)return;
  // Cancellation can be initiated, but an uncooperative underlying source may
  // never settle its promise. Do not let it hold an already-decided response.
  try{void body.cancel().catch(()=>{});}catch{}
}
function missingConfiguration(env:SupabaseEnv):string[]{
  const missing:string[]=[];
  for(const key of ['PHOTOS','QUARANTINE','PRIVACY_EXPORTS','PHOTO_JOBS','FACE_AUTH_VERIFIER','PHOTO_PROCESSOR','MODEL_SERVICE_READINESS'] as const)if(!env[key])missing.push(key);
  for(const key of ['AUTH_SIGNING_SECRET','MEDIA_SIGNING_SECRET','INTERNAL_MAINTENANCE_SECRET'] as const)if((env[key]?.length??0)<32)missing.push(key);
  for(const key of ['FACE_AUTH_POLICY_VERSION','PHOTO_MODEL_VERSION','PUBLIC_API_BASE_URL'] as const)if(!env[key]?.trim())missing.push(key);
  return missing;
}
async function limitAuth(request:Request,ctx:AppContext,lane:string):Promise<void>{
  const slot=Math.floor(ctx.now()/60000);
  // Validate the gateway's trusted proxy chain before relying on per-IP limits.
  // Raw addresses are never retained.
  const address=(request.headers.get('x-forwarded-for')??'gateway-unavailable').split(',').at(-1)!.trim();
  const key=await digest(`${lane}:${slot}:${address}`);
  await ctx.db.transaction(async()=>{
    await ctx.db.run('DELETE FROM request_limits WHERE expires_at<?',ctx.now());
    const prior=await ctx.db.one<{hits:number}>('SELECT hits FROM request_limits WHERE key=?',key);
    if(prior&&prior.hits>=(lane==='profile'?120:30))throw new ApiError(429,'authentication_rate_limited');
    await ctx.db.run('INSERT INTO request_limits(key,hits,expires_at) VALUES(?,1,?) ON CONFLICT(key) DO UPDATE SET hits=request_limits.hits+1',key,(slot+2)*60000);
  });
}
async function maintenanceAuthorized(request:Request,env:SupabaseEnv,scope:'application'|'hosted-face'):Promise<boolean>{
  const {INTERNAL_MAINTENANCE_SECRET:all,LOVELIES_FACE_RECONCILE_TOKEN:face}=env;
  const secret=scope==='hosted-face'?face:all;
  if(!secret||secret.length<32||face===all)return false;
  const candidate=request.headers.get('authorization')??'';
  return (await digest(candidate))===(await digest('Bearer '+secret));
}
export function normalizedRequest(request:Request):Request {
  const url=new URL(request.url);
  for(const prefix of ['/functions/v1/lovelies-api','/lovelies-api']){
    if(url.pathname===prefix||url.pathname.startsWith(prefix+'/')){url.pathname=url.pathname.slice(prefix.length)||'/';break;}
  }
  return new Request(url,request);
}
export function createHandler(ctx:AppContext):(request:Request)=>Promise<Response>{
  return buildHandler(ctx);
}
/** Bounded, unwired test lane: the real Edge entrypoint cannot opt into it. */
export function createCombinedQualificationHandler(ctx:AppContext,custody:CandidateAuth):(request:Request)=>Promise<Response>{
  if(ctx.env.APP_ENV!=='test')throw new Error('Combined Edge qualification is test-only');
  return buildHandler(ctx,custody);
}
function buildHandler(ctx:AppContext,candidate?:CandidateAuth):(request:Request)=>Promise<Response>{
  const historical = ctx.productSchema === 19;
  if(historical && (candidate || ctx.env.APP_ENV !== 'test'))throw new Error('Invalid schema qualification context');
  const readiness=()=>candidate ? combinedQualificationReadiness(ctx) : historical ? productSchemaReadiness(ctx.db) : databaseReadiness(ctx.db);
  const requireCurrentDatabase=async()=>{if(!(await readiness()).ready)throw new ApiError(503,'database_schema_not_ready');};
  return async incoming=>{
    const origin=incoming.headers.get('origin');
    const allowed=new Set((ctx.env.ALLOWED_ORIGINS??'').split(',').map(x=>x.trim()).filter(Boolean));
    if(ctx.env.PUBLIC_APP_BASE_URL)allowed.add(ctx.env.PUBLIC_APP_BASE_URL);
    let response:Response|undefined,activeRequest:Request|undefined;
    const decorate=(value:Response):Response=>{
      const headers=new Headers(value.headers);headers.set('Cache-Control','no-store, private');headers.set('X-Content-Type-Options','nosniff');headers.set('Access-Control-Expose-Headers','X-Lovelies-Source-Version, X-Lovelies-Content-SHA256');headers.set('Vary','Origin');
      if(origin&&allowed.has(origin))headers.set('Access-Control-Allow-Origin',origin);else headers.delete('Access-Control-Allow-Origin');
      return new Response(value.body,{status:value.status,statusText:value.statusText,headers});
    };
    const requestFailure=(error:unknown):Response=>{
      const failedRequest=activeRequest??normalizedRequest(incoming);
      const path=new URL(failedRequest.url).pathname;
      if(candidate&&failedRequest.method==='POST'&&path==='/auth/anonymous'&&(!(error instanceof ApiError)||error.status>=500))
        return ok({error:{code:'managed_auth_signup_outcome_unresolved'}},503);
      if(candidate&&failedRequest.method==='POST'&&path==='/auth/session/refresh'&&(!(error instanceof ApiError)||error.status>=500))
        return ok({error:{code:'managed_auth_refresh_outcome_unresolved'}},503);
      if(candidate&&failedRequest.method==='POST'&&path==='/auth/logout'&&(!(error instanceof ApiError)||error.status>=500))
        return ok({error:{code:'managed_auth_logout_outcome_unresolved'}},503);
      if(/^\/downloads\/v2\/(sign|status|content)$/.test(path)&&(!(error instanceof ApiError)||error.status>=500))
        return ok({error:{code:'download_operation_outcome_unresolved'}},503);
      return failure(error);
    };
    try{return await ctx.db.invocation(async()=>{
      const request=normalizedRequest(incoming);activeRequest=request;
      try{
        if(origin&&!allowed.has(origin))throw new ApiError(403,'origin_not_allowed');
        const path=new URL(request.url).pathname;
        const qualifySignup=candidate&&request.method==='POST'&&path==='/auth/anonymous';
        const qualifyRefresh=candidate&&request.method==='POST'&&path==='/auth/session/refresh';
        const qualifyLogout=candidate&&request.method==='POST'&&path==='/auth/logout';
        const qualifyCapture=candidate&&isCombinedFaceCaptureRoute(path,request.method);
        if(candidate&&!qualifySignup&&!qualifyRefresh&&!qualifyLogout&&!qualifyCapture&&(request.method!=='GET'||!['/health','/ready','/me'].includes(path)))
          throw new ApiError(503,'combined_route_unqualified');
        if(request.method==='OPTIONS'){
          if(!origin)throw new ApiError(403,'origin_required');
          response=new Response(null,{status:204,headers:{'Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS','Access-Control-Allow-Headers':'Authorization,Content-Type,X-Lovelies-Download-Capability,X-Lovelies-Capture-SHA256,X-Lovelies-Device-Signature,X-Lovelies-Capture-Bytes,X-Lovelies-Chunk-SHA256','Access-Control-Max-Age':'600'}});
        }else if(request.method==='GET'&&(path==='/health'||path==='/ready')){
          const {version,ready}=await readiness();
          const missing=path==='/ready'?missingConfiguration(ctx.env):[];
          if(historical && path==='/ready'){
            if(ctx.env.PUSH_PROVIDER_GENERATION || ctx.env.PUSH_LEDGER_ID || ctx.env.PUSH_LEDGER_BOOTSTRAP_ID){
              for(const key of ['PUSH_SERVICE','PUSH_PROVIDER_GENERATION','PUSH_LEDGER_ID','PUSH_LEDGER_BOOTSTRAP_ID'] as const)
                if(!ctx.env[key])missing.push(key);
            }
            missing.push(...uploadBudgetConfiguration(ctx.env).missing);
          }
          let inferenceReady:boolean|undefined;
          if(path==='/ready'){
            inferenceReady=false;
            if(ready)try{inferenceReady=!!ctx.env.MODEL_SERVICE_READINESS&&await ctx.env.MODEL_SERVICE_READINESS(request.signal)===true;}catch{inferenceReady=false;}
          }
          let managedAuthReady:boolean|undefined, pushReady:boolean|undefined;
          if(historical && path==='/ready'){
            managedAuthReady=false; pushReady=false;
            if(ready){
              try{
                if(managedAuthEnabled(ctx)){
                  await validateManagedAuthConfiguration(ctx);
                  await validateManagedAuthDatabase(ctx);
                  managedAuthReady=await ctx.env.MANAGED_AUTH!.ready();
                }
              }catch{managedAuthReady=false;}
              try{pushReady=await pushRosterReady(ctx);}catch{pushReady=false;}
            }
          }
          const available=ready&&!missing.length&&inferenceReady!==false&&managedAuthReady!==false&&pushReady!==false;
          response=ok({status:available?'ok':'unavailable',service:'lovelies-supabase-api',database:'supabase_postgresql',database_ready:ready,schema_version:version,missing,
            ...(path==='/ready'?{inference_ready:inferenceReady}:{}),
            ...(managedAuthReady === undefined ? {} : {managed_auth_ready:managedAuthReady,push_roster_ready:pushReady}),verification:'registered_face_comparison',liveness_required:false,hosted_provider_acceptance:false},available?200:503);
        }else if(path==='/_internal/hosted-face/maintain'&&request.method==='POST'){
          if(!await maintenanceAuthorized(request,ctx.env,'hosted-face'))throw new ApiError(404,'route_not_found');
          await requireCurrentDatabase();
          await reconcileHostedFaceWithdrawals(request,ctx);
          response=ok({reconciled:true});
        }else if(path==='/_internal/maintenance'&&request.method==='POST'){
          if(!await maintenanceAuthorized(request,ctx.env,'application'))throw new ApiError(404,'route_not_found');
          await requireCurrentDatabase();
          const result=await maintain(ctx);response=ok(result,result.maintenance_errors||result.failed?503:200);
        }else{
          if(path.startsWith('/_internal'))throw new ApiError(404,'route_not_found');
          await requireCurrentDatabase();
          if(candidate&&qualifySignup){
            response=await qualifyAnonymousSignup(request,ctx,candidate);
          }else if(candidate&&qualifyRefresh){
            response=await qualifyManagedRefresh(request,ctx,candidate);
          }else if(candidate&&qualifyLogout){
            response=await qualifyManagedLogout(request,ctx,candidate);
          }else if(candidate&&qualifyCapture){
            response=await qualifyFaceCapture(request,ctx,candidate);
          }else if(candidate){
            const actor=await authenticate(request,ctx);
            const assertCurrent=actor.authMethod==='anonymous'?candidate.assertAnonymousSession:
              path==='/me'?candidate.assertManagedRegisteredSession:undefined;
            if(!assertCurrent)throw new ApiError(503,'combined_route_unqualified');
            await assertCurrent(actor.accountId,actor.sessionId);
            const found=await handleAuth(request,ctx);
            if(!found)throw new ApiError(404,'route_not_found');
            await assertCurrent(actor.accountId,actor.sessionId);
            response=found;
          }else{
            if(path==='/auth/anonymous'&&request.method==='POST')await limitAuth(request,ctx,'anonymous');
            if(path.startsWith('/auth/face/recovery/'))await limitAuth(request,ctx,'recovery');
            if(path.startsWith('/auth/face/profile/'))await limitAuth(request,ctx,'profile');
            if(path.startsWith('/auth/face/identify/')||path.startsWith('/auth/face/enroll/')||path==='/auth/face/link/complete')
              await limitAuth(request,ctx,'hosted-face');
            let handled:Response|null=null;
            for(const handler of [handleAuth,handleAudience,handleFaceProfile,handleHostedFaceAuth,handleFaceAuth,handleIdentity,handleProfile,handleProcessing,handleSharing,handleGallery,...(historical?[]:[handleDownloadV2]),handleEntitlements,handleOperatorAccess,handleOperatorRecovery,handleOperators,handleAdminUsers,handleNotifications,handleRetention,handlePrivacy]){
              handled=await handler(request,ctx);if(handled)break;
            }
            if(!handled)throw new ApiError(404,'route_not_found');response=handled;
          }
        }
      }catch(error){response=requestFailure(error);}
      finally{cancelUnusedBody(request.body);}
      response=decorate(response);return response;
    });}catch(error){
      // The invocation's final admission can fail after a private response was
      // constructed. Start cancelling that body before returning the same
      // JSON/CORS error contract; no stale payload is released merely because
      // its last query passed. Cancellation itself may remain unsettled.
      cancelUnusedBody(response?.body);
      const body=(activeRequest??incoming).body;
      cancelUnusedBody(body);
      return decorate(requestFailure(error));
    }
  };
}
