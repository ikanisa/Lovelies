/** Release operator utility for the one Lovelies privacy-export bucket.
 * Accepts a factory for a caller-owned Supabase SDK Storage client. No login, ambient
 * credentials, arbitrary bucket selection, policy edits or object access. */
export const projectRef='ltqfplqevxztlswlzexn';
export const projectOrigin='https://'+projectRef+'.supabase.co';
export const bucketID='lovelies-privacy-exports';
export const byteLimit=20*1024*1024;
const oldTypes=Object.freeze(['application/json']);
const newTypes=Object.freeze(['application/json','application/octet-stream']);
const sameTypes=(a,b)=>Array.isArray(a)&&a.length===b.length&&a.every(x=>typeof x==='string')&&
  [...a].sort().every((x,index)=>x===b[index]);
function state(bucket){
  if(!bucket||bucket.id!==bucketID||bucket.name!==bucketID||bucket.public!==false||bucket.file_size_limit!==byteLimit)
    return 'unqualified';
  if(sameTypes(bucket.allowed_mime_types,newTypes))return 'candidate';
  return sameTypes(bucket.allowed_mime_types,oldTypes)?'legacy':'unqualified';
}
async function inspect(storage){
  try{const result=await storage.getBucket(bucketID);return !result?.error?state(result?.data):'unavailable';}
  catch{return 'unavailable';}
}
export async function reconcilePrivacyExportBucket({openStorage,origin,apply=false}){
  if(origin!==projectOrigin||typeof apply!=='boolean')return {status:'target_refused',changed:false};
  if(typeof openStorage!=='function')return {status:'configuration_unavailable',changed:false};
  let storage;
  try{storage=await openStorage(projectOrigin);}catch{return {status:'configuration_unavailable',changed:false};}
  if(!storage||typeof storage.getBucket!=='function'||apply&&typeof storage.updateBucket!=='function')
    return {status:'configuration_unavailable',changed:false};
  const before=await inspect(storage);
  if(before==='candidate')return {status:'compatible',changed:false};
  if(before!=='legacy')return {status:before,changed:false};
  if(!apply)return {status:'legacy_json_only',changed:false};
  // Only the exact observed preimage can be changed. Supabase's API has no
  // compare-and-swap operation exposed here: rollout owns exclusive custody.
  let acknowledged=false;
  try{const result=await storage.updateBucket(bucketID,{public:false,fileSizeLimit:byteLimit,allowedMimeTypes:[...newTypes]});
    acknowledged=result?.error===null;
  }catch{/* Readback determines the outcome; never retry the update. */}
  const after=await inspect(storage);
  return after==='candidate'?{status:'compatible_after_dispatch',changed:acknowledged?true:null}:
    {status:'update_outcome_unresolved',changed:null};
}
