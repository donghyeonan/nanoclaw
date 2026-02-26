import fs from 'fs';
import path from 'path';

import {
  CONTEXT_PACK_ENABLED,
  CONTEXT_PACK_NOMINAL_TOKEN_BUDGET,
  CONTEXT_PACK_RECENT_TTL_DAYS,
  CONTEXT_PACK_SAFETY_FACTOR,
} from './config.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { logger } from './logger.js';

type ContextIntent = 'sleep' | 'workout' | 'evidence' | 'general';

const CONTEXT_PACK_VERSION = 'context-pack-v1';
const EVIDENCE_SOFT_TTL_DAYS = 90;
const MAX_RECENT_ENTRIES = 120;
const MAX_EVIDENCE_ITEMS = 80;
const BASE_CHAR_BUDGET = 3920;

const DEFAULT_PRINCIPLES = [
  '# Rules',
  '- Prioritize form and safety over load progression.',
  '- Use evidence-backed guidance and mention uncertainty when needed.',
  '- Keep recommendations concise and actionable.',
  '',
  '# Learned',
  '- Missing or invalid state requires conservative decisions.',
  '',
  '# Keep In Mind',
  '- JSON layers are authoritative. Markdown is advisory.',
  '- Keep raw logs immutable; compact views can be regenerated.',
].join('\n');

interface SleepDailyEntry {
  date: string;
  hours: number;
  quality: number;
}

interface ExerciseSetEntry {
  reps: number;
  kg: number;
  rir: number;
}

interface ExerciseLogEntry {
  date: string;
  session: string;
  lift_id: string;
  sets: ExerciseSetEntry[];
  form_score: number;
}

interface ContextPackState {
  version: string;
  generation_id: string;
  updated_at: string;
  shadow_mode_active: boolean;
  sleep_rolling: {
    avg_hours: number | null;
    avg_quality: number | null;
    recovery_flag: boolean;
    window_days: number;
  };
  sleep_daily_log: SleepDailyEntry[];
  sleep_debt_hours: number;
  last_completed_session: {
    date: string | null;
    session_id: string | null;
  };
  exercise_log: ExerciseLogEntry[];
  lifts: Record<string, {
    current_load_kg: number | null;
    pass_streak: number;
    fail_streak: number;
    last_decision: string;
    last_reason: string;
    last_updated_at: string | null;
  }>;
  last_prescription: {
    date: string | null;
    session: string | null;
    decisions: string[];
  };
}

interface ContextRecentEntry {
  ts: string;
  tag: 'DEC' | 'BLK' | 'NXT' | 'REV';
  domain: 'sleep' | 'training' | 'recovery' | 'system';
  summary: string;
  impact: string;
  source_ref: string;
  ttl_days: number;
}

interface ContextEvidenceItem {
  id: string;
  topic: string;
  title: string;
  url: string;
  pmid: string;
  source: string;
  published_at: string | null;
  last_used_at: string | null;
  last_verified_at: string;
  validity: 'verified' | 'unverified' | 'stale';
  quality_tier: 'A' | 'B' | 'C';
}

interface ContextEvidenceIndex {
  version: string;
  generation_id: string;
  updated_at: string;
  items: ContextEvidenceItem[];
}

interface ContextPackPaths {
  groupDir: string;
  lifehackDir: string;
  contextDir: string;
  principlesPath: string;
  statePath: string;
  recentPath: string;
  evidencePath: string;
}

interface LayerCaps {
  total: number;
  principles: number;
  state: number;
  recent: number;
  evidence: number;
}

export interface BuildContextPackOptions {
  enabled?: boolean;
  nominalTokenBudget?: number;
  safetyFactor?: number;
  recentTtlDays?: number;
  now?: Date;
}

export interface ContextPackBuildResult {
  enabled: boolean;
  context: string;
  diagnostics: string[];
  stateValid: boolean;
  usedChars: number;
  budgetChars: number;
  layerChars: {
    principles: number;
    state: number;
    recent: number;
    evidence: number;
  };
  layerText: {
    principles: string;
    state: string;
    recent: string;
    evidence: string;
  };
}

export interface ContextPackRefreshResult {
  stateWritten: boolean;
  recentWritten: boolean;
  evidenceWritten: boolean;
  generationId: string;
  diagnostics: string[];
  recentCount: number;
  evidenceCount: number;
}

interface StatusOptions extends BuildContextPackOptions {
  prompt?: string;
}

export interface ContextPackStatus {
  enabled: boolean;
  budgetChars: number;
  usedChars: number;
  stateValid: boolean;
  layerChars: {
    principles: number;
    state: number;
    recent: number;
    evidence: number;
  };
  files: Array<{ file: string; updatedAt: string | null; bytes: number }>;
  diagnostics: string[];
}

function nowIso(now = new Date()): string {
  return now.toISOString();
}

function generationId(now = new Date()): string {
  return `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`;
}

function toIsoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function resolvePaths(groupFolder: string): ContextPackPaths {
  const groupDir = resolveGroupFolderPath(groupFolder);
  const lifehackDir = path.join(groupDir, 'lifehack');
  const contextDir = path.join(groupDir, 'context-pack');
  return {
    groupDir,
    lifehackDir,
    contextDir,
    principlesPath: path.join(contextDir, 'principles.md'),
    statePath: path.join(contextDir, 'state.json'),
    recentPath: path.join(contextDir, 'recent.ndjson'),
    evidencePath: path.join(contextDir, 'evidence-index.json'),
  };
}

