# Lovelies privacy export bucket contract

The private Storage bucket `lovelies-privacy-exports` stores JSON manifests and,
for the chunked export candidate, binary fragments as
`application/octet-stream`. It must remain private, retain the exact
20 MiB cap, and permit only those two media types. No direct browser/user
Storage access, policy grant, wildcard type, or public URLs are introduced.

On 26 November 2026 the exact Lovelies project bucket was changed using the
supported dashboard control. The provider acknowledged the change, and a
separate catalog read confirmed both media types, `public=false` and
20,971,520 bytes. The other two Lovelies buckets matched the prior settings.
No object was created or modified and no Edge code or schema was deployed.
Actual signed chunk upload, readback and end-to-end retrieval are still
separate release tests.

For future deployment verification the operator utility
`scripts/lib/privacy-export-bucket-contract.mjs` accepts the trusted
same-project SDK Storage factory (not browser credentials), verifies the exact
origin and current private limits, and defaults to read-only. Changes require
an explicitly authorized apply and exclusive operator control. It refuses an
unknown preimage and never reissues an uncertain update. A readback that
matches after an ambiguous outcome reports compatibility without attributing
the write to this utility. It cannot prove that the factory returned a client
using the intended credentials; establish that at the operating boundary.

Supabase bucket settings are changed through its supported Dashboard or
`storage.updateBucket` interface, not by editing the managed Storage schema.
