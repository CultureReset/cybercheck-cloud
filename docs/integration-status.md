# NEXT GENT integration status

The development branch now includes durable work and integration adapters on top of the existing application platform. GitHub currently reports this repository as public. Keep actual deployment credentials in the process environment or the workspace secret store.

## Implemented and verified

| Area | Behavior | Verification |
| --- | --- | --- |
| Tasks | Persistent states, scheduling, duplicate-key checks, exclusive leases, cancellation before dispatch, input-bound approval, remote IDs and uncertain-outcome reconciliation. | PostgreSQL concurrency, recovery, approval mismatch, remote contract fixtures and tenant rejection. |
| Events | Captured subscribers, individual delivery records, stable deduplication keys, backoff and terminal failure states. | Concurrent workers and a subscriber that fails while another succeeds. |
| Reminders | Calendar schedules a workspace notification. Each user has independent read state. | API and Chromium calendar reminder journey. |
| Runtime adapters | Paperclip issue creation/polling and Hermes run creation/polling. Operator configuration binds workspace, company and agent IDs. | HTTP fixtures follow inspected upstream request and response contracts. |
| External identity | Verify JWT issuer, audience, signature and expiry. Link using an existing platform session before exchange. | Signed JWT/JWKS fixture, wrong audience, unlinked subject and conflicting account tests. |
| Secrets | AES-256-GCM with tenant/name authenticated data. Write, metadata list, delete and server-side resolution. | Ciphertext, tenant separation and API redaction assertions. |
| Files | PostgreSQL-backed private files up to 256 KiB, attachment downloads and workspace export. App ownership persists across reinstall. | Byte preservation, reconnect, tenant rejection and Notes browser upload. |
| MCP connectors | Configured read tools, exact workspace mapping, credential references and enrolled-agent allowlists. | Running MCP fixture, unlisted-tool rejection and remote read-only declaration checks. |
| SDK and CLI | Browser scheduling/files, TypeScript declarations, a small Python client and app lifecycle commands. | CLI and Python entry points exercised against the running API. |
| Export | Consistent workspace snapshot of application records, contacts, installation manifests and files. | Tenant scope and binary-content preservation checks. |

## Configure an existing service

Copy `deployment/service.env.example` to `deployment/.service.env` for the Compose platform process. Keep this file outside Git. Native Node services receive the same variables through the service manager or `node --env-file`. The optional Compose environment file declaration requires Compose v2.24 or later.

Create a workspace through the launcher. Its UUID appears in `GET /v1/auth/me`.

### Runtime registry

Set `NEXTGENT_RUNTIMES` to an array of bindings. Each binding declares `id`, `type` (`hermes` or `paperclip`), `baseUrl`, `workspaceId` and exactly one credential reference, `apiKeyEnv` or `secretName`. Paperclip also requires its existing `companyId` and `agentId`.

Use HTTPS for a remote service. In a container, loopback addresses reach that container. Provision service routing and identity for the actual topology. A Paperclip binding selects an existing agent and preserves that agent's configured runtime adapter, including Hermes or OpenClaw where supported.

A request prepared in Tasks waits for approval of the exact prompt. The worker stores the returned remote ID before polling. A remote completed/done status records the service's reported completion. Independent proof of a physical action comes from the executor's verified receipt.

If creation has an unknown outcome, an administrator inspects the remote service and uses `POST /v1/workspaces/{workspaceId}/tasks/{taskId}/reconcile`. Supply `externalId` to attach an existing job or `confirmedNoRemoteJob: true` to close the request after checking. Ambiguous creation is never automatically repeated.

### Knowledge and other MCP services

Set `NEXTGENT_CONNECTORS` to an array containing `id`, `workspaceId`, `url`, a credential reference, and `readTools`. Each read-tool entry contains the actual remote `name` and the platform `capability`, for example `knowledge.search`.

The endpoint and tool names come from the installed service's MCP catalog. The operator explicitly approves the listed tools for reading. The adapter also checks the server's read-only annotation. Onyx indexing, its selected transport, source-account authorization and retrieval quality require verification against an actual installation.

Enrolled agents may include connector capabilities in their allowlists. The current agent-read endpoint accepts no input arguments. The workspace connector API supports JSON arguments for tools such as search.

### External identity

Set `NEXTGENT_IDENTITY_PROVIDERS` with `id`, `issuer`, `audience` and `jwksUrl`. Use the issuer's documented values. An existing user calls `/v1/auth/link-external` with an external bearer token and their platform session. Later `/v1/auth/exchange-external` returns a platform bearer session for the verified linked subject.

