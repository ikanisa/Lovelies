#!/usr/bin/env node
/** Explicit host operations, never run automatically by application requests. */
import {pathToFileURL} from 'node:url';
import {args,runtime,compose,sql,literal,requireCompose,writeReceipt,withOperationLock} from './local-supabase-common.mjs';
import {checkConfiguration} from './local-supabase-check.mjs';

import {checkLocalSource,LOCAL_SCHEMA_VERSION,requireAppliedPrefix,LOCAL_CATALOG_SQL,requireLocalEdgeBinding,localOperatorStatus} from './local-supabase-schema.mjs';

export const migrationInventory = checkLocalSource;

const appliedInventorySQL="SELECT COALESCE(jsonb_agg(jsonb_build_object('name',name,'sha256',sha256) ORDER BY name),'[]'::jsonb) FROM lovelies_deployment.applied_migrations";

export async function verifyAppliedLocalSchema(r){
 const inventory=await migrationInventory(r);
 const row=JSON.parse((await sql(r,`SELECT json_build_object('inventory',(${appliedInventorySQL}),
  'version',(SELECT max(version) FROM lovelies_private.schema_versions),'canonical',(${LOCAL_CATALOG_SQL}));`)).text);
 requireAppliedPrefix(row.inventory,inventory,row.version);
 if(row.version!==LOCAL_SCHEMA_VERSION||row.canonical!==true)throw Error('local_database_lineage_mismatch');
 return {version:row.version,inventory:row.inventory.map(({name,sha256})=>({name,sha256}))};
}

export async function migrate(r){
 const inventory=await migrationInventory(r);
 const state=JSON.parse((await sql(r,"SELECT json_build_object('schema',to_regclass('lovelies_private.schema_versions'),'inventory',to_regclass('lovelies_deployment.applied_migrations'));")).text);
 if(state.schema&&!state.inventory)throw Error('existing_schema_without_source_inventory_requires_review');
 const previous=state.inventory?JSON.parse((await sql(r,appliedInventorySQL+';')).text):[];
 const version=state.schema?Number((await sql(r,'SELECT max(version) FROM lovelies_private.schema_versions;')).text):null;
 requireAppliedPrefix(previous,inventory,version);
 await sql(r,migrationTransaction(inventory,previous,version));
 return inventory.map(({name,sha256})=>({name,sha256}));
}

export function migrationTransaction(inventory,previous,version){
 requireAppliedPrefix(previous,inventory,version);
 const remaining=inventory.slice(previous.length);
 // Prefix, SQL contents, application schema and checksums commit as a single unit.
 // Recheck the observed prefix under the database lock to exclude concurrent migration runners.
 return `BEGIN;
 SELECT pg_advisory_xact_lock(704536419730718193::bigint);
 CREATE SCHEMA IF NOT EXISTS lovelies_deployment;
 REVOKE ALL ON SCHEMA lovelies_deployment FROM PUBLIC,anon,authenticated,service_role;
 CREATE TABLE IF NOT EXISTS lovelies_deployment.applied_migrations(name text PRIMARY KEY,sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),applied_at timestamptz NOT NULL DEFAULT clock_timestamp());
 REVOKE ALL ON lovelies_deployment.applied_migrations FROM PUBLIC,anon,authenticated,service_role;
 DO $lineage$ BEGIN
 IF (${appliedInventorySQL}) IS DISTINCT FROM ${literal(JSON.stringify(previous))}::jsonb THEN RAISE EXCEPTION 'migration_source_drift'; END IF;
 IF to_regclass('lovelies_private.schema_versions') IS NOT NULL THEN
  IF ${version===null?'TRUE':'(SELECT max(version) FROM lovelies_private.schema_versions) IS DISTINCT FROM '+version} THEN RAISE EXCEPTION 'local_database_lineage_mismatch'; END IF;
 ELSIF ${version===null?'FALSE':'TRUE'} THEN RAISE EXCEPTION 'local_database_lineage_mismatch'; END IF; END $lineage$;
 ${remaining.map(file=>'SET LOCAL ROLE postgres;\n'+file.source+'\nRESET ROLE;\nINSERT INTO lovelies_deployment.applied_migrations(name,sha256) VALUES('+literal(file.name)+','+literal(file.sha256)+');').join('\n')}
 DO $verify$ BEGIN
 IF (SELECT max(version) FROM lovelies_private.schema_versions) IS DISTINCT FROM ${LOCAL_SCHEMA_VERSION} OR
   NOT (${LOCAL_CATALOG_SQL})
 THEN RAISE EXCEPTION 'local_database_lineage_mismatch'; END IF; END $verify$;
 COMMIT;`;
}
export async function operate(operation,r){
 if(operation==='status')return localOperatorStatus();
 if(['initialize','scheduler','publish'].includes(operation))await requireLocalEdgeBinding();
 return withOperationLock(r,operation,()=>operateLocked(operation,r));
}
async function operateLocked(operation,r){
 await requireCompose();
 const check=await checkConfiguration(r,{docker:true});if(check.errors.length)throw Error('configuration_check_failed');
 if(operation==='migrate'){const migrations=await migrate(r);return {status:'local_v15_migrations_applied',migrations};}
 if(operation==='inference'){
  await verifyAppliedLocalSchema(r);
  await compose(r,'application',['--profile','inference','up','-d','--build','ml-face','ml-proxy'],{timeout:14400000,maxBytes:4*1024*1024});
  return {status:'inference_build_requested_live_evaluation_still_required'};
 }
 throw Error('operation_invalid');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [operation,...rest]=process.argv.slice(2);const options=args(rest,['--runtime','--execute','--receipt'],['--execute']);
 (async()=>{if(operation==='status'){console.log(JSON.stringify(await operate('status',null),null,2));return;}
  if(!options['--execute']||!options['--receipt'])throw Error('explicit_execute_and_new_receipt_required');const r=await runtime(options['--runtime']),result=await operate(operation,r);
  const receipt={protocol:'lovelies-local-supabase-operation-v1',operation,completed_at:new Date().toISOString(),public_api_base_url:r.config.public_api_base_url,...result};await writeReceipt(options['--receipt'],receipt);console.log(JSON.stringify(receipt,null,2));
 })().catch(()=>{console.error('Host operation did not complete. Preserve current volumes and runtime files; inspect private service status before retrying. No credentials were printed.');process.exitCode=1;});
}
