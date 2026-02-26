/**
 * Container Runner for NanoClaw
 * Spawns agent execution in containers and handles IPC
 */
import { ChildProcess, exec, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  CODEX_HOME,
  CONTAINER_IMAGE,
  CONTAINER_MAX_OUTPUT_SIZE,
  CONTAINER_TIMEOUT,
  DATA_DIR,
  DEFAULT_MODEL_PROVIDER,
  DEFAULT_SEARCH_POLICY,
  GROUPS_DIR,
  IDLE_TIMEOUT,
  TIMEZONE,
} from './config.js';
import { validateCodexAuthJson } from './codex-auth.js';
import { readEnvFile } from './env.js';
import { resolveGroupFolderPath, resolveGroupIpcPath } from './group-folder.js';
import { logger } from './logger.js';
import {
  CONTAINER_RUNTIME_BIN,
  readonlyMountArgs,
  stopContainer,
} from './container-runtime.js';
import { validateAdditionalMounts } from './mount-security.js';
import { ModelProvider, RegisteredGroup, SearchPolicy } from './types.js';

// Sentinel markers for robust output parsing (must match agent-runner)
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

export interface ContainerInput {
  prompt: string;
  sessionId?: string;
  groupFolder: string;
  chatJid: string;
  isMain: boolean;
  isScheduledTask?: boolean;
  assistantName?: string;
  provider?: ModelProvider;
  searchPolicy?: SearchPolicy;
  evidenceContext?: string;
  secrets?: Record<string, string>;
}

export interface ContainerOutput {
  status: 'success' | 'error';
  result: string | null;
  newSessionId?: string;
  error?: string;
  provider?: ModelProvider;
}

interface VolumeMount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}

type CodexAskFlagSupport = 'unknown' | 'supported' | 'unsupported';
let codexAskFlagSupport: CodexAskFlagSupport = 'unknown';

/** @internal - test helper */
export function _resetCodexCompatibilityCacheForTests(): void {
  codexAskFlagSupport = 'unknown';
}

function buildVolumeMounts(
  group: RegisteredGroup,
  isMain: boolean,
): VolumeMount[] {
  const mounts: VolumeMount[] = [];
  const projectRoot = process.cwd();
  const groupDir = resolveGroupFolderPath(group.folder);

  if (isMain) {
    // Main gets the project root read-only. Writable paths the agent needs
    // (group folder, IPC, .claude/) are mounted separately below.
    // Read-only prevents the agent from modifying host application code
    // (src/, dist/, package.json, etc.) which would bypass the sandbox
    // entirely on next restart.
    mounts.push({
      hostPath: projectRoot,
      containerPath: '/workspace/project',
      readonly: true,
    });

    // Main also gets its group folder as the working directory
    mounts.push({
      hostPath: groupDir,
      containerPath: '/workspace/group',
      readonly: false,
    });
  } else {
    // Other groups only get their own folder
    mounts.push({
      hostPath: groupDir,
      containerPath: '/workspace/group',
      readonly: false,
    });

    // Global memory directory (read-only for non-main)
    // Only directory mounts are supported, not file mounts
    const globalDir = path.join(GROUPS_DIR, 'global');
    if (fs.existsSync(globalDir)) {
      mounts.push({
        hostPath: globalDir,
        containerPath: '/workspace/global',
        readonly: true,
      });
    }
  }

  // Per-group Claude sessions directory (isolated from other groups)
  // Each group gets their own .claude/ to prevent cross-group session access
  const groupSessionsDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    '.claude',
  );
  fs.mkdirSync(groupSessionsDir, { recursive: true });
  const settingsFile = path.join(groupSessionsDir, 'settings.json');
  if (!fs.existsSync(settingsFile)) {
    fs.writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          env: {
            // Enable agent swarms (subagent orchestration)
            // https://code.claude.com/docs/en/agent-teams#orchestrate-teams-of-claude-code-sessions
            CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
            // Load CLAUDE.md from additional mounted directories
            // https://code.claude.com/docs/en/memory#load-memory-from-additional-directories
            CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1',
            // Enable Claude's memory feature (persists user preferences between sessions)
            // https://code.claude.com/docs/en/memory#manage-auto-memory
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
          },
        },
        null,
        2,
      ) + '\n',
    );
  }

  // Sync skills from container/skills/ into each group's .claude/skills/
  const skillsSrc = path.join(process.cwd(), 'container', 'skills');
  const skillsDst = path.join(groupSessionsDir, 'skills');
  if (fs.existsSync(skillsSrc)) {
    for (const skillDir of fs.readdirSync(skillsSrc)) {
      const srcDir = path.join(skillsSrc, skillDir);
      if (!fs.statSync(srcDir).isDirectory()) continue;
      const dstDir = path.join(skillsDst, skillDir);
      fs.cpSync(srcDir, dstDir, { recursive: true });
    }
  }
  mounts.push({
    hostPath: groupSessionsDir,
    containerPath: '/home/node/.claude',
    readonly: false,
  });

  // Per-group IPC namespace: each group gets its own IPC directory
  // This prevents cross-group privilege escalation via IPC
  const groupIpcDir = resolveGroupIpcPath(group.folder);
  fs.mkdirSync(path.join(groupIpcDir, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'input'), { recursive: true });
  mounts.push({
    hostPath: groupIpcDir,
    containerPath: '/workspace/ipc',
    readonly: false,
  });

  // Copy agent-runner source into a per-group writable location so agents
  // can customize it (add tools, change behavior) without affecting other
  // groups. Recompiled on container startup via entrypoint.sh.
  const agentRunnerSrc = path.join(
    projectRoot,
    'container',
    'agent-runner',
    'src',
  );
  const groupAgentRunnerDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    'agent-runner-src',
  );
  if (!fs.existsSync(groupAgentRunnerDir) && fs.existsSync(agentRunnerSrc)) {
    fs.cpSync(agentRunnerSrc, groupAgentRunnerDir, { recursive: true });
  }
  mounts.push({
    hostPath: groupAgentRunnerDir,
    containerPath: '/app/src',
    readonly: false,
  });

  // Additional mounts validated against external allowlist (tamper-proof from containers)
  if (group.containerConfig?.additionalMounts) {
    const validatedMounts = validateAdditionalMounts(
      group.containerConfig.additionalMounts,
      group.name,
      isMain,
    );
    mounts.push(...validatedMounts);
  }

  return mounts;
}

