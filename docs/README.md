# Find engineering documentation

This directory documents LobbyStack’s current architecture, operations, providers, and release checks. Customer-facing guides are in [`mintlify/`](../mintlify/README.md). The paths below group the engineering docs by topic:

- `architecture/`: Runtime boundaries and data flow
- `adr/`: Architecture decision records
- `specs/`: Feature specs ready to build, with their status
- `agents/`: Where agents file specs and how they mark them
- `knowledge/`: Knowledge ingestion and retrieval
- `telemetry/`: Event contracts, key performance indicators, and validation
- `voice/`: How GPT-Live calls run, how to set up the phone path, and how to run and debug the stack on your desktop with Docker
- `providers/`: Provider configuration and operations
- `deployment/`: Hosting and deployment procedures
- `operations/`: Backup, restore, and alert runbooks; restore is separate from traffic rollback, and the [reliability rollout runbook](operations/remediation-rollout.md) covers role checks, OAuth compatibility, and retention gates. [Website chat limits](operations/website-chat-limits.md) lists each plan's chat limits and the client IP setting they need
- `validation/`: Release certification, contract checks, the [production-readiness matrix](validation/production-readiness.md), the [current implementation validation report](validation/readiness-implementation-2026-09-12.md), and the [query-plan remediation report](validation/query-plan-remediation.md)
- `platform.md`: Local stack, service checks, and deployment
- `branding.md`: A deployment's own app name and logo, and the places that still show LobbyStack's brand
- `white-label.md`: How partners resell LobbyStack under their own brand, as decided for v1
- `white-label-build-plan.md`: The phases that build the partner program, and what ships first
