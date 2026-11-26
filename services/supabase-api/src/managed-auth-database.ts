import { ApiError, type AppContext } from './types.ts';

const unavailable = (code: string): never => { throw new ApiError(503, code); };

export async function validateManagedAuthDatabase(ctx: AppContext): Promise<void> {
    const functions = await ctx.db.one<{ count: number; ready: boolean | null }>(`SELECT count(*) AS count,bool_and(
      p.prosecdef AND p.proisstrict AND p.provolatile='v' AND p.prorettype='boolean'::regtype
      AND p.proconfig=ARRAY['search_path=pg_catalog']::text[]
      AND p.proowner<>(SELECT oid FROM pg_roles WHERE rolname='lovelies_api')
      AND has_function_privilege('lovelies_api',p.oid,'EXECUTE')
      AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
      AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')) AS ready
      FROM pg_proc p WHERE p.oid IN(
        to_regprocedure('lovelies_private.managed_auth_session_current(text,text,bigint)'),
        to_regprocedure('lovelies_private.managed_auth_user_absent(text)'))`);
    if (Number(functions?.count) !== 2 || functions?.ready !== true) return unavailable('managed_auth_database_boundary_invalid');
    const grants = await ctx.db.one<{ count: number; exposed: boolean | null }>(`SELECT count(*) AS count,bool_or(
      has_table_privilege('lovelies_api',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
      has_any_column_privilege('lovelies_api',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')) AS exposed
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='auth' AND c.relname IN('users','sessions') AND c.relkind IN('r','p')`);
    if (Number(grants?.count) !== 2 || grants?.exposed !== false) return unavailable('managed_auth_database_boundary_invalid');
    const sentinel = 'not-an-auth-id';
    // Invalid identifiers must never manufacture current authority or absence.
    // Do not probe or expose any real provider identity from readiness checks.
    const probes = await ctx.db.one<{ current: boolean; absent: boolean }>(`SELECT
      managed_auth_session_current(?,?,?) AS current,managed_auth_user_absent(?) AS absent`, sentinel, sentinel, ctx.now(), sentinel);
    if (probes?.current !== false || probes?.absent !== false) return unavailable('managed_auth_database_boundary_invalid');
}
