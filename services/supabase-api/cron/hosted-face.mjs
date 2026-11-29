const endpoint = 'https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-api/_internal/hosted-face/maintain';

export default {
  async scheduled(_event, env) {
    const token = env.LOVELIES_FACE_RECONCILE_TOKEN;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new Error('Lovelies production face reconciliation credential unavailable');
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + token},
      redirect: 'manual',
      signal: AbortSignal.timeout(115_000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error('Lovelies production face reconciliation returned HTTP ' + response.status);
    }
    if ((await response.json()).reconciled !== true) {
      throw new Error('Lovelies production face reconciliation was not acknowledged');
    }
  },
};
