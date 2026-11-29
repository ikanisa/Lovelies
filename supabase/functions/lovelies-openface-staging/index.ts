import { connectPostgres } from '../../../services/supabase-api/src/database.ts';
import { createApp, createHandler } from '../../../services/supabase-api/src/index.ts';
import { maintainHostedFaces } from '../../../services/supabase-api/src/hosted-face-database.ts';
import { HostedOpenFaceClient } from '../../../services/supabase-api/src/hosted-openface-client.ts';
import { PostgresJobQueue } from '../../../services/supabase-api/src/jobs.ts';
import { RestoreDatabaseFence } from '../../../services/supabase-api/src/restore-database.ts';
import { RestoreJournalClient } from '../../../services/supabase-api/src/restore-journal.ts';
import { SupabasePrivateBucket } from '../../../services/supabase-api/src/storage.ts';
import { digest } from '../../../services/supabase-api/src/types.ts';

const project = 'https://ltqfplqevxztlswlzexn.supabase.co';
const engineOrigin = 'https://openface-engine-staging.ikanisa.workers.dev';
const journalOrigin = 'https://lovelies-openface-stage-journal.ikanisa.workers.dev';
const slug = 'lovelies-openface-staging';
function secret(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw Error('Missing staging binding ' + name);
  return value;
}
if (new URL(secret('SUPABASE_URL')).origin !== project) throw Error('Unexpected Lovelies project');
const keys = JSON.parse(secret('LOVELIES_OPENFACE_STAGING_KEYS'));
for (const name of ['auth', 'admin', 'session', 'media', 'access', 'journal', 'maintenance'])
  if (typeof keys[name] !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(keys[name])) throw Error('Invalid staging secret');
const target = new URL(secret('SUPABASE_DB_URL'));
target.pathname = '/lovelies_openface_stage';
const journal = new RestoreJournalClient(journalOrigin, keys.journal);
const db = connectPostgres(target.href, Deno.env.get('LOVELIES_DATABASE_CA'), new RestoreDatabaseFence(journal));
const bucket = (name: string) => new SupabasePrivateBucket(project, secret('SUPABASE_SERVICE_ROLE_KEY'), 'lovelies-openface-stage-' + name);
const ctx = createApp(db, {
  APP_ENV: 'staging', AUTH_SIGNING_SECRET: keys.session, MEDIA_SIGNING_SECRET: keys.media,
  PHOTO_CONSENT_POLICY_VERSION: 'photo-policy-v1',
  FACE_AUTH_POLICY_VERSION: 'registered-face-opencv-v1', HOSTED_OPENFACE: new HostedOpenFaceClient(engineOrigin, keys.auth, keys.admin),
  PHOTOS: bucket('photos'), QUARANTINE: bucket('quarantine'), PRIVACY_EXPORTS: bucket('privacy-exports'),
  PHOTO_JOBS: new PostgresJobQueue(db), PUBLIC_API_BASE_URL: project + '/functions/v1/' + slug,
});
const handle = createHandler(ctx);
const get = new Set(['/health', '/me','/me/profile','/me/entitlements','/auth/face/hosted/policy']);
const post = new Set(['/auth/anonymous','/auth/logout','/auth/session/refresh','/auth/face/profile/control','/auth/face/profile/action']);
const json = (body: unknown, status: number) => Response.json(body, {status,headers:{'Cache-Control':'no-store'}});
const accessDigest = digest(keys.access), maintenanceDigest = digest(keys.maintenance);
Deno.serve(async incoming => {
  const ticket = incoming.headers.get('x-lovelies-pilot-access');
  if (ticket?.length !== 43 || await digest(ticket) !== await accessDigest) return json({error:{code:'pilot_access_required'}},401);
  const url = new URL(incoming.url);
  const prefix = new RegExp('^/(?:functions/v1/)?' + slug + '(?=/|$)');
  if (!prefix.test(url.pathname) || url.search) return json({error:{code:'not_found'}},404);
  const path = url.pathname.replace(prefix,'') || '/';
  if (path === '/internal/hosted-face/maintain' && incoming.method === 'POST') {
    const maintenance = incoming.headers.get('authorization');
    if (!maintenance?.startsWith('Bearer ') || await digest(maintenance.slice(7)) !== await maintenanceDigest) return json({error:{code:'unauthorized'}},401);
    try {
      await db.invocation(() => maintainHostedFaces(ctx));
      return json({reconciled:true},200);
    } catch { return json({error:{code:'hosted_face_cleanup_pending'}},503); }
  }
  const allowed = incoming.method === 'GET' && get.has(path) || incoming.method === 'PUT' && path === '/me/audience' ||
    incoming.method === 'PATCH' && path === '/me/profile' ||
    incoming.method === 'POST' && (post.has(path) || /^\/auth\/face\/(enroll|identify)\/(challenge|[0-9a-f-]{36}\/complete)$/.test(path));
  if (!allowed) return json({error:{code:'not_found'}},404);
  url.pathname = path;
  const request = new Request(url, incoming);
  request.headers.delete('x-lovelies-pilot-access');
  const result = await handle(request);
  if (path === '/auth/face/profile/action' && result.ok) {
    // The signed local withdrawal is already committed. Retryable reconciliation
    // is also available to the pilot operator if the engine is temporarily down.
    try { await db.invocation(() => maintainHostedFaces(ctx)); } catch { /* durable queue owns the retry */ }
  }
  return result;
});
