import { insertPreparedSession, prepareSession } from './auth.ts';
import { ApiError, digest, jsonBody, ok, stable, type AppContext } from './types.ts';

export type CandidateAuth={
  assertAnonymousSession(account:string,session:string):Promise<void>;
  prepareAnonymousSignup?(account:string,attempt:string):Promise<string>;
  bindAnonymousSession?(binding:string,account:string,session:string):Promise<void>;
};
const encoder=new TextEncoder();
const retry=()=>new ApiError(503,'managed_auth_signup_outcome_unresolved');
function exactOperationKey(input:Record<string,unknown>):string{
  const key=input.operation_key;
  if(Object.keys(input).length!==1||typeof key!=='string'||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key))
    throw new ApiError(400,'managed_auth_signup_input_invalid');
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
