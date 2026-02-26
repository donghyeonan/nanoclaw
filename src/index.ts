import fs from 'fs';
import path from 'path';

import {
  ASSISTANT_NAME,
  DEFAULT_MODEL_PROVIDER,
  DEFAULT_SEARCH_POLICY,
  IDLE_TIMEOUT,
  MAIN_GROUP_FOLDER,
  POLL_INTERVAL,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_ONLY,
  TRIGGER_PATTERN,
} from './config.js';
import { TelegramChannel } from './channels/telegram.js';
import { WhatsAppChannel } from './channels/whatsapp.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  buildContextPack,
  ContextPackStatus,
  getContextPackStatus,
  refreshContextPack,
} from './context-pack.js';
import { cleanupOrphans, ensureContainerRuntimeRunning } from './container-runtime.js';
import {
  clearPendingProviderSwitch,
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getLatestMessageEvidence,
  getMessagesSince,
  getNewMessages,
  getPendingProviderSwitch,
  getRouterState,
  initDatabase,
  setPendingProviderSwitch,
  setRegisteredGroup,
  setRouterState,
  setSession,
  storeMessageEvidence,
  storeChatMetadata,
  storeMessage,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { startIpcWatcher } from './ipc.js';
import { findChannel, formatMessages, formatOutbound } from './router.js';
import { startSchedulerLoop } from './task-scheduler.js';
import {
  Channel,
  EvidenceSource,
  ModelProvider,
  NewMessage,
  RegisteredGroup,
  SearchPolicy,
} from './types.js';
import { logger } from './logger.js';

// Re-export for backwards compatibility during refactor
export { escapeXml, formatMessages } from './router.js';

let lastTimestamp = '';
let sessions: Record<string, string> = {};
let registeredGroups: Record<string, RegisteredGroup> = {};
let lastAgentTimestamp: Record<string, string> = {};
let messageLoopRunning = false;

let whatsapp: WhatsAppChannel | undefined;
const channels: Channel[] = [];
const queue = new GroupQueue();

const EVIDENCE_REQUEST_PATTERN = /(근거|출처|pmid|reference|references|source|sources|논문)/i;
const FALLBACK_APPROVAL_PATTERN = /^(승인|확인|yes|y|ok|오케이|전환)$/i;
const FALLBACK_REQUEST_TTL_MS = 10 * 60 * 1000;
const HEALTH_NUDGE_COOLDOWN_MS = 48 * 60 * 60 * 1000;
const HEALTH_NUDGE_STATE_KEY_PREFIX = 'health_nudge_cooldown:';
const REFERENCE_DIR = path.join(process.cwd(), 'reference');

interface ParsedEvidence {
  sources: EvidenceSource[];
  causeEffect?: string;
}

type HealthNudgeTopic =
  | 'sleep'
  | 'pain_posture'
  | 'sugar'
  | 'sodium'
  | 'hydration'
  | 'sitting';

interface HealthNudge {
  topic: HealthNudgeTopic;
  line: string;
}

const HEALTH_NUDGE_LINES: Record<HealthNudgeTopic, string> = {
  sleep:
    '짧은 코치: 오늘은 카페인 컷오프를 취침 6시간 전으로 지키고 취침 2시간 전엔 식사를 가볍게 마무리하세요.',
  pain_posture:
    '짧은 코치: 통증이나 자세 이슈가 있으면 45분 집중 후 2~5분 걷기와 중립 자세 리셋만 반복하세요.',
  sugar:
    '짧은 코치: 오늘 당류는 남은 식사에서 단맛 음료·디저트를 빼고 단백질과 섬유질 중심으로 마감하세요.',
  sodium:
    '짧은 코치: 나트륨이 높았다면 다음 끼니는 국물·가공식품을 줄이고 물을 나눠 마셔 균형을 맞추세요.',
  hydration:
    '짧은 코치: 수분은 한 번에 몰아 마시기보다 다음 2시간에 300~500ml씩 나눠 보충하세요.',
  sitting:
    '짧은 코치: 오래 앉아 있었다면 지금 2~5분만 걷고 이후엔 45분마다 짧은 움직임으로 끊어주세요.',
};

function healthNudgeStateKey(chatJid: string): string {
  return `${HEALTH_NUDGE_STATE_KEY_PREFIX}${chatJid}`;
}

function isEvidenceRequest(text: string): boolean {
  return EVIDENCE_REQUEST_PATTERN.test(text.trim());
}

function isFallbackApproval(text: string): boolean {
  return FALLBACK_APPROVAL_PATTERN.test(text.trim());
}

function stripTriggerPrefix(text: string): string {
  return text.replace(TRIGGER_PATTERN, '').trim();
}

function parseContextPackCommand(text: string): 'status' | 'refresh' | null {
  const normalized = stripTriggerPrefix(text).toLowerCase();
  if (normalized === 'lh context status') return 'status';
  if (normalized === 'lh context refresh') return 'refresh';
  return null;
}

export function _detectHealthNudgeTopic(text: string): HealthNudgeTopic | null {
  const normalized = stripTriggerPrefix(text).toLowerCase();
  if (normalized.startsWith('lh ')) return null;

  if (
    /커피|카페인|야식|수면|잠|불면|늦게\s*자|못\s*자|sleep|caffeine|insomnia|late\s*night/.test(normalized)
  ) {
    return 'sleep';
  }
  if (
    /허리|목|어깨|거북목|자세|통증|pain|posture|back\s*pain|neck\s*pain|shoulder/.test(normalized)
  ) {
    return 'pain_posture';
  }
  if (/당류|설탕|당\b|디저트|단것|sugar|sweet|dessert/.test(normalized)) {
    return 'sugar';
  }
  if (/나트륨|염분|짜게|국물|sodium|salt|salty/.test(normalized)) {
    return 'sodium';
  }
  if (/수분|물\b|목말|hydration|dehydrat|thirst/.test(normalized)) {
    return 'hydration';
  }
  if (
    /오래\s*앉|앉아\s*있|앉아있|sedentary|sitting|sit\s*all\s*day|desk\s*for/.test(normalized)
  ) {
    return 'sitting';
  }
  return null;
}

export function _parseHealthNudgeCooldownState(raw: string | undefined): {
  state: Partial<Record<HealthNudgeTopic, string>>;
  parseOk: boolean;
} {
  if (!raw) return { state: {}, parseOk: true };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { state: {}, parseOk: false };
    const state: Partial<Record<HealthNudgeTopic, string>> = {};
    for (const topic of Object.keys(HEALTH_NUDGE_LINES) as HealthNudgeTopic[]) {
      const value = parsed[topic];
      if (typeof value !== 'string') continue;
      const ts = Date.parse(value);
      if (!Number.isFinite(ts)) continue;
      state[topic] = new Date(ts).toISOString();
    }
    return { state, parseOk: true };
  } catch {
    return { state: {}, parseOk: false };
  }
}

