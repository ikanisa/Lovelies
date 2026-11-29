import { AuthenticatedService } from './service-fetcher.ts';
import { ApiError } from './types.ts';

const APP = 'lovelies';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const GRANT = /^ofg1_[a-zA-Z0-9_-]{43}$/;
const RECORD = /^ofr1\.[A-Za-z0-9_-]{1,64}\.[1-9]\d*\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/;
const LIMITS = {requestBytes: 4 * 1024 * 1024, responseBytes: 16 * 1024};
const CAPTURE_ERRORS = new Set(['invalid_photo', 'invalid_image', 'recapture_required', 'no_face',
  'multiple_faces', 'low_quality', 'unsupported_media', 'unsupported_media_type', 'invalid_image_format',
  'image_too_large', 'payload_too_large', 'unsupported_image_type']);

type Capture = {bytes: Uint8Array; contentType: string; attempt: string; signal?: AbortSignal};
type Grant = {subject: string; grant: string; expiresAt: number};
type Exchange = {grant: string; attempt: string; kind: 'enroll' | 'identify'; originalAttempt: string; subject: string; signal?: AbortSignal};

export interface HostedOpenFace {
  readonly app: 'lovelies';
  enroll(input: Capture & {consent: string}): Promise<Grant & {faceRecord: string}>;
  identify(input: Capture): Promise<Grant>;
  exchange(input: Exchange): Promise<void>;
  cancelEnrollment(originalAttempt: string): Promise<void>;
  withdraw(subject: string, attempt: string): Promise<void>;
}

const unavailable = () => new ApiError(503, 'hosted_face_unavailable');
function id(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw unavailable();
  return value.toLowerCase();
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function engineError(status: number, error: unknown): ApiError {
  if (status === 429) return new ApiError(429, 'face_rate_limited');
  if (status === 409 && error === 'already_enrolled') return new ApiError(409, 'face_already_enrolled');
  if ((status === 401 || status === 409) && (error === 'no_match' || error === 'ambiguous'))
    return new ApiError(401, 'face_not_recognized');
  if (status >= 400 && status < 500 && typeof error === 'string' && CAPTURE_ERRORS.has(error))
    return new ApiError(422, 'face_capture_rejected');
  return unavailable();
}
function grantOf(value: Record<string, unknown>): Grant {
  if (typeof value.grant !== 'string' || !GRANT.test(value.grant) || typeof value.expires_at !== 'number' ||
      !Number.isSafeInteger(value.expires_at) || value.expires_at <= Math.floor(Date.now()/1000)) throw unavailable();
  return {subject: id(value.subject), grant: value.grant, expiresAt: value.expires_at};
}

/** Only the Lovelies backend holds these two purpose-specific credentials. */
export class HostedOpenFaceClient implements HostedOpenFace {
  readonly app = APP;
  private readonly auth: AuthenticatedService;
  private readonly admin: AuthenticatedService;
  constructor(origin: string, authKey: string, adminKey: string, fetcher: typeof fetch = fetch) {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash ||
        authKey === adminKey || ![authKey, adminKey].every(key => /^[a-zA-Z0-9._~-]{32,512}$/.test(key)))
      throw new Error('Invalid Lovelies OpenFace service configuration');
    this.auth = new AuthenticatedService(url.origin, authKey, fetcher, 55_000, LIMITS);
    this.admin = new AuthenticatedService(url.origin, adminKey, fetcher, 55_000, LIMITS);
  }
  private async request(transport: AuthenticatedService, path: string, init: RequestInit, expected: number) {
    let response: Response | undefined;
    try {
      response = await transport.fetch('https://openface.internal/v1/apps/lovelies/' + path, init);
      if (!/^application\/json(?:;|$)/i.test(response.headers.get('Content-Type') ?? '')) throw unavailable();
      const result: unknown = await response.json();
      if (!result || Array.isArray(result) || typeof result !== 'object') throw unavailable();
      const fields = result as Record<string, unknown>;
      if (response.status !== expected) throw engineError(response.status, fields.error);
      return fields;
    } catch (error) {
      if (error instanceof ApiError && ['face_not_recognized','face_rate_limited','face_already_enrolled','face_capture_rejected'].includes(error.code)) throw error;
      throw unavailable();
    } finally {
      if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
    }
  }
  private capture(path: 'enroll' | 'identify', input: Capture, consent?: string) {
    const {contentType, bytes, signal} = input;
    if (!['image/jpeg','image/png'].includes(contentType) || !bytes.byteLength || bytes.byteLength > LIMITS.requestBytes)
      throw new ApiError(422, 'face_capture_rejected');
    const headers = new Headers({'Content-Type': contentType, 'Idempotency-Key': id(input.attempt)});
    if (path === 'enroll') {
      if (!consent || !/^[A-Za-z0-9._-]{1,128}$/.test(consent)) throw new ApiError(400, 'explicit_auth_consent_required');
      headers.set('X-OpenFace-Consent', consent);
    }
    return this.request(this.auth, path, {method:'POST', headers, signal, body: Uint8Array.from(bytes)}, path === 'enroll' ? 201 : 200);
  }
  async enroll(input: Capture & {consent: string}) {
    const result = await this.capture('enroll', input, input.consent);
    if (!exact(result, ['subject','grant','expires_at','face_record']) || typeof result.face_record !== 'string' ||
        result.face_record.length > 8192 || !RECORD.test(result.face_record)) throw unavailable();
    return {...grantOf(result), faceRecord: result.face_record};
  }
  async identify(input: Capture) {
    const result = await this.capture('identify', input);
    if (!exact(result, ['subject','grant','expires_at'])) throw unavailable();
    return grantOf(result);
  }
  async exchange(input: Exchange) {
    const {grant, kind, signal} = input;
    const original = id(input.originalAttempt), subject = id(input.subject), attempt = id(input.attempt);
    if (original === attempt || !GRANT.test(grant) || !['enroll','identify'].includes(kind)) throw unavailable();
    const result = await this.request(this.auth, 'exchange', {method:'POST', signal,
      headers:{'Content-Type':'application/json', 'Idempotency-Key':attempt}, body:JSON.stringify({grant})}, 200);
    if (!exact(result, ['subject','kind','attempt']) || id(result.subject) !== subject ||
        result.kind !== kind || id(result.attempt) !== original) throw unavailable();
  }
  async cancelEnrollment(originalAttempt: string) {
    const result = await this.request(this.admin, 'enrollments/' + id(originalAttempt), {method:'DELETE'}, 200);
    if (!exact(result, ['pending']) || result.pending !== false) throw unavailable();
  }
  async withdraw(subject: string, attempt: string) {
    const result = await this.request(this.admin, 'profiles/' + id(subject), {method:'DELETE',
      headers:{'Idempotency-Key':id(attempt)}}, 200);
    if (!exact(result, ['withdrawn']) || result.withdrawn !== true) throw unavailable();
  }
}

export function configuredHostedFace(get: (name: string) => string | undefined): HostedOpenFaceClient | undefined {
  const origin = get('LOVELIES_OPENFACE_URL'), auth = get('LOVELIES_OPENFACE_AUTH_KEY'), admin = get('LOVELIES_OPENFACE_ADMIN_KEY');
  if (!origin && !auth && !admin) return undefined;
  if (!origin || !auth || !admin) throw new Error('Incomplete Lovelies OpenFace configuration');
  return new HostedOpenFaceClient(origin, auth, admin);
}
