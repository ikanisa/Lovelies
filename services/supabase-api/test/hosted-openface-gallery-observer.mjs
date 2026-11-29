/** Local operator-only observer for a full Lovelies authentication gallery.
 * Start in a 0700 directory with --socket PATH --engine-origin EXACT_ORIGIN
 * --admin-file PRIVATE_FILE [--service-binding http://127.0.0.1:PORT].
 * SIGUSR2 releases the optional hold only while gallery_hold_ready is active.
 * Its only upstream operation is the Lovelies tenant's authenticated readiness GET.
 */
import {createServer,request} from 'node:http';
import {constants} from 'node:fs';
import {chmod,lstat,open,unlink} from 'node:fs/promises';
import {dirname,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const origins = {
  staging:'https://openface-engine-staging.ikanisa.workers.dev',
  production:'https://openface-engine-production.ikanisa.workers.dev',
};
const app='lovelies', count=2000;
const readyRoute='/v1/apps/lovelies/health/ready';
const protocol='lovelies-hosted-gallery-observation-v1';
const hex=/^[0-9a-f]{64}$/, uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const holdMs=8*60_000, sampleMs=28_000;
const check=(value,code)=>{if(!value)throw Error(code);};
const owned=st=>st.uid===process.getuid()&&(st.mode&0o077)===0;

async function privateDirectory(socket) {
  check(typeof socket==='string'&&isAbsolute(socket)&&Buffer.byteLength(socket)<100,'private_absolute_observer_socket_required');
  const dir=await lstat(dirname(socket));
  check(dir.isDirectory()&&owned(dir),'private_observer_directory_required');
}

async function credential(path,origin) {
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const st=await file.stat();
    check(st.isFile()&&owned(st)&&st.size>0&&st.size<=16_384,'private_admin_file_required');
    const source=(await file.readFile('utf8')).trim();
    let token;
    if(source.startsWith('{')) {
      const value=JSON.parse(source);
      check((value.app===undefined||value.app===app)&&(value.origin===undefined||value.origin===origin),'incorrect_admin_file_scope');
      token=value.admin??value.LOVELIES_OPENFACE_ADMIN_KEY;
    } else if(source.includes('=')) {
      const entries=source.split(/\r?\n/).filter(line=>line.startsWith('LOVELIES_OPENFACE_ADMIN_KEY='));
      const urls=source.split(/\r?\n/).filter(line=>line.startsWith('LOVELIES_OPENFACE_URL='));
      check(entries.length===1&&urls.length<=1&&(!urls.length||urls[0]==='LOVELIES_OPENFACE_URL='+origin),'incorrect_admin_file_scope');
      token=entries[0].slice('LOVELIES_OPENFACE_ADMIN_KEY='.length);
    } else token=source;
    check(typeof token==='string'&&/^[a-zA-Z0-9._~-]{32,512}$/.test(token),'invalid_admin_token_shape');
    return token;
  } finally {await file.close();}
}