Matching email addresses do not link accounts. Actual NODE door and GCR/Supabase mapping remain to be configured. This mechanism supports JWT/JWKS issuers. NODE's current passkey session requires an explicit bridge or shared issuer.

### Credential storage

Set a persistent `NEXTGENT_SECRET_KEY` with 64 hexadecimal characters. Back it up separately from the database. Changing it without a key migration makes existing encrypted values unreadable.

An administrator stores a named secret through `POST /v1/workspaces/{workspaceId}/secrets`. Model aliases, runtime bindings and MCP connectors may use `secretName`. The trusted platform service resolves plaintext for a request. Extensions receive their scoped platform credentials.

## Application development

The new executable alias uses the existing scaffold and permission-checked catalog APIs.

```bash
nextgent create app ./restaurant-crm --publisher nextgent
nextgent login
nextgent app install nextgent.notes --workspace WORKSPACE_UUID --grants files.read,files.write
nextgent app enable nextgent.notes --workspace WORKSPACE_UUID
nextgent app disable nextgent.notes --workspace WORKSPACE_UUID
nextgent app upgrade nextgent.notes --workspace WORKSPACE_UUID --grants files.read,files.write
nextgent app remove nextgent.notes --workspace WORKSPACE_UUID
```

Publish before installing using the existing `cc publish` command or operator tooling. CLI removal preserves records. The reference packages remain independently installable.

## Backup and restore

`deployment/backup.sh` creates a custom-format pg_dump archive and checks that pg_restore can list it. `deployment/restore.sh` accepts an empty recovery database and restores in one transaction. Both need PostgreSQL client utilities. Store the encryption master key separately and verify it during recovery.

GitHub Actions run 46893676318 passed a clean Compose installation, browser journeys for all three reference applications, restart recovery, pg_dump/pg_restore into an empty database, refusal to overwrite a populated database, and decryption of a restored credential. This proves disposable-runner recovery; installation and recovery on the physical Ghost computer remain unverified.

## Foundation work on this branch (fixture-verified)

Every row below is implemented in this repository and exercised by the named test file against a real PostgreSQL 17 instance, with stand-in HTTP/MCP servers for external services. **"Fixture-verified" means the platform behaves correctly against a stand-in that follows the contract it documents. It does not mean the real service, hardware or account has been tested.** Live gaps are listed in the next section.

| Area | Implemented | Evidence | Commit |
| --- | --- | --- | --- |
| Production reliability | Usage ledger and per-workspace quotas (operator CLI only: `bin/quota.mjs`). Secret key ids with rotation (`bin/rotate-secrets.mjs`, `NEXTGENT_SECRET_KEY_PREVIOUS`). `/ready`, token-protected Prometheus `/metrics`, optional `trust proxy` and rate limiting. A `nextgent_tenant` role with a `tenant_isolation` policy on every workspace table. A restore and rollback drill (`deployment/drill.sh`). | `test/reliability.mjs`. `deployment/drill.sh`: 7 PASS (restore onto a separate cluster, then rollback). | 5121b4f |
| Intelligence | OpenAI-compatible streaming (SSE) with usage accounting and quota enforcement, including cut-off streams. | `test/intelligence.mjs` | a9b4c5d |
| Workforce | Read-only runtime probe for Paperclip and Hermes bindings with minimum-version checks. | `test/workforce.mjs` | a9b4c5d |
| Extension lifecycle | Ed25519 signed releases and publisher keys (`bin/publisher-key.mjs`, `cc keygen`, `--sign-key`). Production publishing can require a signature. Column retirement by omission and operator-confirmed, archived column drops (`bin/app-columns.mjs`). Generated manifest reference (`docs/manifest-spec.md`). `service` and `public-form` templates. SDK `getTask` for JS, TypeScript and Python. | `test/lifecycle.mjs` | 34f490b |
| Hybrid | One-time device pairing, an authoritative per-workspace change log with dense sequence numbers, idempotent offline replay by operation id, base-version conflicts, and revocation as a log entry. | `test/hybrid.mjs` | efeb9bb |
| Physical execution | A `physical_action` task kind bound to the approved input hash, dispatched only to paired Ed25519 executors whose capabilities allow the action. Completion needs a signed receipt with an evidence hash. Deadline expiry is `uncertain`, never auto-retried. An optional approval-gateway co-check fails closed. | `test/physical.mjs` | 3cf9e52 |
| Knowledge and memory | Recorded consent per source, consent-gated connector search, one normalized retrieval contract, a tenant and personal full-text memory store, and export coverage. | `test/knowledge.mjs` | d2f9481 |
| NODE and GCR | A versioned NODE catalog feed contract (`contract/node-catalog.v1.json`, Ajv-validated) and issuer-tenant to workspace mapping for external identities (`tenantClaim`). | `test/node-gcr.mjs` | c459019 |
| Business services | A `message` task kind for SMS, email and push through a configured relay: approval of the exact content, a per-channel recipient suppression list (hashed), usage metering and quotas, and `uncertain` on any ambiguous outcome. Plans, subscriptions and entitlements with opt-in enforcement (`NEXTGENT_ENFORCE_ENTITLEMENTS`), an operator CLI (`bin/billing.mjs`) and an HMAC-signed, replay-protected billing webhook. Revocable calendar feed URLs that serve iCalendar from an installed app table. | `test/business.mjs` | bbf63d7 |
| Repository audit | A dependency license audit (`bin/audit-licenses.mjs`, `docs/dependency-licenses.md`) and a read-only GitHub metadata audit of all 309 inventory repositories (`bin/repo-audit.mjs`, `docs/repository-metadata-audit.md`). | `test/audit.mjs`; the metadata audit reached 309 of 309 repositories. | see git log |