/**
 * Read allowed secrets from .env for passing to the container via stdin.
 * Secrets are never written to disk or mounted as files.
 */
function readSecrets(provider: ModelProvider): Record<string, string> {
  const envSecrets = readEnvFile(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']);
  if (provider !== 'claude') return {};

  if (envSecrets.ANTHROPIC_API_KEY) {
    logger.warn(
      'ANTHROPIC_API_KEY is present but ignored because OAuth-only policy is enforced',
    );
  }
  if (!envSecrets.CLAUDE_CODE_OAUTH_TOKEN) {
    return {};
  }
  return { CLAUDE_CODE_OAUTH_TOKEN: envSecrets.CLAUDE_CODE_OAUTH_TOKEN };
}

function resolveProvider(group: RegisteredGroup, input: ContainerInput): ModelProvider {
  return (
    input.provider ||
    group.containerConfig?.modelProvider ||
    DEFAULT_MODEL_PROVIDER
  );
}

function resolveSearchPolicy(group: RegisteredGroup, input: ContainerInput): SearchPolicy {
  return (
    input.searchPolicy ||
    group.containerConfig?.searchPolicy ||
    DEFAULT_SEARCH_POLICY
  );
}

function isHealthOrResearchPrompt(prompt: string): boolean {
  const p = prompt.toLowerCase();
  return (
    /sleep|debt|insomnia|circadian|nutrition|exercise|caffeine|pmid|pubmed|research|rct|meta/.test(p) ||
    /today|latest|current|recent|update|news|guideline|guidelines|price|schedule/.test(p) ||
    /수면|부채|운동|영양|카페인|연구|근거|출처|논문|최신|오늘|업데이트|가이드라인/.test(prompt)
  );
}

function shouldEnableCodexSearch(policy: SearchPolicy, prompt: string): boolean {
  if (policy === 'off') return false;
  if (policy === 'on') return true;
  return isHealthOrResearchPrompt(prompt);
}

function validateCodexOAuth(): { ok: boolean; message?: string } {
  const authPath = path.join(CODEX_HOME, 'auth.json');
  if (!fs.existsSync(authPath)) {
    return {
      ok: false,
      message: `Codex OAuth credentials not found at ${authPath}. Run "codex login" first.`,
    };
  }

  try {
    const raw = fs.readFileSync(authPath, 'utf-8');
    const validation = validateCodexAuthJson(raw);
    try {
      const auth = JSON.parse(raw) as { OPENAI_API_KEY?: string | null };
      if (auth.OPENAI_API_KEY) {
        logger.warn('OPENAI_API_KEY is present in codex auth.json but ignored because OAuth-only policy is enforced');
      }
    } catch {
      // Ignore optional warning parsing; validation already handles parse result.
    }
    return validation;
  } catch (err) {
    return {
      ok: false,
      message: `Failed to read Codex auth.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function extractSourcesFromJsonLine(line: string): Array<Record<string, string>> {
  try {
    const obj = JSON.parse(line);
    const found: Array<Record<string, string>> = [];
    const walk = (value: unknown, parent?: Record<string, unknown>) => {
      if (!value) return;
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
        return;
      }
      if (typeof value === 'object') {
        const rec = value as Record<string, unknown>;
        const url = typeof rec.url === 'string' ? rec.url : undefined;
        const title = typeof rec.title === 'string' ? rec.title : undefined;
        const pmid = typeof rec.pmid === 'string' ? rec.pmid : undefined;
        const publishedAt =
          typeof rec.publishedAt === 'string'
            ? rec.publishedAt
            : typeof rec.published_at === 'string'
              ? rec.published_at
              : undefined;
        if (url || pmid) {
          found.push({
            title: title || (typeof parent?.title === 'string' ? parent.title : undefined) || '',
            url: url || '',
            pmid: pmid || '',
            publishedAt: publishedAt || '',
          });
        }
        for (const next of Object.values(rec)) {
          walk(next, rec);
        }
      }
    };
    walk(obj);
    return found.filter((s) => s.url || s.pmid);
  } catch {
    return [];
  }
}

function dedupeSources(
  sources: Array<Record<string, string>>,
): Array<Record<string, string>> {
  const seen = new Set<string>();
  const deduped: Array<Record<string, string>> = [];
  for (const source of sources) {
    const key = `${source.url || ''}|${source.pmid || ''}|${source.title || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(source);
  }
  return deduped;
}

async function runCodexAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  _onProcess: (proc: ChildProcess, containerName: string) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<ContainerOutput> {
  const authCheck = validateCodexOAuth();
  if (!authCheck.ok) {
    return {
      status: 'error',
      result: null,
      error: authCheck.message,
      provider: 'codex',
    };
  }

  const groupDir = resolveGroupFolderPath(group.folder);
  fs.mkdirSync(groupDir, { recursive: true });
  const logsDir = path.join(groupDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputFile = path.join(logsDir, `codex-last-${timestamp}.txt`);
  const searchPolicy = resolveSearchPolicy(group, input);
  const requestedSearch = shouldEnableCodexSearch(searchPolicy, input.prompt);
  const useAskForApprovalProbe = codexAskFlagSupport !== 'unsupported';
  const runCodexOnce = async (options: {
    useSearch: boolean;
    useAskForApprovalFlag: boolean;
  }): Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    sources: Array<Record<string, string>>;
    spawnError?: string;
  }> =>
    new Promise((resolve) => {
      const args = [
        ...(options.useSearch ? ['--search'] : []),
        'exec',
        '--json',
        '--skip-git-repo-check',
        '--sandbox',
        'workspace-write',
        ...(options.useAskForApprovalFlag ? ['--ask-for-approval', 'never'] : []),
        '-C',
        groupDir,
        '--output-last-message',
        outputFile,
        '-',
      ];

      logger.info(
        {
          group: group.name,
          searchPolicy,
          enableSearch: options.useSearch,
          askForApprovalFlag: options.useAskForApprovalFlag,
          codexHome: CODEX_HOME,
        },
        'Spawning codex agent',
      );

      const proc = spawn('codex', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CODEX_HOME,
        },
      });

      let stdout = '';
      let stderr = '';
      const sources: Array<Record<string, string>> = [];

      proc.stdout.on('data', (data) => {
        const chunk = data.toString();
        stdout += chunk;
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          sources.push(...extractSourcesFromJsonLine(line));
        }
      });

      proc.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      proc.stdin.on('error', (err) => {
        stderr += `\n[stdin] ${err.message}`;
        logger.warn(
          { group: group.name, err: err.message },
          'Codex stdin write failed; waiting for process exit',
        );
      });

      proc.on('error', (err) => {
        resolve({
          code: null,
          stdout,
          stderr,
          sources,
          spawnError: `Codex spawn error: ${err.message}`,
        });
      });

      proc.on('close', (code) => {
        resolve({ code, stdout, stderr, sources });
      });

      try {
        proc.stdin.write(input.prompt);
        proc.stdin.end();
      } catch (err) {
        resolve({
          code: null,
          stdout,
          stderr,
          sources,
          spawnError: `Codex stdin write error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

  const first = await runCodexOnce({
    useSearch: requestedSearch,
    useAskForApprovalFlag: useAskForApprovalProbe,
  });
  if (first.spawnError) {
    return {
      status: 'error',
      result: null,
      error: first.spawnError,
      provider: 'codex',
    };
  }

  let finalRun = first;
  let askForApprovalFlagDisabled = false;
  let searchDegraded = false;
  let combinedErrorText = `${first.stdout}\n${first.stderr}`.toLowerCase();
  const askFlagUnsupported =
    combinedErrorText.includes('--ask-for-approval') &&
    (combinedErrorText.includes('unknown option') ||
      combinedErrorText.includes('unknown argument') ||
      combinedErrorText.includes('unrecognized option') ||
      combinedErrorText.includes('unexpected argument'));

  if (first.code !== 0 && askFlagUnsupported) {
    codexAskFlagSupport = 'unsupported';
    if (requestedSearch) {
      logger.warn(
        { group: group.name },
        'Legacy Codex CLI detected; retrying without --ask-for-approval and --search',
      );
      searchDegraded = true;
    }
    logger.warn(
      { group: group.name },
      'Codex ask-for-approval flag unsupported; retrying without the flag',
    );
    askForApprovalFlagDisabled = true;
    finalRun = await runCodexOnce({
      useSearch: requestedSearch ? false : requestedSearch,
      useAskForApprovalFlag: false,
    });
    if (finalRun.spawnError) {
      return {
        status: 'error',
        result: null,
        error: finalRun.spawnError,
        provider: 'codex',
      };
    }
    combinedErrorText = `${finalRun.stdout}\n${finalRun.stderr}`.toLowerCase();
  } else if (first.code === 0 && useAskForApprovalProbe && codexAskFlagSupport === 'unknown') {
    codexAskFlagSupport = 'supported';
  }

  const searchFlagUnsupported =
    combinedErrorText.includes('--search') &&
    (combinedErrorText.includes('unknown option') ||
      combinedErrorText.includes('unknown argument') ||
      combinedErrorText.includes('unrecognized option') ||
      combinedErrorText.includes('unexpected argument'));

  if (requestedSearch && finalRun.code !== 0 && searchFlagUnsupported) {
    logger.warn(
      { group: group.name },
      'Codex search flag unsupported; retrying without --search',
    );
    searchDegraded = true;
    finalRun = await runCodexOnce({
      useSearch: false,
      useAskForApprovalFlag: !askForApprovalFlagDisabled,
    });
    if (finalRun.spawnError) {
      return {
        status: 'error',
        result: null,
        error: finalRun.spawnError,
        provider: 'codex',
      };
    }
  }

  if (finalRun.code !== 0) {
    return {
      status: 'error',
      result: null,
      error: `Codex exited with code ${finalRun.code}: ${finalRun.stderr.slice(-300)}`,
      provider: 'codex',
    };
  }

  let result = '';
  try {
    result = fs.readFileSync(outputFile, 'utf-8').trim();
  } catch {
    // fallback to stdout if output file was not produced
    result = finalRun.stdout.trim();
  }

  if (!result) {
    return {
      status: 'error',
      result: null,
      error: 'Codex completed without a final response.',
      provider: 'codex',
    };
  }

  if (searchDegraded) {
    result = `검색 비활성 상태: 현재 Codex CLI에서 --search를 지원하지 않아 local reference only 모드로 실행했습니다.\n\n${result}`;
  }

  const evidenceSources = dedupeSources(finalRun.sources).slice(0, 10);
  if (evidenceSources.length > 0) {
    result += `\n<internal>${JSON.stringify({ evidence: evidenceSources })}</internal>`;
  }

  const output: ContainerOutput = {
    status: 'success',
    result,
    provider: 'codex',
  };
  if (onOutput) {
    await onOutput(output);
  }
  return output;
}

function buildContainerArgs(
  mounts: VolumeMount[],
  containerName: string,
): string[] {
  const args: string[] = ['run', '-i', '--rm', '--name', containerName];

  // Pass host timezone so container's local time matches the user's
  args.push('-e', `TZ=${TIMEZONE}`);

  // Run as host user so bind-mounted files are accessible.
  // Skip when running as root (uid 0), as the container's node user (uid 1000),
  // or when getuid is unavailable (native Windows without WSL).
  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  if (hostUid != null && hostUid !== 0 && hostUid !== 1000) {
    args.push('--user', `${hostUid}:${hostGid}`);
    args.push('-e', 'HOME=/home/node');
  }

  for (const mount of mounts) {
    if (mount.readonly) {
      args.push(...readonlyMountArgs(mount.hostPath, mount.containerPath));
    } else {
      args.push('-v', `${mount.hostPath}:${mount.containerPath}`);
    }
  }

  args.push(CONTAINER_IMAGE);

  return args;
}

export async function runContainerAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  onProcess: (proc: ChildProcess, containerName: string) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
): Promise<ContainerOutput> {
  const provider = resolveProvider(group, input);
  if (provider === 'codex') {
    return runCodexAgent(group, input, onProcess, onOutput);
  }

  const claudeSecrets = readSecrets(provider);
  if (provider === 'claude' && !claudeSecrets.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      status: 'error',
      result: null,
      error: 'CLAUDE_CODE_OAUTH_TOKEN is required (OAuth-only policy).',
      provider: 'claude',
    };
  }

  const startTime = Date.now();

  const groupDir = resolveGroupFolderPath(group.folder);
  fs.mkdirSync(groupDir, { recursive: true });

  const mounts = buildVolumeMounts(group, input.isMain);
  const safeName = group.folder.replace(/[^a-zA-Z0-9-]/g, '-');
  const containerName = `nanoclaw-${safeName}-${Date.now()}`;
  const containerArgs = buildContainerArgs(mounts, containerName);

  logger.debug(
    {
      group: group.name,
      containerName,
      mounts: mounts.map(
        (m) =>
          `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
      ),
      containerArgs: containerArgs.join(' '),
    },
    'Container mount configuration',
  );

  logger.info(
    {
      group: group.name,
      containerName,
      mountCount: mounts.length,
      isMain: input.isMain,
    },
    'Spawning container agent',
  );

  const logsDir = path.join(groupDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  return new Promise((resolve) => {
    const container = spawn(CONTAINER_RUNTIME_BIN, containerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    onProcess(container, containerName);

    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // Pass secrets via stdin (never written to disk or mounted as files)
    input.secrets = claudeSecrets;
    container.stdin.write(JSON.stringify(input));
    container.stdin.end();
    // Remove secrets from input so they don't appear in logs
    delete input.secrets;

    // Streaming output: parse OUTPUT_START/END marker pairs as they arrive
    let parseBuffer = '';
    let newSessionId: string | undefined;
    let outputChain = Promise.resolve();

    container.stdout.on('data', (data) => {
      const chunk = data.toString();

      // Always accumulate for logging
      if (!stdoutTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
          logger.warn(
            { group: group.name, size: stdout.length },
            'Container stdout truncated due to size limit',
          );
        } else {
          stdout += chunk;
        }
      }

      // Stream-parse for output markers
      if (onOutput) {
        parseBuffer += chunk;
        let startIdx: number;
        while ((startIdx = parseBuffer.indexOf(OUTPUT_START_MARKER)) !== -1) {
          const endIdx = parseBuffer.indexOf(OUTPUT_END_MARKER, startIdx);
          if (endIdx === -1) break; // Incomplete pair, wait for more data

          const jsonStr = parseBuffer
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
          parseBuffer = parseBuffer.slice(endIdx + OUTPUT_END_MARKER.length);

          try {
            const parsed: ContainerOutput = JSON.parse(jsonStr);
            parsed.provider = provider;
            if (parsed.newSessionId) {
              newSessionId = parsed.newSessionId;
            }
            hadStreamingOutput = true;
            // Activity detected — reset the hard timeout
            resetTimeout();
            // Call onOutput for all markers (including null results)
            // so idle timers start even for "silent" query completions.
            outputChain = outputChain.then(() => onOutput(parsed));
          } catch (err) {
            logger.warn(
              { group: group.name, error: err },
              'Failed to parse streamed output chunk',
            );
          }
        }
      }
    });

    container.stderr.on('data', (data) => {
      const chunk = data.toString();
      const lines = chunk.trim().split('\n');
      for (const line of lines) {
        if (line) logger.debug({ container: group.folder }, line);
      }
      // Don't reset timeout on stderr — SDK writes debug logs continuously.
      // Timeout only resets on actual output (OUTPUT_MARKER in stdout).
      if (stderrTruncated) return;
      const remaining = CONTAINER_MAX_OUTPUT_SIZE - stderr.length;
      if (chunk.length > remaining) {
        stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
        logger.warn(
          { group: group.name, size: stderr.length },
          'Container stderr truncated due to size limit',
        );
      } else {
        stderr += chunk;
      }
    });

    let timedOut = false;
    let hadStreamingOutput = false;
    const configTimeout = group.containerConfig?.timeout || CONTAINER_TIMEOUT;
    // Grace period: hard timeout must be at least IDLE_TIMEOUT + 30s so the
    // graceful _close sentinel has time to trigger before the hard kill fires.
    const timeoutMs = Math.max(configTimeout, IDLE_TIMEOUT + 30_000);

    const killOnTimeout = () => {
      timedOut = true;
      logger.error(
        { group: group.name, containerName },
        'Container timeout, stopping gracefully',
      );
      exec(stopContainer(containerName), { timeout: 15000 }, (err) => {
        if (err) {
          logger.warn(
            { group: group.name, containerName, err },
            'Graceful stop failed, force killing',
          );
          container.kill('SIGKILL');
        }
      });
    };

    let timeout = setTimeout(killOnTimeout, timeoutMs);

    // Reset the timeout whenever there's activity (streaming output)
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(killOnTimeout, timeoutMs);
    };

    container.on('close', (code) => {
      clearTimeout(timeout);
      const duration = Date.now() - startTime;

      if (timedOut) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const timeoutLog = path.join(logsDir, `container-${ts}.log`);
        fs.writeFileSync(
          timeoutLog,
          [
            `=== Container Run Log (TIMEOUT) ===`,
            `Timestamp: ${new Date().toISOString()}`,
            `Group: ${group.name}`,
            `Container: ${containerName}`,
            `Duration: ${duration}ms`,
            `Exit Code: ${code}`,
            `Had Streaming Output: ${hadStreamingOutput}`,
          ].join('\n'),
        );

        // Timeout after output = idle cleanup, not failure.
        // The agent already sent its response; this is just the
        // container being reaped after the idle period expired.
        if (hadStreamingOutput) {
          logger.info(
            { group: group.name, containerName, duration, code },
            'Container timed out after output (idle cleanup)',
          );
          outputChain.then(() => {
            resolve({
              status: 'success',
              result: null,
              newSessionId,
              provider,
            });
          });
          return;
        }

        logger.error(
          { group: group.name, containerName, duration, code },
          'Container timed out with no output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container timed out after ${configTimeout}ms`,
          provider,
        });
        return;
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const logFile = path.join(logsDir, `container-${timestamp}.log`);
      const isVerbose =
        process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';

      const logLines = [
        `=== Container Run Log ===`,
        `Timestamp: ${new Date().toISOString()}`,
        `Group: ${group.name}`,
        `IsMain: ${input.isMain}`,
        `Duration: ${duration}ms`,
        `Exit Code: ${code}`,
        `Stdout Truncated: ${stdoutTruncated}`,
        `Stderr Truncated: ${stderrTruncated}`,
        ``,
      ];

      const isError = code !== 0;

      if (isVerbose || isError) {
        logLines.push(
          `=== Input ===`,
          JSON.stringify(input, null, 2),
          ``,
          `=== Container Args ===`,
          containerArgs.join(' '),
          ``,
          `=== Mounts ===`,
          mounts
            .map(
              (m) =>
                `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
            )
            .join('\n'),
          ``,
          `=== Stderr${stderrTruncated ? ' (TRUNCATED)' : ''} ===`,
          stderr,
          ``,
          `=== Stdout${stdoutTruncated ? ' (TRUNCATED)' : ''} ===`,
          stdout,
        );
      } else {
        logLines.push(
          `=== Input Summary ===`,
          `Prompt length: ${input.prompt.length} chars`,
          `Session ID: ${input.sessionId || 'new'}`,
          ``,
          `=== Mounts ===`,
          mounts
            .map((m) => `${m.containerPath}${m.readonly ? ' (ro)' : ''}`)
            .join('\n'),
          ``,
        );
      }

      fs.writeFileSync(logFile, logLines.join('\n'));
      logger.debug({ logFile, verbose: isVerbose }, 'Container log written');

      if (code !== 0) {
        logger.error(
          {
            group: group.name,
            code,
            duration,
            stderr,
            stdout,
            logFile,
          },
          'Container exited with error',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container exited with code ${code}: ${stderr.slice(-200)}`,
          provider,
        });
        return;
      }

      // Streaming mode: wait for output chain to settle, return completion marker
      if (onOutput) {
        outputChain.then(() => {
          logger.info(
            { group: group.name, duration, newSessionId },
            'Container completed (streaming mode)',
          );
          resolve({
            status: 'success',
            result: null,
            newSessionId,
            provider,
          });
        });
        return;
      }

      // Legacy mode: parse the last output marker pair from accumulated stdout
      try {
        // Extract JSON between sentinel markers for robust parsing
        const startIdx = stdout.indexOf(OUTPUT_START_MARKER);
        const endIdx = stdout.indexOf(OUTPUT_END_MARKER);

        let jsonLine: string;
        if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
          jsonLine = stdout
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
        } else {
          // Fallback: last non-empty line (backwards compatibility)
          const lines = stdout.trim().split('\n');
          jsonLine = lines[lines.length - 1];
        }

        const output: ContainerOutput = JSON.parse(jsonLine);

        logger.info(
          {
            group: group.name,
            duration,
            status: output.status,
            hasResult: !!output.result,
          },
          'Container completed',
        );

        resolve({ ...output, provider });
      } catch (err) {
        logger.error(
          {
            group: group.name,
            stdout,
            stderr,
            error: err,
          },
          'Failed to parse container output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Failed to parse container output: ${err instanceof Error ? err.message : String(err)}`,
          provider,
        });
      }
    });

    container.on('error', (err) => {
      clearTimeout(timeout);
      logger.error(
        { group: group.name, containerName, error: err },
        'Container spawn error',
      );
      resolve({
        status: 'error',
        result: null,
        error: `Container spawn error: ${err.message}`,
        provider,
      });
    });
  });
}

