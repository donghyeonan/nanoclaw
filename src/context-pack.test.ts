import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildContextPackAtGroupDir,
  refreshContextPackAtGroupDir,
} from './context-pack.js';

const TEST_NOW = new Date('2026-02-25T12:00:00.000Z');

function makeGroupDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-context-pack-'));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function writeText(filePath: string, value: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, value, 'utf-8');
}

const createdDirs: string[] = [];

afterEach(() => {
  for (const dir of createdDirs.splice(0, createdDirs.length)) {
    cleanupDir(dir);
  }
});

describe('context-pack', () => {
  it('initializes files and enforces total budget', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    const result = buildContextPackAtGroupDir(groupDir, 'hello', {
      enabled: true,
      nominalTokenBudget: 200,
      safetyFactor: 0.7,
      recentTtlDays: 14,
      now: TEST_NOW,
    });

    expect(result.enabled).toBe(true);
    expect(result.context).toContain('<context_pack>');
    expect(result.usedChars).toBeLessThanOrEqual(result.budgetChars);
    expect(fs.existsSync(path.join(groupDir, 'context-pack', 'principles.md'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'context-pack', 'state.json'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'context-pack', 'recent.ndjson'))).toBe(true);
    expect(fs.existsSync(path.join(groupDir, 'context-pack', 'evidence-index.json'))).toBe(true);
  });

  it('omits invalid state layer when no valid snapshot exists', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    const contextDir = path.join(groupDir, 'context-pack');
    writeText(path.join(contextDir, 'principles.md'), '# Rules\n- Keep it short\n');
    writeText(path.join(contextDir, 'state.json'), '{invalid json');
    writeText(path.join(contextDir, 'recent.ndjson'), '');
    writeJson(path.join(contextDir, 'evidence-index.json'), {
      version: 'context-pack-v1',
      generation_id: 'g-1',
      updated_at: TEST_NOW.toISOString(),
      items: [],
    });

    const result = buildContextPackAtGroupDir(groupDir, 'LH workout lift=bench', {
      enabled: true,
      nominalTokenBudget: 300,
      safetyFactor: 0.7,
      recentTtlDays: 14,
      now: TEST_NOW,
    });

    expect(result.stateValid).toBe(false);
    expect(result.layerChars.state).toBe(0);
    expect(result.diagnostics.some((line) => line.includes('state'))).toBe(true);
  });

  it('skips malformed recent lines and keeps valid lines', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    refreshContextPackAtGroupDir(groupDir, { now: TEST_NOW });
    const recentPath = path.join(groupDir, 'context-pack', 'recent.ndjson');
    writeText(
      recentPath,
      [
        '{bad json',
        JSON.stringify({
          ts: TEST_NOW.toISOString(),
          tag: 'NXT',
          domain: 'training',
          summary: 'bench session hold',
          impact: 'maintain load and review form',
          source_ref: 'test',
          ttl_days: 14,
        }),
      ].join('\n'),
    );

    const result = buildContextPackAtGroupDir(groupDir, 'LH workout lift=bench', {
      enabled: true,
      nominalTokenBudget: 300,
      safetyFactor: 0.7,
      recentTtlDays: 14,
      now: TEST_NOW,
    });

    expect(result.layerText.recent).toContain('bench session hold');
    expect(result.diagnostics.some((line) => line.includes('malformed line'))).toBe(true);
  });

  it('prioritizes workout-relevant recent entries under tight budget', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    const contextDir = path.join(groupDir, 'context-pack');
    writeText(path.join(contextDir, 'principles.md'), '# Rules\n- Prioritize form.\n');
    writeJson(path.join(contextDir, 'state.json'), {
      version: 'context-pack-v1',
      generation_id: 'gen-1',
      updated_at: TEST_NOW.toISOString(),
      shadow_mode_active: false,
      sleep_rolling: {
        avg_hours: null,
        avg_quality: null,
        recovery_flag: false,
        window_days: 7,
      },
      lifts: {},
      last_prescription: {
        date: null,
        session: null,
        decisions: [],
      },
    });
    writeJson(path.join(contextDir, 'evidence-index.json'), {
      version: 'context-pack-v1',
      generation_id: 'gen-2',
      updated_at: TEST_NOW.toISOString(),
      items: [],
    });
    writeText(
      path.join(contextDir, 'recent.ndjson'),
      [
        JSON.stringify({
          ts: '2026-02-24T08:00:00.000Z',
          tag: 'NXT',
          domain: 'sleep',
          summary: 'sleep note '.repeat(15),
          impact: 'recover',
          source_ref: 't:1',
          ttl_days: 14,
        }),
        JSON.stringify({
          ts: '2026-02-25T08:00:00.000Z',
          tag: 'DEC',
          domain: 'training',
          summary: 'bench form and pain check before load increase',
          impact: 'hold if form < 4',
          source_ref: 't:2',
          ttl_days: 14,
        }),
      ].join('\n'),
    );

    const result = buildContextPackAtGroupDir(groupDir, 'LH workout lift=bench', {
      enabled: true,
      nominalTokenBudget: 200,
      safetyFactor: 0.7,
      recentTtlDays: 14,
      now: TEST_NOW,
    });

    expect(result.layerText.recent).toContain('bench form and pain check');
    expect(result.layerText.recent).not.toContain('sleep note');
  });

  it('refresh rebuilds state, recent, and evidence from lifehack sources', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    const lifehackDir = path.join(groupDir, 'lifehack');
    writeJson(path.join(lifehackDir, 'state.json'), {
      shadow_mode_active: true,
      sleep_rolling: {
        avg_hours: 6.5,
        avg_quality: 3,
        recovery_flag: false,
        window_days: 7,
      },
      lifts: {
        bench_press: {
          current_load_kg: 80,
          pass_streak: 1,
          fail_streak: 0,
          last_decision: 'hold',
          last_reason: 'form review',
        },
      },
      last_prescription: {
        date: '2026-02-25T00:00:00.000Z',
        session: 'A1',
        decisions: ['hold bench'],
      },
    });
    writeJson(path.join(lifehackDir, 'training_plan.json'), {
      visual_links: {
        bench_press: ['https://pubmed.ncbi.nlm.nih.gov/38974522/'],
      },
    });
    writeText(
      path.join(lifehackDir, 'logs', 'checkins.ndjson'),
      `${JSON.stringify({
        timestamp: '2026-02-25T08:00:00.000Z',
        type: 'workout',
        summary: 'bench session',
        impact: 'hold',
        source: 'log',
        url: 'https://example.com/bench-form',
      })}\n`,
    );

    const refresh = refreshContextPackAtGroupDir(groupDir, { now: TEST_NOW });

    expect(refresh.stateWritten).toBe(true);
    expect(refresh.recentWritten).toBe(true);
    expect(refresh.evidenceWritten).toBe(true);
    expect(refresh.recentCount).toBeGreaterThanOrEqual(1);
    expect(refresh.evidenceCount).toBeGreaterThanOrEqual(1);

    const stateRaw = fs.readFileSync(path.join(groupDir, 'context-pack', 'state.json'), 'utf-8');
    const state = JSON.parse(stateRaw) as { generation_id?: string; updated_at?: string };
    expect(typeof state.generation_id).toBe('string');
    expect(typeof state.updated_at).toBe('string');
  });

  it('classifies lifestyle nutrition and posture keys into recovery domain', () => {
    const groupDir = makeGroupDir();
    createdDirs.push(groupDir);

    const lifehackDir = path.join(groupDir, 'lifehack');
    writeText(
      path.join(lifehackDir, 'logs', 'checkins.ndjson'),
      `${JSON.stringify({
        timestamp: '2026-02-25T21:30:00.000Z',
        type: 'evening',
        water_ml: 2200,
        sugar_g: 25,
        sodium_mg: 1800,
        sit_breaks: 6,
      })}\n`,
    );

    refreshContextPackAtGroupDir(groupDir, { now: TEST_NOW });

    const recentRaw = fs.readFileSync(path.join(groupDir, 'context-pack', 'recent.ndjson'), 'utf-8');
    const lines = recentRaw.split('\n').map((line) => line.trim()).filter(Boolean);
    const parsed = lines.map((line) => JSON.parse(line) as { domain?: string });

    expect(parsed.some((entry) => entry.domain === 'recovery')).toBe(true);
  });
});