export function _maybeNudgeForTest(args: {
  latestUserText: string;
  chatJid: string;
  now: Date;
  cooldownState: Partial<Record<HealthNudgeTopic, string>>;
}): HealthNudge | null {
  const topic = _detectHealthNudgeTopic(args.latestUserText);
  if (!topic) return null;
  const lastSent = args.cooldownState[topic];
  if (lastSent) {
    const lastSentMs = Date.parse(lastSent);
    if (!Number.isFinite(lastSentMs)) return null;
    if (args.now.getTime() - lastSentMs < HEALTH_NUDGE_COOLDOWN_MS) return null;
  }
  return {
    topic,
    line: HEALTH_NUDGE_LINES[topic],
  };
}

function isTrainingDecisionPrompt(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    /\blh\s+workout\b/.test(normalized) ||
    /bench|squat|deadlift|overhead press|rir|form|pain|load|중량|세트|반복|운동/.test(normalized)
  );
}

function formatContextPackStatusReply(status: ContextPackStatus): string {
  const lines: string[] = [
    `Context pack status: ${status.enabled ? 'enabled' : 'disabled'}`,
    `budget chars: ${status.usedChars}/${status.budgetChars}`,
    `layers chars: principles=${status.layerChars.principles}, state=${status.layerChars.state}, recent=${status.layerChars.recent}, evidence=${status.layerChars.evidence}`,
    `state valid: ${status.stateValid ? 'yes' : 'no'}`,
    'files:',
  ];
  for (const file of status.files) {
    lines.push(`- ${file.file}: ${file.bytes} bytes, updated=${file.updatedAt || 'n/a'}`);
  }
  if (status.diagnostics.length > 0) {
    lines.push('diagnostics:');
    for (const diag of status.diagnostics.slice(0, 5)) {
      lines.push(`- ${diag}`);
    }
  }
  return lines.join('\n');
}

