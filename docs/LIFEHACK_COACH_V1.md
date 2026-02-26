# LifeHack Coach v1 (Exercise + Sleep Dual)

This runbook configures NanoClaw as a guided life coach loop with two daily check-ins.

## Scope

- Exercise + sleep dual coaching loop
- Guided automation: morning (08:00) and evening (21:30)
- Fixed +5kg progression with readiness gates
- Hybrid input: free text + canonical command completion

## Command Contract (plain text)

```text
LH morning sleep_h=6.8 sleep_q=3 soreness=2 readiness=4 water_ml=1800 sleep_posture=left
LH workout lift=bench_press load=80 sets=3 reps=6,6,5 rir=1 form=4 pain=0
LH evening caffeine_cutoff=15:00 stress=3 winddown=done water_ml=2200 sugar_g=22 sodium_mg=1800 sit_breaks=6 sleep_posture=supine
LH plan
LH review week
```

Optional lifestyle fields (`water_ml`, `sugar_g`, `sodium_mg`, `sit_breaks`, `sleep_posture`) are non-blocking. Record when present; skip when absent.

## Files

Main assets are stored at `groups/main/lifehack/`:

- `profile.json`
- `training_plan.json`
- `state.json`
- `logs/checkins.ndjson`
- `prompts/morning-guided-2touch.txt`
- `prompts/evening-guided-2touch.txt`
- `prompts/context-pack-daily-rollup.txt`
- `prompts/context-pack-weekly-rollup.txt`
- `reports/`

Context Pack assets are stored at `groups/main/context-pack/`:

- `principles.md` (advisory)
- `state.json` (authoritative)
- `recent.ndjson` (authoritative)
- `evidence-index.json` (authoritative)

## Install Scheduled Tasks

Write IPC schedule requests for:
- morning/evening guided coaching
- daily/weekly context-pack compaction

```bash
npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>"
```

Dry run:

```bash
npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>" --dry-run
```

Optional cron overrides:

```bash
npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>" --morning-cron "0 8 * * *" --evening-cron "30 21 * * *" --context-pack-daily-cron "15 2 * * *" --context-pack-weekly-cron "45 21 * * 0"
```

## Notes

- The installer writes JSON files into `data/ipc/main/tasks/`.
- NanoClaw service must be running for IPC watcher consumption.
- Do not use slash commands for this flow.
- Weekly review file is generated on Sunday evening as `reports/weekly-YYYY-WW.md`.
- Context-pack can be inspected/refreshed via plain text commands:
  - `LH context status`
  - `LH context refresh`

## Context Pack Env Flags

Set in `.env` (defaults shown):

```bash
CONTEXT_PACK_ENABLED=true
CONTEXT_PACK_NOMINAL_TOKEN_BUDGET=1400
CONTEXT_PACK_SAFETY_FACTOR=0.7
CONTEXT_PACK_RECENT_TTL_DAYS=14
```
