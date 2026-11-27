# Backend reuse client seam

The reusable Fetch client is [client.mjs](../clients/backend/client.mjs), with
[wire validators](../clients/backend/contracts.mjs) and
[Node tests](../clients/backend/client.test.mjs). It uses built-in ES modules,
Fetch, streams, AbortController and UTF-8 codecs; no dependency installation is
needed. It calls the active Cloudflare SQLite Durable Object API using real credentials.
It contains no mocked authentication, media, recipients or delivery outcomes.

**Integration boundary:** the existing Android, SwiftUI and browser applications
still use their demo stores. This module does not connect those applications,
change the 48 screenshot designs, supply a native JavaScript runtime, or convert
the donor Flutter UI into either native application. The sole product design
authority remains `revolut-design@jean-bosco-skills`.

## Configure and import

Serve this workspace through the existing local HTTP review server, then import
the module from a separate caller. Both origins below are explicit public
configuration, supplied by the integration owner:

```js
import { LoveliesBackendClient } from '../clients/backend/client.mjs';

const client = new LoveliesBackendClient({
  baseUrl: backendOrigin,
  mediaOrigin: previewOrigin, // Worker PUBLIC_APP_BASE_URL origin for /previews/.
  // fetch: customFetch,       // Optional transport with the Fetch contract.
  // onOperationPrepared: async (intent) => saveTokenFreeIntent(intent),
});

await client.startAnonymous(); // Enrollment-only; no private photo authority.
// Real camera/P256 adapters complete the face enrollment described below.
// Successful verified enrollment automatically upgrades this same account.
const current = await client.current(); // GET /me validates the current account.
// photos()/preview()/review sharing require current registered_face authority.
```

Use a configured HTTPS origin, or loopback HTTP for local development. URL
credentials, query strings, fragments and path prefixes are refused. This seam
targets the active Cloudflare API; the donor PostgreSQL/Edge adapter is historical
reference, not a second active database. Browser origins must be allowed by the
Worker's CORS configuration. No origin or environment automatically authenticates
a caller. Anonymous credentials cannot grant photo access or request a higher
role. Existing roles come only from the server's current account record.

Keep only the public API origin and preview origin in browser/native configuration.
JWT/upload signing secrets, Cloudflare credentials and private model-provider
credentials belong
in the server's ignored environment or its secret bindings. Do not put them in
this module, Gradle BuildConfig, Xcode resources, `shared/`, screenshots or logs.
This client never logs or persists bearer/refresh tokens. Session credentials
exist only in private memory and are not returned by `client.session`.

The active authentication contract is anonymous enrollment followed by automatic
registered-face authentication, with no OTP methods or verifier dependency.
`startFaceRegistration`, `uploadFaceCapture` and `completeFaceRegistration`
consume three fresh poses for a first profile; `startFaceLogin` and
`completeFaceLogin` use a fresh capture against the exact current reference.
The [registered-face contract](registered-face-auth.md) describes the explicit
auth-purpose consent, P256 signatures and trusted private registered-face comparison verdict.
Email/Google/Apple prototype controls remain demos. Camera/photo permissions,
native device-key storage and actual camera capture require
real native/private-service adapters; this SDK does not implement them.

## Reviewed sharing and protected media

```js
const snapshot = await client.snapshot({
  assetIds: actualOwnedPhotoIds,
  operationKey: snapshotOperationKey,
});
const draft = {
  version: 1,
  selectedAssetIds: selectedPhotoIds,
  selectedRecipientIds: selectedPersonIds,
  excludedPairs: [{ asset_id: excludedPhotoId, recipient_id: excludedPersonId }],
};
const preview = await client.preparePreview(snapshot, draft, {
  operationKey: previewOperationKey,
});
// Display preview.recipients and their actual asset_ids; require explicit Share.
const result = await client.commit(preview, { draft, operationKey: shareOperationKey });
```

Each operation key must be a caller-owned stable 16–128-character string. The
optional async `onOperationPrepared` receives a token-free account/source/action/
payload/key intent and completes before dispatch. The client itself performs no
disk or browser-storage writes. Pending intents remain in memory; restoring an
application after process loss requires a caller-owned durable adapter. This
module has no automatic queue executor or automatic write retry.

On timeout, connection failure, malformed write response or 5xx, inspect
`client.pendingOperations` and call `client.reconcile(originalKey)`. An explicit
`client.retry(originalKey)` queries the original operation first and replays its
exact original payload/key only if it remains unknown. Confirmed partial,
accepted or unavailable operations are re-queried without creating another
request. Definitive 4xx denials end the intent, except ambiguous 408/429.

Snapshots require current scope metadata, unique real UUIDs, versions, expiry
and an actual sparse candidate graph. The current server bounds are 100 photos,
100 recipients and 1,000 pairs. Missing scope, out-of-scope edges, wrong source,
wrong batch and inconsistent recipient subsets/counts are refused. Requests use
the ordinary personal source; responses must explicitly echo `source: 'personal'`.
Professional modes are rejected before dispatch and non-personal assets are not
accepted as personal uploads. Local selections and matches confer no access.

`gallery()` reads `/me/gallery`. `galleryPreview(id)` signs `/previews/sign`,
verifies the configured preview origin, then reads the bounded signed preview
without forwarding a bearer to that media origin. `photos()` reads the existing
`photos` compatibility action. `preview(id)` validates ordinary photo access with
`photos.validate` before reading `/community/media/{id}/preview`. Retired professional
options are rejected. Native original saving uses the separate, entitlement-checked
`/downloads/sign` flow; this SDK provides no access bypass.