function getBuildOptions(options?: BuildContextPackOptions): Required<BuildContextPackOptions> {
  return {
    enabled: options?.enabled ?? CONTEXT_PACK_ENABLED,
    nominalTokenBudget: options?.nominalTokenBudget ?? CONTEXT_PACK_NOMINAL_TOKEN_BUDGET,
    safetyFactor: options?.safetyFactor ?? CONTEXT_PACK_SAFETY_FACTOR,
    recentTtlDays: options?.recentTtlDays ?? CONTEXT_PACK_RECENT_TTL_DAYS,
    now: options?.now ?? new Date(),
  };
}

// Intent-driven budget profiles: allocate more budget to layers that matter
// for the current query type. Each value is a fraction of total budget.
const BUDGET_PROFILES: Record<ContextIntent, { p: number; s: number; r: number; e: number }> = {
  // Workout: heavy on state (lift streaks, load) and recent (last sessions)
  workout:  { p: 0.08, s: 0.38, r: 0.32, e: 0.22 },
  // Sleep: heavy on recent (multi-day trend) and evidence
  sleep:    { p: 0.08, s: 0.22, r: 0.40, e: 0.30 },
  // Evidence request: maximize evidence layer
  evidence: { p: 0.05, s: 0.08, r: 0.12, e: 0.75 },
  // General: balanced allocation
  general:  { p: 0.14, s: 0.32, r: 0.32, e: 0.22 },
};

function toLayerCaps(nominalTokenBudget: number, safetyFactor: number, intent: ContextIntent = 'general'): LayerCaps {
  const nominalChars = Math.max(0, Math.floor(nominalTokenBudget * 4));
  const total = Math.max(200, Math.floor(nominalChars * Math.max(0.1, Math.min(1, safetyFactor))));
  const profile = BUDGET_PROFILES[intent];
  const principles = Math.max(80, Math.floor(profile.p * total));
  const state = Math.max(120, Math.floor(profile.s * total));
  const recent = Math.max(120, Math.floor(profile.r * total));
  const evidence = Math.max(80, Math.floor(profile.e * total));
  return { total, principles, state, recent, evidence };
}

function writeTextAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  const fd = fs.openSync(tmpPath, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function safeReadText(filePath: string): string | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    logger.warn({ filePath, err }, 'Failed to read file');
    return undefined;
  }
}

