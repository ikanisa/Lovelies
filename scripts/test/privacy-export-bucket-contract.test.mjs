import assert from 'node:assert/strict';
import {test} from 'node:test';
import {reconcilePrivacyExportBucket,bucketID,byteLimit,projectOrigin} from '../lib/privacy-export-bucket-contract.mjs';
const legacy={id:bucketID,name:bucketID,public:false,file_size_limit:byteLimit,allowed_mime_types:['application/json']};
function fake({bucket=legacy,after='success'}={}){
 let value=structuredClone(bucket);
 const events=[];
 const storage={
  getBucket:async id=>{events.push(['get',id]);return {data:structuredClone(value),error:null};},
  updateBucket:async(id,input)=>{
   events.push(['update',id,input]);
   if(after==='unresolved')return {error:{message:'untrusted output not reported'}};
   value={...value,public:input.public,file_size_limit:input.fileSizeLimit,allowed_mime_types:input.allowedMimeTypes};
   if(after==='late')throw Error('reply lost');
   return {error:null};
  }};
 return {events,openStorage:origin=>{assert.equal(origin,projectOrigin);return storage;}};
}
test('legacy Storage is identified read-only and only the exact private bucket receives a narrowly scoped change',async()=>{
 const f=fake();
 assert.deepEqual(await reconcilePrivacyExportBucket({...f,origin:projectOrigin}),{status:'legacy_json_only',changed:false});
 assert.equal(f.events.length,1);
 assert.deepEqual(await reconcilePrivacyExportBucket({...f,origin:projectOrigin,apply:true}),{status:'compatible_after_dispatch',changed:true});
 assert.deepEqual(f.events.slice(1),[['get',bucketID],['update',bucketID,{public:false,fileSizeLimit:byteLimit,
  allowedMimeTypes:['application/json','application/octet-stream']}],['get',bucketID]]);
 assert.deepEqual(await reconcilePrivacyExportBucket({...f,origin:projectOrigin,apply:true}),{status:'compatible',changed:false});
 assert.equal(f.events.filter(([method])=>method==='update').length,1);
});
test('wrong project, public or unknown buckets, changed caps, wildcard MIME and unrecognized permissions cannot be changed',async()=>{
 const wrong=fake();assert.equal((await reconcilePrivacyExportBucket({...wrong,origin:'https://different.supabase.co',apply:true})).status,'target_refused');
 assert.deepEqual(wrong.events,[]);
 for(const attrs of [{id:'wrong'},{name:'wrong'},{public:true},{file_size_limit:byteLimit*2},{allowed_mime_types:['application/*']},
  {allowed_mime_types:['application/json','image/jpeg']},{allowed_mime_types:['application/json','application/json']}]){
  const f=fake({bucket:{...legacy,...attrs}});
  assert.equal((await reconcilePrivacyExportBucket({...f,origin:projectOrigin,apply:true})).status,'unqualified');
  assert.equal(f.events.length,1);
 }
});
test('lost and unverified update responses are read back exactly once and never retried',async()=>{
 for(const [after,status,changed] of [['late','compatible_after_dispatch',null],['unresolved','update_outcome_unresolved',null]]){
  const f=fake({after});
  assert.deepEqual(await reconcilePrivacyExportBucket({...f,origin:projectOrigin,apply:true}),{status,changed});
  assert.deepEqual(f.events.map(x=>x[0]),['get','update','get']);
 }
});
