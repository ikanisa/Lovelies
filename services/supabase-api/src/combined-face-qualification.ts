import { authenticate } from './auth.ts';
import type { CandidateAuth } from './combined-anonymous-qualification.ts';
import { getChallenge, handleFaceAuth } from './face-auth.ts';
import { ApiError, jsonBody, type AppContext } from './types.ts';

const proof=/^\/auth\/face\/proof\/([0-9a-f-]{36})\/[0-2]$/;
const unavailable=()=>new ApiError(503,'combined_route_unqualified');
export function isCombinedFaceCaptureRoute(path:string,method:string):boolean{
  return method==='GET'&&path==='/auth/face/policy'||
    method==='POST'&&['/auth/face/registration/challenge','/auth/face/challenge'].includes(path)||
    method==='PUT'&&proof.test(path);
}
/** Only still-image policy, exact challenges and signed capture staging.
 * Completing a challenge mints or upgrades a session and is not part of
 * this qualification. The production entrypoint never calls this module. */
export async function qualifyFaceCapture(request:Request,ctx:AppContext,custody:CandidateAuth):Promise<Response>{
  const path=new URL(request.url).pathname;
  if(ctx.env.APP_ENV!=='test'||!isCombinedFaceCaptureRoute(path,request.method))throw unavailable();
  const anonymous=async()=>{
    const actor=await authenticate(request,ctx);
    if(actor.authMethod!=='anonymous')throw unavailable();
    await custody.assertAnonymousSession(actor.accountId,actor.sessionId);
    return actor;
  };
  let needsCustody=false;
  if(path==='/auth/face/registration/challenge'){
    const input=await jsonBody(request.clone(),4096);
    if(Object.hasOwn(input,'enrollment_key'))throw unavailable();
    await anonymous();
    needsCustody=true;
  }else if(request.method==='PUT'){
    const challenge=await getChallenge(proof.exec(path)![1],ctx);
    if(challenge.purpose==='registration'){
      const actor=await anonymous();
      if(actor.accountId!==challenge.account_id||actor.sessionId!==challenge.session_id)throw new ApiError(403,'enrollment_scope_invalid');
      if(await ctx.db.one('SELECT 1 FROM face_enrollment_intents WHERE challenge_id=? LIMIT 1',challenge.id)||
        await ctx.db.one('SELECT 1 FROM face_profile_operations WHERE challenge_id=? LIMIT 1',challenge.id))throw unavailable();
      needsCustody=true;
    }else if(challenge.purpose!=='login')throw unavailable();
  }
  const response=await handleFaceAuth(request,ctx);
  if(!response)throw unavailable();
  if(needsCustody)await anonymous();
  return response;
}
