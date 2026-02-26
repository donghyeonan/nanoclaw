/**
 * Step: verify — End-to-end health check of the full installation.
 * Replaces 09-verify.sh
 *
 * Uses better-sqlite3 primarily, with sqlite3 CLI fallback for local ABI mismatch cases.
 */
import { execSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';

import { STORE_DIR } from '../src/config.js';
import { hasCodexOAuthCredentials } from '../src/codex-auth.js';
import { readEnvFile } from '../src/env.js';
import { logger } from '../src/logger.js';
import {
  getPlatform,
  getServiceManager,
  hasSystemd,
  isRoot,
} from './platform.js';
import { emitStatus } from './status.js';

export async function run(_args: string[]): Promise<void> {
  const projectRoot = process.cwd();
  const platform = getPlatform();
  const homeDir = os.homedir();

  logger.info('Starting verification');

  // 1. Check service status
  let service = 'not_found';
  const mgr = getServiceManager();

  if (mgr === 'launchd') {
    try {
      const output = execSync('launchctl list', { encoding: 'utf-8' });
      if (output.includes('com.nanoclaw')) {
        // Check if it has a PID (actually running)
        const line = output.split('\n').find((l) => l.includes('com.nanoclaw'));
        if (line) {
          const pidField = line.trim().split(/\s+/)[0];
          service = pidField !== '-' && pidField ? 'running' : 'stopped';
        }
      }
    } catch {
      // launchctl not available
    }
  } else if (mgr === 'systemd') {
    const prefix = isRoot() ? 'systemctl' : 'systemctl --user';
    try {
      execSync(`${prefix} is-active nanoclaw`, { stdio: 'ignore' });
      service = 'running';
    } catch {
      try {
        const output = execSync(`${prefix} list-unit-files`, {
          encoding: 'utf-8',
        });
        if (output.includes('nanoclaw')) {
          service = 'stopped';
        }
      } catch {
        // systemctl not available
      }
    }
  } else {
    // Check for nohup PID file
    const pidFile = path.join(projectRoot, 'nanoclaw.pid');
    if (fs.existsSync(pidFile)) {
      try {
        const pid = fs.readFileSync(pidFile, 'utf-8').trim();
        if (pid) {
          execSync(`kill -0 ${pid}`, { stdio: 'ignore' });
          service = 'running';
        }
      } catch {
        service = 'stopped';
      }
    }
  }
  logger.info({ service }, 'Service status');

  // 2. Check container runtime
  let containerRuntime = 'none';
  try {
    execSync('command -v container', { stdio: 'ignore' });
    containerRuntime = 'apple-container';
  } catch {
    try {
      execSync('docker info', { stdio: 'ignore' });
      containerRuntime = 'docker';
    } catch {
      // No runtime
    }
  }

  // 3. Check credentials
  let credentials = 'missing';
  let hasClaudeOAuth = false;
  let hasAnthropicApiKey = false;
  const envConfig = readEnvFile([
    'CODEX_HOME',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_ONLY',
    'DEFAULT_MODEL_PROVIDER',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_API_KEY',
  ]);
  const telegramToken = process.env.TELEGRAM_BOT_TOKEN || envConfig.TELEGRAM_BOT_TOKEN || '';
  const telegramOnly =
    (process.env.TELEGRAM_ONLY || envConfig.TELEGRAM_ONLY || 'false').toLowerCase() === 'true';
  const defaultModelProvider =
    (process.env.DEFAULT_MODEL_PROVIDER || envConfig.DEFAULT_MODEL_PROVIDER || 'codex')
      .toLowerCase() === 'claude'
      ? 'claude'
      : 'codex';
  const telegramAuth = telegramToken ? 'configured' : 'missing';
  let codexHomeFromEnvFile: string | undefined;
  const envFile = path.join(projectRoot, '.env');
  if (fs.existsSync(envFile)) {
    const envContent = fs.readFileSync(envFile, 'utf-8');
    hasClaudeOAuth = Boolean(
      process.env.CLAUDE_CODE_OAUTH_TOKEN || envConfig.CLAUDE_CODE_OAUTH_TOKEN,
    );
    hasAnthropicApiKey = Boolean(
      process.env.ANTHROPIC_API_KEY || envConfig.ANTHROPIC_API_KEY,
    );
    const codexHomeMatch = envContent.match(/^CODEX_HOME=(.+)$/m);
    if (codexHomeMatch?.[1]) {
      codexHomeFromEnvFile = codexHomeMatch[1]
        .trim()
        .replace(/^['"]|['"]$/g, '');
    }
  }

  const codexHomeEnv = process.env.CODEX_HOME || codexHomeFromEnvFile || envConfig.CODEX_HOME;
  const codexHome =
    codexHomeEnv && codexHomeEnv.startsWith('~/')
      ? path.join(homeDir, codexHomeEnv.slice(2))
      : codexHomeEnv || path.join(homeDir, '.codex');
  const codexAuthPath = path.join(codexHome, 'auth.json');
  let hasCodexOAuth = false;
  if (fs.existsSync(codexAuthPath)) {
    try {
      const raw = fs.readFileSync(codexAuthPath, 'utf-8');
      hasCodexOAuth = hasCodexOAuthCredentials(raw);
    } catch {
      hasCodexOAuth = false;
    }
  }

  if (hasClaudeOAuth && hasCodexOAuth) {
    credentials = 'configured';
  } else if (hasCodexOAuth) {
    credentials = 'codex_oauth_only';
  } else if (hasClaudeOAuth) {
    credentials = 'claude_oauth_only';
  } else if (hasAnthropicApiKey) {
    credentials = 'api_key_only_ignored';
  }
  const credentialsOkForPrimary =
    defaultModelProvider === 'claude' ? hasClaudeOAuth : hasCodexOAuth;

  // 4. Check WhatsApp auth
  let whatsappAuth = 'not_found';
  const authDir = path.join(projectRoot, 'store', 'auth');
  if (fs.existsSync(authDir) && fs.readdirSync(authDir).length > 0) {
    whatsappAuth = 'authenticated';
  }

  // 5. Check registered groups (using better-sqlite3, not sqlite3 CLI)
  let registeredGroups = 0;
  let telegramRegisteredGroups = 0;
  const dbPath = path.join(STORE_DIR, 'messages.db');
  if (fs.existsSync(dbPath)) {
    try {
      const db = new Database(dbPath, { readonly: true });
      const row = db
        .prepare('SELECT COUNT(*) as count FROM registered_groups')
        .get() as { count: number };
      registeredGroups = row.count;
      const telegramRow = db.prepare(
        "SELECT COUNT(*) as count FROM registered_groups WHERE jid LIKE 'tg:%'",
      ).get() as { count: number };
      telegramRegisteredGroups = telegramRow.count;
      db.close();
    } catch (err) {
      logger.warn(
        { dbPath, err },
        'Failed to read registered_groups during verify',
      );
      try {
        const countOutput = execSync(
          `sqlite3 ${JSON.stringify(dbPath)} "SELECT COUNT(*) FROM registered_groups"`,
          { encoding: 'utf-8' },
        ).trim();
        const tgCountOutput = execSync(
          `sqlite3 ${JSON.stringify(dbPath)} "SELECT COUNT(*) FROM registered_groups WHERE jid LIKE 'tg:%'"`,
          { encoding: 'utf-8' },
        ).trim();
        registeredGroups = Number.parseInt(countOutput, 10) || 0;
        telegramRegisteredGroups = Number.parseInt(tgCountOutput, 10) || 0;
        logger.info(
          { registeredGroups, telegramRegisteredGroups },
          'Recovered registered_groups counts via sqlite3 fallback',
        );
      } catch (fallbackErr) {
        logger.warn(
          { dbPath, err: fallbackErr },
          'sqlite3 fallback also failed during verify',
        );
      }
    }
  }

  // 6. Check mount allowlist
  let mountAllowlist = 'missing';
  if (
    fs.existsSync(
      path.join(homeDir, '.config', 'nanoclaw', 'mount-allowlist.json'),
    )
  ) {
    mountAllowlist = 'configured';
  }

  // Determine overall status
  let status = 'failed';
  if (telegramOnly) {
    status =
      service === 'running' &&
      credentialsOkForPrimary &&
      telegramAuth === 'configured' &&
      telegramRegisteredGroups > 0
        ? 'success'
        : 'failed';
  } else {
    status =
      service === 'running' &&
      credentialsOkForPrimary &&
      whatsappAuth !== 'not_found' &&
      registeredGroups > 0
        ? 'success'
        : 'failed';
  }

  logger.info({ status }, 'Verification complete');

  emitStatus('VERIFY', {
    SERVICE: service,
    CONTAINER_RUNTIME: containerRuntime,
    CREDENTIALS: credentials,
    WHATSAPP_AUTH: whatsappAuth,
    DEFAULT_MODEL_PROVIDER: defaultModelProvider,
    TELEGRAM_ONLY: String(telegramOnly),
    TELEGRAM_AUTH: telegramAuth,
    REGISTERED_GROUPS: registeredGroups,
    TELEGRAM_REGISTERED_GROUPS: telegramRegisteredGroups,
    MOUNT_ALLOWLIST: mountAllowlist,
    STATUS: status,
    LOG: 'logs/setup.log',
  });

  if (status === 'failed') process.exit(1);
}
