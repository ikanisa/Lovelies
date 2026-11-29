#!/usr/bin/env node
import {pathToFileURL} from 'node:url';
import {localOperatorStatus,requireRotationSource} from './local-supabase-schema.mjs';

const operations = new Set(['rotate','verify','abort','resume','resume-aborted']);
export async function rotateManagedAuth(_runtime,operation) {
  if (operation==='status') return localOperatorStatus();
  if (!operations.has(operation)) throw Error('rotation_arguments_invalid');
  return requireRotationSource();
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  rotateManagedAuth(null,process.argv[2]).then(result=>console.log(JSON.stringify(result,null,2))).catch(()=>{
    console.error('Managed Auth key rotation requires a qualified credential-custody schema. Source capability status is available with the status command.');
    process.exitCode=1;
  });
}