`receipt(requestId, {source})` and `decideRequest(requestId, decision,
{source, operationKey})` use the existing participant-authorized receipt and
Accept/Decline/Withdraw/Revoke contracts. Submission is pending acceptance with
zero grants. A receipt's current accepted subset and availability determine what
can be displayed; the client never calls submitted photos delivered or viewed.

Responses have a 20-second header/body deadline, a 2 MiB JSON ceiling and a
4 MiB preview ceiling, with no-store reads and refused redirects. Session,
account and token changes fence late responses. `logout()` clears local state
before awaiting server revocation; offline revocation failure remains visible.
Callers must also retire previously returned image bytes/object URLs on logout,
account changes, expiry or access failure. The client does not control images
already displayed by another component.

## Future native and browser file boundaries

| Client | Existing seam and smallest future integration boundary |
|---|---|
| Android | `android/app/src/main/java/com/lovelies/frontend/preview/MainActivity.kt`: `PreviewState` and its construction. Add native repository/session/media adapters and feed existing controls; `Components.kt` currently decodes bundled assets only. Normal action wiring lives in `OnboardingScreens.kt`, `GalleryScreens.kt`, `UploadScreens.kt` and `SharingScreens.kt`. Add network permission/configuration in the existing manifest/Gradle target; keep screenshot/reference seeding isolated from live UUIDs. |
| SwiftUI | `ios/Lovelies/App/LoveliesApp.swift`: `@StateObject DemoStore`; `Models/DemoStore.swift`: local models/state/timers. A native URLSession repository and Keychain session adapter can feed these views without replacing the screen layouts. `Views/Components.swift` currently loads bundle images. Native capture/photo permission declarations belong in `Info.plist` only when those adapters exist. Full iOS SDK verification remains separate. |
| Browser | `preview/app.js`: `initialState`, action dispatch and upload/share timers are local. A future explicit live-mode caller can import this module, replace normal action results and use actual IDs/media. Keep `shared/catalog.json`, reference grids and comparison captures as demo/reference evidence; they are never upload/share inputs or authority. |

Use the server's pending/changed/partial/access outcomes in live flows. The
prototype's timed progress and fixed “Delivered”/“Viewed” history labels are
sample states and must not be reused as real receipts. Native Kotlin/Swift clients
need native implementations of this wire contract; importing this ES module is
not native integration.

## Verification

The integration owner runs `node --test clients/backend/client.test.mjs` from
the workspace root. Tests cover the actual request shapes, sparse subsets,
personal source/batch scope and rejected retired modes, account fences, bounded streaming, uncertain
write reconciliation, definite denial, pending acceptance and protected media.
The loopback HTTP case uses real Fetch against a synthetic HTTP fixture.
`services/cloudflare-api/test/face-runtime.test.mjs` also drives this actual SDK
against actual workerd/SQLite DO/R2 handlers, with explicitly synthetic private
face comparison verdicts. That is not live biometric/provider/device or
deployment acceptance. Donor-compatible preimages and their previous evidence
remain under `clients/backend/preimages/20261013-cloudflare-anonymous-face/`;
they do not prove the changed active authentication contract.
No tests or builds were executed by this client's author. The integration
owner records the concrete QA result separately.

### Managed anonymous signup qualification (v21 only)

Supply `managedSignupJournal: { loadOrCreate(apiUrl) }` only for the
explicitly qualified v21 route. The host must atomically load or durably
create a lowercase UUIDv4 keyed by the exact API URL, and return it only
after persistence succeeds. It must coordinate concurrent clients sharing
that storage. Do not use a generated-on-every-call fallback or enable this
option against the deployed legacy contract.

Only the operation key is sent, not a previous session or account ID. The
client never clears the saved intent, including on logout, timeout, or a lost
response. A subsequent instance consults the same journal. A repeated key
does not recover credentials, and an unresolved operation requires a separate
account-safe recovery process, not a new signup key. The qualification test
uses a retained fixture journal to simulate client restart; the SDK does not
supply storage for deployed browser/mobile hosts.

The native qualification paths use an installation-local, non-backed-up
journal: iOS stores the exact endpoint and UUID in a ThisDeviceOnly Keychain
item with a same-process compare-and-swap; Android stores the UUID in a
separate AES-GCM Android Keystore/AtomicFile slot, with the exact endpoint
authenticated as associated data. A retained intent is not cleared by session
logout. Unavailable, corrupt, or wrong-endpoint storage blocks new signup
instead of silently issuing a different key. Android's startup and enrollment
fallback share this path. Neither shipping configuration opts into the v21
wire; actual platform storage and hosted provider behavior still require
device and server qualification. No authentication mode or authority changes
merely because the request identity was made durable.

A replacement anonymous account after an acknowledged account deletion is
not qualified by this work: clearing local credentials or app state is not
authorization to discard a retained signup intent. A future recovery path
must explicitly resolve the previous account and attempt before a new one.

### Managed session refresh qualification (v21 only)

Opt in with `managedRefreshJournal: { reserve(intent) }` independently of
signup. Atomically persist the reservation before returning strict `true`;
allow at most one admission per exact API URL and predecessor refresh SHA-256.
Retain the predecessor session ID and account ID with the UUIDv4 request key for
reconciliation. Return `false` for any existing admission, including one that
might not have reached the server. Do not discard it when the app restarts,
logs out, or encounters an error. This journal contains no bearer or refresh
credential. Keep the digest and identifiers in protected storage.

The client sends only the exact app refresh credential and request UUID, not
an access JWT or caller-selected session ID. It never retries an admitted
request; ambiguous delivery retires only that predecessor locally. A response
that keeps the old session or refresh credential is not accepted. Same-account
recovery and fresh sign-in are separate from this one-dispatch protocol. The
SDK expects the host to provide durable storage; the legacy refresh path is
unchanged and must not be used as a fallback for the v21 endpoint.
