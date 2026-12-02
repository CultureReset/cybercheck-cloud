# Operations

How to run the platform, which variables it reads, and the operator-only procedures. Operator tools live in `bin/` and need `DATABASE_URL`. None of them has an HTTP route, so a workspace administrator cannot reach them.

Nothing here has been run against the production machine. Every command below was exercised only against disposable databases and fixtures (see [integration status](integration-status.md)).

## Ingress

Expose the API only through Cloudflare (for example a Cloudflare Tunnel from `cloudflared` to the loopback address, with Cloudflare Access in front of operator paths). Keep Tailscale Funnel off. Tailscale remains a local backup path.

- Bind the server to loopback (`BIND_HOST=127.0.0.1`).
- Set `NEXTGENT_TRUST_PROXY=1` when exactly one proxy hop (Cloudflare's connector) sits in front, so rate limits key on the real client address. Leave it unset when clients connect directly, or `X-Forwarded-For` could be forged.
- `GET /ready` checks the database. `GET /metrics` returns 404 unless `NEXTGENT_METRICS_TOKEN` is set, then needs `Authorization: Bearer <token>`.
- Channel relays (SMS, email, push) and the billing webhook are reached through Cloudflare URLs. Set the relay `baseUrl` to that URL.

## Environment variables

Secrets belong in the process environment, a service manager or the workspace secret store. Never commit them. `.env.example` and `deployment/service.env.example` list names only.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL`, `PORT`, `BIND_HOST` | Database and listener. |
| `NEXTGENT_SECRET_KEY` | 64 hex characters, encrypts stored secrets. Back it up apart from the database. |
| `NEXTGENT_SECRET_KEY_PREVIOUS` | Comma-separated older keys, kept only while rotating. |
| `NEXTGENT_METRICS_TOKEN` | Enables `/metrics` and is its bearer token. |
| `NEXTGENT_TRUST_PROXY` | Number of trusted proxy hops. |
| `NEXTGENT_REQUIRE_SIGNED_RELEASES` | `true` makes production publishing require a signature from a registered publisher key. |
| `NEXTGENT_APPROVAL_GATEWAY_URL`, `NEXTGENT_APPROVAL_GATEWAY_KEY` | Optional co-check for physical actions. When set, an unreachable or refusing gateway denies the action. |
| `NEXTGENT_MODELS`, `NEXTGENT_RUNTIMES`, `NEXTGENT_CONNECTORS`, `NEXTGENT_IDENTITY_PROVIDERS` | JSON bindings described in [integration status](integration-status.md). Identity providers accept `tenantClaim` to map an issuer's tenant to a workspace. |
| `NEXTGENT_CHANNELS` | JSON array of message channels: `id`, `workspaceId`, `type` (`sms`, `email` or `push`), `baseUrl`, exactly one of `apiKeyEnv` or `secretName`, optional `from`. |
| `NEXTGENT_ENFORCE_ENTITLEMENTS` | `true` makes plan features gate paid app installs and message sending. Off by default. |
| `NEXTGENT_BILLING_WEBHOOK_SECRET` | Enables `POST /v1/billing/webhook` and is its HMAC key. Without it the route returns 404. |
| `NEXTGENT_PUBLISHER_EMAILS` | Accounts allowed to publish. |

## Message channel contract

The platform sends `POST {baseUrl}/send` with `Authorization: Bearer <credential>` and `Idempotency-Key: <task id>`, JSON `{type, from, to, subject?, body}`, and expects a 2xx `{id}`. A 4xx response fails the task. A 5xx response, a dropped connection or a reply without an id marks it `uncertain`. An uncertain message is never resent automatically. An administrator checks the relay's records and calls the task's `reconcile` route with the relay's message id, or confirms that nothing was sent. A relay should honour the idempotency key. A deployed relay that speaks another API needs a small adapter.

## Database roles and row-level security

Migrations create a `nextgent_tenant` role (when the migrating user may) and a `tenant_isolation` policy on workspace tables, keyed on the setting `nextgent.workspace_id`. A session as that role with no setting sees no rows. The API process itself does not use this role today (see the gaps in [integration status](integration-status.md)). Backups: `deployment/restore.sh` creates the role before restoring so policies bind.

## Procedures

**Rotate the secret key.** Put the new key in `NEXTGENT_SECRET_KEY` and the old in `NEXTGENT_SECRET_KEY_PREVIOUS`. Restart. Run `node bin/rotate-secrets.mjs`. When it reports zero rows left on an old key, remove the previous key and restart.

**Quotas.** `node bin/quota.mjs set WORKSPACE model.tokens month 1000000`, `remove`, `show`. Meters in use: `model.requests`, `model.tokens`, `sms.messages`, `email.messages`, `push.messages` and `knowledge.queries`.

**Plans.** `node bin/billing.mjs plan plan.json`, `assign WORKSPACE PLAN [status]`, `show WORKSPACE`. Assigning a plan replaces that workspace's quotas with the plan's limits. `past_due` and `canceled` set them to zero.

**Publisher keys.** Developers run `cc keygen` and publish with `--sign-key`. Operators register with `node bin/publisher-key.mjs register PUBLISHER public.pem` and revoke with `revoke PUBLISHER KEY_ID`.

**Drop a retired column.** Back up first. `node bin/app-columns.mjs drop NAMESPACE TABLE COLUMN --confirm "drop NAMESPACE.TABLE.COLUMN"` archives the values, then drops the column. It refuses while any installation runs a version declaring it.

**Restore and rollback drill.** `DRILL_SOURCE_URL=... DRILL_TARGET_URL=... deployment/drill.sh` on disposable databases only. It seeds a marker, backs up, restores onto the target (ideally another cluster), then simulates a bad release and rolls back, printing PASS or FAIL per step.

**Calendar feeds.** An administrator creates a feed for an installed app table through `POST /v1/workspaces/{id}/calendar-feeds` and receives a secret URL once. Revoke with `DELETE .../calendar-feeds/{feedId}`. Anyone holding the URL can read the mapped columns, so treat it like a password.
