# Local Supabase architecture

## Local qualification profile

This profile exercises the self-hosted Supabase services and independent custody database under `deploy/local-supabase`. The serving Lovelies clients use project `ltqfplqevxztlswlzexn`. Their hosted API and migration lineage are documented in [the backend architecture](supabase-backend.md).

For an isolated installation, supply its HTTPS endpoint explicitly to the admin or native development client. Store distribution retains the existing Lovelies application identity.

## Identity and authority

The optional stack mounts the same Lovelies Edge function and service source
used by the hosted configuration. It installs the nine migration files in
`supabase/migrations` through schema 15. Local Supabase Auth is configured
for private anonymous signup. The current Edge entrypoint cannot establish
this profile’s private gateway and database transport. The operator blocks
initialization, scheduling and public ingress before service changes.
The deployed handler must establish its own
session and dependency readiness. Its schema 15 readiness response currently
reports inference status and omits managed Auth and push-roster status.
Full local qualification and the public proxy therefore remain unavailable.

Lovelies starts anonymously. Enrollment uses three signed selfies. Subsequent
verification compares the registered profile reference. Session freshness,
device revision, consent, audience decision and exact-recipient approval still
govern access. Enrollment pose guidance has no liveness or camera-attestation
role.

The historical managed Auth custody implementation requires additional tables
for encrypted sessions, retirement and operator-key rotation. The local
rotation tool checks the pinned migration source and rejects that operation
before quiescing writers or creating escrow. The active schema has no custody
table. Existing protected rotation or recovery material requires review under
its original source and schema.

## Data and service boundaries

| Boundary | Selected implementation | Release condition |
| --- | --- | --- |
| Business records | Private PostgreSQL schema, forced RLS and restricted backend role | Fresh and upgrade migrations, negative role tests and actual runtime readback |
| Selfies, originals, previews, exports | Private Supabase Storage buckets | Real object write/read/delete/absence and revoked-access tests |
| Application API | Local Supabase Edge Functions behind the TLS gateway | Exact configured origin, schema and all required services ready |
| Managed Auth | Local GoTrue, accessed by the server | Public API lifecycle plus current-session verification and erasure |
| Restore witness | Private journal service on independent local PostgreSQL custody | Survives application rollback; old writers fenced; restrictive replay and clearance verified |
| Push receipts and roster | Private ledger on independent local PostgreSQL custody | Ambiguous sends never become fabricated success or blind retries |
| Face processing | Authenticated private Python inference service built from the merged source | Current artifact/model hashes, security checks and representative accuracy evaluation |
| Store entitlements | Direct Apple/Google verification in the API | Real sandbox/production separation and retained app/product identities |
| Push transport | APNs/FCM adapter with durable receipts | Provider acceptance and observed device delivery recorded separately |
| Scheduled work | Local Cron/Vault/pg_net and a private maintenance route | Restricted queue/Vault grants, restart/retry/drain and alert exercises |

Application and custody databases must not share a restore unit. Separate schemas
inside a database restored from the same snapshot do not provide independent
evidence. Custody may be backed up, but restoring it requires its own controlled
procedure and cannot be an automatic side effect of application restoration.

The API and Storage network allowlists distinguish public HTTPS origins from
explicit internal service origins. The public gateway overwrites its dedicated
client-address header; callers cannot select their rate-limit identity. Studio,
database sockets, maintenance, custody and server-held Auth routes stay private.
Keys are generated for this installation; upstream example credentials are never
deployment credentials.

## Reconciled protocols

The schema 14 retention schedule and schema 15 download issuance tables identify
the serving lineage. The operator checks the migration filenames, ordered
checksums, installed version and distinctive tables. The alternate historical
schema and the combined candidate are exercised separately. The local operator
never sources their SQL. Read the contract and qualification status in the
[schema lineage record](release/schema-lineage-reconciliation.md).

Primary admin queues retain server-side search, bounded opaque cursors and
priority/oldest-work ordering. Reports and matching proposals have separately
selected collections. Child history uses its own bounded continuation. Recovery
inbox sorting does not change the primary queue cursor protocol. Review uses the
fresh current revision; a delayed response cannot repopulate a closed or retired
workspace. Encrypted drafts restore only after a fresh read and explicit action.

Global matching retains the best and runner-up candidates across every page.
Legacy pending plans incompatible with the new representation remain held for
explicit recovery. A match candidate never creates an access grant. Recipients
remain restricted to the reviewed exact subset and explicit acceptance.

## Operations and evidence

The task register preserves all 63 current tasks, 90 historical backlog mappings
and 43 review findings. Each implementation status is separate from its
qualification status. `scripts/release-gate.mjs` checks a source-bound evidence
manifest for every core release task. Its empty template is deliberately blocked.

A database dump does not back up Storage bytes. Coordinate database/Auth/Storage
metadata and the object store, record byte counts and digests, encrypt the result,
and rehearse restoration with the independent journal retained. Measure recovery
point/time, reject old authority, reconcile objects and obtain computed clearance.
Preserve unknown/test data and existing credentials/signing recovery material.

Actual host access, approved host/domain configuration, physical devices, store
and notification credentials, consented recognition data, named responders and
effective public policy/support operations remain necessary inputs to their
respective acceptance tasks. Fixture passes do not replace those observations.
Additional Supabase capabilities are enabled only for a current product use with
minimal grants; starter examples do not add features or permission to send SMS.