function target(origin,relay) {
  const pair=Object.entries(origins).find(([,url])=>url===origin);
  check(pair,'fixed_lovelies_engine_origin_required');
  if(relay===undefined)return {environment:pair[0],url:new URL(readyRoute,origin)};
  const base=new URL(relay);
  check(base.protocol==='http:'&&base.hostname==='127.0.0.1'&&base.port&&base.pathname==='/'&&
    !base.username&&!base.password&&!base.hash&&!base.search,'invalid_observer_service_binding');
  return {environment:pair[0],url:new URL(readyRoute,base)};
}
async function limitedJson(response) {
  check(response.body&&response.status===200&&!response.redirected,'engine_readiness_unavailable');
  check(!response.headers.has('content-length')||Number(response.headers.get('content-length'))<=4096,'readiness_response_too_large');
  const reader=response.body.getReader(),chunks=[];
  let size=0;
  try {
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;
      check(size<=4096,'readiness_response_too_large');chunks.push(value);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {void reader.cancel().catch(()=>{});reader.releaseLock();}
}
function liveEvidence(value) {
  check(value?.ready===true&&Number.isSafeInteger(value.auth_profiles)&&value.auth_profiles>=0&&
    Number.isSafeInteger(value.match_profiles)&&value.match_profiles>=0&&typeof value.model==='string'&&
    /^[a-zA-Z0-9._-]{1,128}$/.test(value.model)&&hex.test(value.fingerprint),'invalid_engine_readiness');
  return {auth_profiles:value.auth_profiles,match_profiles:value.match_profiles,model:value.model,fingerprint:value.fingerprint};
}
function validateScope(params,environment) {
  const data=Object.fromEntries(params);
  check([...params].length===5&&Object.keys(data).length===5&&data.environment===environment&&uuid.test(data.run)&&
    /^(hold|before|after)$/.test(data.phase)&&hex.test(data.challenge_sha256)&&/^(0|[1-9][0-9]?)$/.test(data.index)&&
    ((data.phase==='hold')===(data.index==='0')),'invalid_observer_scope');
  return {...data,index:Number(data.index)};
}

export async function startGalleryObserver({socket,origin,adminFile,relay,fetcher=fetch,report=entry=>console.log(JSON.stringify(entry))}) {
  await privateDirectory(socket);
  const {environment,url}=target(origin,relay);
  const key=await credential(adminFile,origin);
  let run,held,closed=false,boundIdentity;
  const server=createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    const send=(status,value)=>{if(!res.destroyed){res.statusCode=status;res.end(JSON.stringify(value));}};
    let phase;
    try {
      check(req.method==='GET'&&req.url.length<=512,'invalid_observer_scope');
      const loc=new URL(req.url,'http://local.invalid');
      check(loc.pathname==='/observe','invalid_observer_scope');
      const input=validateScope(loc.searchParams,environment);
      phase=input.phase;
      check(!run||run===input.run,'observer_already_bound');
      run=input.run;
      const requestedAt=Date.now();
      const response=await fetcher(url,{headers:{Authorization:'Bearer '+key,Accept:'application/json'},
        redirect:'error',signal:AbortSignal.timeout(20_000)});
      const snapshot=liveEvidence(await limitedJson(response));
      const observed={protocol,app,origin,...input,...snapshot,observed_at_ms:Date.now(),readback:{
        method:'GET',path:readyRoute,http_status:response.status,credential_role:'tenant_admin',
        transport:relay?'operator_loopback_service_binding':'direct_https',requested_at_ms:requestedAt}};
      if(snapshot.auth_profiles!==count){
        report({event:'gallery_count_mismatch',...observed});
        return send(409,{error:'gallery_count_mismatch',observation:observed});
      }
      if(phase==='hold'){
        check(!held,'gallery_hold_in_progress');
        await new Promise((resolve,reject)=>{
          const stop=()=>{clearTimeout(timer);res.off('close',disconnected);held=undefined;};
          const rejectHold=()=>{stop();reject(Error('gallery_hold_cancelled'));};
          const disconnected=()=>{if(!res.writableEnded)rejectHold();};
          const timer=setTimeout(rejectHold,holdMs);
          held={resume:()=>{stop();resolve();},cancel:rejectHold};
          res.once('close',disconnected);
          report({event:'gallery_hold_ready',...observed,pid:process.pid,maximum_hold_seconds:holdMs/1000});
        });
        observed.released_at_ms=Date.now();
      }
      report({event:phase==='hold'?'gallery_hold_released':'gallery_count_observed',...observed});
      send(200,observed);
    } catch {send(503,{error:phase==='hold'?'gallery_hold_unavailable':'gallery_observation_unavailable'});}
  });
  server.headersTimeout=5000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(socket,resolve);});
  try {await chmod(socket,0o600);boundIdentity=await lstat(socket);}
  catch(error){server.close();throw error;}
  return {
    environment,
    resume:()=>{if(held){held.resume();return true;}return false;},
    close:async()=>{
      if(closed)return;closed=true;held?.cancel();
      await new Promise(resolve=>server.close(resolve));
      const current=await lstat(socket).catch(()=>null);
      if(current&&current.dev===boundIdentity.dev&&current.ino===boundIdentity.ino)await unlink(socket);
    },
  };
}