function parseJsonWithBackup<T>(
  filePath: string,
  validate: (value: unknown) => value is T,
  diagnostics: string[],
  layerName: string,
): T | undefined {
  const parse = (target: string): T | undefined => {
    const text = safeReadText(target);
    if (!text) return undefined;
    try {
      const parsed = JSON.parse(text);
      if (!validate(parsed)) {
        diagnostics.push(`${layerName}: invalid schema (${path.basename(target)})`);
        return undefined;
      }
      return parsed;
    } catch (err) {
      diagnostics.push(
        `${layerName}: parse failed (${path.basename(target)}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
  };

  const primary = parse(filePath);
  if (primary) return primary;
  const backup = parse(`${filePath}.bak`);
  if (backup) {
    diagnostics.push(`${layerName}: using backup snapshot`);
  }
  return backup;
}

function clampText(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return text.slice(0, cap).replace(/\s+\S*$/, '').trim();
}

function normalizeTag(value: unknown): ContextRecentEntry['tag'] {
  if (value === 'DEC' || value === 'BLK' || value === 'NXT' || value === 'REV') {
    return value;
  }
  return 'NXT';
}

function normalizeDomain(value: unknown): ContextRecentEntry['domain'] {
  if (value === 'sleep' || value === 'training' || value === 'recovery' || value === 'system') {
    return value;
  }
  return 'system';
}

function looksLikeRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validateContextState(value: unknown): value is ContextPackState {
  if (!looksLikeRecord(value)) return false;
  if (value.version !== CONTEXT_PACK_VERSION) return false;
  if (typeof value.generation_id !== 'string' || typeof value.updated_at !== 'string') return false;
  if (!looksLikeRecord(value.sleep_rolling)) return false;
  if (!looksLikeRecord(value.lifts)) return false;
  if (!looksLikeRecord(value.last_prescription)) return false;
  return true;
}

function validateEvidenceIndex(value: unknown): value is ContextEvidenceIndex {
  if (!looksLikeRecord(value)) return false;
  if (value.version !== CONTEXT_PACK_VERSION) return false;
  if (typeof value.generation_id !== 'string' || typeof value.updated_at !== 'string') return false;
  if (!Array.isArray(value.items)) return false;
  return true;
}

function defaultContextState(now: Date): ContextPackState {
  return {
    version: CONTEXT_PACK_VERSION,
    generation_id: generationId(now),
    updated_at: nowIso(now),
    shadow_mode_active: false,
    sleep_rolling: {
      avg_hours: null,
      avg_quality: null,
      recovery_flag: false,
      window_days: 7,
    },
    sleep_daily_log: [],
    sleep_debt_hours: 0,
    last_completed_session: {
      date: null,
      session_id: null,
    },
    exercise_log: [],
    lifts: {},
    last_prescription: {
      date: null,
      session: null,
      decisions: [],
    },
  };
}

function defaultEvidenceIndex(now: Date): ContextEvidenceIndex {
  return {
    version: CONTEXT_PACK_VERSION,
    generation_id: generationId(now),
    updated_at: nowIso(now),
    items: [],
  };
}

function ensureContextPackFiles(paths: ContextPackPaths, now: Date, diagnostics: string[]): void {
  fs.mkdirSync(paths.contextDir, { recursive: true });

  if (!fs.existsSync(paths.principlesPath)) {
    writeTextAtomic(paths.principlesPath, `${DEFAULT_PRINCIPLES}\n`);
    diagnostics.push('principles: initialized default file');
  }
  if (!fs.existsSync(paths.statePath)) {
    writeJsonAtomic(paths.statePath, defaultContextState(now));
    diagnostics.push('state: initialized default file');
  }
  if (!fs.existsSync(paths.recentPath)) {
    writeTextAtomic(paths.recentPath, '');
    diagnostics.push('recent: initialized default file');
  }
  if (!fs.existsSync(paths.evidencePath)) {
    writeJsonAtomic(paths.evidencePath, defaultEvidenceIndex(now));
    diagnostics.push('evidence: initialized default file');
  }
}

function inferIntent(prompt: string): ContextIntent {
  const p = prompt.toLowerCase();
  if (/(근거|출처|pmid|reference|references|source|sources|논문)\b/.test(p)) return 'evidence';
  if (/\blh\s+workout\b|workout|bench|squat|deadlift|overhead press|rir|form|pain|중량|세트|반복|운동/.test(p)) return 'workout';
  if (/\blh\s+morning\b|sleep|insomnia|caffeine|circadian|readiness|수면|회복/.test(p)) return 'sleep';
  return 'general';
}

function parseDate(value: string): number {
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : 0;
}

function isRecentExpired(entry: ContextRecentEntry, now: Date, defaultTtlDays: number): boolean {
  const ts = parseDate(entry.ts);
  if (!ts) return true;
  const ttlDays = Number.isFinite(entry.ttl_days) && entry.ttl_days > 0
    ? entry.ttl_days
    : defaultTtlDays;
  return ts + ttlDays * 24 * 60 * 60 * 1000 < now.getTime();
}

function parseRecentEntries(
  text: string | undefined,
  now: Date,
  defaultTtlDays: number,
  diagnostics: string[],
): ContextRecentEntry[] {
  if (!text) return [];
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const entries: ContextRecentEntry[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const entry: ContextRecentEntry = {
        ts: toIsoOrNull(parsed.ts || parsed.timestamp || parsed.created_at) || nowIso(now),
        tag: normalizeTag(parsed.tag),
        domain: normalizeDomain(parsed.domain),
        summary: clampText(String(parsed.summary || parsed.type || 'event'), 180),
        impact: clampText(String(parsed.impact || parsed.reason || 'review next turn'), 180),
        source_ref: clampText(String(parsed.source_ref || `recent.ndjson:${idx + 1}`), 120),
        ttl_days:
          typeof parsed.ttl_days === 'number' && Number.isFinite(parsed.ttl_days)
            ? Math.max(1, Math.floor(parsed.ttl_days))
            : defaultTtlDays,
      };
      if (!isRecentExpired(entry, now, defaultTtlDays)) {
        entries.push(entry);
      }
    } catch {
      diagnostics.push(`recent: skipped malformed line ${idx + 1}`);
    }
  }
  return entries
    .sort((a, b) => parseDate(a.ts) - parseDate(b.ts))
    .slice(-MAX_RECENT_ENTRIES);
}

function buildContextStateFromLifehack(paths: ContextPackPaths, now: Date): ContextPackState {
  const state = defaultContextState(now);
  const lifehackStatePath = path.join(paths.lifehackDir, 'state.json');
  const lifehackRaw = safeReadText(lifehackStatePath);
  if (!lifehackRaw) return state;

  try {
    const lifehack = JSON.parse(lifehackRaw) as Record<string, unknown>;
    state.shadow_mode_active = lifehack.shadow_mode_active === true;
    if (looksLikeRecord(lifehack.sleep_rolling)) {
      state.sleep_rolling = {
        avg_hours:
          typeof lifehack.sleep_rolling.avg_hours === 'number'
            ? lifehack.sleep_rolling.avg_hours
            : null,
        avg_quality:
          typeof lifehack.sleep_rolling.avg_quality === 'number'
            ? lifehack.sleep_rolling.avg_quality
            : null,
        recovery_flag: lifehack.sleep_rolling.recovery_flag === true,
        window_days:
          typeof lifehack.sleep_rolling.window_days === 'number'
            ? Math.max(1, Math.floor(lifehack.sleep_rolling.window_days))
            : 7,
      };
    }
    // Parse sleep_daily_log and compute debt
    if (Array.isArray(lifehack.sleep_daily_log)) {
      const log: SleepDailyEntry[] = [];
      for (const entry of lifehack.sleep_daily_log) {
        if (!looksLikeRecord(entry)) continue;
        if (typeof entry.date !== 'string') continue;
        if (typeof entry.hours !== 'number') continue;
        log.push({
          date: entry.date,
          hours: Math.max(0, entry.hours),
          quality: typeof entry.quality === 'number' ? Math.max(0, Math.min(5, entry.quality)) : 0,
        });
      }
      // Keep last 21 days only
      state.sleep_daily_log = log.slice(-21);
    }
    if (typeof lifehack.sleep_debt_hours === 'number') {
      state.sleep_debt_hours = Math.max(0, lifehack.sleep_debt_hours);
    }

    // Parse last_completed_session
    if (looksLikeRecord(lifehack.last_completed_session)) {
      state.last_completed_session = {
        date: typeof lifehack.last_completed_session.date === 'string'
          ? lifehack.last_completed_session.date : null,
        session_id: typeof lifehack.last_completed_session.session_id === 'string'
          ? lifehack.last_completed_session.session_id : null,
      };
    }

    // Parse exercise_log (keep last 60 entries — ~2 weeks of 4 sessions x ~4 lifts)
    if (Array.isArray(lifehack.exercise_log)) {
      const log: ExerciseLogEntry[] = [];
      for (const entry of lifehack.exercise_log) {
        if (!looksLikeRecord(entry)) continue;
        if (typeof entry.date !== 'string' || typeof entry.lift_id !== 'string') continue;
        const sets: ExerciseSetEntry[] = [];
        if (Array.isArray(entry.sets)) {
          for (const s of entry.sets) {
            if (!looksLikeRecord(s)) continue;
            sets.push({
              reps: typeof s.reps === 'number' ? s.reps : 0,
              kg: typeof s.kg === 'number' ? s.kg : 0,
              rir: typeof s.rir === 'number' ? s.rir : 0,
            });
          }
        }
        log.push({
          date: entry.date,
          session: typeof entry.session === 'string' ? entry.session : '',
          lift_id: entry.lift_id,
          sets,
          form_score: typeof entry.form_score === 'number' ? entry.form_score : 0,
        });
      }
      state.exercise_log = log.slice(-60);
    }

    if (looksLikeRecord(lifehack.lifts)) {
      const lifts: ContextPackState['lifts'] = {};
      for (const [liftId, value] of Object.entries(lifehack.lifts)) {
        if (!looksLikeRecord(value)) continue;
        lifts[liftId] = {
          current_load_kg:
            typeof value.current_load_kg === 'number' ? value.current_load_kg : null,
          pass_streak:
            typeof value.pass_streak === 'number' ? Math.floor(value.pass_streak) : 0,
          fail_streak:
            typeof value.fail_streak === 'number' ? Math.floor(value.fail_streak) : 0,
          last_decision:
            typeof value.last_decision === 'string' ? value.last_decision : 'hold',
          last_reason:
            typeof value.last_reason === 'string' ? value.last_reason : 'unknown',
          last_updated_at:
            toIsoOrNull(value.last_updated_at) || toIsoOrNull(value.updated_at) || null,
        };
      }
      state.lifts = lifts;
    }
    if (looksLikeRecord(lifehack.last_prescription)) {
      state.last_prescription = {
        date: toIsoOrNull(lifehack.last_prescription.date),
        session:
          typeof lifehack.last_prescription.session === 'string'
            ? lifehack.last_prescription.session
            : null,
        decisions: Array.isArray(lifehack.last_prescription.decisions)
          ? lifehack.last_prescription.decisions
            .filter((v): v is string => typeof v === 'string')
            .slice(0, 20)
          : [],
      };
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to derive context state from lifehack state');
  }

  return state;
}

function parsePubmedId(url: string): string {
  const match = url.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d+)/i);
  return match?.[1] || '';
}

function inferTopicFromText(text: string): string {
  const lower = text.toLowerCase();
  if (/sleep|caffeine|circadian|insomnia|수면|카페인/.test(lower)) return 'sleep';
  if (/bench|squat|deadlift|press|row|pull|운동|중량|폼/.test(lower)) return 'training';
  return 'general';
}

function inferQuality(item: { pmid: string; url: string }): 'A' | 'B' | 'C' {
  if (item.pmid) return 'A';
  if (/pubmed\.ncbi\.nlm\.nih\.gov/i.test(item.url)) return 'A';
  if (/doi\.org|wikipedia|wikimedia|nih\.gov/i.test(item.url)) return 'B';
  return 'C';
}

function normalizeEvidence(
  item: Partial<ContextEvidenceItem>,
  now: Date,
): ContextEvidenceItem {
  const url = item.url || '';
  const pmid = item.pmid || parsePubmedId(url);
  const topic = item.topic || inferTopicFromText(`${item.title || ''} ${url}`);
  const quality = item.quality_tier || inferQuality({ pmid, url });
  const lastVerifiedAt = toIsoOrNull(item.last_verified_at) || nowIso(now);

  const ageDays = Math.floor((now.getTime() - Date.parse(lastVerifiedAt)) / (24 * 60 * 60 * 1000));
  const validity: ContextEvidenceItem['validity'] =
    ageDays > EVIDENCE_SOFT_TTL_DAYS && quality !== 'A'
      ? 'stale'
      : item.validity || 'verified';

  return {
    id: item.id || `${pmid || url || topic}`.slice(0, 120),
    topic,
    title: item.title || pmid || url || 'evidence',
    url,
    pmid,
    source: item.source || (pmid ? 'pubmed' : 'web'),
    published_at: toIsoOrNull(item.published_at) || null,
    last_used_at: toIsoOrNull(item.last_used_at) || null,
    last_verified_at: lastVerifiedAt,
    validity,
    quality_tier: quality,
  };
}

function collectEvidenceFromTrainingPlan(paths: ContextPackPaths, now: Date): ContextEvidenceItem[] {
  const trainingPlanPath = path.join(paths.lifehackDir, 'training_plan.json');
  const text = safeReadText(trainingPlanPath);
  if (!text) return [];

  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const visualLinks = looksLikeRecord(parsed.visual_links) ? parsed.visual_links : {};
    const result: ContextEvidenceItem[] = [];
    for (const [topic, links] of Object.entries(visualLinks)) {
      if (!Array.isArray(links)) continue;
      for (const link of links) {
        if (typeof link !== 'string' || !/^https?:\/\//.test(link)) continue;
        result.push(
          normalizeEvidence(
            {
              topic,
              title: topic,
              url: link,
              source: parsePubmedId(link) ? 'pubmed' : 'training_plan',
            },
            now,
          ),
        );
      }
    }
    return result;
  } catch {
    return [];
  }
}

function collectEvidenceFromRecentLogs(paths: ContextPackPaths, now: Date): ContextEvidenceItem[] {
  const logPath = path.join(paths.lifehackDir, 'logs', 'checkins.ndjson');
  const text = safeReadText(logPath);
  if (!text) return [];

  const result: ContextEvidenceItem[] = [];
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const line of lines.slice(-400)) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const raw = JSON.stringify(parsed);
      const urls = raw.match(/https?:\/\/[^\s"']+/g) || [];
      for (const url of urls) {
        result.push(
          normalizeEvidence(
            {
              topic: inferTopicFromText(raw),
              title: parsed.type ? String(parsed.type) : 'log',
              url,
              source: 'checkins',
              last_used_at: toIsoOrNull(parsed.timestamp) || nowIso(now),
            },
            now,
          ),
        );
      }
      if (typeof parsed.pmid === 'string' && /^\d+$/.test(parsed.pmid)) {
        const url = `https://pubmed.ncbi.nlm.nih.gov/${parsed.pmid}/`;
        result.push(
          normalizeEvidence(
            {
              topic: inferTopicFromText(raw),
              title: parsed.title ? String(parsed.title) : `PMID ${parsed.pmid}`,
              url,
              pmid: parsed.pmid,
              source: 'checkins',
            },
            now,
          ),
        );
      }
    } catch {
      // ignore malformed line
    }
  }
  return result;
}

