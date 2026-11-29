import type {RestoreStorageEffects} from './restore-effects.ts';
import {readPrivateBytes} from './private-body.ts';
import { internalEndpoint, type InternalEndpointPolicy } from './endpoint-configuration.ts';
import { ApiError, digest, JSON_BODY_LIMITS, jsonBody, type PrivateBucket, type PrivateObject } from './types.ts';

const MAX_STORAGE_ERROR_BYTES=2048;
const MAX_STORAGE_ERROR_CHUNKS=256;
const STORAGE_ERROR_TIMEOUT_MS=1000;
const STORAGE_PUT_CLEANUP_TIMEOUT_MS=1000;
// Applies only when the caller explicitly identifies a read-only preview.
const MAX_PREVIEW_INFO_BYTES=8*1024*1024;

/** A rejected read can return without waiting for response-body cleanup. */
function discardResponseBody(response:Response):void {
  try{void response.body?.cancel().catch(()=>{});}catch{}
}

/** Bound only the local cleanup wait. A failed or timed-out cancellation says
 * nothing about the remote write: callers must retain its pending intent. An
 * ordinary completed cancellation preserves the existing response handling;
 * it does not establish provider acknowledgement or writer terminality. */
async function finishPutResponse(response:Response):Promise<void> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    if (!response.body) return;
    const cancellation=response.body.cancel();
    if (!cancellation || typeof cancellation.then!=='function') throw new Error('storage_put_cleanup_invalid');
    const expired=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('storage_put_cleanup_timeout')),STORAGE_PUT_CLEANUP_TIMEOUT_MS);});
    await Promise.race([cancellation,expired]);
  } catch {
    throw new ApiError(503,'private_storage_write_failed');
  } finally {
    if(timer!==undefined)clearTimeout(timer);
  }
}

/** storage-api v1.68.10 uses HTTP 400 for this specific missing-key error.
 * An arbitrary 400, denied credential or malformed error is never absence. */
async function missingObjectEnvelope(response:Response,signal?:AbortSignal):Promise<boolean>{
  const type=response.headers.get('content-type')??'',length=response.headers.get('content-length');
  if(!/^application\/json(?:;|$)/i.test(type)||length!==null&&(!/^\d+$/.test(length)||Number(length)>MAX_STORAGE_ERROR_BYTES)||!response.body)return false;
  if(signal?.aborted){discardResponseBody(response);return false;}
  let reader:ReadableStreamDefaultReader<Uint8Array>;
  try{reader=response.body.getReader();}catch{return false;}
  const buffer=new Uint8Array(MAX_STORAGE_ERROR_BYTES);let bytes=0,chunks=0,timer:ReturnType<typeof setTimeout>|undefined;
  const expired=new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('storage_error_body_timeout')),STORAGE_ERROR_TIMEOUT_MS);});
  let stop:(()=>void)|undefined;
  const aborted=signal?new Promise<never>((_,reject)=>{
    stop=()=>reject(new Error('storage_preview_info_aborted'));
    signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();
  }):undefined;
  if(aborted)void aborted.catch(()=>{});
  try{
    for(;;){
      const next=await Promise.race(aborted?[reader.read(),expired,aborted]:[reader.read(),expired]);if(next.done)break;
      if(++chunks>MAX_STORAGE_ERROR_CHUNKS||bytes+next.value.byteLength>MAX_STORAGE_ERROR_BYTES)return false;
      buffer.set(next.value,bytes);bytes+=next.value.byteLength;
    }
    if(length!==null&&Number(length)!==bytes)return false;
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytes))) as Record<string,unknown>;
    return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===4&&
      value.statusCode==='404'&&value.error==='not_found'&&value.code==='NoSuchKey'&&value.message==='Object not found';
  }catch{return false;}
  finally{clearTimeout(timer);if(signal&&stop)signal.removeEventListener('abort',stop);void reader.cancel().catch(()=>{});reader.releaseLock();}
}

/** Storage credentials remain server-only. All end-user reads pass the app's
 * current-session/grant checks; no public or signed Storage URL escapes. */
