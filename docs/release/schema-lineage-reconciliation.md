# Lovelies schema reconciliation rehearsal

The retained main and draft each use schema versions 14 and 15 for different
protocols. An unmodified draft migration stops at main v15 before changing
the schema. A numeric version is not evidence that a database contains the
other lineage's objects. The current API now checks lineage discriminators
as well as the version before health or application routes can succeed.

## Verified locally

`pnpm backend:schema:rehearse` reads both full Git commit IDs pinned in
`services/supabase-api/test/consolidation/migrations.json` and checks every
migration byte against its SHA-256. Both commits must be available locally
(the draft is GitHub PR #1). The test does not write either Git ref.

It rehearses three cases on new synthetic databases: fresh (main chain followed
by a renumbered draft bridge), upgrade from main v15 (draft as v16–v21), and
upgrade from draft v19 (main as v20–v21). The upgrades preserve synthetic
account/audience records and produce equivalent catalogs for covered tables,
columns (ignoring physical column order), constraints, functions, triggers,
indexes, policies and ACLs. Tests also verify forced RLS, client denial and the
managed-auth lookup against a minimal synthetic Auth catalog. The default
PGlite lane has no advisory locks; use the existing disposable PostgreSQL
harness for the exact SQL and separate lock/concurrency tests.

The active SQL directory and runtime schema version remain unchanged. The
bridge is rehearsal-only: its two orders have different version histories
even though their tested catalog surfaces match. Do not put an ad hoc bridge
in the active migrations directory or run it against a running service.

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
