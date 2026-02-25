---
name: context-handoff
description: Keep project context resume-ready with concise, event-driven updates. Use when the user asks to hand off work, continue later, revise context, update rules or lessons, or promote durable decisions into memory.md.
---

# Context Handoff

## Goal

Preserve continuity with minimal overhead.
Avoid diary-style logs.
Write all Markdown content in English.

## Trigger and approval policy

- Auto-trigger is allowed when handoff-related intent is detected.
- Before any file edit, ask the user for explicit approval.
- Proceed only after a clear approval signal.
- If the user declines or does not approve, do not write files.

## Files

- `handoff.md`: active operational context
- `memory.md`: durable project memory only

## `handoff.md` structure

```md
# Operating Notes
## Rules
- ...

## Lessons Learned
- ...

## Keep in Mind
- ...

# Active Work
## Task Plan
- [ ] ...

## Progress
- YYYY-MM-DD HH:mm | DEC | decision delta | impact/next
- YYYY-MM-DD HH:mm | BLK | blocker delta | impact/next
- YYYY-MM-DD HH:mm | NXT | handoff delta | impact/next
- YYYY-MM-DD HH:mm | REV | revision delta | supersedes <timestamp or short id>
```

## Update modes

1. `update-note`
- Edit only `Rules`, `Lessons Learned`, or `Keep in Mind`.
- Keep each item short and action-oriented.

2. `log-progress`
- Append one or two lines in `Progress`.
- Use tags: `DEC`, `BLK`, `NXT`, `REV`.

3. `revise`
- Do not delete old progress lines.
- Add a `REV` line that explains what changed and what it supersedes.

4. `promote-memory`
- Move only durable decisions into `memory.md`.
- If not durable, keep it in `handoff.md` only.

## Memory promotion gate

Promote to `memory.md` only if all are true:

1. Expected to remain valid across at least two future tasks.
2. Changes defaults for product, architecture, operations, or policy.
3. Backed by implementation evidence, test evidence, or repeated incidents.
4. Contains no secrets.

## Style guardrails

- English only for all Markdown updates.
- Prefer one line per event; maximum two lines.
- No long narrative paragraphs in `Progress`.
- Keep edits minimal and reversible.
