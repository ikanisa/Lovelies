# v21 initial managed face enrollment: local qualification

This opt-in path is reachable only through `createCombinedQualificationHandler`
with the synthetic managed-auth custody port. It is not the deployed Edge
constructor, a native-client acceptance test, or representative recognition
evidence. The production entrypoint stays unchanged.

- Three signed still captures and one signed completion bind the existing
  account, exact anonymous session, pinned verifier contract, device, consent
  and capture digests. A rejected verdict releases no credentials or profile.
- After reading back and hashing the private reference, one PostgreSQL
  transaction activates the profile, consumes the challenge, retires the
  original app session and transfers the encrypted binding to the new
  registered app session. It does not issue another provider signup or
  refresh. The provider user and provider session remain the same; the
  Lovelies identity state changes independently of the provider anonymous flag.
- The transaction journals exact predecessor retirement and the allocated app
  session under the enrollment challenge identity. The final guard checks
  current provider session, token expiry, custody encryption, lineage and
  registered binding before commit. A lost commit acknowledgement returns no
  tokens; retry does not rerun verification or mint another session.
- The only registered read opened by this slice is the local `/me` check, with
  the exact bound registered session checked before and after the read.
- The native signed enrollment-intent/recovery routes, recovery after lost
  delivery, registered refresh/logout, returning sign-in and profile replacement
  are not qualified. Do not retain or resend a token to make those cases appear
  successful. The next step is durable original-intent recovery coupled to
  registered-session issuance under the correct provider lineage and device
  authority, then the returning one-selfie path.