function dedupeEvidence(items: ContextEvidenceItem[]): ContextEvidenceItem[] {
  const deduped: ContextEvidenceItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.pmid || ''}|${item.url || ''}`;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function parseEvidenceIndex(text: string | undefined, diagnostics: string[]): ContextEvidenceIndex | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (!validateEvidenceIndex(parsed)) {
      diagnostics.push('evidence: invalid schema');
      return undefined;
    }
    return parsed;
  } catch (err) {
    diagnostics.push(`evidence: parse failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

function formatRecentLine(entry: ContextRecentEntry): string {
  return JSON.stringify(entry);
}

function scoreRecent(entry: ContextRecentEntry, intent: ContextIntent): number {
  let score = 0;
  if (intent === 'sleep') {
    if (entry.domain === 'sleep' || entry.domain === 'recovery') score += 4;
  } else if (intent === 'workout') {
    if (entry.domain === 'training') score += 4;
    if (/form|pain|rir|rep|load|중량|자세/.test(`${entry.summary} ${entry.impact}`.toLowerCase())) {
      score += 2;
    }
  } else if (intent === 'evidence') {
    score += 1;
  } else if (entry.domain === 'system') {
    score += 1;
  }
  score += Math.floor(parseDate(entry.ts) / 1000);
  return score;
}

