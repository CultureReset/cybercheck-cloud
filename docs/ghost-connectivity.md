# Connect the existing Ghost computer

The existing `CultureReset/node-infra/network/tailscale-serve-status.json` records the computer as `steve-ms-7c02.tail1af4f2.ts.net`. Port 17790 routes to the MCP hub on localhost:7790. `node-mcp-hub/hub.py` serves `/mcp`, authenticated with the token stored on that computer at `~/.config/mcp-hub/token`. These are repository snapshots; confirm the current machine configuration before using them.

The foundation launcher uses port 4310. LiteLLM keeps its existing port 4000. No existing ingress or machine configuration is changed by this branch.

## Read-only GitHub route

The manual `Ghost connectivity (manual)` workflow joins the existing tailnet, authenticates to the existing hub, initializes MCP and requests `tools/list`. It does not invoke tools, install software on Ghost or issue phone actions. The workflow must exist on the default branch before GitHub exposes manual dispatch.

Configure a GitHub environment named `ghost-testing`, with any required reviewer protection, and these values:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `TS_OAUTH_CLIENT_ID` | Tailscale OAuth client ID |
| Secret | `TS_OAUTH_SECRET` | Corresponding client secret |
| Variable | `NEXTGENT_MCP_URL` | `https://steve-ms-7c02.tail1af4f2.ts.net:17790/mcp` if still current |
| Secret | `NEXTGENT_MCP_TOKEN` | Existing hub credential; prefer a dedicated scoped credential if the hub supports it |

Permit the ephemeral `tag:nextgent-ci` identity to reach only the intended computer on TCP 17790 through the tailnet policy. Configure the OAuth client to own that tag. Keep private services off public Funnel. Official setup: https://tailscale.com/docs/integrations/github/github-action.

On the already-authenticated computer, the existing hub token can be copied directly into GitHub's encrypted environment secret without printing it:

```bash
gh secret set NEXTGENT_MCP_TOKEN --repo CultureReset/cybercheck-cloud --env ghost-testing < ~/.config/mcp-hub/token
```

Never paste tokens into chat, commit them or put them in workflow input fields. The discovery probe uses the hub's existing bearer token, which may have broader privileges than discovery; it never calls tools. Network policy and a dedicated credential should limit the available authority.

## Run from the existing computer

An already-authenticated local coding agent can run `node bin/probe-node.mjs` with the same variables supplied through its private process environment. It must already have access to the endpoint and credential. Having ChatGPT, Codex or OpenClaw open on a computer does not attach that computer's network or credentials to this Work session.

Successful discovery establishes connectivity only. Further live acceptance must verify installed versions and tool contracts, enroll the executor, approve a bounded action, and read back independent evidence. Android, model inference, Paperclip/Hermes, Onyx and communication delivery remain separate acceptance steps. This workflow is prepared; no tailnet identity or secret has been provisioned by this session.
