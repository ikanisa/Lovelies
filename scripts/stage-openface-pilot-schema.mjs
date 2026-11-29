import {readFileSync,readdirSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

/** Prepare the isolated Supabase pilot database from the canonical v7–15 lineage. */
export function openFacePilotMigrations() {
  const base = new URL('../supabase/migrations/',import.meta.url);
  const names = readdirSync(base).filter(n=>n.endsWith('.sql')).sort();
  if (names.length !== 9 || names.at(-1) !== '20261029210000_download_issuance_v15.sql')
    throw Error('Review the Lovelies pilot schema lineage before provisioning');
  const migrations = names.map(name=>readFileSync(new URL(name,base),'utf8'));
  const check = "r.rolname NOT IN(migrator,'lovelies_api') AND NOT r.rolsuper";
  if (migrations[8].split(check).length !== 2) throw Error('Lovelies v15 role check changed');
  // Supabase leaves its expired CLI login in the cluster as an indirect member
  // through postgres. Accept only that managed, expired, owner-only membership.
  // All client grants and every direct app-role assignment retain the v15 checks.
  const platformRole = `NOT (r.rolname='cli_login_postgres' AND migrator='postgres' AND r.rolcanlogin
    AND r.rolvaliduntil < statement_timestamp() AND NOT r.rolbypassrls AND NOT r.rolcreaterole
    AND NOT r.rolcreatedb AND NOT r.rolreplication
    AND (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)=1
    AND EXISTS (SELECT FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles parent ON parent.oid=m.roleid
      JOIN pg_catalog.pg_roles grantor ON grantor.oid=m.grantor WHERE m.member=r.oid
      AND parent.rolname='postgres' AND grantor.rolname='supabase_admin' AND NOT m.admin_option)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.roleid=r.oid))`;
  migrations[8] = migrations[8].replace(check,check+' AND '+platformRole);
  const extension = readFileSync(new URL('../supabase/operations/20261129120000_lovelies_hosted_openface.sql',import.meta.url),'utf8');
  if (!extension.includes('\nBEGIN;') || !extension.trimEnd().endsWith('COMMIT;')) throw Error('Unexpected extension transaction');
  migrations.push(extension.replace('\nBEGIN;','\n').trimEnd().slice(0,-'COMMIT;'.length));
  const scope = "DO $scope$ BEGIN IF current_database() <> 'lovelies_openface_stage' THEN RAISE EXCEPTION 'isolated_stage_database_required'; END IF; END $scope$;";
  return migrations.map(sql=>scope+'\n'+sql);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) process.stdout.write(JSON.stringify(openFacePilotMigrations()));
