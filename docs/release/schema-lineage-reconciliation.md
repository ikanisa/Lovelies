# Lovelies schema reconciliation rehearsal

The hosted migration chain and the November 1 implementation in PR #1 used
schema versions 14 and 15 for different protocols. The original PR migration
stops at hosted v15 before changing the schema. A numeric version is not evidence that a database contains the
other lineage's objects. The current API now checks lineage discriminators
as well as the version before health or application routes can succeed.

## Verified locally

`pnpm backend:schema:rehearse` loads the shared and hosted migrations from
`supabase/migrations` and the six schema 19 migrations from
`services/supabase-api/test/consolidation/migrations`. It verifies each file
against its SHA-256 in `services/supabase-api/test/consolidation/migrations.json`.
A source checkout contains all inputs for the rehearsal.

It rehearses fresh installation (main chain followed by a renumbered draft
bridge), historical hosted-style v8 and v12 upgrades, an upgrade from main v15
(draft as v16–v21), and an upgrade from draft v19 (main as v20–v21). The upgrades
preserve synthetic account records, retain existing audience data where present,
and do not invent audience data for v8 accounts. They produce equivalent catalogs
for covered tables, columns (ignoring physical column order), constraints, functions, triggers,
indexes, policies and ACLs. Tests also verify forced RLS, client denial and the
managed-auth lookup against a minimal synthetic Auth catalog. The default
PGlite lane has no advisory locks; use the existing disposable PostgreSQL
harness for the exact SQL and separate lock/concurrency tests.

The v8/v12 lanes model recorded historical schema states, not the current
hosted project or its migration ledger. The October 23 v8 changes were applied
through SQL Editor; October 26 records a later v12 catalog check. Read back
actual target identity, catalog and CLI ledger separately before any hosted
apply. Do not use the synthetic rehearsal as grounds to repair that ledger.

The active SQL directory and runtime schema version remain unchanged. The
bridge is rehearsal-only: its two orders have different version histories
even though their tested catalog surfaces match. Do not put an ad hoc bridge
in the active migrations directory or run it against a running service.

## Recovered backend source

The November 29 checkout recovery restored the schema 19 service modules,
their tests, and the operator recovery command under `services/supabase-api`.
The November 1 `reconciliation-disposition.json` records the original source
decisions and hashes for that release.

The Edge entrypoint selects the hosted schema 15 contract. Its saved-device
eligibility check verifies the registered device signature and uses the review
date recorded for that account. A withdrawn face consent permits only the
existing profile recovery flow for an otherwise eligible account. Support and
upload detail reads recheck the operator's authority before releasing the reply.

The test harness selects schema 19 through the same application router and
verifies its catalog before serving requests. Its suites exercise chunked
privacy exports, delegated operators, recoverable queue processing and the
independent restore journal. Managed session issuance uses the established
independent custody flow. The recovery command checks the local schema and
confirms that the journal belongs to the same database and recovery generation
before it can change journal state.

## Integration order

1. Adopt a canonical history for new installs and use feature/lineage evidence
   to distinguish existing histories. Qualify the path on real PostgreSQL and
   the intended Auth configuration; retain the shared migration lock and
   prove rollback, existing holds, grants, and restore markers with populated
   fixtures.
2. Resolve API, database, recovery and restore-journal as one compatibility
   change. Check media release, retention/restore conflicts, delivery replay,
   current-session checks and recovery. Older API code intentionally rejects
   a higher schema version; do not simply raise its version constant.
3. Integrate Android, iOS, Admin and tooling by contract, not by accepting one
   side wholesale. Run exact-commit native, Edge/private Storage and recovery
   tests before selecting any release candidate. Leave external providers and
   the hosted project unchanged during consolidation.

## Restore-journal integration checkpoint

The implementation on `main` combines the typed download protocol with the
manifest/recovery journal and private PostgreSQL custody from PR #1.
Typed settlement still requires the exact download receipt. A generic
restricted-abort request cannot advance a pending typed checkpoint. Manifest
records are distinguished from inline records at the API journal client, and
an untyped historical recovery record is not download authorization.

