import { describe, expect, it } from 'vitest';

import {
  _detectHealthNudgeTopic,
  _maybeNudgeForTest,
  _parseHealthNudgeCooldownState,
} from './index.js';

describe('conversational micro-nudge', () => {
  it('does not emit nudge for unrelated casual message', () => {
    const nudge = _maybeNudgeForTest({
      latestUserText: '오늘 날씨 좋네',
      chatJid: 'tg:1',
      now: new Date('2026-02-26T10:00:00.000Z'),
      cooldownState: {},
    });

    expect(nudge).toBeNull();
  });

  it('emits sleep nudge for late caffeine topic', () => {
    const nudge = _maybeNudgeForTest({
      latestUserText: '오늘 커피를 늦게 마셨어서 잠이 안 와',
      chatJid: 'tg:1',
      now: new Date('2026-02-26T10:00:00.000Z'),
      cooldownState: {},
    });

    expect(nudge?.topic).toBe('sleep');
    expect(nudge?.line.length).toBeGreaterThan(0);
  });

  it('suppresses same topic within 48h cooldown', () => {
    const nudge = _maybeNudgeForTest({
      latestUserText: '카페인 때문에 잠이 안 와',
      chatJid: 'tg:1',
      now: new Date('2026-02-26T10:00:00.000Z'),
      cooldownState: {
        sleep: '2026-02-25T12:00:00.000Z',
      },
    });

    expect(nudge).toBeNull();
  });

  it('uses priority when multiple topics are present', () => {
    const topic = _detectHealthNudgeTopic('야식 먹고 허리도 뻐근해');
    expect(topic).toBe('sleep');
  });

  it('returns parseOk=false for malformed cooldown json', () => {
    const parsed = _parseHealthNudgeCooldownState('{bad json');
    expect(parsed.parseOk).toBe(false);
    expect(parsed.state).toEqual({});
  });
});
