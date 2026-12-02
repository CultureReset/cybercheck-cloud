# NEXT GENT repository integration decisions

The [CultureReset inventory](culturereset-inventory.csv) enumerates 309 repositories visible through the account search. Its evidence column distinguishes repositories inspected for the first implementation from those counted by metadata. Selected source, migrations, configuration and upstream license files informed the decisions below. A [metadata-level audit](repository-metadata-audit.md) and a [dependency license audit](dependency-licenses.md) were added. A source audit of every repository and a test of the production machine remain open.

## Existing ownership

| Repository | Source evidence | Decision |
| --- | --- | --- |
| [cybercheck-cloud](https://github.com/CultureReset/cybercheck-cloud/commit/27857dc84b6be96851a1c5e5d9a6f8ad9c1c0fac) | Express, PostgreSQL workspace memberships and sessions, catalog, app grants, iframe handoff, SDK and events. | Reuse on this branch for a standalone foundation acceptance environment. Existing proprietary code stays in the private repo. |
| [gcr-api-clean](https://github.com/CultureReset/gcr-api-clean/blob/main/routes/store.js) | Store administers business entitlements, releases and install projections. | Keep authority for the live business store and public business data. Integrate via an authenticated adapter after account mapping. No live store migration was made. |
| [cybercheck-core](https://github.com/CultureReset/cybercheck-core) | Earlier SQL tenancy and installation model. | Reference for actor/device relationships. The current experiment uses the existing cybercheck-cloud workspace tables. |
| [cybercheck-orchestrator](https://github.com/CultureReset/cybercheck-orchestrator) | Recovered kernel source and provider slots. HTTP accepts a stub identity header and default database can be in memory. | Reference only until reconstructed boundaries and migrations have independent verification. |
| [node-foundation](https://github.com/CultureReset/node-foundation) | Machine mirror and bootstrap, with leaf repos as source of truth. | Aggregate validated modules and deployment locks after leaf acceptance. |
| [ang-contract](https://github.com/CultureReset/ang-contract) | Versioned execution, receipt, task and a distinct app manifest schema. | Use at the execution boundary. Create an explicit translation before consumers mix the two families of app manifests. |
| [nextgent-engine-contract](https://github.com/CultureReset/nextgent-engine-contract) and [nextgent-gateway](https://github.com/CultureReset/nextgent-gateway) | Booking engine schema and draft ingestion adapters. | Keep booking data and availability in a future domain extension. |
| [nextgent-jarvis](https://github.com/CultureReset/nextgent-jarvis/blob/main/src/types.ts) | Task envelope, evidence and context types. | Jarvis owns request interpretation and dispatch contracts. Add a durable bridge after acceptance targets are configured. |
| [nextgent-platform](https://github.com/CultureReset/nextgent-platform/blob/main/ARCHITECTURE_LOCK.md) and [nextgent-maps](https://github.com/CultureReset/nextgent-maps) | Physical Android executor, deterministic maps, policy and fresh post-action observation. | Add explicit capability adapters for device execution with operator-provisioned credentials. |
| [approval-gateway](https://github.com/CultureReset/approval-gateway) | Approval tiers and a consumed, action-bound grant. | Authority for consequential actions through the Ghost lane. |
| [node-mcp-hub](https://github.com/CultureReset/node-mcp-hub/blob/main/ADD-NEW-APP.md) | Existing MCP catalog and write gates. | Register the scoped foundation read endpoint as one downstream connector. |
| [paperclip-node](https://github.com/CultureReset/paperclip-node) | Workforce board, server and Hermes gateway adapter. | Reuse as workforce service. Tie Paperclip task IDs and receipts to the Jarvis envelope. |
| [node-infra](https://github.com/CultureReset/node-infra/tree/main/paperclip-ghost) | Private Paperclip-to-Hermes routing and local setup. | Preserve the deployment boundary and prove it on the installed machine. |
| [node-shell](https://github.com/CultureReset/node-shell), [node-door](https://github.com/CultureReset/node-door), [node-daemon](https://github.com/CultureReset/node-daemon) | React shell, device-facing gateway and host modules. | Consume the foundation catalog through current NODE. The launcher in this branch is the acceptance client. |
| [ghost](https://github.com/CultureReset/ghost) and [nextgent-ghost-image](https://github.com/CultureReset/nextgent-ghost-image) | Appliance installer, release lock and host assembly. | Hook in the foundation after Compose, restore and physical hardware acceptance. |
| [second-brain](https://github.com/CultureReset/second-brain) | Audited access to per-agent notes and shared GBrain context. | Keep personal/business memory authority explicit. Connect retrieval for a defined data scope before combining indexes. |
| [system-b](https://github.com/CultureReset/system-b) | Agent workflows, compatible model client, Prisma persistence and deployment paths in tree. | Integrate by contract as an existing app/integration surface. Establish task ownership before wiring workers. |
| [supabase-local](https://github.com/CultureReset/supabase-local) | Pinned self-hosted Supabase stack and tests. | Reuse when storage and Supabase Auth are needed. The current foundation can run with PostgreSQL alone. |

## External dependencies

| Candidate | License observed | Treatment |
| --- | --- | --- |
| [Paperclip](https://github.com/paperclipai/paperclip) | MIT | Existing workforce service. Do not duplicate issue, budget and employee management. |
| [Onyx](https://github.com/onyx-dot-app/onyx/blob/main/LICENSE) | Mixed. Enterprise directories have separate terms. | Connected knowledge and workspace search as an isolated service. Review exact connectors, enterprise dependencies, data permissions and release license before shipping. |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | MIT | First planned runtime through the existing Paperclip adapter and scoped MCP tools. |
| [OpenClaw](https://github.com/openclaw/openclaw) | MIT | Additional runtime, with independent sessions and permitted provider credentials. |
| [LiteLLM](https://github.com/BerriAI/litellm/blob/main/LICENSE) | MIT outside enterprise and other stated restrictions. | Preferred external gateway for alias-based routing, budgets and supported APIs. Current platform consumes an OpenAI-compatible endpoint without replacing LiteLLM. |
| [llama.cpp](https://github.com/ggml-org/llama.cpp/tree/master/tools/server) | MIT for the engine. Model weights carry separate terms. | Local compatible inference endpoint. Select an eligible model and verify CPU/GPU operation separately. |
| [Supabase](https://github.com/supabase/supabase) | Apache-2.0 repository metadata | Hosted or self-hosted backend services after role and Auth boundaries are verified. |
| [PostgreSQL](https://github.com/postgres/postgres/blob/master/COPYRIGHT) | PostgreSQL License | Foundation state. Tested with PostgreSQL 17.12. |
| [PGMQ](https://github.com/pgmq/pgmq) | PostgreSQL License | Candidate for durable asynchronous tasks. The current event outbox and read receipts have different jobs. |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/LICENSE) | MIT in the pinned package. Upstream is transitioning its licensing. | Embedded dependency at 1.32.2. |
| [Playwright](https://github.com/microsoft/playwright) | Apache-2.0 | Browser acceptance tooling. Browser execution integration has its own approval and environment requirements. |
| [gVisor](https://github.com/google/gvisor/blob/master/LICENSE) | Apache-2.0 | Evaluate as execution isolation on supported Linux hosts. |
| [NGINX](https://github.com/nginx/nginx) | BSD-2-Clause | Existing private Paperclip/Hermes route. Retain Ghost's current ingress ownership. |
| [Docker Compose](https://github.com/docker/compose) | Apache-2.0 | Local and external PostgreSQL profiles supplied. |
| [CopilotKit](https://github.com/CopilotKit/CopilotKit) | MIT repository metadata | Candidate for governed chat and agent UI after transport and identity contracts. |
| [shadcn/ui](https://github.com/shadcn-ui/ui) | MIT | Reuse via NODE's UI program when integrating the launcher. |
| [Puck](https://github.com/puckeditor/puck) | MIT | Visual layout editor. Integrate as an app capability when the extension interface is stable. |
| [OPA](https://github.com/open-policy-agent/opa) | Apache-2.0 | Reference for centralized policy if equivalent rules need to move across processes. Existing policy and approval services retain authority. |
| [Restic](https://github.com/restic/restic) | BSD-2-Clause | Backup candidate for host files and database dumps. Pair with a restore drill. |
| [cloudflared](https://github.com/cloudflare/cloudflared) | Apache-2.0 | Remote connectivity through the existing access setup. Requires separately provisioned service identity. |

License observations are research for engineering choices. Redistribution decisions need the actual pinned release, transitive dependencies, model weights and enterprise feature terms. A supported agent subscription is an adapter's officially supported authentication method. An account session and a model API credential are separate.

## Implementation status

| Acceptance item | Evidence | Remaining |
| --- | --- | --- |
| Install and start | Native Node and PostgreSQL startup and migration. Compose files are checked in. | Clean physical Ghost install and full Docker acceptance. |
| Register an app and interface | Three independent manifests and SDK routes. Installed, opened and used in Chromium. | Connect the existing NODE Shell and sign externally published releases. |
| Discover and use app tools | SDK MCP connection with allowlisted reads, membership scope, revocation and task receipts. | Connect Paperclip/Hermes/OpenClaw, then test the separately governed execution lane. |
| Share authorized data | CRM and Calendar use workspace contacts with explicit grants. | Connect authoritative GCR records through a consented mapping. |
| Add a model provider | Configuration-only alias verified against a compatible fixture. | Verify real llama.cpp and an authorized cloud provider. |
| Add an agent runtime | Protocol client and enrollment tests provide the extension boundary. | Verify a second actual harness adapter. |
| Upgrade, remove and recover | Notes additive upgrade, durable restart, removal and reinstallation with retained records are covered. | Test migration rollback and disaster restore in the physical/cloud install. |
| Run local and cloud | Native local tests passed. External PostgreSQL deployment profile supplied. | Private hosted acceptance and hybrid synchronization. |

The subsequent milestone implements durable tasks, runtime adapters, external-account linking, encrypted credentials, private files, in-app reminders, MCP connectors and SDK additions. See [current integration status](integration-status.md) and [verification](verification.md) for tested behavior and remaining implementation and deployment work.
