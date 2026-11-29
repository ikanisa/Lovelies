import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

export const LOCAL_SCHEMA_VERSION = 15;
// SHA-256 of the ordered [{name,sha256}] for the nine production-lineage SQL files, versions 7–15.
export const LOCAL_MIGRATION_SHA256 = 'b18af267be037bbc2cdb2f22480d47801fecd220d3ae9a23b7c676a8ef44356c';
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export async function localMigrationInventory(root) {
  const directory = path.join(root, 'supabase/migrations');
  const entries = (await fs.readdir(directory, {withFileTypes:true})).filter(entry => entry.name.endsWith('.sql'));
  if (entries.some(entry => !entry.isFile() || !/^\d{14}_[a-z0-9_]+\.sql$/.test(entry.name))) throw Error('local_source_migration_invalid');
  const rows = await Promise.all(entries.map(async ({name}) => {
    const bytes = await fs.readFile(path.join(directory,name));
    return {name,sha256:digest(bytes),source:bytes.toString('utf8')};
  }));
  rows.sort((left,right) => left.name.localeCompare(right.name,'en'));
  const inventory = rows.map(({name,sha256}) => ({name,sha256}));
  if (digest(JSON.stringify(inventory)) !== LOCAL_MIGRATION_SHA256) throw Error('local_source_migration_lineage_mismatch');
  return rows;
}

export async function checkLocalSource(r) {
  const {config,app,custody} = r;
  if (config.expected_schema_version !== LOCAL_SCHEMA_VERSION || config.migration_inventory_sha256 !== LOCAL_MIGRATION_SHA256)
    throw Error('local_profile_schema_pin_mismatch');
  const root = await fs.realpath(repository);
  const deployment = path.join(root,'deploy/local-supabase');
  for (const value of [config.repository_root,app.LOVELIES_REPOSITORY_ROOT,custody.LOVELIES_REPOSITORY_ROOT]) {
    if (await fs.realpath(value) !== root) throw Error('local_profile_repository_mismatch');
  }
  for (const value of [config.deployment_root,app.LOVELIES_DEPLOYMENT_ROOT,custody.LOVELIES_DEPLOYMENT_ROOT]) {
    if (await fs.realpath(value) !== deployment) throw Error('local_profile_repository_mismatch');
  }
  const schema = await fs.readFile(path.join(root,'services/supabase-api/src/schema.ts'),'utf8');
  if (Number(/^export const currentSchemaVersion\s*=\s*(\d+)\s*;/m.exec(schema)?.[1])!==LOCAL_SCHEMA_VERSION) throw Error('local_runtime_schema_mismatch');
  return localMigrationInventory(root);
}

export function requireAppliedPrefix(previous,inventory,observedVersion) {
  if (!Array.isArray(previous) || previous.length>inventory.length || previous.some((row,i) =>
    row?.name!==inventory[i].name || row.sha256!==inventory[i].sha256)) throw Error('migration_source_drift');
  const version = previous.length ? 6+previous.length : null;
  if (observedVersion!==version) throw Error('local_database_lineage_mismatch');
}

// These are the same v14/v15 discriminators used by the serving database readiness probe.
export const LOCAL_CATALOG_SQL = `pg_catalog.to_regclass('lovelies_private.retention_schedule_commands') IS NOT NULL
  AND pg_catalog.to_regclass('lovelies_private.retention_schedule_commit_guards') IS NOT NULL
  AND pg_catalog.to_regclass('lovelies_private.download_v2_operations') IS NOT NULL
  AND pg_catalog.to_regclass('lovelies_private.download_v2_tickets') IS NOT NULL
  AND pg_catalog.to_regclass('lovelies_private.restore_transaction_facts') IS NULL`;

export async function localOperatorStatus() {
  const inventory = await localMigrationInventory(repository);
  return {
    protocol:'lovelies-local-operator-capabilities-v1',evidence:'source_only',
    schema_version:LOCAL_SCHEMA_VERSION,migrations:inventory.length,migration_inventory_sha256:LOCAL_MIGRATION_SHA256,
    edge_startup_available:false,managed_auth_rotation_available:false,restore_controller_available:false
  };
}

export async function requireRotationSource() {
  await localOperatorStatus();
  throw Error('managed_auth_rotation_unavailable_in_local_schema');
}

export async function requireLocalEdgeBinding() {
  await localOperatorStatus();
  // The serving Edge entrypoint admits the hosted project and its predefined local
  // hosts. It does not consume this stack's api-gw origin or private database TLS policy.
  throw Error('local_edge_transport_unavailable_in_current_entrypoint');
}

export function observedDependencies(body) {
  const observed = {};
  for (const key of ['managed_auth_ready','inference_ready','push_roster_ready'])
    observed[key] = typeof body?.[key]==='boolean' ? body[key] : null;
  return observed;
}

export function localHealth(httpOK,body,full=false) {
  if (!httpOK || body?.service!=='lovelies-supabase-api' || body.schema_version!==LOCAL_SCHEMA_VERSION ||
      body.database_ready!==true || body.status!=='ok') throw Error('local_runtime_schema_not_ready');
  const dependencies = observedDependencies(body);
  if (full && Object.values(dependencies).some(value=>value!==true))
    throw Error('local_dependency_readiness_unqualified');
  return full ? {schema_version:body.schema_version,...dependencies} : {schema_version:body.schema_version};
}
