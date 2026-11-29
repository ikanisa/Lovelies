# Lovelies Supabase API

The Edge Function in `supabase/functions/lovelies-api/index.ts` serves the Lovelies application from Supabase project `ltqfplqevxztlswlzexn`. It uses the canonical v15 PostgreSQL schema, private Storage buckets, the independent restore journal, and the configured private face service. The normal HTTP handler verifies the schema and its identifying tables before handling protected requests.

## Application contracts

Lovelies signs anonymous and registered app sessions. Enrollment, returning sign-in, and profile controls use the signed capture, device, reference, and consent contracts. Protected reads and writes recheck current authority. Owners approve individual recipient and photo combinations before access. Store entitlements and the typed download receipt protect original downloads.

The sharing inbox, sharing history, and notification list support account-bound cursor pagination. Account detail pages for the operator expose paged sessions, support, safety, privacy, and history to current administrators. Private face matching produces candidates. Sharing and media authorization continue through their own checks.

The PostgreSQL job queue returns a receipt for each stable work identity. Producers check the domain outcome before acknowledging terminal queue entries. Operators can enable the five per-account upload capacity settings together. The configuration example is `.env.example`.

## Migrations and qualification

`supabase/migrations` contains the deployable v15 lineage. The alternate historical migration sequence is retained as six hashed SQL fixtures in `test/consolidation/migrations`. `pnpm backend:schema:rehearse` exercises both upgrade paths to their reconciled v21 catalog. The documented v21 managed-session qualification uses an explicit test handler, independent dispatch evidence and encrypted provider custody. The deployed Edge entrypoint uses the v15 handler.

The runtime schema and tests are described in `docs/release/schema-lineage-reconciliation.md`. The hosted face service has its own acceptance records in `docs/openface-returning-signin-boundary.md`.
