# Launch readiness — December 2, 2026

The development foundation has passing automated acceptance. The full NEXT GENT ecosystem is not cleared for production launch.

## Verified evidence

[GitHub Actions run 46893676318](https://github.com/CultureReset/cybercheck-cloud/actions/runs/46893676318) passed on commit `fe774eb4dd699f6082def8ff8a17e5368a5a9e46`:

| Check | Result and boundary |
| --- | --- |
| PostgreSQL acceptance | All 15 suite commands passed, covering the original platform and newer integration contracts. External services use fixtures. |
| Clean install | Docker builds, installer, database migrations and reference-app publishing passed on a fresh runner. |
| Browser use | Notes, Calendar and CRM passed with browser origin security enabled, including attachment bytes, reminders, notification read state, device credentials and logout. |
| Restart | Browser checks recovered persistent state after restarting services. |
| Backup recovery | Real pg_dump/pg_restore into an empty database; repeated restore into populated database correctly refused. Browser state and encrypted credential decryption survived recovery. |
| Earlier live GCR public smoke | 15 passed, two privileged checks skipped because owner/admin credentials were unavailable. This does not validate the new foundation integration. |

## Launch blockers

| Area | Required evidence or repair |
| --- | --- |
| Ghost and Android | Authenticated access to the installed machine, real device pairing, a bounded approved action and independent read-back evidence. The Tailscale discovery route is prepared in [Ghost connectivity](ghost-connectivity.md); it has not connected. |
| Real intelligence and agents | Run authorized local/cloud model requests and installed Paperclip/Hermes/OpenClaw tasks; verify actual versions and upstream contracts. |
| Knowledge and identity | Verify actual Onyx transport and retrieval, NODE identity bridge, live tenant mapping and catalog consumption. |
| API database isolation | The API still connects as database owner. Restricted-role RLS tests are not proof that request execution uses RLS. Review and implement the request-scoped database role design before treating it as defense in depth. |
| System B | Earlier live `/api/health` returned 503: database connected, but System A, Redis and model providers were not configured. Recheck after configuration. |
| Production permissions | Earlier Supabase advisory review flagged two GCR security-definer views with anonymous SELECT. Review intended public projections, including operational completeness fields, before clearing launch. This metadata finding alone does not establish a data breach. |
| Communication and billing | Real relay adapters, delivery and opt-out processing, provider webhook verification and payment acceptance. Current tests use fixtures. |
| Hybrid and recovery | Real second-device offline/conflict acceptance and recovery against the actual installed deployment. |
| Repository audit | Metadata was checked for 309 repositories. A complete source and pinned upstream/model/container licensing audit has not been completed. |

This branch does not deploy to production or modify the computer. Foundation launcher port 4310 preserves LiteLLM's existing port 4000. Remaining implementation and adapter assumptions are detailed in [integration status](integration-status.md).