function formatContextPackRefreshReply(args: {
  generationId: string;
  recentCount: number;
  evidenceCount: number;
  diagnostics: string[];
}): string {
  const lines: string[] = [
    'Context pack refresh completed.',
    `generation: ${args.generationId}`,
    `recent entries: ${args.recentCount}`,
    `evidence items: ${args.evidenceCount}`,
  ];
  if (args.diagnostics.length > 0) {
    lines.push('diagnostics:');
    for (const diag of args.diagnostics.slice(0, 5)) {
      lines.push(`- ${diag}`);
    }
  }
  return lines.join('\n');
}

function normalizeProvider(
  provider: ModelProvider | undefined,
  fallback: ModelProvider,
): ModelProvider {
  if (provider === 'claude' || provider === 'codex') return provider;
  return fallback;
}

function determineProvider(group: RegisteredGroup): {
  primary: ModelProvider;
  fallback: ModelProvider;
  requireConfirmationOnFallback: boolean;
} {
  const primary = normalizeProvider(
    group.containerConfig?.modelProvider,
    DEFAULT_MODEL_PROVIDER,
  );
  const fallback = normalizeProvider(
    group.containerConfig?.fallbackProvider,
    primary === 'codex' ? 'claude' : 'codex',
  );
  const requireConfirmationOnFallback =
    group.containerConfig?.requireConfirmationOnFallback ?? true;
  return { primary, fallback, requireConfirmationOnFallback };
}

function buildEvidenceContext(prompt: string): string {
  if (!fs.existsSync(REFERENCE_DIR)) return '';

  const files = fs
    .readdirSync(REFERENCE_DIR)
    .filter((name) => name.toLowerCase().endsWith('.md'))
    .map((name) => path.join(REFERENCE_DIR, name));
  if (files.length === 0) return '';

  const promptTokens = new Set(
    prompt
      .toLowerCase()
      .split(/[^a-zA-Z0-9가-힣]+/)
      .filter((t) => t.length >= 2),
  );
  if (promptTokens.size === 0) return '';

  const scoredChunks: Array<{ source: string; text: string; score: number }> = [];
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf-8');
    const chunks = content
      .split(/\n{2,}/)
      .map((chunk) => chunk.trim())
      .filter((chunk) => chunk.length >= 80)
      .slice(0, 400);
    for (const chunk of chunks) {
      const tokenSet = new Set(
        chunk
          .toLowerCase()
          .split(/[^a-zA-Z0-9가-힣]+/)
          .filter((t) => t.length >= 2),
      );
      let overlap = 0;
      for (const token of promptTokens) {
        if (tokenSet.has(token)) overlap += 1;
      }
      if (overlap > 0) {
        scoredChunks.push({
          source: path.basename(file),
          text: chunk,
          score: overlap,
        });
      }
    }
  }

  const top = scoredChunks
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
  if (top.length === 0) return '';

  const lines: string[] = ['<evidence_context>'];
  for (const chunk of top) {
    lines.push(`[source=${chunk.source}]`);
    lines.push(chunk.text);
  }
  lines.push('</evidence_context>');
  return lines.join('\n');
}