The synthetic standalone PostgreSQL rehearsal can run with an explicitly
disposable loopback cluster, `TEST_DATABASE_URL`, and
`LOVELIES_DISPOSABLE_PG_TEST=1`. The combined-schema custody test checks that a
typed journal receipt written under the separate journal role before the
application schema upgrade is unchanged afterwards, and verifies that the
application role cannot read the journal table. The actual installed API
baseline is still v15, guarded by its exact lineage. The combined schema is
not an active migration or a serving target.

The next backend integration must reconcile the database invocation fence and
restore transaction, not just the journal client. Resolve how a committed SQL
marker is distinguished from a restrictive replay receipt without rerunning a
positive operation; require the original typed settlement proof (or keep the
download fenced) across recovery; explicitly clear stale typed disposition
fields when advancing an untyped marker. Qualify those cases with PostgreSQL
transactions and injected lost-acknowledgement tests before enabling the
combined runtime. Android and iOS changes are not part of this checkpoint.

## API transaction and recovery checkpoint

The database fence now treats a known committed marker differently from a
restricted rollback. If PostgreSQL had committed and only the journal reply
was lost, it settles the existing committed write. If PostgreSQL rolled back
and the independent journal has an exact pending plan, the combined-schema
lane can replay supported restrictive facts only. A replay witness, the
restrictive changes and the next checkpoint commit together; the independent
journal is acknowledged afterwards. An explicit repeat of a recovered
operation ID stops before business SQL and is not reported as a committed write.
Typed download settlement remains separate and requires its original proof.

An inline or manifest plan can replay exact account, session, device, profile,
consent, and guardian-approval revocations without granting new access. A
recovery for an older device revision preserves the replacement revision and
revokes only sessions bound to the older revision. Recipient-specific sharing
requests and media grants can also be revoked without changing another
recipient. Exact privacy, global retention, and asset retention holds can
be reimposed without completing erasure or changing retention deadlines.
A different active hold is never overwritten, and hold release remains fenced.
Privacy export replay retires the exact grant and publication and stops the
matching snapshot from resuming. It disables the flat request's access only
when it still points to the retired publication; other publications and
grants are preserved. An unattributed legacy pointer remains fenced instead
of being treated as retired. Replay does not delete private objects, treat
cleanup as verified, or rerun the original export callback. An operator
revocation retires the exact capability grant and updates its access
version only on an actual transition. Store recovery disables only the
named entitlement version and removes its corresponding legacy tickets;
it preserves newer authority and typed download receipts as evidence.
Paged recovery is limited to 256 receipts and verifies the complete manifest
and cursor before any replay. Unsupported restrictions,
a mismatched witness, or an ambiguous typed download stays fenced; other
domains are not silently dropped or replayed. The write adapter captures
validated PostgreSQL restrictions in the same transaction and checks the
journal before persisting its marker.

The active v15 API gate is unchanged. This checkpoint qualifies the
transaction adapter against the combined schema; it does not enable the
full combined API, qualify every restriction kind, or publish a migration.

Store release follow-up: qualify the final signed app against the saved draft
listing, privacy disclosures and public deletion flow. Do not carry over an
on-device-only or no-upload claim if the released app uses backend assistance
or selected-photo import, or direct users to phone-number sign-in if the
release does not use it. Retain and verify the subscription terms/EULA link.

## Offline migration candidate export

`node scripts/export-lovelies-offline-migration-plan.mjs main-v15` prints
transaction-wrapped, checksum-addressed SQL for offline review. Supported lanes
are `fresh`, `historical-v8`, `historical-v12`, `hosted-v13`, `main-v15`, and `draft-v19`.
The exporter never connects to a database. The candidates hold the existing
writer lock, verify contiguous version history and distinguishing protected
tables before changes, and verify the combined catalog markers before commit.
These checks reject the competing v15 and drift in required access grants;
they do not attest that a hosted catalog or CLI migration ledger is current.
The candidates remain outside `supabase/migrations`.

## Managed sign-in integration checkpoint

The recovered GoTrue adapter is an unwired component. Injected transport
tests verify exact provider user and session claims, no key-bearing
redirects, bounded uncertainty, and supported provider calls. The combined
PostgreSQL lineage independently qualifies narrowly granted boolean
predicates and rejects direct Auth table and column access. Readiness
checks use an invalid sentinel, not any real Auth identity. Neither the
existing API runtime nor the deployed Auth configuration was changed.