export function writeTasksSnapshot(
  groupFolder: string,
  isMain: boolean,
  tasks: Array<{
    id: string;
    groupFolder: string;
    prompt: string;
    schedule_type: string;
    schedule_value: string;
    status: string;
    next_run: string | null;
  }>,
): void {
  // Write filtered tasks to the group's IPC directory
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // Main sees all tasks, others only see their own
  const filteredTasks = isMain
    ? tasks
    : tasks.filter((t) => t.groupFolder === groupFolder);

  const tasksFile = path.join(groupIpcDir, 'current_tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(filteredTasks, null, 2));
}

export interface AvailableGroup {
  jid: string;
  name: string;
  lastActivity: string;
  isRegistered: boolean;
}

/**
 * Write available groups snapshot for the container to read.
 * Only main group can see all available groups (for activation).
 * Non-main groups only see their own registration status.
 */
export function writeGroupsSnapshot(
  groupFolder: string,
  isMain: boolean,
  groups: AvailableGroup[],
  registeredJids: Set<string>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // Main sees all groups; others see nothing (they can't activate groups)
  const visibleGroups = isMain ? groups : [];

  const groupsFile = path.join(groupIpcDir, 'available_groups.json');
  fs.writeFileSync(
    groupsFile,
    JSON.stringify(
      {
        groups: visibleGroups,
        lastSync: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
