import { RESTORE_JOURNAL_PROTOCOL, RESTORE_PROJECT_ID, validateRestoreControl, type RestoreJournalClient } from './restore-journal.ts';
import { ApiError, digest, stable } from './types.ts';

type Lineage = Readonly<{ database_id: string; incarnation_id: string }>;
const refused = (): never => { throw new ApiError(503,'managed_auth_signup_dispatch_unresolved'); };
const exact = (x:unknown,keys:readonly string[]):x is Record<string,unknown> =>
  !!x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(key=>Object.hasOwn(x,key));
const hash = (x:unknown):x is string => typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const uuid = (x:unknown):x is string => typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const positive = (x:unknown):boolean => Number.isSafeInteger(x)&&Number(x)>0;
const recordHash = (kind:string,row:Record<string,unknown>) => digest(stable({kind,...Object.fromEntries(Object.entries(row).filter(([key])=>key!=='hash'))}));

async function effectID(kind:string,principal:string,predecessor?:string):Promise<string> {
  if(!uuid(principal)||predecessor!==undefined&&!uuid(predecessor))return refused();
  // Independent of a client retry key, reservation row and database generation.
  // Restoring SQL before that row existed must not allow a second dispatch.
  const bits=(await digest(stable({project:RESTORE_PROJECT_ID,kind,account:principal,...predecessor?{predecessor}:{}}))).slice(0,32).split('');
  bits[12]='8';bits[16]=((Number.parseInt(bits[16],16)&3)|8).toString(16);
  const value=bits.join('');
  return [value.slice(0,8),value.slice(8,12),value.slice(12,16),value.slice(16,20),value.slice(20)].join('-');
}

export const managedSignupEffectID=(account:string)=>effectID('managed-auth-first-signup-v1',account);
export const managedRefreshEffectID=(account:string,predecessor:string)=>effectID('managed-auth-refresh-v1',account,predecessor);

/** Obtain one affirmative, validated dispatch receipt. A readback or timeout
 * is never send authority. No provider inputs, keys or tokens enter the journal. */
async function claim(journal: RestoreJournalClient, lineage: Lineage, effect_id: string, marker: string, path: string):Promise<void> {
  if(!hash(marker))return refused();
  const verifyLineage=(value:unknown)=>{
    const control=validateRestoreControl(value);
    if(control.state!=='serving'||control.marker.database_id!==lineage.database_id||
      control.marker.incarnation_id!==lineage.incarnation_id)return refused();
    return control;
  };
  const control=verifyLineage(await journal.control());
  const descriptor={version:1,project_id:RESTORE_PROJECT_ID,effect_id,expected:control.marker,kind:'service-request',
    target:{service:'managed-auth',method:'POST',path},payload_hash:await digest('managed-auth-no-body-in-journal-v1'),
    byte_size:0,metadata_hash:await digest(stable({kind:'managed-auth-opaque-intent-v1',marker}))};
  const descriptor_hash=await digest(stable(descriptor));
  const request=(path:string,body:unknown,stage:'registered'|'dispatching')=>journal.request(path,body,async(value,status)=>{
    if(status!==200||!exact(value,['protocol','project_id','control','effect'])||value.protocol!==RESTORE_JOURNAL_PROTOCOL||
      value.project_id!==RESTORE_PROJECT_ID||!exact(value.effect,['descriptor','descriptor_hash','registration','status','observation']))return refused();
    verifyLineage(value.control);
    const row=value.effect,r=row.registration;
    if(row.status!==stage||row.descriptor_hash!==descriptor_hash||stable(row.descriptor)!==stable(descriptor)||
      !exact(r,['sequence','previous_hash','descriptor_hash','effect_id','recorded_at','hash'])||
      r.effect_id!==effect_id||r.descriptor_hash!==descriptor_hash||!hash(r.previous_hash)||!positive(r.sequence)||
      !positive(r.recorded_at)||r.hash!==await recordHash('effect-registration-v1',r))return refused();
    if(stage==='registered'){
      if(row.observation!==null)return refused();
    }else{
      const o=row.observation;
      if(!exact(o,['sequence','previous_hash','effect_id','descriptor_hash','status','result','recorded_at','hash'])||
        o.effect_id!==effect_id||o.descriptor_hash!==descriptor_hash||o.status!=='dispatching'||!hash(o.previous_hash)||
        !positive(o.sequence)||!positive(o.recorded_at)||Number(o.recorded_at)<Number(r.recorded_at)||!exact(o.result,['dispatch_id'])||
        !uuid(o.result.dispatch_id)||o.hash!==await recordHash('effect-observation-v1',o))return refused();
    }
  });
  await request('/v1/effects/register',descriptor,'registered');
  await request('/v1/effects/'+effect_id+'/dispatch',{version:1,project_id:RESTORE_PROJECT_ID,descriptor_hash,
    incarnation_id:lineage.incarnation_id},'dispatching');
}

export async function claimManagedSignup(journal:RestoreJournalClient,lineage:Lineage,account:string,marker:string):Promise<void> {
  await claim(journal,lineage,await managedSignupEffectID(account),marker,'/auth/v1/signup');
}
export async function claimManagedRefresh(journal:RestoreJournalClient,lineage:Lineage,account:string,predecessor:string,marker:string):Promise<void> {
  await claim(journal,lineage,await managedRefreshEffectID(account,predecessor),marker,'/auth/v1/token');
}

/** A restored SQL row alone cannot certify a predecessor whose refresh may
 * have been dispatched. An independent negative read is required to serve. */
export async function assertNoManagedRefreshDispatch(journal: RestoreJournalClient, lineage:Lineage, account:string,session:string):Promise<void> {
  const check=async()=>{
    const control=await journal.control();
    if(control.state!=='serving'||control.marker.database_id!==lineage.database_id||control.marker.incarnation_id!==lineage.incarnation_id)
      return refused();
  };
  await check();
  const id=await managedRefreshEffectID(account,session);
  const absent=await journal.request('/v1/effects/'+id,undefined,(value,status)=>
    status===404&&exact(value,['error'])&&value.error==='effect_not_found');
  if(!absent)throw new ApiError(503,'managed_auth_refresh_unresolved');
  await check();
}

export async function claimManagedLocalLogout(journal:RestoreJournalClient,lineage:Lineage,account:string,session:string,marker:string):Promise<void>{
  await claim(journal,lineage,await effectID('managed-auth-local-logout-v1',account,session),marker,'/auth/v1/logout');
}
