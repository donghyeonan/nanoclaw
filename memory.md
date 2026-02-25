# memory.md (HealthClaw)

This file stores durable project memory for coding agents.
Update when decisions become long-lived and likely to matter in future tasks.

## Product Direction

- Build NanoBot as a practical personal coach assistant (sleep, exercise, nutrition).
- Prioritize evidence-based responses and operational reliability.

## Architecture Decisions (Current)

1. Runtime policy:
   - Primary provider: `codex`
   - Fallback provider: `claude`
   - Fallback requires explicit user confirmation (no automatic fallback)
2. Auth policy:
   - OAuth-only operational mode
   - API-key paths are not used for runtime execution
3. Search policy:
   - Default `health_only`
   - Codex path supports search toggling; graceful degrade to local-reference mode if search flag unsupported
4. Evidence policy:
   - Use `reference/*.md` + literature/web traces
   - Keep source traceability available for follow-up requests

## Deployment Defaults

1. Deployment mode: Fresh Setup (no state migration by default).
2. Server target: macOS + launchd.
3. Container runtime default: Docker.
4. Cutover rule:
   - Stop old Mac instance before starting new server instance with the same WhatsApp account.

## Operations Checklist (High-level)

1. Push release branch from dev machine.
2. On server: clone, `npm ci`, configure `.env`, `codex login`.
3. Run setup steps (environment/container/auth/register/service/verify).
4. Validate logs and smoke-test fallback + evidence retrieval flows.

## Constraints and Guardrails

1. Do not store secrets in repo-tracked docs.
2. Keep behavior changes explicit and documented.
3. Prefer small, understandable, testable changes.

## Open Threads

- Add a stricter, standardized evidence schema and retrieval API for user-facing “show sources/PMID” requests.
- Expand test coverage for fallback confirmation edge cases and search-degrade behavior.

## Last Updated

- 2026-02-25

