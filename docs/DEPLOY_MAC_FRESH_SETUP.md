# Deploy to Another Mac Server (Fresh Setup)

This runbook is for moving NanoClaw from a development Mac to a different Mac server using **Fresh Setup** (no state migration).

## Summary

- Strategy: development Mac does `commit/push`, server Mac does `clone + setup + auth + service`.
- Runtime: use Docker on server.
- Critical cutover rule: stop the old instance before starting the new one with the same Telegram bot token (or the same WhatsApp account in mixed mode).

## 1. Development Mac: branch, commit, push

1. Create release branch:

```bash
git checkout -b codex/nanobot-oauth-dual-runtime
```

2. Check changes:

```bash
git status
```

3. Commit required files:

```bash
git add src container/agent-runner/src/index.ts setup docs reference
git commit -m "feat: codex-primary oauth-only runtime with evidence tracing and fallback flow"
```

4. Push branch:

```bash
git push -u origin codex/nanobot-oauth-dual-runtime
```

5. Decide deployment branch policy:
- Recommended: merge PR and deploy from `main`.
- Fast validation: deploy directly from the feature branch.

## 2. Server Mac: pre-cutover preparation

1. Verify required tools:

```bash
node -v
docker info
codex --version
```

2. Clone and checkout:

```bash
git clone <YOUR_FORK_URL> healthclaw
cd healthclaw
git checkout main
```

3. Install dependencies:

```bash
npm ci
```

4. Create `.env`:

```bash
cat > .env <<'EOF_ENV'
ASSISTANT_NAME=Andy
DEFAULT_MODEL_PROVIDER=codex
DEFAULT_SEARCH_POLICY=health_only
OAUTH_ONLY=true
CODEX_HOME=/Users/<SERVER_USER>/.codex
CLAUDE_CODE_OAUTH_TOKEN=<YOUR_CLAUDE_OAUTH_TOKEN>
TELEGRAM_BOT_TOKEN=<YOUR_TELEGRAM_BOT_TOKEN>
TELEGRAM_ONLY=true
EOF_ENV
chmod 600 .env
```

5. Login Codex OAuth:

```bash
codex login
```

6. Preflight setup checks:

```bash
npm run setup -- --step environment
npm run setup -- --step container -- --runtime docker
```

## 3. Cutover (Telegram-only, minimize downtime)

1. Stop old Mac instance first:

```bash
launchctl unload ~/Library/LaunchAgents/com.nanoclaw.plist || true
```

2. Validate Telegram bot token:

```bash
npm run setup -- --step telegram-auth
```

3. Get main chat ID from Telegram:

- Open your bot and send `/chatid`.
- Use the returned value in `tg:<chat_id>` format.
- If you use group chats, disable BotFather **Group Privacy** so the bot can read non-command messages.

4. Register main channel:

```bash
npm run setup -- --step register -- \
  --jid "tg:<CHAT_ID_FROM_/chatid>" \
  --name "Main" \
  --trigger "@Andy" \
  --folder "main" \
  --no-trigger-required \
  --assistant-name "Andy"
```

5. Set up and start service:

```bash
npm run setup -- --step service
npm run setup -- --step verify
```

## 4. Verify operations

1. Service status:

```bash
launchctl list | grep com.nanoclaw
```

2. Logs:

```bash
tail -f logs/nanoclaw.log
tail -f logs/nanoclaw.error.log
```

3. Smoke tests:
- Send a normal message in Telegram main chat and verify response.
- Force/observe Codex failure path and verify fallback approval flow.
- Ask for evidence (`source`, `pmid`, `references`) and verify latest evidence retrieval.

## 5. Ongoing server update routine

1. Update code:

```bash
cd healthclaw
git fetch origin
git checkout main
git pull --ff-only
npm ci
npm run build
```

2. Restart service:

```bash
launchctl kickstart -k gui/$(id -u)/com.nanoclaw
```

3. Re-verify:

```bash
npm run setup -- --step verify
```

## 6. Rollback plan

1. Roll back to known good commit/tag:

```bash
git checkout <LAST_KNOWN_GOOD_TAG_OR_SHA>
npm ci
npm run build
launchctl kickstart -k gui/$(id -u)/com.nanoclaw
```

2. If still failing, restart old Mac service:

```bash
launchctl load ~/Library/LaunchAgents/com.nanoclaw.plist
```

## Required settings and behavior

- `.env` keys:
  - `DEFAULT_MODEL_PROVIDER=codex`
  - `DEFAULT_SEARCH_POLICY=health_only`
  - `OAUTH_ONLY=true`
  - `CODEX_HOME`
  - `CLAUDE_CODE_OAUTH_TOKEN`
  - `TELEGRAM_BOT_TOKEN`
  - `TELEGRAM_ONLY=true` (for Telegram-only deployment)
- API-key authentication paths are operationally ignored in OAuth-only mode.
- Keep `reference/*.md` in Git so evidence context works on server.

## Assumptions

- Deployment mode: Fresh Setup.
- Server OS: macOS (launchd).
- Runtime: Docker.
- Server can access Git remote and npm registry.
