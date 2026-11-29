# Lovelies primary journal commissioning

The production authority is `https://lovelies-primary-journal.ikanisa.workers.dev`. The fixed logical project is `ltqfplqevxztlswlzexn`. The Worker derives one EU-jurisdiction object from `lovelies-primary-journal-v1:` followed by that project ID. A caller cannot select a tenant or object. The object stores restricted protocol facts through native transactions in its independent SQLite database. Cloudflare confirmed the separate namespace and a single object with stored data. [Deployment and genesis receipt](qualification-20261129.json)

## Credentials

| Custodian | Worker secret | Authority |
| --- | --- | --- |
| Lovelies application server | `RESTORE_JOURNAL_TOKEN` | Serving control, admission, ordinary transactions, typed download preparation and settlement, and app reconciliation |
| Journal operator | `RESTORE_JOURNAL_BOOTSTRAP_TOKEN` | First database binding, administrative recovery, capability changes and legacy direct restriction append |
| Inventory observer | `RESTORE_JOURNAL_OBSERVER_TOKEN` | `POST /v3/inventory/late-observations` |
| Health monitor | `CUSTODY_HEALTH_TOKEN` | `GET /healthz` returns `status` and `schema_version` |

The Worker requires four distinct credentials. Both HTTP dispatch and the Durable Object enforce their scopes. The service accepts its fixed HTTPS origin, disables preview deployments and returns private, noncacheable JSON. Use the application runtime export only when setting `RESTORE_JOURNAL_URL` and `RESTORE_JOURNAL_TOKEN` in the Lovelies backend. The operator custody directory is mode `0700`. Its credentials, stable bootstrap identifiers and runtime export are mode `0600`.

## Genesis

The initial authorized commissioning used the account, class, migration and fixed project in `services/restore-journal/wrangler.primary.jsonc`. Cloudflare showed that the new name was available and that the historical and staging namespaces had different IDs. The operator created the four credentials using `prepare-custody.py` in a new private directory, deployed the Worker, then uploaded only that directory's `worker-secrets.json` with `wrangler secret bulk`. A new upload requires verification of the target account and Worker name. Preserve the existing directory and bootstrap UUIDs for this production service.

Use a Node 24 runtime, the operating system trust store and the sealed `operator.env`. A private endpoint using an internal CA can set `CUSTODY_TLS_CA_FILE`. The following command reads health, head and control.

```sh
node --env-file="$CUSTODY_DIR/operator.env" services/restore-journal/operator/primary-genesis.mjs probe
```

On an authorized, genuinely empty authority, `bootstrap` uses the sealed database and bootstrap UUIDs. The operator verifies an empty restriction head, uninitialized control, separately authenticated health, and rejection of bootstrap by the application role. It then validates the returned binding, independently computes both SHA-256 hashes, reads control again and submits that exact marker for admission. A repeat with the same UUIDs returns the original binding while the primary remains at genesis. A running system can advance beyond genesis after the primary starts normal requests.

```sh
umask 077
node --env-file="$CUSTODY_DIR/operator.env" services/restore-journal/operator/primary-genesis.mjs bootstrap > "$CUSTODY_DIR/genesis.json"
```

## Primary database handoff

The primary database operator reads the verified receipt and fetches live control with the application runtime credential. `installPrimaryGenesis(connection, receipt, readIndependentControl)` takes a single reserved PostgreSQL connection. It checks the deployed v15 main lineage, takes the shared writer lock, confirms the account/auth/media stores are empty, inserts the exact initial marker with bound parameters, and verifies database and independent state before commit. A retry accepts the identical saved marker. A different or advanced marker requires the normal reconciliation or recovery protocol. The journal contains no bootstrap fallback in the serving request path. [Primary transaction](primary-marker.mjs)

## Qualification

`python3 services/restore-journal/operator/probe-live.py "$CUSTODY_DIR"` checks role separation, protected health, current control, absent-operation lookup and rejected v15 writer/download requests. Its probes never submit a valid write or a mismatched admission marker. The published deployment receipt records the actual HTTP outcomes and the downloaded Worker module SHA-256. The actual production transaction history belongs to the primary operator.

The focused workerd test uses a real SQLite Durable Object to exercise successful write acknowledgement, typed download settlement and readback after process restart. The isolated native PostgreSQL fixture checks the primary marker installation, retry, rollback and preconditions.

```sh
node --test services/restore-journal/test/primary-worker-runtime.test.mjs
python3 services/restore-journal/operator/qualify-local.py --pg-bin /path/to/postgresql/bin --scratch /path/to/private/temp
```
