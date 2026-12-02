# Verification record

Verified in this Work environment with Node 24.22.3 and PostgreSQL 17.12.

| Suite | Result |
| --- | --- |
| Existing platform checks | 53 passed |
| Foundation extension scenarios | 5 passed |
| Durable tasks, adapters, events and CLI scenarios | 8 passed |
| Identity, credentials, artifacts, connectors and Python SDK scenarios | 5 passed |
| Chromium journey | Passed account creation, all three app installs, Notes attachment upload, CRM-to-Calendar contacts, event reminder scheduling, Tasks and Notifications views, marking read, device enrollment and sign-out. |
| Dependency audit | Zero known vulnerabilities reported for the locked production packages. |
| Static checks | JavaScript syntax, Git whitespace checks, shell syntax and deployment YAML parsing passed. |

These are 71 passing test cases and scenarios. Node's test runner also counts parent containers in its summary.

Runtime/model HTTP fixtures verify adapters and failure behavior. Real model inference and installed Paperclip/Hermes/OpenClaw, Onyx, Ghost and Android behavior remain unverified.

Compose startup, pg_dump/pg_restore recovery, hosted acceptance, hybrid synchronization and public-production security acceptance remain open. Docker and the PostgreSQL client backup utilities are unavailable in this environment. The source audit covers selected repositories and the inventory records that boundary.

