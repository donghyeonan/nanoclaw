import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { spawn } from 'child_process';
import fs from 'fs';

// Sentinel markers must match container-runner.ts
const OUTPUT_START_MARKER = '---NANOCLAW_OUTPUT_START---';
const OUTPUT_END_MARKER = '---NANOCLAW_OUTPUT_END---';

// Mock config
vi.mock('./config.js', () => ({
  CODEX_HOME: '/tmp/nanoclaw-test-codex-home',
  CONTAINER_IMAGE: 'nanoclaw-agent:latest',
  CONTAINER_MAX_OUTPUT_SIZE: 10485760,
  CONTAINER_TIMEOUT: 1800000, // 30min
  DATA_DIR: '/tmp/nanoclaw-test-data',
  DEFAULT_MODEL_PROVIDER: 'claude',
  DEFAULT_SEARCH_POLICY: 'health_only',
  GROUPS_DIR: '/tmp/nanoclaw-test-groups',
  IDLE_TIMEOUT: 1800000, // 30min
  OAUTH_ONLY: false,
  TIMEZONE: 'America/Los_Angeles',
}));

// Mock logger
vi.mock('./logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('./env.js', () => ({
  readEnvFile: vi.fn(() => ({
    CLAUDE_CODE_OAUTH_TOKEN: 'test-oauth-token',
  })),
}));

// Mock fs
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn(),
      writeFileSync: vi.fn(),
      readFileSync: vi.fn(() => ''),
      readdirSync: vi.fn(() => []),
      statSync: vi.fn(() => ({ isDirectory: () => false })),
      copyFileSync: vi.fn(),
    },
  };
});

// Mock mount-security
vi.mock('./mount-security.js', () => ({
  validateAdditionalMounts: vi.fn(() => []),
}));

// Create a controllable fake ChildProcess
function createFakeProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = vi.fn();
  proc.pid = 12345;
  return proc;
}

let fakeProc: ReturnType<typeof createFakeProcess>;

// Mock child_process.spawn
vi.mock('child_process', async () => {
  const actual =
    await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: vi.fn(() => fakeProc),
    exec: vi.fn(
      (_cmd: string, _opts: unknown, cb?: (err: Error | null) => void) => {
        if (cb) cb(null);
        return new EventEmitter();
      },
    ),
  };
});

import {
  _resetCodexCompatibilityCacheForTests,
  runContainerAgent,
  ContainerOutput,
} from './container-runner.js';
import type { RegisteredGroup } from './types.js';

const testGroup: RegisteredGroup = {
  name: 'Test Group',
  folder: 'test-group',
  trigger: '@Andy',
  added_at: new Date().toISOString(),
};

const testInput = {
  prompt: 'Hello',
  groupFolder: 'test-group',
  chatJid: 'test@g.us',
  isMain: false,
};

function emitOutputMarker(
  proc: ReturnType<typeof createFakeProcess>,
  output: ContainerOutput,
) {
  const json = JSON.stringify(output);
  proc.stdout.push(`${OUTPUT_START_MARKER}\n${json}\n${OUTPUT_END_MARKER}\n`);
}

describe('container-runner timeout behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fakeProc = createFakeProcess();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(spawn).mockClear();
  });

  it('timeout after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output with a result
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Here is my response',
      newSessionId: 'session-123',
    });

    // Let output processing settle
    await vi.advanceTimersByTimeAsync(10);

    // Fire the hard timeout (IDLE_TIMEOUT + 30s = 1830000ms)
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event (as if container was stopped by the timeout)
    fakeProc.emit('close', 137);

    // Let the promise resolve
    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-123');
    expect(onOutput).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'Here is my response' }),
    );
  });

  it('timeout with no output resolves as error', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // No output emitted — fire the hard timeout
    await vi.advanceTimersByTimeAsync(1830000);

    // Emit close event
    fakeProc.emit('close', 137);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('error');
    expect(result.error).toContain('timed out');
    expect(onOutput).not.toHaveBeenCalled();
  });

  it('normal exit after output resolves as success', async () => {
    const onOutput = vi.fn(async () => {});
    const resultPromise = runContainerAgent(
      testGroup,
      testInput,
      () => {},
      onOutput,
    );

    // Emit output
    emitOutputMarker(fakeProc, {
      status: 'success',
      result: 'Done',
      newSessionId: 'session-456',
    });

    await vi.advanceTimersByTimeAsync(10);

    // Normal exit (no timeout)
    fakeProc.emit('close', 0);

    await vi.advanceTimersByTimeAsync(10);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.newSessionId).toBe('session-456');
  });
});

