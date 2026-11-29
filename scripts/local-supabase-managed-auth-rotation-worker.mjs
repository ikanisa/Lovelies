#!/usr/bin/env node
import {pathToFileURL} from 'node:url';
import {requireRotationSource} from './local-supabase-schema.mjs';

// Preserve the historical command path without reading credentials from stdin.
export const runWorker = requireRotationSource;
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  runWorker().catch(()=>{
    console.error('Managed Auth credential rotation is unavailable on the active local schema.');
    process.exitCode=1;
  });
}