The opt-in synthetic custody lane now persists an anonymous signup reservation
before dispatch, never redispatches an ambiguous account signup under the same
or a new attempt, and binds the encrypted provider result to the account,
provider session and exact database incarnation. A current local anonymous
session must be created/bound atomically. The final commit guard leaves a
pending restore plan, rather than reporting a successful binding, if local or
provider authority is no longer current. A provider identity alone does not
upgrade app authorization.

This is not hooked to HTTP routes. A database reservation by itself is not an
independent proof after restore to a point before it existed. Before enabling
dispatch outside qualification, add independent operation evidence for first
signup and credential rotation, qualify orphan cleanup and ambiguous provider
outcomes, and integrate the exact face-upgrade and refresh flows without adding
OTP or liveness. The existing v15 serving path is unchanged.

First signup now uses an independent dispatch receipt, keyed to the account
rather than the SQL reservation or request key. Restoring SQL without the
reservation, or losing the dispatch acknowledgement, cannot grant another
dispatch. Journal records hold opaque commitments only; the credential bytes
remain in encrypted SQL custody. The fixture models reservation loss while
leaving the journal intact; it does not certify a hosted restore or provider
retirement. Refresh rotation, final external disposition/orphan cleanup, and
application-route wiring are still gated.

Anonymous refresh is qualified in the same synthetic lane. The independent
dispatch ID is stable for the exact predecessor app session, regardless of
the client attempt or restored SQL reservation. Refresh must preserve both
provider identifiers. A locally pending/ambiguous rotation suspends its
predecessor in this lane. The successor, old-session retirement and old
ciphertext removal commit together, or none do. A failed commit retains any
independent retirement fact and cannot authorize the successor.

Qualification does not wire production sign-in. On a SQL restore before the
refresh reservation existed, the independent roster blocks redispatch; full
recovery must also reconcile the restored predecessor's access and provider
disposition before resuming it. The journal currently records dispatch, not
provider cleanup or permission to resume. Refresh delivery/cancellation and
orphan identity reconciliation remain release gates.


## Hosted v13 checkpoint

Read-only inspection on 26 November 2026 found the designated hosted
project healthy on PostgreSQL 17.11. Application schema history is
contiguous through v13, and the seven Supabase ledger entries correspond to
the pinned common prefix. Both v13 private ticket checks match exactly.
There were 69 forced-RLS private tables, three recognized private buckets,
no listed Edge Functions and no installed database restore-control row.
These are metadata observations, not a backup, application smoke test,
proof of independent journal custody or deployment authorization.

The offline `hosted-v13` bridge begins after the seven already recorded
files. It refuses a missing or altered v13 ticket authority constraint even
if the version number matches. Release still needs backup/restore evidence,
a ledger-compatible migration package and exact API/runtime configuration,
including independent restore authority. No hosted changes were made.

## Tracked CLI migration candidate

The exact staged file is
`supabase/operations/candidate-migrations/20261126203453_lovelies_combined_v21.sql`.
It is intentionally outside the active migration directory. Regenerate or
verify its bytes with `node scripts/stage-lovelies-tracked-migration.mjs --check`.
It leaves the two existing main migrations at their original timestamps.
After those are applied, it requires the exact nine preceding version/name
pairs, consumes the six pinned and renumbered source files atomically, and
leaves the CLI responsible for recording the new migration. No history repair
is included. Actual CLI 2.84.2 on a disposable TLS PostgreSQL 17 instance
qualified a seven-record v13 start, an idempotent re-run, an incorrect ledger
prefix and rollback after a deliberately failed final statement.

The hosted project has a completed physical database backup dated 26 November
2026 at 20:31 UTC; PITR is disabled. A read-only inventory found no app accounts,
managed Auth user rows or objects in the three Lovelies buckets at that time.
That does not establish that the hosted backup bytes can be restored or verify
external journal custody. A prior v13 synthetic PostgreSQL 17 reconstruction
verified 69 private tables, but used a fixture journal. The combined runtime
and Edge deployment remain separately gated. Do not advance the hosted schema
only because the candidate or provider backup exists.

## Combined Edge HTTP qualification

