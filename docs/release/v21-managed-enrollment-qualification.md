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
- Replacement, new-device recovery and provider-session re-establishment
  are not qualified. Do not retain or resend a token to make those cases
  appear successful.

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

This reconciles completion, not lost token delivery. The registered account
can resume authenticated use through the bounded returning path below. There
is no change to the deployed constructor or live infrastructure.

Client integration still has a separate startup dependency: the existing
Android, iOS and JavaScript anonymous-signup clients send an empty body, while
the managed candidate requires a stable operation key. Add durable per-guest
signup intent handling rather than silently falling back or generating a fresh
key after an uncertain result.

## Same-device returning sign-in

The test-only combined handler accepts one newly signed capture for the exact
registered device and enrolled reference. This is not a token-redelivery
protocol. After signature and live provider binding checks, recognition uses
the existing verifier contract. A successful result retires the exact previous
app session and transfers the same encrypted provider binding to one new app
session atomically, with the predecessor retirement independently journaled.
A challenge cannot be reused to issue additional credentials.

The original app access token need not remain valid, but the provider session
and sealed binding must be current and cover the new app access lease. Decline
before inference if the provider session is gone, cannot cover the lease or
has uncertain prior rotation; there is no fallback to a different identity.
An already-enrolled earlier-schema account without managed custody, a different
device, and expired/revoked provider credentials remain closed paths. Recovery,
provider-session recovery, custody rebinding after restore and real recognition
and native-device acceptance remain separate release tasks.

## Registered app refresh

The combined test lane now rotates a registered session using its exact Lovelies
refresh credential and operation key. It does not accept an account ID, device
ID or a provider credential from the client. The existing current provider
session may outlive its access token. Its own refresh port must return the same
provider user and session, with a new access expiry capable of covering the
successor app lease. Account, roles, consent, profile epoch and device revision
are rechecked before dispatch and before local commit. The predecessor is
retired, predecessor ciphertext removed, and successor binding and encrypted
custody recorded together. A lost provider reply is independently fenced, even
if the local dispatch reservation later disappears.

This is not the existing native durable refresh-delivery protocol and does not
yet qualify privacy-only refresh, new-device recovery or
expiry of the provider session itself. It does not make a provider refresh
credential interchangeable with any Lovelies auth input.

## Registered logout

The combined test lane accepts either no body or native empty JSON. The signed
app bearer alone selects the current session. No client-provided identifiers
or provider credentials are accepted. The existing app retirement, including
its device lifecycle scope and independently journaled retirement facts, runs
in the same transaction as the managed custody state change. Only then can a
durably fenced provider request retire that one provider session.

An affirmative provider response is not enough: the exact prior provider
session must also no longer be current on readback before this route confirms
logout and erases its encrypted credentials. The v21 presence probe measures
current authority, not physical row absence; hosted qualification must confirm
the provider contract and distinguish retirement from a temporary ban. A lost reply or unretired provider session
leaves encrypted custody quarantined; the app session stays revoked and a
repeat of its old credential cannot dispatch another logout. The registered
profile is not deleted and the provider logout is not global.

This proves terminal revocation, not a complete sign-out and sign-back-in
journey. The current returning lane requires live existing provider custody;
it cannot re-establish that custody after completed logout. Re-establishing a
session safely for the same account, independent of the retired credential,
and qualifying native and web wire behavior remain release gates.
