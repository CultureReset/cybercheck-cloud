# cybercheck-cloud

**What it is.** A standalone "modular app store" platform for CyberCheck, written as a Node 20 / Express 5 / Postgres API (package name `cybercheck-platform`). An app is a manifest plus a URL; a person signs in once and installs many apps into a workspace.

**What it does.** It serves an API (`/v1/...`) and two browser SDK files (`/sdk/app.js`, `/sdk/host.js`). It has no pages of its own. It keeps a catalog of published apps, installs them into workspaces with named permissions, hands out short-lived scoped tokens to apps, stores each app's data, shared contacts, events and capability calls, and writes an audit log. A `cc` command-line tool lets a developer scaffold, serve and publish an app.

**Status: earlier attempt, not deployed.** The code is complete enough to run against Postgres, and it has a 53-case end-to-end test suite (`test/run.mjs`). I did not run it because it needs a live Postgres `DATABASE_URL`. The GitHub description says "Not deployed". The Store that Ghost uses now lives in other repos (`gcr-api-clean`, `store_*` tables, managed from `Admin-dashboard-main`) and reuses this family's app-manifest v1 shape.

## Where it fits

CyberCheck is the private business network owner surface of A NEXT GENT. This repo is the first, standalone design of its app store (the idea behind the VAPPS Store). It does not touch the Ghost box, Paperclip, approvals or SMS. The manifest contract in `contract/app-manifest.v1.json` is a copy of one kept in a `cybercheck-marketplace` repo (not in this batch), which the rest of the family reuses.

## How it works

1. **Sign in.** A human registers or signs in at `/v1/auth/register` and `/v1/auth/sign-in` (`src/http/routes/auth.js`, `src/identity.js`). This creates a row in `platform.sessions`. Dashboards on another origin use bearer tokens, not cookies. `DASHBOARD_ORIGINS` lists which origins get CORS headers (`src/http/server.js`).
2. **Publish an app.** A developer posts a manifest to `/v1/catalog/publish`. `src/manifest.js` validates it in two layers: JSON Schema (ajv) for shape, then `validate()` for rules the schema cannot know (the permission exists here, a public surface asked for `surface.public`, the id carries the publisher prefix). `src/catalog.js` then writes `apps`, `app_versions`, `releases` and the `app_declared_*` tables. Nothing downstream re-reads the manifest.
3. **Install.** An owner or admin posts to `/v1/workspaces/:id/installations` (`src/installs.js`). This records the installation and its granted permissions and surfaces. Service-type apps get a client secret, of which only a hash is stored. Update, enable/disable, uninstall, surface publish toggle and permission grant/revoke are separate routes in `src/http/routes/workspace.js`.
4. **Open an app.** The host dashboard mounts an iframe with `sdk/host.js`. The handoff route (`.../surfaces/:surfaceId/handoff`) issues a single-use, short-lived code bound to the app's pinned origin. The app trades it at `/v1/oauth/token` (`src/oauth.js`) for an access token signed with a key from `platform.signing_keys` (`src/tokens.js`). The public key is at `/v1/oauth/jwks.json`.
5. **App calls.** With the token, the app uses `/v1/app/*` (`src/http/routes/app.js`): `context`, `workspace`, `members`, its own tables at `data/:table` (`src/appdata.js`), shared `contacts` (`src/contacts.js`), `events` (`src/events.js`, delivered from `platform.event_outbox`) and `capabilities/:capabilityId` (`src/capabilities.js`). `src/http/auth.js` has four middlewares: `requireUser`, `requireApp`, `requireWorkspaceRole`, `requireScope`. Grants are read from the database on every request, so a revoked permission stops working immediately.
6. **Public surfaces.** `/public/:slug/surfaces` lists surfaces a workspace has published. Anonymous tokens are narrowed to permissions marked `public_safe`. A table accepts public writes only if its manifest says `"public": "append"`.
7. **Audit.** `src/audit.js` writes to `platform.audit_log`. Owners and admins read it at `/v1/workspaces/:id/audit`.

## What's inside