describe('container-runner codex provider', () => {
  beforeEach(() => {
    fakeProc = createFakeProcess();
    _resetCodexCompatibilityCacheForTests();
    vi.mocked(spawn).mockClear();
    vi.mocked(spawn).mockImplementation(
      () => fakeProc as unknown as ReturnType<typeof spawn>,
    );
    vi.mocked(fs.existsSync).mockImplementation((target) => {
      const p = String(target);
      if (p.endsWith('/auth.json')) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((target) => {
      const p = String(target);
      if (p.endsWith('/auth.json')) {
        return JSON.stringify({ auth_mode: 'chatgpt' });
      }
      return 'codex result';
    });
  });

  it('enables --search when codex searchPolicy is on', async () => {
    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'on',
      },
      () => {},
    );

    fakeProc.emit('close', 0);
    const result = await resultPromise;

    expect(result.status).toBe('success');
    const spawnArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(spawnArgs).toContain('--search');
  });

  it('omits --search when health_only prompt is non-health', async () => {
    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'health_only',
        prompt: 'hello team',
      },
      () => {},
    );

    fakeProc.emit('close', 0);
    const result = await resultPromise;

    expect(result.status).toBe('success');
    const spawnArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
    expect(spawnArgs).not.toContain('--search');
  });

  it('retries without --search when codex does not support the flag', async () => {
    const firstProc = createFakeProcess();
    const secondProc = createFakeProcess();
    vi.mocked(spawn)
      .mockImplementationOnce(
        () => firstProc as unknown as ReturnType<typeof spawn>,
      )
      .mockImplementationOnce(
        () => secondProc as unknown as ReturnType<typeof spawn>,
      );

    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'on',
      },
      () => {},
    );

    firstProc.stderr.push("unknown option '--search'");
    firstProc.emit('close', 1);
    await vi.waitFor(() => {
      expect(vi.mocked(spawn).mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    secondProc.emit('close', 0);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.result).toContain('검색 비활성 상태');

    const firstArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
    const secondArgs = vi.mocked(spawn).mock.calls[1][1] as string[];
    expect(firstArgs).toContain('--search');
    expect(secondArgs).not.toContain('--search');
  });

  it('retries without --ask-for-approval when codex does not support the flag', async () => {
    const firstProc = createFakeProcess();
    const secondProc = createFakeProcess();
    vi.mocked(spawn)
      .mockImplementationOnce(
        () => firstProc as unknown as ReturnType<typeof spawn>,
      )
      .mockImplementationOnce(
        () => secondProc as unknown as ReturnType<typeof spawn>,
      );

    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'off',
      },
      () => {},
    );

    firstProc.stderr.push("error: unexpected argument '--ask-for-approval' found");
    firstProc.stdin.emit('error', new Error('write EPIPE'));
    firstProc.emit('close', 2);
    await vi.waitFor(() => {
      expect(vi.mocked(spawn).mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    secondProc.emit('close', 0);

    const result = await resultPromise;
    expect(result.status).toBe('success');

    const firstArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
    const secondArgs = vi.mocked(spawn).mock.calls[1][1] as string[];
    expect(firstArgs).toContain('--ask-for-approval');
    expect(secondArgs).not.toContain('--ask-for-approval');
  });

  it('disables --search too when ask-for-approval is unsupported on legacy codex', async () => {
    const firstProc = createFakeProcess();
    const secondProc = createFakeProcess();
    vi.mocked(spawn)
      .mockImplementationOnce(
        () => firstProc as unknown as ReturnType<typeof spawn>,
      )
      .mockImplementationOnce(
        () => secondProc as unknown as ReturnType<typeof spawn>,
      );

    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'on',
      },
      () => {},
    );

    firstProc.stderr.push("error: unexpected argument '--ask-for-approval' found");
    firstProc.stdin.emit('error', new Error('write EPIPE'));
    firstProc.emit('close', 2);
    await vi.waitFor(() => {
      expect(vi.mocked(spawn).mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    secondProc.emit('close', 0);

    const result = await resultPromise;
    expect(result.status).toBe('success');
    expect(result.result).toContain('검색 비활성 상태');

    const firstArgs = vi.mocked(spawn).mock.calls[0][1] as string[];
    const secondArgs = vi.mocked(spawn).mock.calls[1][1] as string[];
    expect(firstArgs).toContain('--search');
    expect(secondArgs).not.toContain('--search');
    expect(secondArgs).not.toContain('--ask-for-approval');
  });

  it('caches unsupported ask-for-approval and skips probe on next run', async () => {
    const firstProc = createFakeProcess();
    const secondProc = createFakeProcess();
    const thirdProc = createFakeProcess();
    vi.mocked(spawn)
      .mockImplementationOnce(
        () => firstProc as unknown as ReturnType<typeof spawn>,
      )
      .mockImplementationOnce(
        () => secondProc as unknown as ReturnType<typeof spawn>,
      )
      .mockImplementationOnce(
        () => thirdProc as unknown as ReturnType<typeof spawn>,
      );

    const firstRun = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'off',
      },
      () => {},
    );
    firstProc.stderr.push("error: unexpected argument '--ask-for-approval' found");
    firstProc.stdin.emit('error', new Error('write EPIPE'));
    firstProc.emit('close', 2);
    await vi.waitFor(() => {
      expect(vi.mocked(spawn).mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    secondProc.emit('close', 0);
    await firstRun;

    const secondRun = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'off',
      },
      () => {},
    );
    thirdProc.emit('close', 0);
    await secondRun;

    const thirdArgs = vi.mocked(spawn).mock.calls[2][1] as string[];
    expect(thirdArgs).not.toContain('--ask-for-approval');
  });

  it('accepts codex auth.json token bundle format without auth_mode', async () => {
    vi.mocked(fs.readFileSync).mockImplementation((target) => {
      const p = String(target);
      if (p.endsWith('/auth.json')) {
        return JSON.stringify({
          tokens: {
            id_token: 'id-token',
            access_token: 'access-token',
          },
        });
      }
      return 'codex result';
    });

    const resultPromise = runContainerAgent(
      testGroup,
      {
        ...testInput,
        provider: 'codex',
        searchPolicy: 'off',
      },
      () => {},
    );

    fakeProc.emit('close', 0);
    const result = await resultPromise;
    expect(result.status).toBe('success');
  });
});
