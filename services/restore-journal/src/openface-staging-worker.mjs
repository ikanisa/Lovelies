import journal from './worker.mjs';
export {RestoreJournal} from './worker.mjs';

const maintenance = 'https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-openface-staging/internal/hosted-face/maintain';

export default {
  fetch: journal.fetch,
  async scheduled(_event, env) {
    const access = env.LOVELIES_PILOT_ACCESS;
    const token = env.LOVELIES_PILOT_MAINTENANCE;
    if (![access, token].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)) || access === token) {
      throw Error('Lovelies staging maintenance credentials unavailable');
    }
    // Workers supports manual redirect handling. Inspect the first response so
    // credentials can only reach the configured Supabase origin.
    const response = await fetch(maintenance, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(115_000),
      headers: {'X-Lovelies-Pilot-Access': access, Authorization: 'Bearer ' + token},
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error('Lovelies staging withdrawal reconciliation returned HTTP ' + response.status);
    }
    if ((await response.json()).reconciled !== true) {
      throw Error('Lovelies staging withdrawal reconciliation was not acknowledged');
    }
  },
};
