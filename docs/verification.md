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

These original suites account for 71 passing test cases and scenarios; the HTTP boundary suite adds three. The current CI also runs the ten newer integration suites described in integration-status.md. Node's test runner also counts parent containers in its summary.

Runtime/model HTTP fixtures verify adapters and failure behavior. Real model inference and installed Paperclip/Hermes/OpenClaw, Onyx, Ghost and Android behavior remain unverified.

GitHub Actions run [46893676318](https://github.com/CultureReset/cybercheck-cloud/actions/runs/46893676318) passed all 15 suite commands and the clean-install job on commit fe774eb4dd699f6082def8ff8a17e5368a5a9e46. Clean installation includes Docker startup, normal-security Chromium journeys, restart recovery, pg_dump/pg_restore recovery into a fresh database, populated-database restore refusal, and decryption of a recovered credential. Hosted integration acceptance, physical hardware, real multi-device synchronization and public-production security acceptance remain open. The source audit covers selected repositories; the 309-repository audit is metadata only.

