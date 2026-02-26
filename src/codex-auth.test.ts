import { describe, expect, it } from 'vitest';

import { hasCodexOAuthCredentials, validateCodexAuthJson } from './codex-auth.js';

describe('codex auth validation', () => {
  it('accepts legacy auth_mode=chatgpt format', () => {
    const raw = JSON.stringify({ auth_mode: 'chatgpt' });
    expect(hasCodexOAuthCredentials(raw)).toBe(true);
  });

  it('accepts token bundle format without auth_mode', () => {
    const raw = JSON.stringify({
      tokens: {
        id_token: 'id-token',
        access_token: 'access-token',
      },
    });
    expect(hasCodexOAuthCredentials(raw)).toBe(true);
  });

  it('rejects missing auth indicators', () => {
    const result = validateCodexAuthJson(JSON.stringify({ OPENAI_API_KEY: null }));
    expect(result.ok).toBe(false);
    expect(result.message).toContain('missing both auth_mode and OAuth token bundle');
  });
});
