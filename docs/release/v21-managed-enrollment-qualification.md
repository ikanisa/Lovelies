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
- Returning sign-in, loss of authenticated delivery, registered refresh/logout
  and profile replacement are not qualified. Do not retain or resend a token
  to make those cases appear successful.

## Signed native intent and receipt reconciliation

The same test-only lane now accepts the signed native enrollment start and
resume envelopes. The exact start retry returns the same challenge; an expired
challenge may be superseded using the original device key and the exact
generation and challenge identifiers. The path requires current managed
anonymous custody for start, resume and capture. The final transaction writes
the signed intent's registered result along with the profile and successor.
A signed status read reports the reached state from current durable scope and
may confirm a committed enrollment after the old guest token was retired.
The response is explicitly unauthenticated and contains no tokens, reference
bytes or private object keys. A missing intent is distinguished only for a
currently bound guest of the same account; the status device proof cannot mint
or recover credentials.

This reconciles completion, not lost token delivery. To resume authenticated use
after such a loss, the next release slice must qualify the one-selfie
returning-sign-in path, including exact provider lineage and inactive-session
handling. There is no change to the deployed constructor or live infrastructure.

Client integration still has a separate startup dependency: the existing
Android, iOS and JavaScript anonymous-signup clients send an empty body, while
the managed candidate requires a stable operation key. Add durable per-guest
signup intent handling rather than silently falling back or generating a fresh
key after an uncertain result.
