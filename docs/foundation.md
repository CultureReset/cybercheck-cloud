# NEXT GENT foundation milestone

This branch brings up an isolated NEXT GENT installation with workspace identity, Postgres and the existing manifest, SDK and catalog services in this repository. Personal Notes, Smart Calendar and Business CRM are independent hosted application packages. The development launcher at `/node/` mounts installed dashboard surfaces using the same SDK contract an existing NODE Shell client can use.

## Local install

Use an empty development Postgres database. The integration test suites expect a disposable database. The original test suite resets its platform and app-data schemas.

### Docker Compose

Run `bash deployment/install-local.sh` from a checkout with Docker Compose v2 and OpenSSL. Open [the local launcher](http://localhost:4310/node/). The script creates a persistent PostgreSQL volume, starts the launcher and three app origins, then publishes the three manifests. Create a workspace in the launcher, install the applications and approve their declared permissions. Restarting the containers keeps database state and app installations.

With a dedicated Postgres instance and Node 24, run:

```bash
npm ci
export DATABASE_URL='postgres://nextgent@127.0.0.1:5432/nextgent'
export PLATFORM_URL='http://localhost:4310'
npm run publish:references
npm start
```

In another terminal run `npm run references`. Local reference apps use ports 4301–4303. Match the browser hostname with `PLATFORM_URL`. During development, `NEXTGENT_PUBLISHER_EMAILS` can restrict publication to selected local accounts. Leave the development platform on loopback.

### Deployment profiles

| Profile | Boundary exercised here | Outstanding |
| --- | --- | --- |
| Local | Native Node and PostgreSQL startup. Loopback Compose setup supplied. | Run the Compose installer on a clean Ghost computer and verify shutdown, update and restore. |
| Local gateway with cloud data | The external-database Compose overlay accepts a dedicated PostgreSQL endpoint with TLS. | Connect a provisioned Supabase database, verify TLS and introduce an audited identity mapping. |
| Cloud engine with cloud data | The same external-database runtime can run behind a private HTTPS ingress while opening browser-hosted app origins. | Deploy privately, configure ingress and external publisher tooling, then run hosted acceptance. |
| Hybrid | The local platform and app contracts establish a boundary for later Ghost execution. | Pair Ghost with a cloud control plane. Define source ownership, change replay and conflict handling before replication or writes. |

The external-database profile publishes its port to loopback and expects a private HTTPS reverse proxy. Require a dedicated database and private network access. In production mode publisher changes use operator tooling and the HTTP publication route is disabled. Integrated single sign-on, deployment ingress, database role separation, storage and multi-instance event processing require review before public exposure. The current API scopes requests by authenticated workspace and the application it proves. It has no database RLS release claim.

## Install, update and remove an extension

The base [app manifest v1](../contract/app-manifest.v1.json) comes from the existing CyberCheck catalog family. This branch composes the optional [agent read capability](../contract/agent-read.v1.json) at runtime, preserving the vendored base schema. The separate `ang-contract` AppManifest has a different shape and remains independent.

A manifest declares the platform requirement, application dependencies, granted permissions, app origin, routes, app data and capabilities. The platform checks requirements and provisions declarative tables when publishing. Installation pins the selected manifest. Publishing and schema provisioning share a transaction. A new optional column can be added while older installations retain access to the columns they declared. Destructive migrations and custom install hooks are outside this milestone.

Run `node bin/cc.mjs init ./my-extension` to scaffold the existing browser SDK template. The local `cc login`, `cc dev`, `cc publish` and `cc validate` commands use that same contract. App code runs on its own origin. The host exchanges a short-lived scoped handoff in an iframe and checks the frame's origin. Self-hosted publishers and their callback endpoints are trusted operators in this milestone.

The Notes package owns its records. Calendar uses app-owned events, emits `calendar.event_created`, and schedules an in-app reminder. CRM writes workspace contacts that Calendar can read with an explicit `contacts.read` grant. Install or upgrade from the launcher. A normal removal keeps records. Upgrading requires explicit consent for newly required permissions. Previously granted scopes are checked again on each app request. The development launcher exposes installed dashboard surfaces, the device registry, agent read receipts and configured models.

## Device and agent clients

In **Devices**, register a physical device record or an agent client. A device credential can report a heartbeat. Agent enrollment takes a list of exact capability IDs, for example `notes.list,calendar.list,crm.contacts`. Copy the resulting bearer credential immediately and keep it outside shell history and source control. Revocation stops subsequent requests.

```bash
export NEXTGENT_MCP_URL=http://localhost:4310/mcp
# Set NEXTGENT_DEVICE_TOKEN through your shell secret manager.
node bin/agent-read.mjs
node bin/agent-read.mjs notes.list
```

The Streamable HTTP connector exposes the intersection of the agent allowlist and enabled workspace installations. Only capabilities explicitly declared with `agent_read` are exposed. They read an app's own table or granted shared contacts, with no user-supplied URL or command. The platform stores a receipt with the workspace, client, capability and disposition. Receipt rows omit the retrieved records. Existing NEXT GENT hardware execution, approvals and reads after a write stay in the Ghost and NODE integrations. This connector has no browser shell, Linux command, Android action, spend or messaging tool.

## Model aliases

Model endpoints come from the operator-defined `NEXTGENT_MODELS` JSON array. Enter the intended workspace UUID from `GET /v1/auth/me`, then restart the process with the configuration.

```json
[
  {
    "id": "local-llama",
    "profile": "local",
    "label": "Local llama.cpp",
    "baseUrl": "http://127.0.0.1:8080/v1",
    "model": "local-model",
    "workspaceIds": ["00000000-0000-0000-0000-000000000001"]
  },
  {
    "id": "hosted-gateway",
    "profile": "cloud",
    "label": "Hosted LiteLLM",
    "baseUrl": "https://gateway.example.com/v1",
    "model": "my-approved-alias",
    "apiKeyEnv": "NEXTGENT_HOSTED_MODEL_KEY",
    "workspaceIds": ["00000000-0000-0000-0000-000000000001"]
  }
]
```

Set the key in the process secret environment. In Docker, use the private `deployment/.service.env` file, and use an address reachable from the container for a model on the host. The workspace owner can select a configured model in the launcher. Provider/gateway credentials and deployment addresses stay server-side. The supplied tests exercise the OpenAI-compatible request with a fixture. Live inference, spending controls, provider streaming and permitted subscription-based runtimes require integration with configured services.

## Verification

Run `npm test` and `npm run test:foundation` with `DATABASE_URL` pointing at a fresh disposable PostgreSQL database. The locked production dependencies returned zero known vulnerabilities in `npm audit --omit=dev` during verification. The foundation integration suite covers manifest rollback, app isolation, device enrollment and revocation, MCP discovery and reads, model adapter routing, upgrading Notes independently, restart recovery and retention after removal.

## Local port map

The launcher listens on **127.0.0.1:4310**. It used to use 4000, which is LiteLLM's port in the NEXT GENT stack, so the two could not run together. Set `PORT` (server) and `PLATFORM_URL` / `CC_PLATFORM` (clients) to move it.

| Port | Service |
|---|---|
| 4310 | foundation launcher (this repo) |
| 4301–4303 | reference app origins (this repo) |
| 4000 | LiteLLM model gateway |
| 3100 | Paperclip |
| 8642 | Hermes API server |
| 7790 | node-mcp-hub |
| 7795 | approval gateway |
| 11434 | Ollama |
