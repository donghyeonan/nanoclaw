export interface CodexOAuthValidation {
  ok: boolean;
  message?: string;
}

interface CodexAuthJson {
  auth_mode?: string;
  OPENAI_API_KEY?: string | null;
  tokens?: {
    id_token?: unknown;
    access_token?: unknown;
    refresh_token?: unknown;
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasTokenBundle(tokens: CodexAuthJson['tokens']): boolean {
  if (!tokens || typeof tokens !== 'object') return false;
  return (
    isNonEmptyString(tokens.id_token) ||
    isNonEmptyString(tokens.access_token) ||
    isNonEmptyString(tokens.refresh_token)
  );
}

export function validateCodexAuthJson(raw: string): CodexOAuthValidation {
  let parsed: CodexAuthJson;
  try {
    parsed = JSON.parse(raw) as CodexAuthJson;
  } catch (err) {
    return {
      ok: false,
      message: `Failed to parse Codex auth.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isNonEmptyString(parsed.auth_mode)) {
    if (parsed.auth_mode === 'chatgpt') return { ok: true };
    return {
      ok: false,
      message: `Codex auth_mode=${parsed.auth_mode} is not allowed. OAuth-only policy requires auth_mode=chatgpt.`,
    };
  }

  // Newer Codex auth format may omit auth_mode and provide an OAuth token bundle.
  if (hasTokenBundle(parsed.tokens)) {
    return { ok: true };
  }

  return {
    ok: false,
    message: 'Codex auth.json is missing both auth_mode and OAuth token bundle. Run "codex login" first.',
  };
}

export function hasCodexOAuthCredentials(raw: string): boolean {
  return validateCodexAuthJson(raw).ok;
}
