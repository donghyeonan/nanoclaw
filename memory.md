# memory.md (HealthClaw)

This file stores durable project memory for coding agents.
Update when decisions become long-lived and likely to matter in future tasks.

## Product Direction

- Build NanoBot as a practical personal coach assistant (sleep, exercise, nutrition).
- Prioritize evidence-based responses and operational reliability.
- Exercise coaching default (program docs): fixed `+5kg` progression for primary barbell compounds, gated by two-session pass criteria (rep/RIR/technique) and form-first safety rollback.
- LifeHack v1 operational loop: Exercise+Sleep dual coaching with guided 2-touch cadence (08:00 plan, 21:30 review), hybrid chat input, and file-backed state/logs.
- Conversational coaching default: event-triggered one-line lifestyle nudges (no standalone push), max one topic per response, 48h same-topic cooldown.

## Architecture Decisions (Current)

1. Runtime policy:
   - Default provider now follows local deployment mode:
     - Current local server default: `claude` (OAuth)
     - `codex` remains optional/available path
   - Fallback provider remains configurable per group/container config
   - Fallback requires explicit user confirmation (no automatic fallback)
2. Auth policy:
   - OAuth-only operational mode
   - API-key paths are not used for runtime execution
3. Search policy:
   - Default `health_only`
   - Codex path supports search toggling; graceful degrade to local-reference mode if search flag unsupported
   - Codex CLI compatibility mode: if `--ask-for-approval` is unsupported, retry without it; guard stdin `EPIPE` to avoid service crash loops.
   - Runtime now caches `--ask-for-approval` support in-process and skips probe retries once unsupported is learned (reduces per-message latency/noise).
   - Conversational nudge cooldown state persisted in `router_state` per chat using `health_nudge_cooldown:<chatJid>` JSON map
4. Evidence policy:
   - Use `reference/*.md` + literature/web traces
   - Keep source traceability available for follow-up requests
5. Channel policy:
   - Current deployment default: `Telegram-only` (`TELEGRAM_ONLY=true`)
   - Keep WhatsApp integration in code as optional compatibility path
6. Context continuity policy:
   - Runtime injects `groups/{group}/context-pack/*` into prompts for all providers.
   - Layer order: `principles -> state -> recent -> evidence`.
   - Enforce strict char budget with relevance filtering and stale-entry TTL.
   - JSON layers are authoritative; markdown layer is advisory.
   - If context-pack state is invalid during training decisions, force conservative `hold` guidance.

## Deployment Defaults

1. Deployment mode: Fresh Setup (no state migration by default).
2. Server target: macOS + launchd.
3. Container runtime default: Docker.
4. Cutover rule:
   - Stop old Mac instance before starting new server instance with the same Telegram bot token (or same WhatsApp account in mixed mode).

## Operations Checklist (High-level)

1. Push release branch from dev machine.
2. On server: clone, `npm ci`, configure `.env`, `codex login`.
3. Run setup steps (environment/container/auth/register/service/verify).
4. Validate logs and smoke-test fallback + evidence retrieval flows.

## Constraints and Guardrails

1. Do not store secrets in repo-tracked docs.
2. Keep behavior changes explicit and documented.
3. Prefer small, understandable, testable changes.

## Context Continuity Defaults

1. Maintain `handoff.md` in English with two sections: `Operating Notes` and `Active Work`.
2. Use event-driven progress entries (`DEC`, `BLK`, `NXT`, `REV`) and keep each entry to one or two lines.
3. Keep transient execution notes in `handoff.md`; promote only durable decisions to `memory.md`.
4. If handoff updates are auto-triggered, always require explicit user approval before editing files.

## Open Threads

- Add a stricter, standardized evidence schema and retrieval API for user-facing “show sources/PMID” requests.
- Expand test coverage for fallback confirmation edge cases and search-degrade behavior.

## Last Updated

- 2026-02-26