function parseEvidenceFromRaw(raw: string): ParsedEvidence {
  const parsed: ParsedEvidence = { sources: [] };
  const internalBlocks = Array.from(raw.matchAll(/<internal>([\s\S]*?)<\/internal>/g));
  const urls = new Set<string>();

  for (const match of internalBlocks) {
    const text = match[1].trim();
    if (!text) continue;
    try {
      const json = JSON.parse(text) as {
        evidence?: EvidenceSource[];
        sources?: EvidenceSource[];
        cause_effect?: string;
        causeEffect?: string;
      };
      const sources = Array.isArray(json.evidence)
        ? json.evidence
        : Array.isArray(json.sources)
          ? json.sources
          : [];
      for (const source of sources) {
        if (source?.url) urls.add(source.url);
        parsed.sources.push(source);
      }
      parsed.causeEffect =
        json.cause_effect || json.causeEffect || parsed.causeEffect;
    } catch {
      // ignore non-json internal blocks
    }
  }

  for (const match of raw.matchAll(/https?:\/\/[^\s)]+/g)) {
    const url = match[0];
    if (urls.has(url)) continue;
    urls.add(url);
    parsed.sources.push({ url });
  }

  const deduped: EvidenceSource[] = [];
  const seen = new Set<string>();
  for (const source of parsed.sources) {
    const key = `${source.url || ''}|${source.pmid || ''}|${source.title || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(source);
  }

  return { sources: deduped.slice(0, 10), causeEffect: parsed.causeEffect };
}

function formatEvidenceReply(chatJid: string): string {
  const latest = getLatestMessageEvidence(chatJid);
  if (!latest) {
    return '최근 답변에 대한 근거 기록이 없습니다. 다음 답변부터 근거 추적을 시작하겠습니다.';
  }
  const lines: string[] = ['최근 답변 근거입니다.'];
  if (latest.cause_effect) {
    lines.push(`인과 요약: ${latest.cause_effect}`);
  }
  if (latest.sources.length === 0) {
    lines.push('저장된 출처 링크는 없습니다.');
  } else {
    lines.push('출처:');
    for (const source of latest.sources.slice(0, 6)) {
      const title = source.title || source.source || 'source';
      const link = source.url || (source.pmid ? `PMID:${source.pmid}` : 'N/A');
      lines.push(`- ${title}: ${link}`);
    }
  }
  return lines.join('\n');
}

function loadState(): void {
  lastTimestamp = getRouterState('last_timestamp') || '';
  const agentTs = getRouterState('last_agent_timestamp');
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }
  sessions = getAllSessions();
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState('last_agent_timestamp', JSON.stringify(lastAgentTimestamp));
}

function registerGroup(jid: string, group: RegisteredGroup): void {
  let groupDir: string;
  try {
    groupDir = resolveGroupFolderPath(group.folder);
  } catch (err) {
    logger.warn(
      { jid, folder: group.folder, err },
      'Rejecting group registration with invalid folder',
    );
    return;
  }

  registeredGroups[jid] = group;
  setRegisteredGroup(jid, group);

  // Create group folder
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: group.name, folder: group.folder },
    'Group registered',
  );
}

/**
 * Get available groups list for the agent.
 * Returns groups ordered by most recent activity.
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));

  return chats
    .filter((c) => c.jid !== '__group_sync__' && c.is_group)
    .map((c) => ({
      jid: c.jid,
      name: c.name,
      lastActivity: c.last_message_time,
      isRegistered: registeredJids.has(c.jid),
    }));
}

/** @internal - exported for testing */
export function _setRegisteredGroups(
  groups: Record<string, RegisteredGroup>,
): void {
  registeredGroups = groups;
}

/**
 * Process all pending messages for a group.
 * Called by the GroupQueue when it's this group's turn.
 */
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;

  const channel = findChannel(channels, chatJid);
  if (!channel) {
    logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
    return true;
  }

  const isMainGroup = group.folder === MAIN_GROUP_FOLDER;

  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(
    chatJid,
    sinceTimestamp,
    ASSISTANT_NAME,
  );

  if (missedMessages.length === 0) return true;

  // For non-main groups, check if trigger is required and present
  if (!isMainGroup && group.requiresTrigger !== false) {
    const pendingSwitch = getPendingProviderSwitch(chatJid);
    const hasTrigger = missedMessages.some((m) =>
      TRIGGER_PATTERN.test(m.content.trim()),
    );
    const hasFallbackApproval = pendingSwitch
      ? missedMessages.some((m) => isFallbackApproval(m.content.trim()))
      : false;
    if (!hasTrigger && !hasFallbackApproval) return true;
  }

  const latestUserText = missedMessages[missedMessages.length - 1].content.trim();
  const contextPackCommand = parseContextPackCommand(latestUserText);
  if (contextPackCommand) {
    lastAgentTimestamp[chatJid] =
      missedMessages[missedMessages.length - 1].timestamp;
    saveState();
    if (contextPackCommand === 'refresh') {
      const refresh = refreshContextPack(group.folder);
      await channel.sendMessage(
        chatJid,
        formatContextPackRefreshReply({
          generationId: refresh.generationId,
          recentCount: refresh.recentCount,
          evidenceCount: refresh.evidenceCount,
          diagnostics: refresh.diagnostics,
        }),
      );
      return true;
    }
    const status = getContextPackStatus(group.folder);
    await channel.sendMessage(chatJid, formatContextPackStatusReply(status));
    return true;
  }

  if (isEvidenceRequest(latestUserText)) {
    lastAgentTimestamp[chatJid] =
      missedMessages[missedMessages.length - 1].timestamp;
    saveState();
    await channel.sendMessage(chatJid, formatEvidenceReply(chatJid));
    return true;
  }

  const providerPolicy = determineProvider(group);
  let provider = providerPolicy.primary;
  const pendingSwitch = getPendingProviderSwitch(chatJid);
  let approvedPromptOverride: string | undefined;
  if (pendingSwitch) {
    const expiresAt = Date.parse(pendingSwitch.expires_at);
    if (Number.isFinite(expiresAt) && Date.now() > expiresAt) {
      clearPendingProviderSwitch(chatJid);
    } else if (isFallbackApproval(latestUserText)) {
      provider = pendingSwitch.to_provider;
      approvedPromptOverride = pendingSwitch.original_prompt;
      clearPendingProviderSwitch(chatJid);
      await channel.sendMessage(
        chatJid,
        `승인 확인되었습니다. 이번 요청은 ${provider} provider로 실행합니다.`,
      );
    }
  }

  const basePrompt = approvedPromptOverride || formatMessages(missedMessages);
  const contextPack = approvedPromptOverride
    ? {
      context: '',
      diagnostics: [] as string[],
      stateValid: true,
    }
    : buildContextPack(group.folder, basePrompt);
  const evidenceContext = approvedPromptOverride ? '' : buildEvidenceContext(basePrompt);
  const forceHoldForInvalidState =
    !approvedPromptOverride &&
    !contextPack.stateValid &&
    isTrainingDecisionPrompt(basePrompt);
  if (contextPack.diagnostics.length > 0) {
    logger.debug(
      {
        group: group.name,
        diagnostics: contextPack.diagnostics,
      },
      'Context pack diagnostics',
    );
  }
  const causeEffectPolicy = [
    '<answer_policy>',
    '- Explain recommendations in cause -> mechanism/logical link -> action order.',
    '- For health advice, do not rely on web-only evidence; use at least one internal reference or PubMed source.',
    '- If evidence is used, append exactly one JSON block inside <internal> tags in this shape:',
    '{"cause_effect":"...","evidence":[{"title":"...","url":"...","pmid":"...","source":"...","publishedAt":"...","snippet":"..."}]}',
    '</answer_policy>',
  ].join('\n');
  const safetyOverride = forceHoldForInvalidState
    ? [
      '<safety_override>',
      '- Context state is invalid for progression decisions.',
      '- Do NOT increase load today.',
      '- Output HOLD as load decision and request state refresh.',
      '</safety_override>',
    ].join('\n')
    : '';
  const prompt = approvedPromptOverride || [
    basePrompt,
    contextPack.context,
    evidenceContext,
    causeEffectPolicy,
    safetyOverride,
  ]
    .filter((v) => !!v)
    .join('\n\n');

  // Advance cursor so the piping path in startMessageLoop won't re-fetch
  // these messages. Save the old cursor so we can roll back on error.
  const previousCursor = lastAgentTimestamp[chatJid] || '';
  lastAgentTimestamp[chatJid] =
    missedMessages[missedMessages.length - 1].timestamp;
  saveState();

  logger.info(
    { group: group.name, messageCount: missedMessages.length },
    'Processing messages',
  );

  // Track idle timer for closing stdin when agent is idle
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      logger.debug(
        { group: group.name },
        'Idle timeout, closing container stdin',
      );
      queue.closeStdin(chatJid);
    }, IDLE_TIMEOUT);
  };

  await channel.setTyping?.(chatJid, true);
  let hadError = false;
  let outputSentToUser = false;

  const output = await runAgent(group, prompt, chatJid, {
    provider,
    searchPolicy: group.containerConfig?.searchPolicy || DEFAULT_SEARCH_POLICY,
    evidenceContext,
  }, async (result) => {
    // Streaming output callback — called for each agent result
    if (result.result) {
      const raw =
        typeof result.result === 'string'
          ? result.result
          : JSON.stringify(result.result);
      // Strip <internal>...</internal> blocks — agent uses these for internal reasoning
      const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
      logger.info({ group: group.name }, `Agent output: ${raw.slice(0, 200)}`);
      if (text) {
        await channel.sendMessage(chatJid, text);
        const parsedEvidence = parseEvidenceFromRaw(raw);
        storeMessageEvidence({
          chat_jid: chatJid,
          group_folder: group.folder,
          provider: result.provider || provider,
          response_text: text,
          cause_effect: parsedEvidence.causeEffect || null,
          sources: parsedEvidence.sources,
        });
        outputSentToUser = true;
      }
      // Only reset idle timer on actual results, not session-update markers (result: null)
      resetIdleTimer();
    }

    if (result.status === 'success') {
      queue.notifyIdle(chatJid);
    }

    if (result.status === 'error') {
      hadError = true;
    }
  });

  await channel.setTyping?.(chatJid, false);
  if (idleTimer) clearTimeout(idleTimer);

  if (output.status !== 'error' && !hadError && outputSentToUser) {
    const cooldownKey = healthNudgeStateKey(chatJid);
    const cooldown = _parseHealthNudgeCooldownState(getRouterState(cooldownKey));
    if (!cooldown.parseOk) {
      logger.warn(
        { chatJid },
        'Invalid health nudge cooldown state detected; resetting and skipping nudge for this turn',
      );
      setRouterState(cooldownKey, JSON.stringify({}));
    } else {
      const nudge = _maybeNudgeForTest({
        latestUserText,
        chatJid,
        now: new Date(),
        cooldownState: cooldown.state,
      });
      if (nudge) {
        try {
          await channel.sendMessage(chatJid, nudge.line);
          cooldown.state[nudge.topic] = new Date().toISOString();
          setRouterState(cooldownKey, JSON.stringify(cooldown.state));
        } catch (err) {
          logger.warn({ chatJid, err }, 'Failed to send conversational micro-nudge');
        }
      }
    }
  }

  if (output.status === 'error' || hadError) {
    if (
      output.provider === 'codex' &&
      providerPolicy.requireConfirmationOnFallback &&
      providerPolicy.fallback === 'claude' &&
      !outputSentToUser
    ) {
      const now = new Date();
      const expires = new Date(now.getTime() + FALLBACK_REQUEST_TTL_MS);
      setPendingProviderSwitch({
        chat_jid: chatJid,
        group_folder: group.folder,
        from_provider: 'codex',
        to_provider: 'claude',
        original_prompt: prompt,
        status: 'pending',
        requested_at: now.toISOString(),
        expires_at: expires.toISOString(),
      });
      await channel.sendMessage(
        chatJid,
        'Codex 실행이 실패했습니다. Claude로 1회 전환 실행하려면 "승인"이라고 답장해주세요.',
      );
      outputSentToUser = true;
    }

    // If we already sent output to the user, don't roll back the cursor —
    // the user got their response and re-processing would send duplicates.
    if (outputSentToUser) {
      logger.warn(
        { group: group.name },
        'Agent error after output was sent, skipping cursor rollback to prevent duplicates',
      );
      return true;
    }
    // Roll back cursor so retries can re-process these messages
    lastAgentTimestamp[chatJid] = previousCursor;
    saveState();
    logger.warn(
      { group: group.name },
      'Agent error, rolled back message cursor for retry',
    );
    return false;
  }

  return true;
}

async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  options: {
    provider: ModelProvider;
    searchPolicy: SearchPolicy;
    evidenceContext?: string;
  },
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<{ status: 'success' | 'error'; provider: ModelProvider; error?: string }> {
  const isMain = group.folder === MAIN_GROUP_FOLDER;
  const sessionId = sessions[group.folder];

  // Update tasks snapshot for container to read (filtered by group)
  const tasks = getAllTasks();
  writeTasksSnapshot(
    group.folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  // Update available groups snapshot (main group only can see all groups)
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  // Wrap onOutput to track session ID from streamed results
  const wrappedOnOutput = onOutput
    ? async (output: ContainerOutput) => {
        if (output.newSessionId) {
          sessions[group.folder] = output.newSessionId;
          setSession(group.folder, output.newSessionId);
        }
        await onOutput(output);
      }
    : undefined;

  try {
    const output = await runContainerAgent(
      group,
      {
        prompt,
        sessionId,
        groupFolder: group.folder,
        chatJid,
        isMain,
        assistantName: ASSISTANT_NAME,
        provider: options.provider,
        searchPolicy: options.searchPolicy,
        evidenceContext: options.evidenceContext,
      },
      (proc, containerName) =>
        queue.registerProcess(chatJid, proc, containerName, group.folder),
      wrappedOnOutput,
    );

    if (output.newSessionId) {
      sessions[group.folder] = output.newSessionId;
      setSession(group.folder, output.newSessionId);
    }

    if (output.status === 'error') {
      logger.error(
        { group: group.name, provider: output.provider || options.provider, error: output.error },
        'Container agent error',
      );
      return {
        status: 'error',
        provider: output.provider || options.provider,
        error: output.error,
      };
    }

    return { status: 'success', provider: output.provider || options.provider };
  } catch (err) {
    logger.error({ group: group.name, provider: options.provider, err }, 'Agent error');
    return {
      status: 'error',
      provider: options.provider,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function startMessageLoop(): Promise<void> {
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`NanoClaw running (trigger: @${ASSISTANT_NAME})`);

  while (true) {
    try {
      const jids = Object.keys(registeredGroups);
      const { messages, newTimestamp } = getNewMessages(
        jids,
        lastTimestamp,
        ASSISTANT_NAME,
      );

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // Advance the "seen" cursor for all messages immediately
        lastTimestamp = newTimestamp;
        saveState();

        // Deduplicate by group
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const channel = findChannel(channels, chatJid);
          if (!channel) {
            logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
            continue;
          }

          const isMainGroup = group.folder === MAIN_GROUP_FOLDER;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // For non-main groups, only act on trigger messages.
          // Non-trigger messages accumulate in DB and get pulled as
          // context when a trigger eventually arrives.
          if (needsTrigger) {
            const pendingSwitch = getPendingProviderSwitch(chatJid);
            const hasTrigger = groupMessages.some((m) =>
              TRIGGER_PATTERN.test(m.content.trim()),
            );
            const hasFallbackApproval = pendingSwitch
              ? groupMessages.some((m) => isFallbackApproval(m.content.trim()))
              : false;
            if (!hasTrigger && !hasFallbackApproval) continue;
          }

          // Pull all messages since lastAgentTimestamp so non-trigger
          // context that accumulated between triggers is included.
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          const messagesToSend =
            allPending.length > 0 ? allPending : groupMessages;
          const formatted = formatMessages(messagesToSend);

          if (queue.sendMessage(chatJid, formatted)) {
            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            // Show typing indicator while the container processes the piped message
            channel
              .setTyping?.(chatJid, true)
              ?.catch((err) =>
                logger.warn({ chatJid, err }, 'Failed to set typing indicator'),
              );
          } else {
            // No active container — enqueue for a new one
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in message loop');
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/**
 * Startup recovery: check for unprocessed messages in registered groups.
 * Handles crash between advancing lastTimestamp and processing messages.
 */
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

function ensureContainerSystemRunning(): void {
  ensureContainerRuntimeRunning();
  cleanupOrphans();
}

async function main(): Promise<void> {
  ensureContainerSystemRunning();
  initDatabase();
  logger.info('Database initialized');
  loadState();

  // Graceful shutdown handlers
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    await queue.shutdown(10000);
    for (const ch of channels) await ch.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Channel callbacks (shared by all channels)
  const channelOpts = {
    onMessage: (_chatJid: string, msg: NewMessage) => storeMessage(msg),
    onChatMetadata: (
      chatJid: string,
      timestamp: string,
      name?: string,
      channel?: string,
      isGroup?: boolean,
    ) => storeChatMetadata(chatJid, timestamp, name, channel, isGroup),
    registeredGroups: () => registeredGroups,
  };

  if (TELEGRAM_ONLY && !TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_ONLY=true requires TELEGRAM_BOT_TOKEN in .env');
  }

  // Create and connect channels
  if (!TELEGRAM_ONLY) {
    whatsapp = new WhatsAppChannel(channelOpts);
    channels.push(whatsapp);
    await whatsapp.connect();
  }
  if (TELEGRAM_BOT_TOKEN) {
    const telegram = new TelegramChannel(TELEGRAM_BOT_TOKEN, channelOpts);
    channels.push(telegram);
    await telegram.connect();
  }
  if (channels.length === 0) {
    throw new Error(
      'No channels configured. Set TELEGRAM_BOT_TOKEN or disable TELEGRAM_ONLY.',
    );
  }

  // Start subsystems (independently of connection handler)
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) =>
      queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (jid, rawText) => {
      const channel = findChannel(channels, jid);
      if (!channel) {
        logger.warn({ jid }, 'No channel owns JID, cannot send message');
        return;
      }
      const text = formatOutbound(rawText);
      if (text) await channel.sendMessage(jid, text);
    },
  });
  startIpcWatcher({
    sendMessage: (jid, text) => {
      const channel = findChannel(channels, jid);
      if (!channel) throw new Error(`No channel for JID: ${jid}`);
      return channel.sendMessage(jid, text);
    },
    registeredGroups: () => registeredGroups,
    registerGroup,
    syncGroupMetadata: (force) =>
      whatsapp?.syncGroupMetadata(force) ?? Promise.resolve(),
    getAvailableGroups,
    writeGroupsSnapshot: (gf, im, ag, rj) =>
      writeGroupsSnapshot(gf, im, ag, rj),
  });
  queue.setProcessMessagesFn(processGroupMessages);
  recoverPendingMessages();
  startMessageLoop().catch((err) => {
    logger.fatal({ err }, 'Message loop crashed unexpectedly');
    process.exit(1);
  });
}

// Guard: only run when executed directly, not when imported by tests
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname ===
    new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start NanoClaw');
    process.exit(1);
  });
}