function selectRecentEntries(entries: ContextRecentEntry[], intent: ContextIntent): ContextRecentEntry[] {
  const scored = [...entries].sort((a, b) => scoreRecent(b, intent) - scoreRecent(a, intent));
  const selected = scored.slice(0, 40);
  return selected.sort((a, b) => parseDate(a.ts) - parseDate(b.ts));
}

function scoreEvidence(item: ContextEvidenceItem, promptTokens: Set<string>, intent: ContextIntent, now: Date): number {
  let score = 0;
  if (item.quality_tier === 'A') score += 5;
  if (item.quality_tier === 'B') score += 2;
  if (item.validity === 'stale') score -= 3;
  if (intent === 'sleep' && /sleep|circadian|caffeine/.test(item.topic)) score += 4;
  if (intent === 'workout' && /training|bench|squat|deadlift|press|row|pull/.test(item.topic)) score += 4;
  if (intent === 'evidence') score += 3;
  const haystack = `${item.topic} ${item.title} ${item.url}`.toLowerCase();
  for (const token of promptTokens) {
    if (token.length > 2 && haystack.includes(token)) score += 1;
  }
  const verifiedTs = Date.parse(item.last_verified_at);
  if (Number.isFinite(verifiedTs)) {
    const ageDays = Math.floor((now.getTime() - verifiedTs) / (24 * 60 * 60 * 1000));
    score += Math.max(-3, 5 - Math.floor(ageDays / 30));
  }
  return score;
}

function selectEvidenceItems(
  index: ContextEvidenceIndex,
  prompt: string,
  intent: ContextIntent,
  now: Date,
): ContextEvidenceItem[] {
  const promptTokens = new Set(
    prompt
      .toLowerCase()
      .split(/[^a-z0-9가-힣]+/)
      .filter((token) => token.length >= 2),
  );
  return [...index.items]
    .sort((a, b) => scoreEvidence(b, promptTokens, intent, now) - scoreEvidence(a, promptTokens, intent, now))
    .slice(0, 24);
}

