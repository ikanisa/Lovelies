import {maintainHostedFaces} from './hosted-face-database.ts';
import {ApiError, type AppContext} from './types.ts';
import {UploadBodyReader} from './upload-body.ts';

async function noArguments(request: Request): Promise<void> {
  if (new URL(request.url).search) throw new ApiError(400,'unexpected_maintenance_arguments');
  if (!request.body) return;
  // pg_net posts {}, while other callers can send a zero-byte stream.
  const bytes = new Uint8Array(32), reader = new UploadBodyReader(request, 5000);
  let length = 0;
  try {
    for (;;) {
      const part = await reader.readInto(bytes,length,'maintenance_body_too_large');
      if (part.done) break;
      length += part.length;
    }
    if (length && !/^[\x20\t\r\n]*\{[\x20\t\r\n]*\}[\x20\t\r\n]*$/.test(new TextDecoder().decode(bytes.subarray(0,length))))
      throw new ApiError(400,'unexpected_maintenance_arguments');
  } finally { reader.close(); }
}

/** Runs inside the normal request's independent restore-journal admission. */
export async function reconcileHostedFaceWithdrawals(request: Request, ctx: AppContext): Promise<void> {
  const client = ctx.env.HOSTED_OPENFACE;
  if (!client) throw new ApiError(503,'hosted_face_unavailable');
  await noArguments(request);
  if (request.signal.aborted) throw new ApiError(503,'hosted_face_cleanup_pending');
  await maintainHostedFaces(ctx);
  // A leased failure or a backlog larger than the bounded batch needs another poll.
  const now = ctx.now();
  const pending = await ctx.db.one<{pending:boolean}>(`SELECT (
    EXISTS (SELECT FROM hosted_face_enrollments WHERE tenant=? AND
      (status='retiring' OR (status='enrolling' AND retry_at<=?))) OR
    EXISTS (SELECT FROM consents c JOIN hosted_face_enrollments b ON b.consent_id=c.id
      WHERE b.tenant=? AND b.status IN ('enrolling','active') AND c.purpose='face_authentication'
        AND c.status='granted' AND c.expires_at<=?)
    ) AS pending`,client.app,now,client.app,now);
  if (!pending || pending.pending || request.signal.aborted) throw new ApiError(503,'hosted_face_cleanup_pending');
}
