# Operating Notes

## Rules
- Keep updates concise and evidence-backed.
- Use event-driven progress lines with `DEC`, `BLK`, `NXT`, or `REV`.
- When handoff updates are auto-suggested, apply edits only after explicit user approval.
- Never store secrets in repository-tracked Markdown files.

## Lessons Learned
- Unstructured daily journaling creates noise and slows resume speed.
- One-line deltas preserve clarity better than long summaries.

## Keep in Mind
- Prioritize reliability, traceability, and reversible execution.
- Promote only durable decisions to `memory.md`.

# Active Work

## Task Plan
- [x] Implement Context Pack v2 for runtime prompt injection and safety gating.
- [x] Integrate LifeHack context-pack compaction prompts and installer task expansion.
- [x] Push branch updates for telegram-only + context-pack rollout.
- [ ] Run local server-simulation smoke test with a test Telegram bot token.
- [ ] Execute server Mac cutover after hardware recovery.

## Progress
- 2026-02-25 18:00 | REV | Replaced placeholder handoff baseline with live rollout status | supersedes initial placeholder task line
- 2026-02-25 20:40 | DEC | Context Pack v2 implemented (layered pack, relevance filter, strict budget, atomic writes) | runtime now injects compact long-context for providers
- 2026-02-25 20:47 | DEC | Added LifeHack context-pack daily/weekly compaction prompts and installer support | scheduler now provisions 4 tasks (morning/evening/daily/weekly)
- 2026-02-25 20:52 | DEC | Pushed rollout commits to `codex/telegram-only-rollout` (`dfaf46b`, `b6b654d`) | branch is ready for server-side clone/setup
- 2026-02-25 21:05 | NXT | Server setup sequence documented for copy-paste deployment | next: run same-machine smoke test before server cutover
- 2026-02-25 21:10 | NXT | Secret handling hardening path defined (Keychain + runtime export, avoid plaintext `.env` secrets) | next: decide whether to adopt as default ops policy