function compactStateForCap(state: ContextPackState, cap: number): string {
  const clone: ContextPackState = JSON.parse(JSON.stringify(state)) as ContextPackState;

  const stringify = () => JSON.stringify(clone);
  let serialized = stringify();
  if (serialized.length <= cap) return serialized;

  // Phase 1: Trim exercise_log to last 20 entries, then sets detail
  if (clone.exercise_log && clone.exercise_log.length > 20) {
    clone.exercise_log = clone.exercise_log.slice(-20);
    serialized = stringify();
    if (serialized.length <= cap) return serialized;
  }
  // Strip individual set details, keep summary
  for (const entry of clone.exercise_log || []) {
    if (entry.sets.length > 0) {
      const totalReps = entry.sets.reduce((sum, s) => sum + s.reps, 0);
      const avgKg = entry.sets.reduce((sum, s) => sum + s.kg, 0) / entry.sets.length;
      entry.sets = [{ reps: totalReps, kg: Math.round(avgKg), rir: entry.sets[0].rir }];
    }
  }
  serialized = stringify();
  if (serialized.length <= cap) return serialized;

  // Phase 2: Trim sleep_daily_log to last 7 days
  if (clone.sleep_daily_log && clone.sleep_daily_log.length > 7) {
    clone.sleep_daily_log = clone.sleep_daily_log.slice(-7);
    serialized = stringify();
    if (serialized.length <= cap) return serialized;
  }

  // Phase 3: Drop exercise_log entirely (sleep_debt_hours and last_completed_session survive)
  if (clone.exercise_log) clone.exercise_log = [];
  serialized = stringify();
  if (serialized.length <= cap) return serialized;

  // Phase 4: Drop sleep_daily_log (sleep_debt_hours still carries the computed value)
  if (clone.sleep_daily_log) clone.sleep_daily_log = [];
  serialized = stringify();
  if (serialized.length <= cap) return serialized;

  // Original compaction: strip lift detail
  for (const lift of Object.values(clone.lifts)) {
    lift.last_reason = '';
    lift.last_updated_at = null;
  }
  serialized = stringify();
  if (serialized.length <= cap) return serialized;

  const keys = Object.keys(clone.lifts);
  while (keys.length > 6) {
    const key = keys.shift();
    if (!key) break;
    delete clone.lifts[key];
    serialized = stringify();
    if (serialized.length <= cap) return serialized;
  }

  clone.last_prescription.decisions = clone.last_prescription.decisions.slice(0, 3);
  serialized = stringify();
  if (serialized.length <= cap) return serialized;

  clone.lifts = {};
  serialized = stringify();
  return clampText(serialized, cap);
}

function fitRecentText(entries: ContextRecentEntry[], cap: number): string {
  const pool = [...entries];
  while (pool.length > 0) {
    const text = pool.map(formatRecentLine).join('\n');
    if (text.length <= cap) return text;
    if (pool.length === 1) {
      const compact = {
        ts: pool[0].ts,
        tag: pool[0].tag,
        domain: pool[0].domain,
        summary: clampText(pool[0].summary, 80),
        impact: clampText(pool[0].impact, 80),
        source_ref: clampText(pool[0].source_ref, 40),
        ttl_days: pool[0].ttl_days,
      };
      const compactText = JSON.stringify(compact);
      if (compactText.length <= cap) return compactText;
      return clampText(compactText, cap);
    }
    pool.shift(); // Trim oldest first
  }
  return '';
}

function fitEvidenceText(items: ContextEvidenceItem[], cap: number, now: Date): string {
  const pool = [...items];
  while (pool.length > 0) {
    const text = JSON.stringify({
      version: CONTEXT_PACK_VERSION,
      generation_id: generationId(now),
      updated_at: nowIso(now),
      items: pool,
    });
    if (text.length <= cap) return text;
    pool.pop(); // Drop lower-priority evidence
  }
  return '';
}

function assembleContextXml(layerText: {
  principles: string;
  state: string;
  recent: string;
  evidence: string;
}): string {
  const lines: string[] = ['<context_pack>'];
  if (layerText.principles) {
    lines.push('<principles>');
    lines.push(layerText.principles);
    lines.push('</principles>');
  }
  if (layerText.state) {
    lines.push('<state_json>');
    lines.push(layerText.state);
    lines.push('</state_json>');
  }
  if (layerText.recent) {
    lines.push('<recent_deltas>');
    lines.push(layerText.recent);
    lines.push('</recent_deltas>');
  }
  if (layerText.evidence) {
    lines.push('<evidence_index>');
    lines.push(layerText.evidence);
    lines.push('</evidence_index>');
  }
  lines.push('</context_pack>');
  return lines.join('\n');
}