export async function galleryClient(socket,environment,run) {
  await privateDirectory(socket);
  const st=await lstat(socket);
  check(st.isSocket()&&owned(st)&&uuid.test(run)&&Object.hasOwn(origins,environment),'invalid_observer_socket');
  return async (phase,index,challengeSha)=>{
    const params={environment,run,phase,index:String(index),challenge_sha256:challengeSha};
    const scope=validateScope(new URLSearchParams(params),environment);
    const value=await new Promise((resolve,reject)=>{
      const fail=()=>reject(Error('gallery_observation_unavailable'));
      const req=request({socketPath:socket,path:'/observe?'+new URLSearchParams(params),method:'GET',
        signal:AbortSignal.timeout(phase==='hold'?holdMs+sampleMs:sampleMs)},res=>{
        const chunks=[];let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>4096){res.destroy();fail();}else chunks.push(chunk);});
        res.on('error',fail);
        res.on('end',()=>{try {
          const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if(res.statusCode!==200){reject(Error(body.error==='gallery_count_mismatch'?'gallery_count_mismatch':'gallery_observation_unavailable'));return;}
          resolve(body);
        }catch{fail();}});
      });
      req.on('error',fail);req.end();
    });
    check(value.protocol===protocol&&value.app===app&&value.origin===origins[environment]&&
      Object.entries(scope).every(([k,v])=>value[k]===v)&&Number.isSafeInteger(value.observed_at_ms),'gallery_observation_scope_mismatch');
    const snapshot=liveEvidence({...value,ready:true});
    check(snapshot.auth_profiles===count,'gallery_count_mismatch');
    if(value.readback)check(value.readback.method==='GET'&&value.readback.path===readyRoute&&
      value.readback.http_status===200&&value.readback.credential_role==='tenant_admin'&&
      ['operator_loopback_service_binding','direct_https'].includes(value.readback.transport)&&
      Number.isSafeInteger(value.readback.requested_at_ms)&&value.readback.requested_at_ms<=value.observed_at_ms,'invalid_observer_readback');
    if(value.released_at_ms!==undefined)check(phase==='hold'&&Number.isSafeInteger(value.released_at_ms)&&value.released_at_ms>=value.observed_at_ms,'invalid_observer_release');
    return {environment,app,origin:value.origin,phase,index,run,challenge_sha256:challengeSha,observed_at_ms:value.observed_at_ms,
      ...(value.readback?{readback:{method:'GET',path:readyRoute,http_status:200,credential_role:'tenant_admin',
        transport:value.readback.transport,requested_at_ms:value.readback.requested_at_ms}}:{}),
      ...(value.released_at_ms===undefined?{}:{released_at_ms:value.released_at_ms}),...snapshot};
  };
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try {
    const {values}=parseArgs({options:{socket:{type:'string'},'engine-origin':{type:'string'},'admin-file':{type:'string'},'service-binding':{type:'string'}}});
    const observer=await startGalleryObserver({socket:values.socket,origin:values['engine-origin'],adminFile:values['admin-file'],relay:values['service-binding']});
    process.on('SIGUSR2',()=>observer.resume());
    for(const name of ['SIGINT','SIGTERM'])process.once(name,()=>{void observer.close();});
    console.log(JSON.stringify({event:'gallery_observer_listening',environment:observer.environment,pid:process.pid}));
  } catch {console.error(JSON.stringify({event:'gallery_observer_unavailable'}));process.exitCode=1;}
}
