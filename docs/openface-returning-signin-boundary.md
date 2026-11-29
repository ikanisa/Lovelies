# Lovelies face signup and returning sign-in

Lovelies offers a hosted account flow using a single signed JPEG or PNG. Cloudflare OpenFace finds a subject inside the Lovelies authentication gallery. The Lovelies Supabase API owns the account, profile, roles, entitlements and session. Both signup and sign-in start from an anonymous Lovelies session. A returning installation generates its own device key and takes one selfie. It needs no saved handle, previous device, email address, phone number, WhatsApp number or OTP.

## App contract

| Step | Request | Result |
| --- | --- | --- |
| Read the notice version | `GET /auth/face/hosted/policy` | Returns the authentication purpose, policy version, supported formats, 4 MiB maximum and one required capture. |
| Start as a guest | `POST /auth/anonymous` | The backend issues the guest access and refresh tokens. Existing Lovelies audience and guardian rules apply. |
| Start signup | `POST /auth/face/enroll/challenge` | Send the guest bearer, a new P-256 public JWK and explicit current authentication consent. The challenge expires in two minutes. |
| Start returning sign-in | `POST /auth/face/identify/challenge` | Uses the same inputs. Lovelies checks the identified account’s current consent, eligibility and registered profile. |
| Complete either challenge | `POST /auth/face/{enroll or identify}/{challenge_id}/complete` | Send the signed still, using the same guest bearer. Success returns a Lovelies registered-face access token, refresh token, and the account, profile, revision and device identifiers. |
| Resume the account | `GET /me`, `GET /me/entitlements`, `POST /auth/session/refresh` | A new device gets its own authenticated session for the original account. |
| Withdraw | `POST /auth/face/profile/control` and `POST /auth/face/profile/action` | The current registered device signs the existing Lovelies withdrawal operation. Revocation is effective locally on commit. A durable job removes the Cloudflare subject and retries delivery when necessary. |

The challenge request carries `device_public_jwk` and `consent: {purpose: "face_authentication", policy_version, granted: true}`. Use the server’s `device_proof` object and add `step: "complete"`, `capture_sha256`, `mime` and `byte_size`. Sign the canonical Lovelies JSON with ECDSA P-256/SHA-256. Send the unchanged image bytes with `Content-Type`, `X-Lovelies-Capture-SHA256`, `X-Lovelies-Capture-Bytes` and the base64url `X-Lovelies-Device-Signature`. The proof binds the intent, guest session, current device key, nonce, policy and exact capture. A consumed or expired challenge requires a fresh challenge and signature. [Executable client journey](../services/supabase-api/test/hosted-openface-journey.mjs)

The backend exchanges each OpenFace grant under the correct operation, tenant and subject before issuing a session. The private database binds an opaque subject and encrypted face record to the active Lovelies account, profile revision and authentication consent. Cloudflare credentials, grants and face records stay on the server. Existing three-capture clients continue to use the registered-reference flow. With hosted authentication configured, that flow can link a verified front capture. An existing registered user can explicitly link their original profile through `POST /auth/face/link/complete` after a fresh signed legacy challenge. [Account implementation](../services/supabase-api/src/hosted-face-auth.ts) · [Private database extension](../supabase/operations/20261129120000_lovelies_hosted_openface.sql)

Photo-library discovery uses its own photo-matching consent, enrollment and approval process. An authentication-only profile cannot grant photo access or be used as a photo-discovery template. The pre-existing prepared-vector adapter remains available for callers of its separately bounded identification service. [Photo processing](../services/supabase-api/src/processing.ts) · [Prepared-vector client](../services/supabase-api/src/openface-identification-client.ts)

## Hosted staging

The project `ltqfplqevxztlswlzexn` serves the pilot at `https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-openface-staging`. Operator access uses the dedicated pilot header. The function selects the `lovelies_openface_stage` PostgreSQL database and the separately initialized `lovelies-openface-stage-journal` on Cloudflare. Its own signing key issues pilot sessions. OpenFace uses the `lovelies` tenant on `openface-engine-staging`. The stage serves the notice version `registered-face-opencv-v1`. The pilot header is restricted to qualification and must stay out of distributed clients. [Staging entrypoint](../supabase/functions/lovelies-openface-staging/index.ts)

