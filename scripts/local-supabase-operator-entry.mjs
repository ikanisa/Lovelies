#!/usr/bin/env node
import {pathToFileURL} from 'node:url';
import {localOperatorStatus} from './local-supabase-schema.mjs';

export async function recoveryCommand(operation) {
  const status=await localOperatorStatus();
  if (operation==='status') return status;
  throw Error('restore_controller_unavailable_in_local_schema');
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  recoveryCommand(process.argv[2]).then(result=>console.log(JSON.stringify(result,null,2))).catch(()=>{
    console.error('This local schema supports source status only. The advanced restore controller is unavailable.');
    process.exitCode=1;
  });
}
