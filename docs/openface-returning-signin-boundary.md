# OpenFace returning sign-in boundary

The server-only Lovelies client validates and calls the bounded private
OpenFace identification service. This is not an enabled login route.
It accepts a prepared vector and one complete set of eligible references
for Lovelies only. It rejects a larger set rather than truncating it.
The configured origin is HTTPS; the client follows no redirects and verifies
the app, contract, request and selected subject before returning a match.

The caller must verify the new-device capture and its one-use challenge,
select only opted-in current references in the loaded processing space, and
recheck the profile's current status and consent before atomically issuing
a session. Neither the app backend client nor the OpenFace engine creates an
account or issues a session from a lookup. No match or an ambiguous result
has no subject. The existing registered-device flow is unchanged.

The Cloudflare route, still-image embedding for a fresh returning capture,
eligible-reference read, session issuance transaction and mobile UX are
separate integration steps. No email, phone, passcode, old device or liveness
requirement is added by this contract.
