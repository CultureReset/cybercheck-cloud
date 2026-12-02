See [verified launch status](docs/launch-readiness.md) and [existing Ghost connection](docs/ghost-connectivity.md).

See [integration status and configuration](docs/integration-status.md) for durable tasks, runtime adapters, account links, encrypted credentials, connectors and storage.

# NEXT GENT foundation development branch

See [install and acceptance](docs/foundation.md) for the PostgreSQL platform, NODE development launcher, reference apps, model adapter and scoped MCP agent connector. See [repository integration decisions](docs/repository-audit.md) for current ownership and remaining work.

> **Status: an earlier attempt, not part of Ghost.** A standalone "modular app
> store" (an app is a manifest and a URL, one login, many apps) with its own
> Postgres schema and `cc` command-line tool. It is not deployed. The Store that
> Ghost uses now lives in `gcr-api-clean` (`store_*` tables) and is managed from
> `Admin-dashboard-main`; it reuses this family's app-manifest v1 shape. Its tests
> need a Postgres `DATABASE_URL` (`npm test`).

---

# CyberCheck Platform

A standalone, modular app store. One login, many apps.

Nothing about any app is compiled into this repo. There is no `apps/` folder, no
plugin registry to edit, no import to add. An app is **a manifest and a URL**,
it lives in its own directory or its own repository, and adding one to a running
platform is one command.

```bash
cc init ~/my-app          # scaffold an app, anywhere on disk
cd ~/my-app && cc dev     # serve it and publish it — it is now in the store
```

That is the whole path. Install it from the store like any other app.

---



<!-- branches:start -->
## Branches

*Read from GitHub on 2026-09-29. 3 branches.*

- **Default branch on GitHub:** `claude/modular-web-app-store-32zh3e`. It does **not** yet have this README or the audit fixes; those are on `claude/repo-code-analysis-y4n1k7`, which contains every commit of `claude/modular-web-app-store-32zh3e` and more, so it can be fast-forwarded without losing anything.
- **`claude/repo-code-analysis-y4n1k7`** is where the README audit, the screenshots and the fixes were made.
- Every other branch is already contained in `claude/repo-code-analysis-y4n1k7`; nothing is only on another branch.

| Branch | Last commit | Not in the work branch | Last commit message |
| --- | --- | --- | --- |
| `claude/repo-code-analysis-y4n1k7` (work branch) | 2026-09-29 | - | this README and the audit fixes |
| `claude/modular-web-app-store-32zh3e` (default) | 2026-08-29 | 0 | refactor: The platform has no pages |
| `main` | 2026-08-29 | 0 | refactor: The platform has no pages |

<!-- branches:end -->

## It has no pages

The platform answers; it does not draw. There is no store website here, no
customer page and no stylesheet — those live in the dashboard that embeds it,
which for this stack is `cybercheck-web`. A store that ships its own site is a
second place for a customer to log in and a second thing to restyle.

What it serves is an API and two client libraries:

    /v1/…            the API
    /sdk/app.js      loaded by an app, inside its iframe
    /sdk/host.js     loaded by the dashboard, to mount that iframe

`host.js` is imported by the host at runtime rather than vendored, because it
carries the origin check the whole security model rests on and that check must
have one implementation. It takes a `handoff` function from the host, so
sessions and tokens stay on the host's side of the line.

A dashboard on another origin calls the API with a bearer token, never a
cookie. Set `DASHBOARD_ORIGINS` to the origins allowed to do it; anything else
gets no CORS headers at all rather than a partial set that half works.

## Running the platform

```bash
createdb cybercheck_platform
cp .env.example .env                     # the main knobs; defaults live in src/config.js
DATABASE_URL=postgres://localhost/cybercheck_platform npm run migrate
npm start
```

```bash
DATABASE_URL=postgres://localhost/cc_test npm test     # 53 cases
```

## Adding an app

`cc init` writes four files and hard-codes nothing — no platform address, no
port, no publisher but yours:

    manifest.json     what the app declares
    index.html        what it shows
    README.md         how to extend it
    .gitignore

`cc dev` serves that folder, publishes the manifest pointing at wherever it is
serving, and republishes on every save. `cc publish --url https://…` does the
same at a real address. The **same manifest** publishes to local, staging and
production — the address is an argument, never a line in the file. There is a
test that publishes one app at two different origins to prove it.

| | |
|---|---|
| `cc init <dir>` | scaffold, anywhere |
| `cc login` | sign in to a platform once (needed by `dev`, `publish`, `apps`) |
| `cc dev [--port N]` | serve and publish live |
| `cc publish --url <url>` | publish at a real address |
| `cc validate` | check a manifest, no account needed |
| `cc permissions` | what this platform offers, no account needed |
| `cc apps` | what is published |

`cc validate` and `cc permissions` need no login on purpose. Requiring an
account to read a contract is a reason not to build on a platform.

## Three questions, answered before anything runs

| | |
|---|---|
| **Who is this?** | a platform session (a human) or a scoped token (an installation) |
| **Which workspace?** | membership, checked against the URL — never taken from it |
| **May they do this?** | a permission the owner granted by name, read live |

Four middlewares in `src/http/auth.js`: `requireUser` and `requireApp` answer
the first question, `requireWorkspaceRole` the second, `requireScope` the third.
A credential for one is never accepted by another: a platform session cannot
call an app route (there is a test for that) and an app token is not looked up
as a session, so it cannot call a user route (no test covers that direction).

## The four states people confuse

    installed    the app exists in this workspace
    enabled      it is allowed to run
    published    a public surface of it is on the customer-facing page
    data         the owner's records, which outlive all three