The earlier suites (`npm test`, `test:foundation`, `test:tasks`, `test:services`, `test:http`) still pass. CI (`.github/workflows/foundation.yml`) runs every suite. See [operations](operations.md) for deployment, environment variables and procedures.

## Still requires live verification or an owner decision

These integration paths remain unverified against the real system. Earlier read-only GCR public smoke checks passed 15 checks with two privileged checks skipped; those checks do not prove the new NODE/GCR integration. The physical machine and its configuration have not been changed. See [Ghost connectivity](ghost-connectivity.md) for the prepared authenticated discovery route.

| Area | What is not verified |
| --- | --- |
| Production reliability | The application process connects as the database owner and does not switch to `nextgent_tenant` or set `nextgent.workspace_id` per request. The RLS policies are tested with `set local role`, so today they protect restricted connections only, not the running API. Moving the API onto that role is a design change that needs its own acceptance. Cloudflare ingress, real `/metrics` scraping and alerting, a clean Ghost hardware install, and a restore drill on the real PostgreSQL deployment. The clean Compose installation and disposable recovery drill passed in CI. |
| Intelligence | Real llama.cpp and cloud providers, selected models and credentials. Streaming was tested against a stand-in that follows the OpenAI streaming format. |
| Workforce | Real Paperclip and Hermes bindings, credentials, scoped tools and a real request through an agent. The probe's health paths and version fields are this repo's assumptions about the upstream services and need confirming against installed versions. |
| Physical execution | A real paired Android device and Ghost, the real executor client that holds the private key, the real approval gateway (its request and response shape here is an assumption of this repo), and real post-action evidence. |
| Knowledge and memory | A real Onyx installation, its transport and field names (normalization is tested on a typical shape), source-account authorization and retrieval quality. |
| NODE and GCR | The existing NODE consuming the catalog feed, the live issuer's real claim names, and the mapping to live GCR data. The GCR store remains the authority. |
| Hybrid | A real second device, long offline periods, and clock behavior. Conflict resolution is detection plus manual resolution, not automatic merge. |
| Extension lifecycle | Publishing a release signed by the real publisher key from the marketplace. The vendored `app-manifest.v1.json` is marketplace-owned and unchanged, so a manifest field for removing a column does not exist. |
| Business services | A real SMS, email or push relay speaking this repo's `/send` contract (a deployed relay may need an adapter), real delivery, carrier opt-out handling (`STOP` replies must be fed into the suppression list by the relay or an operator), a real payment provider and its signature scheme for the billing webhook, and calendar synchronization with Google or Microsoft (not implemented; only read-only feeds exist). |
| Repository audit | Metadata only. No source was read for the 309 repositories, so the evidence column in `culturereset-inventory.csv` is unchanged. Licenses of the pinned releases, transitive dependencies in other repositories, model weights and container images were not reviewed. The metadata audit lists committed environment files by file name in repositories, which is a finding to review, not proof that they hold secrets. |

The complete foundation acceptance checklist remains open until hardware, cloud, security and integration verification passes.
