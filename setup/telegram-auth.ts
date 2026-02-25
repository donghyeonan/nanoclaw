/**
 * Step: telegram-auth — Validate Telegram Bot API token.
 */
import { logger } from '../src/logger.js';
import { readEnvFile } from '../src/env.js';
import { emitStatus } from './status.js';

interface TelegramAuthArgs {
  token: string;
}

interface TelegramGetMeResponse {
  ok: boolean;
  result?: {
    id: number;
    username?: string;
    first_name?: string;
  };
  description?: string;
}

function parseArgs(args: string[]): TelegramAuthArgs {
  let token = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--token' && args[i + 1]) {
      token = args[i + 1];
      i++;
    }
  }
  return { token };
}

function resolveToken(parsed: TelegramAuthArgs): string {
  if (parsed.token) return parsed.token;
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN;
  const envFile = readEnvFile(['TELEGRAM_BOT_TOKEN']);
  return envFile.TELEGRAM_BOT_TOKEN || '';
}

function emitAuthStatus(
  authStatus: string,
  status: string,
  extra: Record<string, string> = {},
): void {
  emitStatus('AUTH_TELEGRAM', {
    AUTH_STATUS: authStatus,
    ...extra,
    STATUS: status,
    LOG: 'logs/setup.log',
  });
}

async function verifyToken(
  token: string,
): Promise<{ ok: boolean; botId?: number; botUsername?: string; error?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, error: `http_${response.status}` };
    }

    const payload = (await response.json()) as TelegramGetMeResponse;
    if (!payload.ok || !payload.result) {
      return {
        ok: false,
        error: payload.description || 'invalid_bot_token',
      };
    }

    return {
      ok: true,
      botId: payload.result.id,
      botUsername: payload.result.username || '',
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ok: false, error: 'request_timeout' };
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function run(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  const token = resolveToken(parsed);

  if (!token) {
    emitAuthStatus('failed', 'failed', { ERROR: 'missing_bot_token' });
    process.exit(4);
  }

  logger.info('Validating Telegram bot token');
  const result = await verifyToken(token);

  if (!result.ok) {
    emitAuthStatus('failed', 'failed', {
      ERROR: result.error || 'telegram_auth_failed',
    });
    process.exit(1);
  }

  emitAuthStatus('authenticated', 'success', {
    BOT_ID: String(result.botId || ''),
    BOT_USERNAME: result.botUsername || '',
  });
}
