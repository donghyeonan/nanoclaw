# AGENTS.md (HealthClaw)

This file defines how coding agents should work in this repository.

## 1) Memory Protocol (Required)

1. At the start of each task, read `memory.md`.
2. Treat `memory.md` as durable project context (decisions, constraints, operating defaults).
3. If new durable decisions are made, update `memory.md` before finishing.
4. Never store secrets in `memory.md` (tokens, passwords, private keys, personal identifiers).

## 2) Coding Philosophy (Karpathy-style: clarity first)

1. Clarity over cleverness.
2. Simple over complex.
3. Explicit over implicit.
4. Readability over micro-optimizations (unless profiling proves otherwise).
5. Small, composable functions over monolithic logic.
6. Make invalid states hard to represent.
7. Remove dead code and unnecessary abstractions.
8. Keep diffs focused and minimal.

## 3) Clean Code Rules

1. Use descriptive names (variables, functions, types).
2. One function should do one thing well.
3. Avoid magic numbers; use named constants.
4. Handle errors explicitly with actionable messages.
5. Keep branching shallow; prefer guard clauses.
6. Add comments only when they explain intent/tradeoff, not obvious mechanics.
7. Preserve backward compatibility unless explicitly approved to break it.

## 4) Implementation Discipline

1. Confirm current behavior from code before changing it.
2. State assumptions in PR/commit notes.
3. Add or update tests for behavior changes.
4. Do not silently change security or auth behavior.
5. For health/medical guidance features, require evidence traceability.

## 5) Operational Safety

1. Prefer reversible changes.
2. Do not run destructive commands unless explicitly requested.
3. Keep deployment steps deterministic and documented.

