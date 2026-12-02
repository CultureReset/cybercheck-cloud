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

The scripts passed shell syntax checks. This environment has PostgreSQL server binaries but lacks pg_dump, pg_restore, Docker and the physical Ghost computer. A backup/restore drill and clean Compose/Ghost installation remain unverified.

## Open implementation and live acceptance

| Remaining area | Required work |
| --- | --- |
| Intelligence | Reachable llama.cpp/cloud endpoints, selected models and credentials. Verify inference, streaming and usage controls. |
| Workforce | Actual Paperclip bindings, credentials, scoped tools and installed versions. Prove a real request through the agent. |
| Physical execution | Pair Android and Ghost. Connect the existing action-bound approval gateway and verify post-action evidence. |
| Knowledge and memory | Configure Onyx and memory services, consented accounts, tenant scope and retrieval contracts. |
| NODE and GCR | Consume the catalog in existing NODE and implement identity/tenant mapping to live GCR data. |
| Hybrid | Device pairing, authoritative change log, offline replay, conflicts and revocation propagation. |
| Extension lifecycle | Full manifest specification, signed releases, destructive migrations, broader templates and expanded SDK coverage. |
| Production reliability | Database roles/RLS, quotas, ingress, key rotation, monitoring, restore and rollback drills. |
| Business services | SMS/email/push, calendar provider synchronization and billing/entitlements. In-app notifications are implemented. |
| Repository audit | Review remaining source and licenses. The 309-repository inventory retains its evidence levels. |

The complete foundation acceptance checklist remains open until hardware, cloud, security and integration verification passes.

