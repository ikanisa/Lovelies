import { authenticate } from './auth.ts';
import type { CandidateAuth } from './combined-anonymous-qualification.ts';
import { completeQualifiedManagedEnrollment, completeQualifiedManagedReturning, getChallenge, handleFaceAuth, readQualifiedManagedEnrollment } from './face-auth.ts';
import { ApiError, type AppContext } from './types.ts';

const proof=/^\/auth\/face\/proof\/([0-9a-f-]{36})\/[0-2]$/;
const unavailable=()=>new ApiError(503,'combined_route_unqualified');
export function isCombinedFaceCaptureRoute(path:string,method:string):boolean{
  return method==='GET'&&path==='/auth/face/policy'||
    method==='POST'&&['/auth/face/registration/challenge','/auth/face/registration/complete','/auth/face/registration/recovery','/auth/face/registration/resume','/auth/face/challenge','/auth/face/complete'].includes(path)||
    method==='PUT'&&proof.test(path);
}
/** Initial enrollment, signed intent reconciliation and bounded same-device returning sign-in. */
export async function qualifyFaceCapture(request:Request,ctx:AppContext,custody:CandidateAuth):Promise<Response>{
  const path=new URL(request.url).pathname;
  if(ctx.env.APP_ENV!=='test'||!isCombinedFaceCaptureRoute(path,request.method))throw unavailable();
  const anonymous=async()=>{
    const actor=await authenticate(request,ctx);
    if(actor.authMethod!=='anonymous')throw unavailable();
    await custody.assertAnonymousSession(actor.accountId,actor.sessionId);
    return actor;
  };
  if(path==='/auth/face/registration/complete'){
    const stage=custody.stageManagedEnrollment,bind=custody.bindManagedEnrollment;
    if(!stage||!bind)throw unavailable();
    return completeQualifiedManagedEnrollment(request,ctx,{
      predecessor:async(account,session)=>{
        const actor=await anonymous();
        if(!session||actor.accountId!==account||actor.sessionId!==session)throw new ApiError(403,'enrollment_scope_invalid');
        return session;
      },
      beforeUpgrade:(input,restore)=>stage(input,restore),
      bindSuccessor:(account,predecessor,successor)=>bind(account,predecessor,successor.id),
    });
  }
  if(path==='/auth/face/complete'){
    const find=custody.managedReturningPredecessor,stage=custody.stageManagedReturning,bind=custody.bindManagedReturning;
    if(!find||!stage||!bind)throw unavailable();
    return completeQualifiedManagedReturning(request,ctx,{
      predecessor:(account,_session,device)=>find(account,device),
      beforeUpgrade:(input,restore)=>stage(input,restore),
      bindSuccessor:(account,predecessor,successor)=>{
        if(!successor.spec.deviceId)throw unavailable();
        return bind(account,predecessor,successor.id,successor.spec.deviceId);
      },
    });
  }
  if(path==='/auth/face/registration/recovery'){
    if(!custody.assertManagedEnrollmentStatus)throw unavailable();
    // A stale token does not override a current signed device proof. The
    // fallback for an absent intent separately requires a current bound guest.
    return readQualifiedManagedEnrollment(request,ctx,custody.assertManagedEnrollmentStatus,custody.assertAnonymousSession);
  }
  let needsCustody=false;
  if(path==='/auth/face/registration/challenge'||path==='/auth/face/registration/resume'){
    await anonymous();
    needsCustody=true;
  }else if(request.method==='PUT'){
    const challenge=await getChallenge(proof.exec(path)![1],ctx);
    if(challenge.purpose==='registration'){
      const actor=await anonymous();
      if(actor.accountId!==challenge.account_id||actor.sessionId!==challenge.session_id)throw new ApiError(403,'enrollment_scope_invalid');
      if(await ctx.db.one('SELECT 1 FROM face_profile_operations WHERE challenge_id=? LIMIT 1',challenge.id))throw unavailable();
      needsCustody=true;
    }else if(challenge.purpose!=='login')throw unavailable();
  }
  const response=await handleFaceAuth(request,ctx);
  if(!response)throw unavailable();
  if(needsCustody)await anonymous();
  return response;
}