function enforceTotalBudget(
  layerText: {
    principles: string;
    state: string;
    recent: string;
    evidence: string;
  },
  totalCap: number,
): {
  principles: string;
  state: string;
  recent: string;
  evidence: string;
} {
  const current = { ...layerText };
  let context = assembleContextXml(current);
  if (context.length <= totalCap) return current;

  while (context.length > totalCap) {
    let changed = false;

    if (current.recent) {
      const lines = current.recent.split('\n').map((line) => line.trim()).filter(Boolean);
      if (lines.length > 1) {
        lines.shift(); // Trim oldest recent first
        current.recent = lines.join('\n');
        changed = true;
      }
    }

    if (!changed && current.evidence) {
      try {
        const parsed = JSON.parse(current.evidence) as { items?: unknown[] };
        if (Array.isArray(parsed.items) && parsed.items.length > 0) {
          parsed.items.pop(); // Drop low-priority evidence from tail
          current.evidence = parsed.items.length > 0 ? JSON.stringify(parsed) : '';
          changed = true;
        } else {
          current.evidence = '';
          changed = true;
        }
      } catch {
        current.evidence = '';
        changed = true;
      }
    }

    if (!changed && current.principles.length > 0) {
      current.principles = clampText(current.principles, Math.max(0, current.principles.length - 80));
      changed = true;
    }

    if (!changed) break;
    context = assembleContextXml(current);
  }

  return current;
}

function buildContextPackByPaths(
  paths: ContextPackPaths,
  prompt: string,
  options?: BuildContextPackOptions,
): ContextPackBuildResult {
  const config = getBuildOptions(options);
  const diagnostics: string[] = [];
  const intent = inferIntent(prompt);
  const caps = toLayerCaps(config.nominalTokenBudget, config.safetyFactor, intent);

  if (!config.enabled) {
    return {
      enabled: false,
      context: '',
      diagnostics,
      stateValid: true,
      usedChars: 0,
      budgetChars: caps.total,
      layerChars: { principles: 0, state: 0, recent: 0, evidence: 0 },
      layerText: { principles: '', state: '', recent: '', evidence: '' },
    };
  }

  ensureContextPackFiles(paths, config.now, diagnostics);

  const principlesRaw = safeReadText(paths.principlesPath) || DEFAULT_PRINCIPLES;
  const principles = clampText(principlesRaw, caps.principles);

  const state = parseJsonWithBackup(
    paths.statePath,
    validateContextState,
    diagnostics,
    'state',
  );
  const stateValid = !!state;
  const stateText = state ? compactStateForCap(state, caps.state) : '';

  const recentRaw = safeReadText(paths.recentPath);
  const parsedRecent = parseRecentEntries(
    recentRaw,
    config.now,
    config.recentTtlDays,
    diagnostics,
  );
  const recentSelected = selectRecentEntries(parsedRecent, intent);
  const recent = fitRecentText(recentSelected, caps.recent);

  const evidenceIndex = parseJsonWithBackup(
    paths.evidencePath,
    validateEvidenceIndex,
    diagnostics,
    'evidence',
  ) || defaultEvidenceIndex(config.now);
  const selectedEvidence = selectEvidenceItems(evidenceIndex, prompt, intent, config.now);
  const evidence = fitEvidenceText(selectedEvidence, caps.evidence, config.now);

  const layerText = {
    principles,
    state: stateText,
    recent,
    evidence,
  };
  const balancedLayerText = enforceTotalBudget(layerText, caps.total);

  const layerChars = {
    principles: balancedLayerText.principles.length,
    state: balancedLayerText.state.length,
    recent: balancedLayerText.recent.length,
    evidence: balancedLayerText.evidence.length,
  };

  const context = assembleContextXml(balancedLayerText);
  const usedChars = context.length;

  if (usedChars > caps.total) {
    diagnostics.push(
      `context-pack: assembled chars (${usedChars}) exceed budget (${caps.total}); layer caps may require tuning`,
    );
  }

  return {
    enabled: true,
    context,
    diagnostics,
    stateValid,
    usedChars,
    budgetChars: caps.total,
    layerChars,
    layerText: balancedLayerText,
  };
}

function readRecentFromLifehackLogs(
  paths: ContextPackPaths,
  now: Date,
  defaultTtlDays: number,
): ContextRecentEntry[] {
  const logPath = path.join(paths.lifehackDir, 'logs', 'checkins.ndjson');
  const raw = safeReadText(logPath);
  if (!raw) return [];

  const result: ContextRecentEntry[] = [];
  const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const ts =
        toIsoOrNull(parsed.ts || parsed.timestamp || parsed.created_at) || nowIso(now);
      const domain = (() => {
        const text = JSON.stringify(parsed).toLowerCase();
        if (/sleep_h|sleep_q|caffeine|sleep_posture|수면|취침|잠|readiness/.test(text)) return 'sleep';
        if (/lift|reps|rir|form|pain|workout|중량|세트|반복/.test(text)) return 'training';
        if (
          /stress|winddown|recovery|회복|water_ml|\bwater\b|hydration|수분|sugar_g|당류|설탕|sodium_mg|나트륨|염분|posture|자세|sit_breaks|앉아|sitting|walk|걷/.test(text)
        ) {
          return 'recovery';
        }
        return 'system';
      })();
      const tag = (() => {
        if (parsed.tag === 'DEC' || parsed.tag === 'BLK' || parsed.tag === 'NXT' || parsed.tag === 'REV') {
          return parsed.tag;
        }
        if (parsed.type === 'decision') return 'DEC';
        if (parsed.type === 'blocker') return 'BLK';
        return 'NXT';
      })();
      const summary =
        typeof parsed.summary === 'string'
          ? parsed.summary
          : typeof parsed.type === 'string'
            ? parsed.type
            : 'checkin';
      const impact =
        typeof parsed.impact === 'string'
          ? parsed.impact
          : typeof parsed.reason === 'string'
            ? parsed.reason
            : 'carry to next planning turn';
      result.push({
        ts,
        tag,
        domain,
        summary: clampText(summary, 180),
        impact: clampText(impact, 180),
        source_ref: `lifehack/logs/checkins.ndjson:${idx + 1}`,
        ttl_days: defaultTtlDays,
      });
    } catch {
      // ignore malformed lines during refresh
    }
  }
  return result
    .filter((entry) => !isRecentExpired(entry, now, defaultTtlDays))
    .sort((a, b) => parseDate(a.ts) - parseDate(b.ts))
    .slice(-MAX_RECENT_ENTRIES);
}