The main Edge entrypoint continues to construct the v15-only handler. The
separate, explicit test-only handler probes the contiguous v21 lineage,
selected forced-RLS schema discriminators and the two managed Auth predicates.
It exercises `GET /health`, `GET /ready` with synthetic model readiness,
and the existing `GET /me` with both a signed Lovelies anonymous session and
current encrypted managed Auth custody. In the ordinary protected request
regression, removing the local refresh reservation does not restore access:
the independently retained effect prevents a positive response before any
new refresh attempt. No provider transport is called by protected reads.

Other routes, including refresh cancellation, face registration/login,
sharing, privacy, Operator and scheduled maintenance are not enabled in this
v21 HTTP lane. The test factory cannot be selected by the deployed entrypoint.
HTTP/callback integration and exact provider disposition still precede any
hosted promotion of the staged migration or application.

The v21 qualification handler also exercises the test-only
`POST /auth/anonymous` path with exactly one UUIDv4 operation key. A
domain-separated digest under the synthetic application key binds the
operation and initial account to that key. Provider dispatch must already be
independently authorized. Local account creation, session creation and
encrypted binding commit together. Responses contain only freshly committed
Lovelies credentials, never managed provider credentials. Repeat keys, lost
provider replies and uncertain database commits do not redispatch or deliver
credentials. This deliberately does not claim safe redelivery, lost reply
recovery, renewal or legacy native wire compatibility; production request
identity, recovery semantics and key rotation need separate qualification.

Test-only `POST /auth/session/refresh` now admits the exact Lovelies refresh
credential (not the access JWT or caller-provided account ID) and a UUIDv4
operation key. The predecessor-specific independent dispatch, matching provider
identities and atomic successor/retirement controls remain in force. The
qualification includes expired Lovelies access JWTs with still-valid refresh
authority, replay denial and a lost provider reply. No provider credentials
are sent to the app. The production wire, recovery/redelivery and cancellation
protocols are not switched to this route.

Exact anonymous logout is qualified as a test-only custody operation, not a
serving route. It first commits the app-session retirement, then acquires one
independent dispatch receipt for that provider session. The GoTrue adapter uses
local scope, not global sign-out. Acknowledgement plus an inactive exact
provider predicate releases encrypted custody; ambiguous delivery retains it
for reconciliation and never reopens local access or dispatches again. The
synthetic provider fixture confirms a sibling session survives both cases.
This does not qualify hosted GoTrue, identity deletion, or automated orphan
cleanup.

The synthetic HTTP lane now also qualifies `POST /auth/logout`. It takes no
body, uses the signed app session and derives a terminal operation ID from
that exact account/session. It rejects requests with caller-supplied
identifiers and never returns a provider token. The ordinary v15 route is
unchanged. Deployment is not enabled by this change.

## Cutover hold and order

The rechecked hosted catalogue still has seven recorded migrations, v13,
zero Edge Functions, no installed restore-control marker, and no database
cron catalogue. Do not point existing mobile clients at the test handler.
The staged SQL is technically rehearsed, but the serving entrypoint will
reject v21 and the qualifying handler does not serve the signed-selfie or
product routes. The deploy requirement is therefore not fulfilled by the
database alone. It is not waiting on another grant of permission.

1. Qualify an actual serving v21 build through managed refresh/recovery,
   signed enrollment and login, and authorized media, privacy, operator and
   job journeys using pinned policy/model and provider versions.
2. Verify the independent journal, isolated restore of the selected project
   backup, exact marker installation procedure and authenticated scheduling.
3. Refresh hosted ledger, recovery point and deployed/client bindings
   immediately before cutover. Keep the original seven entries. Apply the
   two tracked main migrations and one approved v21 bundle under the
   tested new-runtime and restore sequence. Verify ledger once, never
   repeat an uncertain provider action or repair the history on assumption.
4. Verify authenticated Edge, Storage and jobs against that exact release
   and representative configured Android/iOS. Stop on mismatch; roll back
   serving or forward repair without broad credential changes or resetting
   the hosted database.

The test-only v21 face-capture gate now reuses the existing still-image protocol
for policy, first-enrollment challenge, returning challenge and signed proof
staging. The enrollment session must have current managed custody and match the
exact challenge session; a returning challenge uses its existing device and
registered reference. Three signed captures stage for enrollment, one for
returning sign-in. The tests deliberately do not call the inference service or
issue/upgrade a session. Completion, recovery and profile replacement remain
unqualified. The deployed v15 constructor does not select this gate.