export class SupabasePrivateBucket implements PrivateBucket {
  private readonly base:string;
  constructor(projectUrl:string,private readonly secret:string,private readonly bucket:string,private readonly fetcher:typeof fetch=fetch,private readonly effects?:RestoreStorageEffects,policy:InternalEndpointPolicy={}){
    try { this.base=internalEndpoint(projectUrl,policy).origin+'/storage/v1'; }
    catch { throw new Error('HTTPS Storage required'); }
    if(!/^[a-z0-9-]+$/.test(bucket)||!secret)throw new Error('Storage configuration missing');
  }
  private path(key:string):string {
    if(!key||key.startsWith('/')||key.split('/').some(part=>!part||part==='.'||part==='..')||key.includes('\\')||/[\u0000-\u001f]/.test(key))throw new ApiError(500,'invalid_private_object_key');
    return this.bucket+'/'+key.split('/').map(encodeURIComponent).join('/');
  }
  private async request(path:string,init:RequestInit={},discardExpired?:()=>boolean):Promise<Response>{
    const headers=new Headers(init.headers);headers.set('apikey',this.secret);
    // New sb_secret keys are apikeys, not JWTs; legacy service_role is a JWT.
    if(this.secret.split('.').length===3)headers.set('Authorization','Bearer '+this.secret);
    const response=await this.fetcher(this.base+path,{...init,headers,redirect:'manual'});
    // Only the bounded preview-info read opts in. A transport may ignore its
    // abort and return later; do not inspect even an error envelope then.
    if(discardExpired?.()){discardResponseBody(response);throw new ApiError(503,'private_storage_unavailable');}
    if(response.redirected||response.status>=300&&response.status<400){discardResponseBody(response);throw new ApiError(503,'storage_redirect_denied');}
    const objectRead=(init.method??'GET')==='GET'&&(path.startsWith('/object/info/')||path.startsWith('/object/authenticated/'));
    if(response.status===400&&objectRead&&await missingObjectEnvelope(response,discardExpired?init.signal??undefined:undefined))return new Response(null,{status:404});
    // Only the classified object-read envelope above may become absence. A
    // native 404 can instead be an unknown bucket or route, including DELETE.
    if(!response.ok){
      discardResponseBody(response);
      // Preserve the existing write-error code for a rejected POST 404.
      throw new ApiError(503,init.method==='POST'&&response.status===404?'private_storage_write_failed':'private_storage_unavailable');
    }
    return response;
  }
  /** One read-only preview-info budget covers headers, error classification
   * and the successful metadata body. Abort and late-body disposal are best
   * effort; neither says that the remote request has terminated. */
  private async previewInfo(path:string):Promise<Record<string,any>|null>{
    const controller=new AbortController(),deadline=performance.now()+JSON_BODY_LIMITS.timeoutMs;
    let response:Response|undefined,phase:'headers'|'body'='headers',expired=false,reason:ApiError|undefined;
    let rejectExpired!:(error:ApiError)=>void;
    const timeout=new Promise<never>((_,reject)=>{rejectExpired=reject;});
    const expire=()=>{
      if(expired)return;
      expired=true;
      reason=new ApiError(503,phase==='headers'?'private_storage_unavailable':'private_storage_metadata_invalid');
      rejectExpired(reason);
      try{controller.abort(reason);}catch{}
      if(response)discardResponseBody(response);
    };
    const assertBudget=()=>{
      if(!expired&&performance.now()>=deadline)expire();
      if(expired)throw reason!;
    };
    const timer=setTimeout(expire,JSON_BODY_LIMITS.timeoutMs);
    try{
      const pending=this.request(path,{signal:controller.signal},()=>{
        if(!expired&&performance.now()>=deadline)expire();
        return expired;
      });
      // Observe a transport which ignores abort, and release any late body.
      void pending.then(late=>{if(expired)discardResponseBody(late);},()=>{});
      try{response=await Promise.race([pending,timeout]);}
      catch(error){assertBudget();throw error;}
      assertBudget();
      if(response.status===404){discardResponseBody(response);return null;}
      phase='body';
      try{
        const object=await Promise.race([jsonBody(response,MAX_PREVIEW_INFO_BYTES,{signal:controller.signal}),timeout]);
        assertBudget();
        return object;
      }catch{
        discardResponseBody(response);
        assertBudget();
        throw new ApiError(503,'private_storage_metadata_invalid');
      }
    }finally{clearTimeout(timer);}
  }
  async head(key:string,options?:{metadataBody?:'preview-read'}):Promise<Omit<PrivateObject,'body'|'arrayBuffer'>|null>{
    const path='/object/info/'+this.path(key);
    let object:Record<string,any>;
    if(options?.metadataBody==='preview-read'){
      const preview=await this.previewInfo(path);if(preview===null)return null;object=preview;
    }else{
      const response=await this.request(path);if(response.status===404){void response.body?.cancel().catch(()=>{});return null;}
      object=await response.json() as Record<string,any>;
    }
    const metadata=object.metadata??{},user=object.user_metadata??object.userMetadata??object.metadata??{};
    const size=Number(object.size??metadata.size),etag=String(object.etag??object.eTag??metadata.eTag??metadata.etag??object.version??'');
    if(!Number.isSafeInteger(size)||size<0||!etag||!user||typeof user!=='object'||Array.isArray(user))throw new ApiError(503,'private_storage_metadata_invalid');
    return {size,etag:etag.replace(/^"|"$/g,''),customMetadata:user,httpMetadata:{contentType:String(object.content_type??object.contentType??object.mimetype??metadata.mimetype??'application/octet-stream')}};
  }
  async get(key:string):Promise<PrivateObject|null>{
    const initial=await this.head(key);if(!initial)return null;
    const response=await this.request('/object/authenticated/'+this.path(key));if(response.status===404){void response.body?.cancel().catch(()=>{});return null;}
    const downloadEtag=response.headers.get('etag')?.replace(/^W\//,'').replace(/^"|"$/g,'');
    if(downloadEtag&&downloadEtag!==initial.etag){discardResponseBody(response);throw new ApiError(409,'private_object_changed');}
    return {...initial,body:response.body,arrayBuffer:()=>response.arrayBuffer()};
  }
  /** Recovery-only bounded namespace inventory. Folder entries are explicit;
   * a missing/denied bucket never becomes an empty listing. */
  async list(prefix:string,offset=0,limit=32):Promise<readonly {name:string;folder:boolean}[]>{
    if(prefix&&(!prefix.endsWith('/')||prefix.startsWith('/')||prefix.split('/').slice(0,-1).some(part=>!part||part==='.'||part==='..'))||
      !Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>32)throw new ApiError(500,'restore_storage_inventory_invalid');
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    const expired=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new ApiError(503,'restore_storage_inventory_timeout'));},30000);});
    let reader:ReadableStreamDefaultReader<Uint8Array>|undefined,body:unknown;
    try{
      const pending=this.request('/object/list/'+this.bucket,{method:'POST',signal:controller.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({prefix,offset,limit,sortBy:{column:'name',order:'asc'}})});
      void pending.then(late=>{if(controller.signal.aborted)discardResponseBody(late);},()=>{});
      const response=await Promise.race([pending,expired]);reader=response.body?.getReader();if(!reader)throw new ApiError(503,'restore_storage_inventory_invalid');
      const buffer=new Uint8Array(262144);let size=0,fragments=0;
      try{for(;;){const next=await Promise.race([reader.read(),expired]);if(next.done)break;if(++fragments>4096||size+next.value.byteLength>buffer.length)throw new ApiError(503,'restore_storage_inventory_invalid');buffer.set(next.value,size);size+=next.value.byteLength;}
        body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size)));
      }finally{buffer.fill(0);}
    }finally{clearTimeout(timer);controller.abort();if(reader){void reader.cancel().catch(()=>{});reader.releaseLock();}}
    if(!Array.isArray(body)||body.length>limit)throw new ApiError(503,'restore_storage_inventory_invalid');
    const seen=new Set<string>();return body.map(value=>{
      if(!value||typeof value!=='object'||typeof value.name!=='string'||!value.name||value.name.includes('/')||value.name==='.'||value.name==='..'||/[\\\u0000-\u001f]/.test(value.name)||seen.has(value.name)||
        !(value.id===null||typeof value.id==='string'&&value.id.length>0))throw new ApiError(503,'restore_storage_inventory_invalid');
      seen.add(value.name);return {name:value.name,folder:value.id===null};
    });
  }
  async put(key:string,value:ArrayBuffer|Uint8Array,options:Parameters<PrivateBucket['put']>[2]={}):Promise<void>{
    const bytes=new Uint8Array(value instanceof ArrayBuffer?value:value.buffer.slice(value.byteOffset,value.byteOffset+value.byteLength));
    const lease=await this.effects?.prepare(key,bytes,options);
    if(lease?.replay){
      const existing=await this.get(key);if(!existing||existing.size!==bytes.byteLength)throw new ApiError(503,'restore_effect_reconciliation_required');
      const stored=await readPrivateBytes(existing.body,bytes.byteLength,bytes.byteLength);
      try{const actual=await digest(stored),expected=await digest(bytes);if(actual!==expected)throw new ApiError(409,'private_object_changed');await lease.materialized(actual,stored.byteLength,existing.etag);return;}
      finally{stored.fill(0);}
    }
    try{
      const metadata=options?.customMetadata??{},encoded=btoa(JSON.stringify(metadata));
      const response=await this.request('/object/'+this.path(key),{method:'POST',headers:{'Content-Type':options?.httpMetadata?.contentType??'application/octet-stream','Cache-Control':'no-store','x-upsert':'false','x-metadata':encoded},body:bytes as unknown as BodyInit});
      if(!response.ok)throw new ApiError(503,'private_storage_write_failed');
      await finishPutResponse(response);await lease?.succeed(response.status);
    }catch(error){await lease?.unknown().catch(()=>{});throw error;}
  }
  async delete(keys:string|string[]):Promise<void>{
    const names=typeof keys==='string'?[keys]:keys;if(!names.length)return;for(const key of names)this.path(key);
    const response=await this.request('/object/'+this.bucket,{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({prefixes:names})});await response.body?.cancel();
  }
}