Four columns, four operations. Uninstalling keeps the records unless the
manifest said otherwise or the owner asked, the uninstalled row survives, and
reinstalling lands back on that data.

## Why apps run in iframes

The alternative is importing a third party's JavaScript into the platform's own
page, where one bad app blanks the dashboard and any app can read every other
app's token. So a surface is an iframe on the app's **own origin**, and
`sdk/host.js` does three things that matter:

- it trusts a `postMessage` only when `event.origin` is the origin that app's
  manifest pinned — one line, and the whole model rests on it;
- a surface that throws, hangs or 404s becomes a small "unavailable" card while
  the rest of the page keeps working;
- the handoff code in the frame URL is single-use, short-lived, and bound to
  that pinned origin. The binding is checked against the request's `Origin`
  header, so it stops a leaked code in a browser; a request that sends no
  `Origin` header is not rejected by that check (`src/oauth.js`).

## What an app may do

| | Needs |
|---|---|
| Read and write its **own** tables | nothing — they are its tables |
| Read the workspace profile, its members | `workspace.profile.read`, `workspace.members.read` |
| Read and write **shared contacts** | `contacts.read`, `contacts.write` (deleting needs `contacts.delete`) |
| Announce an event | `events.emit`, and the event must be in its manifest |
| Receive an event | `events.subscribe` |
| Call another app's capability | `capability.invoke` |
| Appear on the customer-facing page | `surface.public` |

Grants are read from the table on **every** request, not from the token: a
permission revoked thirty seconds ago stops working now, not in fifteen minutes.
The exception is an anonymous public-surface token, which keeps the narrowed
scope it was minted with (`src/http/auth.js`).

Shared contacts are the reason to install a second app — one writes a contact,
another reads it, and neither knows the other exists. Capabilities are the same
idea for behaviour: an app calls `notify.send` and the platform decides which
installed app answers.

## Public surfaces

A public surface runs for whoever loads the page, so its token is anonymous and
narrowed to the permissions marked `public_safe` — a column on
`platform.permissions`, so adding one is a row, not a row plus an edit to a set
in the token code. A table a public form writes to must say so:

```json
"items": { "public": "append", "columns": { … } }
```

Default `none`. `append` does not imply read: a stranger can submit a request and
cannot read everyone else's back.

## Configuration

`src/config.js` is where the platform reads its environment — port, database,
the platform's own address, store name, dashboard origins, three token
lifetimes, an app-call timeout and an event-delivery interval. A few things sit
outside it: `src/db.js` reads `DATABASE_URL` itself, `src/http/routes/auth.js`
reads `NODE_ENV`, and the CLI reads `CC_PLATFORM` and `XDG_CONFIG_HOME`. The platform's own
version comes from `package.json`, which is what an app's `requires.platform`
range is checked against and what `/health` reports so tooling can pin without
being told what to pin to.

## Layout

    db/          four migrations; every boundary above is a constraint here
    contract/    the app manifest schema (vendored from cybercheck-marketplace)
    src/         catalog, installs, tokens, identity, appdata, events, capabilities
    sdk/         app.js (loaded by apps) and host.js (loaded by a dashboard)
    bin/         cc — the developer CLI — plus migrate and contract sync
    templates/   what `cc init` writes
    test/        53 end-to-end cases, with fixtures — not apps

There is deliberately no `apps/` directory. The test fixtures live under
`test/fixtures/` and carry no address, for the same reason a scaffolded app
carries none.

## Postgres, and no substitute

`src/db.js` requires a real database. Every rule above is a constraint in
`db/*.sql` — the partial unique index that lets an app reinstall onto its old
data, the check that only a public surface can be published, the one that says
an installed row must record when. An in-memory stand-in ignores most of them,
and a suite that passed against it would be agreeing with itself.

## The contract

`contract/app-manifest.v1.json` is a copy. The canonical schema lives in
`cybercheck-marketplace`, because the catalog decides what an app may declare;
today it is on that repo's `claude/modular-web-app-store-32zh3e` branch, and the
`cybercheck-main` and `claude/repo-code-analysis-y4n1k7` branches have no
`contract/` directory. `npm run sync:contract` copies it, and the suite fails if
the two have drifted, but only when a sibling `../cybercheck-marketplace/contract/`
(or `MARKETPLACE_CONTRACT`) exists; otherwise that check passes without comparing.

Validation is two layers on purpose. The JSON Schema decides shape. `validate`
in `src/manifest.js` decides what the schema cannot know: that a permission
exists on *this* platform, that a public surface asked for `surface.public`,
that an id carries its publisher's prefix. After that, nothing downstream reads
a manifest again — the store renders `app_declared_*` rows, which came out of
columns.

## Not built yet

- **Remote stores.** `stores` is a table with a `public_key` column and a
  `remote` kind; fetching and signature verification are not written. This is
  what lets a workspace enable somebody else's catalog, and it is the difference
  between an app store and an ecosystem someone else controls.
- **Billing.** `pricing` is declared, validated and stored. Nothing charges.
- **Rate limiting.** A public surface accepts writes from strangers. It needs a
  limiter before it faces the internet.
- **App review.** Any signed-in developer can publish to the local store.
- **Update UI.** `POST /installations/:id/update` works and refuses to widen
  permissions silently; the store has no button for it.

See [operations](docs/operations.md) for ingress, environment variables and operator procedures, [dependency licenses](docs/dependency-licenses.md), and the [repository metadata audit](docs/repository-metadata-audit.md).