The pilot uses the canonical schema through v15 plus the hosted-face extension. Its staging-only installer recognizes Supabase’s expired, provider-managed CLI login when its only membership is the already-trusted database owner. It checks membership, expiry, grantor and role flags, and requires the exact staging database. [Pilot schema preparation](../scripts/stage-openface-pilot-schema.mjs) · [Supabase’s CLI role](https://supabase.com/kb/troubleshooting/cant-revoke-a-role-membership-granted-by-supabase_admin-d08922)

On 29 November 2026 the hosted API enrolled a synthetic mannequin using one signed still. A fresh software client used a new guest session, a new device key and a second still to recover the original account, saved profile name, roles and entitlements. Its new session refreshed. Signed withdrawal then blocked both the issued session and a subsequent face sign-in. Provider readback showed zero active Lovelies face links, zero pending removals and empty Cloudflare authentication and matching galleries. A separate matching enrollment passed both verification against a named reference and search across the Lovelies collection. [Hosted acceptance record](release/openface-hosted-acceptance.json)

The staging journal Worker calls the authenticated withdrawal reconciliation route every 15 minutes. The corrected Worker uses manual redirects and requires an explicit HTTP 200 acknowledgement. Cloudflare recorded a successful automatic run after the first scheduled call exposed an unsupported redirect mode. [Scheduled handler](../services/restore-journal/src/openface-staging-worker.mjs)

## Production rollout on 29 November 2026

The primary `postgres` database in Supabase project `ltqfplqevxztlswlzexn` runs the canonical v15 application schema and private hosted-face extension. The operator rehearsed the upgrade in a transaction, rolled it back, then applied it atomically. Provider readback confirmed nine migration entries, four hosted-face triggers and forced row-level security on all 76 private tables. The Lovelies API uses a separate SQLite-backed Cloudflare Durable Object as its production restore journal. [Production evidence](release/openface-production-rollout.json) · [Journal deployment](../services/restore-journal/wrangler.primary.jsonc)

The normal Lovelies API enrolled one synthetic mannequin from a signed still. A fresh software client started a different guest session, generated its own device key and submitted one different signed still. It regained the same registered account, profile ID, revision, saved name, roles and entitlements. Lovelies issued and refreshed a new session. The account flow used the current `registered-face-opencv-v1` consent, with no OTP, contact identifier or liveness challenge. [Production API policy](https://ltqfplqevxztlswlzexn.supabase.co/functions/v1/lovelies-api/auth/face/hosted/policy) · [Executable journey](../services/supabase-api/test/hosted-openface-journey.mjs)

The deployment operator signed the release for the Lovelies authentication tenant. Production allows up to 2,000 enrolled authentication profiles for Lovelies, the current limit of the exact-search implementation. The authorization stays active for this release, model, policy and deployment key until the operator retires it or changes one of those values. The 2,000-profile benchmark ran locally. The hosted acceptance used the synthetic test profile. [Production readback](release/openface-production-rollout.json)

The test account signed its withdrawal. The API then denied its old session and a fresh returning sign-in. A dedicated scheduled Worker calls the normal API every 15 minutes to reconcile hosted withdrawals. It uses a purpose-limited credential and requires a successful acknowledgement. [Reconciliation Worker](../services/supabase-api/cron/hosted-face.mjs) · [Production evidence](release/openface-production-rollout.json)

The scheduled Worker acknowledged the test withdrawal. Both production runs withdrew their enrollments. Supabase marked the two test profiles revoked with authentication disabled. The encrypted face records were erased, and the Cloudflare authentication gallery returned to zero.

The first production attempt returned HTTP 503 while the restore journal was unbound and the Cloudflare release was awaiting activation. After binding the verified journal and installing the operator-signed release, the public health, readiness and one-capture policy endpoints all returned HTTP 200. The staging acceptance above has its own deployment and receipts.

Native camera, iOS, Android and distribution work is deferred to the device phase.