function buildEvidenceIndexFromSources(
  paths: ContextPackPaths,
  now: Date,
  diagnostics: string[],
): ContextEvidenceIndex {
  const existing = parseEvidenceIndex(safeReadText(paths.evidencePath), diagnostics);
  const sources = [
    ...(existing?.items || []),
    ...collectEvidenceFromTrainingPlan(paths, now),
    ...collectEvidenceFromRecentLogs(paths, now),
  ];
  const deduped = dedupeEvidence(sources)
    .slice(0, MAX_EVIDENCE_ITEMS)
    .map((item) => normalizeEvidence(item, now));

  return {
    version: CONTEXT_PACK_VERSION,
    generation_id: generationId(now),
    updated_at: nowIso(now),
    items: deduped,
  };
}

export function buildContextPack(
  groupFolder: string,
  prompt: string,
  options?: BuildContextPackOptions,
): ContextPackBuildResult {
  const paths = resolvePaths(groupFolder);
  return buildContextPackByPaths(paths, prompt, options);
}

export function refreshContextPack(
  groupFolder: string,
  options?: BuildContextPackOptions,
): ContextPackRefreshResult {
  const paths = resolvePaths(groupFolder);
  return refreshContextPackByPaths(paths, options);
}

function refreshContextPackByPaths(
  paths: ContextPackPaths,
  options?: BuildContextPackOptions,
): ContextPackRefreshResult {
  const config = getBuildOptions(options);
  const diagnostics: string[] = [];
  ensureContextPackFiles(paths, config.now, diagnostics);

  const state = buildContextStateFromLifehack(paths, config.now);
  state.generation_id = generationId(config.now);
  state.updated_at = nowIso(config.now);
  writeJsonAtomic(paths.statePath, state);

  const recent = readRecentFromLifehackLogs(paths, config.now, config.recentTtlDays);
  const recentText = recent.map(formatRecentLine).join('\n');
  writeTextAtomic(paths.recentPath, recentText ? `${recentText}\n` : '');

  const evidence = buildEvidenceIndexFromSources(paths, config.now, diagnostics);
  writeJsonAtomic(paths.evidencePath, evidence);

  return {
    stateWritten: true,
    recentWritten: true,
    evidenceWritten: true,
    generationId: state.generation_id,
    diagnostics,
    recentCount: recent.length,
    evidenceCount: evidence.items.length,
  };
}

export function getContextPackStatus(
  groupFolder: string,
  options?: StatusOptions,
): ContextPackStatus {
  const paths = resolvePaths(groupFolder);
  const prompt = options?.prompt || 'LH context status';
  const build = buildContextPack(groupFolder, prompt, options);
  const files = [
    paths.principlesPath,
    paths.statePath,
    paths.recentPath,
    paths.evidencePath,
  ].map((file) => {
    if (!fs.existsSync(file)) {
      return { file: path.basename(file), updatedAt: null, bytes: 0 };
    }
    const stat = fs.statSync(file);
    return {
      file: path.basename(file),
      updatedAt: stat.mtime.toISOString(),
      bytes: stat.size,
    };
  });

  return {
    enabled: build.enabled,
    budgetChars: build.budgetChars,
    usedChars: build.usedChars,
    stateValid: build.stateValid,
    layerChars: build.layerChars,
    files,
    diagnostics: build.diagnostics,
  };
}

export function buildContextPackAtGroupDir(
  groupDir: string,
  prompt: string,
  options?: BuildContextPackOptions,
): ContextPackBuildResult {
  const paths: ContextPackPaths = {
    groupDir,
    lifehackDir: path.join(groupDir, 'lifehack'),
    contextDir: path.join(groupDir, 'context-pack'),
    principlesPath: path.join(groupDir, 'context-pack', 'principles.md'),
    statePath: path.join(groupDir, 'context-pack', 'state.json'),
    recentPath: path.join(groupDir, 'context-pack', 'recent.ndjson'),
    evidencePath: path.join(groupDir, 'context-pack', 'evidence-index.json'),
  };
  return buildContextPackByPaths(paths, prompt, options);
}

export function refreshContextPackAtGroupDir(
  groupDir: string,
  options?: BuildContextPackOptions,
): ContextPackRefreshResult {
  const paths: ContextPackPaths = {
    groupDir,
    lifehackDir: path.join(groupDir, 'lifehack'),
    contextDir: path.join(groupDir, 'context-pack'),
    principlesPath: path.join(groupDir, 'context-pack', 'principles.md'),
    statePath: path.join(groupDir, 'context-pack', 'state.json'),
    recentPath: path.join(groupDir, 'context-pack', 'recent.ndjson'),
    evidencePath: path.join(groupDir, 'context-pack', 'evidence-index.json'),
  };
  return refreshContextPackByPaths(paths, options);
}
