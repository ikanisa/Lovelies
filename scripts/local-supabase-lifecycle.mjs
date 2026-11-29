/** Private durable lifecycle files. No automatic recovery from an unknown file. */
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {LIFECYCLE_PROTOCOL,validateLifecycleGate} from '../deploy/local-supabase/functions-main/lifecycle-gate.mjs';
import {keyFingerprint} from './local-supabase-managed-auth-rotation-core.mjs';

export async function privateRead(filename, {maximum=262144, publicFile=false}={}) {
 const handle=await fs.open(filename,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const before=await handle.stat();
  if(!before.isFile()||before.nlink!==1||before.size>maximum||(before.mode&(publicFile?0o022:0o077))!==0)throw Error('rotation_private_file_invalid');
  const value=await handle.readFile();const after=await handle.stat();
  if(before.ino!==after.ino||before.size!==after.size||before.mtimeMs!==after.mtimeMs||value.length>maximum)throw Error('rotation_private_file_changed');
  return value;
 }finally{await handle.close();}
}
export const lifecyclePath=directory=>path.join(directory,'lifecycle','gate.json');
export async function readLifecycle(directory){
 const base=path.join(directory,'lifecycle'),stat=await fs.lstat(base);
 if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o022)!==0)throw Error('rotation_lifecycle_directory_invalid');
 return validateLifecycleGate(JSON.parse((await privateRead(lifecyclePath(directory),{publicFile:true,maximum:2048})).toString()));
}
export async function requireOpenLifecycle(directory,key){const gate=await readLifecycle(directory);if(gate.state!=='open'||gate.key_sha256!==keyFingerprint(key))throw Error('rotation_lifecycle_closed');return gate;}
export const lifecycle=(state,rotation_id,key)=>({protocol:LIFECYCLE_PROTOCOL,state,rotation_id,key_sha256:keyFingerprint(key)});