| Path | What it holds |
| --- | --- |
| `package.json`, `package-lock.json` | Package `cybercheck-platform` 1.0.0, ESM, Node >=20. Dependencies: `ajv`, `ajv-formats`, `express`, `pg`. Scripts: `start`, `test`, `migrate`, `sync:contract`. Binary: `cc`. |
| `.env.example`, `.gitignore`, `LICENSE` | Env template, ignore file, a 96-byte license file (package says `UNLICENSED`). |
| `db/001_tenancy.sql` | `platform.users`, `organizations`, `org_members`, `workspaces`, `sessions`, `permissions`, `signing_keys`. |
| `db/002_catalog.sql` | `stores`, `apps`, `app_versions`, `releases`, `app_declared_permissions/surfaces/capabilities/events`, `app_pricing`. |
| `db/003_installations.sql` | `installations`, `installation_permissions`, `installation_surfaces`, `provisioned_tables`, `authorization_codes`, `audit_log`, `event_outbox`. |
| `db/004_canonical.sql` | `platform.contacts` (shared contacts). |
| `contract/app-manifest.v1.json` | The app manifest JSON Schema (a vendored copy). |
| `src/` | Core modules: `config.js`, `db.js`, `errors.js`, `identity.js`, `tokens.js`, `oauth.js`, `manifest.js`, `catalog.js`, `installs.js`, `appdata.js`, `contacts.js`, `events.js`, `capabilities.js`, `audit.js`. |
| `src/http/` | `server.js` (Express app, CORS, `/health`, mounts, static `/sdk`, error handler), `auth.js` (middlewares), `routes/{auth,catalog,workspace,oauth,app,public}.js`. |
| `sdk/app.js`, `sdk/host.js` | Browser libraries. `app.js` is loaded by an app in its iframe. `host.js` is imported by the dashboard and holds the `postMessage` origin check. |
| `bin/cc.mjs` | Developer CLI: `init`, `login`, `dev`, `publish`, `apps`, `permissions`, `validate`. |
| `bin/migrate.mjs`, `bin/sync-contract.mjs` | Run the SQL files. Copy the contract from a sibling `cybercheck-marketplace` checkout. |
| `templates/app/` | What `cc init` writes: `manifest.json`, `index.html`, `README.md`, `.gitignore.template`. |
| `test/run.mjs` | 53 end-to-end checks, using the HTTP API against a real Postgres. |
| `test/fixtures/` | A hosted app and a service app (`server.js`), used only by the tests. |

## Run / deploy

```bash
createdb cybercheck_platform
cp .env.example .env
DATABASE_URL=postgres://localhost/cybercheck_platform npm run migrate
npm start                      # node src/http/server.js, default port 4000
DATABASE_URL=postgres://localhost/cc_test npm test
```

CLI: `cc init <dir>`, `cc login`, `cc dev [--port N]`, `cc publish --url <url>`, `cc validate`, `cc permissions`, `cc apps`. `cc validate` and `cc permissions` need no login.

Env var names: `DATABASE_URL`, `PORT`, `PLATFORM_URL`, `DEFAULT_STORE_SLUG`, `DEFAULT_STORE_NAME`, `SESSION_TTL_SECONDS`, `ACCESS_TOKEN_TTL_SECONDS`, `HANDOFF_CODE_TTL_SECONDS`, `DASHBOARD_ORIGINS`, `APP_CALL_TIMEOUT_MS`, `EVENT_DELIVERY_INTERVAL_MS`, `NODE_ENV`, plus `CC_PLATFORM` and `XDG_CONFIG_HOME` for the CLI and `MARKETPLACE_CONTRACT` for contract sync. There is no Dockerfile, compose file, CI workflow or deploy config on this branch (a `ci/woodpecker` branch exists).

## Last month

Nothing. There are no commits since 2026-11-07. The newest commit is 2026-09-29 on the default branch (`claude/modular-web-app-store-32zh3e`). Full history in the shallow fetch is seven commits:

- 2026-08-29, Matthew Johnson: "The platform, as its own product" and "The platform has no pages" (the whole code base).
- 2026-09-29, Claude: five README commits (what it is, audit of claims against code, branch listing).

Other branches on GitHub: `main` (same code as the default, 2026-08-29), `ci/woodpecker`, `claude/repo-code-analysis-y4n1k7`, `codex/nextgent-foundation`, `docs/product-readme`, `ng/p0-port-4310`. I did not read them.

## Gaps and risks

- Not deployed, and superseded by the store in `gcr-api-clean` / `Admin-dashboard-main`. Two store designs now exist.
- Remote stores: the `stores` table has a `public_key` column and a `remote` kind, but fetching and signature checks are not written.
- Billing: `pricing` is validated and stored, nothing charges.
- No rate limiting on public surfaces, which accept writes from strangers.
- No app review: any signed-in developer can publish to the local store.
- No update button in any UI (the API route exists and refuses to widen permissions silently). There is no UI in this repo at all.
- The handoff code's origin binding is checked against the `Origin` header, and a request that sends no `Origin` is not rejected by that check (`src/oauth.js`).
- The contract-drift test only compares when a sibling `cybercheck-marketplace` checkout exists.
- Tests need a real Postgres. I did not run them.
- No committed secrets found. `.env.example` holds only local placeholders.
