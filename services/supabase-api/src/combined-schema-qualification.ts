import { validateManagedAuthDatabase } from './managed-auth-database.ts';
import type { AppContext } from './types.ts';

const pins=['restore_transaction_facts','restore_replay_facts','restore_recovered_operations',
  'download_v2_operations','retention_schedule_commit_guards','privacy_export_chunks','managed_auth_bindings',
  'operator_capability_grants','audience_review_retirements'];
export async function combinedQualificationReadiness(ctx:AppContext):Promise<{version:number|null;ready:boolean}> {
  const row=await ctx.db.one<{version:number|null;ready:boolean}>(`SELECT MAX(version) AS version,
    array_agg(version ORDER BY version) IS NOT DISTINCT FROM ARRAY(SELECT generate_series(7::bigint,21::bigint))
    AND (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='lovelies_private' AND c.relname IN (${pins.map(()=>'?').join(',')}) AND c.relkind='r'
      AND c.relrowsecurity AND c.relforcerowsecurity)=${pins.length} AS ready FROM lovelies_private.schema_versions`,...pins);
  if(row?.version!==21||row.ready!==true)return {version:row?.version??null,ready:false};
  await validateManagedAuthDatabase(ctx);
  return {version:21,ready:true};
}
