import os from 'os';
import path from 'path';

import { readEnvFile } from './env.js';
import { ModelProvider, SearchPolicy } from './types.js';

// Read config values from .env (falls back to process.env).
// Secrets are NOT read here — they stay on disk and are loaded only
// where needed (container-runner.ts) to avoid leaking to child processes.
const envConfig = readEnvFile([
  'ASSISTANT_NAME',
  'ASSISTANT_HAS_OWN_NUMBER',
  'CONTEXT_PACK_ENABLED',
  'CONTEXT_PACK_NOMINAL_TOKEN_BUDGET',
  'CONTEXT_PACK_SAFETY_FACTOR',
  'CONTEXT_PACK_RECENT_TTL_DAYS',
  'DEFAULT_MODEL_PROVIDER',
  'DEFAULT_SEARCH_POLICY',
  'OAUTH_ONLY',
  'CODEX_HOME',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_ONLY',
]);

export const ASSISTANT_NAME =
  process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Andy';
export const ASSISTANT_HAS_OWN_NUMBER =
  (process.env.ASSISTANT_HAS_OWN_NUMBER || envConfig.ASSISTANT_HAS_OWN_NUMBER) === 'true';

function normalizeProvider(value: string | undefined): ModelProvider {
  return value?.toLowerCase() === 'claude' ? 'claude' : 'codex';
}

function normalizeSearchPolicy(value: string | undefined): SearchPolicy {
  const normalized = value?.toLowerCase();
  if (normalized === 'off' || normalized === 'on' || normalized === 'health_only') {
    return normalized;
  }
  return 'health_only';
}

export const DEFAULT_MODEL_PROVIDER = normalizeProvider(
  process.env.DEFAULT_MODEL_PROVIDER || envConfig.DEFAULT_MODEL_PROVIDER,
);
export const DEFAULT_SEARCH_POLICY = normalizeSearchPolicy(
  process.env.DEFAULT_SEARCH_POLICY || envConfig.DEFAULT_SEARCH_POLICY,
);
export const OAUTH_ONLY =
  (process.env.OAUTH_ONLY || envConfig.OAUTH_ONLY || 'true').toLowerCase() !== 'false';
export const POLL_INTERVAL = 2000;
export const SCHEDULER_POLL_INTERVAL = 60000;

// Absolute paths needed for container mounts
const PROJECT_ROOT = process.cwd();
const HOME_DIR = process.env.HOME || os.homedir();
export const CODEX_HOME = path.resolve(
  process.env.CODEX_HOME || envConfig.CODEX_HOME || path.join(HOME_DIR, '.codex'),
);

// Mount security: allowlist stored OUTSIDE project root, never mounted into containers
export const MOUNT_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'nanoclaw',
  'mount-allowlist.json',
);
export const STORE_DIR = path.resolve(PROJECT_ROOT, 'store');
export const GROUPS_DIR = path.resolve(PROJECT_ROOT, 'groups');
export const DATA_DIR = path.resolve(PROJECT_ROOT, 'data');
export const MAIN_GROUP_FOLDER = 'main';

export const CONTAINER_IMAGE =
  process.env.CONTAINER_IMAGE || 'nanoclaw-agent:latest';
export const CONTAINER_TIMEOUT = parseInt(
  process.env.CONTAINER_TIMEOUT || '1800000',
  10,
);
export const CONTAINER_MAX_OUTPUT_SIZE = parseInt(
  process.env.CONTAINER_MAX_OUTPUT_SIZE || '10485760',
  10,
); // 10MB default
export const IPC_POLL_INTERVAL = 1000;
export const IDLE_TIMEOUT = parseInt(process.env.IDLE_TIMEOUT || '1800000', 10); // 30min default — how long to keep container alive after last result
export const MAX_CONCURRENT_CONTAINERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_CONTAINERS || '5', 10) || 5,
);

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const TRIGGER_PATTERN = new RegExp(
  `^@${escapeRegex(ASSISTANT_NAME)}\\b`,
  'i',
);

// Timezone for scheduled tasks (cron expressions, etc.)
// Uses system timezone by default
export const TIMEZONE =
  process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;

// Telegram configuration
export const TELEGRAM_BOT_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN || envConfig.TELEGRAM_BOT_TOKEN || '';
export const TELEGRAM_ONLY =
  (process.env.TELEGRAM_ONLY || envConfig.TELEGRAM_ONLY || 'false').toLowerCase() === 'true';

// Context pack configuration
export const CONTEXT_PACK_ENABLED =
  (process.env.CONTEXT_PACK_ENABLED || envConfig.CONTEXT_PACK_ENABLED || 'true').toLowerCase() !== 'false';
export const CONTEXT_PACK_NOMINAL_TOKEN_BUDGET = parseInt(
  process.env.CONTEXT_PACK_NOMINAL_TOKEN_BUDGET || envConfig.CONTEXT_PACK_NOMINAL_TOKEN_BUDGET || '3000',
  10,
);
export const CONTEXT_PACK_SAFETY_FACTOR = Math.max(
  0.1,
  Math.min(
    1,
    parseFloat(
      process.env.CONTEXT_PACK_SAFETY_FACTOR || envConfig.CONTEXT_PACK_SAFETY_FACTOR || '0.7',
    ),
  ),
);
export const CONTEXT_PACK_RECENT_TTL_DAYS = Math.max(
  1,
  parseInt(
    process.env.CONTEXT_PACK_RECENT_TTL_DAYS || envConfig.CONTEXT_PACK_RECENT_TTL_DAYS || '14',
    10,
  ),
);
