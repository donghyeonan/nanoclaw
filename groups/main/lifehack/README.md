# LifeHack Coach v1

This directory contains the operational assets for NanoClaw LifeHack Coach v1.

## Scope

- Exercise + sleep dual loop
- Guided 2-touch automation (08:00 morning, 21:30 evening)
- Fixed +5kg progression with form and recovery gates
- Hybrid input style (structured commands + free text completion)

## File Map

- `profile.json`: user profile and coaching defaults
- `training_plan.json`: weekly split, lift rules, progression logic
- `state.json`: current load states, streaks, sleep rolling status
- `logs/checkins.ndjson`: canonical input logs
- `prompts/morning-guided-2touch.txt`: scheduled morning prompt
- `prompts/evening-guided-2touch.txt`: scheduled evening prompt
- `prompts/context-pack-daily-rollup.txt`: scheduled daily context-pack compaction
- `prompts/context-pack-weekly-rollup.txt`: scheduled weekly context-pack rollup
- `reports/`: weekly review outputs
- `../context-pack/`: compact long-context layers consumed at runtime

## Command Contract (plain text only)

Use these commands in main chat (do not use slash commands):

```text
LH morning sleep_h=6.8 sleep_q=3 soreness=2 readiness=4 water_ml=1800 sleep_posture=left
LH workout lift=bench_press load=80 sets=3 reps=6,6,5 rir=1 form=4 pain=0
LH evening caffeine_cutoff=15:00 stress=3 winddown=done water_ml=2200 sugar_g=22 sodium_mg=1800 sit_breaks=6 sleep_posture=supine
LH plan
LH review week
LH context status
LH context refresh
```

Optional lifestyle fields (`water_ml`, `sugar_g`, `sodium_mg`, `sit_breaks`, `sleep_posture`) are non-blocking. Record when present; skip when absent.

## Task Installation

Install two guided tasks by writing IPC schedule requests:

```bash
npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>"
```

Dry-run mode:

```bash
npm run lifehack:install-tasks -- --jid "tg:<CHAT_ID>" --dry-run
```
