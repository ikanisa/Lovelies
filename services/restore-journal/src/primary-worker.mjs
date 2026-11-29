import { PROJECT_ID, authenticate, canonical, errorResponse, fail, handleRequest, response, route } from './journal.mjs';
import { handleOperationRequest, operationRoute } from './operations.mjs';
import { authenticateInventoryRoute, handleInventoryRequest, inventoryRoute } from './inventory.mjs';

export const PRIMARY_ORIGIN = 'https://lovelies-primary-journal.ikanisa.workers.dev';
export const OBJECT_NAME = 'lovelies-primary-journal-v1:' + PROJECT_ID;

// The same fact families are immutable in the independent PostgreSQL adapter.
// This is the only write port the shared state machine receives. It has no delete method.
const fact = /^(?:event:|operation:|binding:|plan:|prepare:|commit:|reconciliation:|recovery:[0-9a-f-]{36}$|recovery:v2:completion:|recovery:v2:operation-outcome:|effect:v1:sequence:|effect:v1:observation:|manifest:v2:chunk:)/;

export function protectedStorage(storage) {
  return {
    transaction(callback) {
      return storage.transaction(transaction => callback({
        get: name => transaction.get(name),
        list: options => transaction.list(options),
        async put(values) {
          for (const [name, value] of Object.entries(values)) {
            if (!fact.test(name)) continue;
            const previous = await transaction.get(name);
            if (previous !== undefined && canonical(previous) !== canonical(value)) {
              fail(503, 'journal_integrity_failed');
            }
          }
          await transaction.put(values);
        },
      }));
    },
  };
}

export function projectNamespace(env) {
  return env.PRIMARY_JOURNAL.jurisdiction('eu');
}

const operatorPath = (path, method) => path === '/v1/control/bootstrap' ||
  path === '/v1/events' && method === 'POST' || path === '/v1/effects/page' ||
  path.startsWith('/v1/recovery/') && path !== '/v1/recovery/events' ||
  /^\/v[23]\/(?:control\/(?:upgrade|capability)|recovery\/)/.test(path);

async function authorize(request, env) {
  const url = new URL(request.url);
  if (url.origin !== PRIMARY_ORIGIN || url.username || url.password || url.hash || request.headers.has('Upgrade')) {
    fail(400, 'transport_invalid');
  }
  const { RESTORE_JOURNAL_TOKEN: runtime, RESTORE_JOURNAL_BOOTSTRAP_TOKEN: admin,
    RESTORE_JOURNAL_OBSERVER_TOKEN: observer, CUSTODY_HEALTH_TOKEN: health } = env;
  const keys = [runtime, admin, observer, health];
  if (env.SUPABASE_PROJECT_ID !== PROJECT_ID || new Set(keys).size !== keys.length ||
      keys.some(key => typeof key !== 'string' || !/^[!-~]{32,256}$/.test(key))) {
    fail(503, 'journal_configuration_invalid');
  }
  const isHealth = url.pathname === '/healthz';
  const isAdmin = operatorPath(url.pathname, request.method);
  const scoped = {
    SUPABASE_PROJECT_ID: PROJECT_ID,
    RESTORE_JOURNAL_TOKEN: isHealth ? health : isAdmin ? admin : runtime,
    RESTORE_JOURNAL_OBSERVER_TOKEN: observer,
  };
  if (isHealth) {
    try { await authenticate(request, scoped); }
    catch (error) { if (error.status === 401) fail(401, 'health_authentication_required'); throw error; }
    if (request.method !== 'GET') fail(405, 'method_unavailable');
    if (url.search) fail(400, 'query_invalid');
    return { route: 'health' };
  }
  await authenticateInventoryRoute(request, scoped);
  if (inventoryRoute(request)) return { route: 'inventory', scoped };
  if (operationRoute(request)) return { route: 'operation', scoped };
  route(request);
  return { route: 'journal', scoped };
}

export class PrimaryRestoreJournal {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.store = protectedStorage(ctx.storage);
  }

  async fetch(request) {
    try {
      const target = await authorize(request, this.env);
      const expected = projectNamespace(this.env).idFromName(OBJECT_NAME);
      if (this.ctx.id.toString() !== expected.toString()) fail(503, 'journal_configuration_invalid');
      if (target.route === 'health') {
        const probe = this.ctx.storage.sql.exec('SELECT 1 AS ready').one();
        if (probe.ready !== 1) fail(503, 'journal_unavailable');
        return response({status:'ok', schema_version:1});
      }
      if (target.route === 'inventory') return await handleInventoryRequest(request, target.scoped, this.store);
      if (target.route === 'operation') return await handleOperationRequest(request, target.scoped, this.store);
      return await handleRequest(request, target.scoped, this.store);
    } catch (error) { return errorResponse(error); }
  }
}

export default {
  async fetch(request, env) {
    try {
      await authorize(request, env);
      const namespace = projectNamespace(env);
      return await namespace.get(namespace.idFromName(OBJECT_NAME)).fetch(request);
    } catch (error) { return errorResponse(error); }
  },
};
