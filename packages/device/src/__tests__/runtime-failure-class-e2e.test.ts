import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { testAgentHomeConfig } from './fixtures/test-agent';
/**
 * #869: a Host reads a failed task's runtime failure class from
 * `tasks.get(taskId).result.failure` on the real embedded server, never from
 * `reason`. The path from the adapter's `RuntimeExecutionFailure` to the
 * Host read is the same for every adapter; the adapter tests cover each
 * runtime's classes.
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { startRealServer, submitAgentTask, type RealServerHandle } from './fixtures/real-server';

const fixture = (name: string) => fileURLToPath(new URL(`../../../worker/src/__tests__/fixtures/${name}`, import.meta.url));
const RESETS_AT_SECONDS = 1_792_832_400;
const AGY_WORKER_EXIT_MESSAGE = 'Failed to start a Antigravity process for the session: initialize: worker exited (code -32603)';

/** Spawns the fixture with extra environment the daemon's filtered runtime env would drop. */
const withEnv = (env: Record<string, string>, unwrapPiLauncher = false) => ((command: string, args: readonly string[], options?: SpawnOptions) =>
  spawn(command, unwrapPiLauncher ? args.slice(args.indexOf('--') + 1) : args, { ...options, env: { ...options?.env, ...env } })) as typeof spawn;

const ADAPTERS = {
  agy: () => new AgyAdapter({
    resolveBin: () => ({ command: fixture('fake-acp-agent.mjs'), source: 'path' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] },
    spawnFn: withEnv({
      FAKE_ACP_VERSION: '1.6.1',
      FAKE_ACP_OPEN_ERROR_METHOD: 'session/new',
      FAKE_ACP_OPEN_ERROR_CODE: '-32603',
      FAKE_ACP_OPEN_ERROR_MESSAGE: AGY_WORKER_EXIT_MESSAGE,
    }),
  }),
  claude: () => new ClaudeAdapter({
    resolveBin: () => ({ command: fixture('fake-claude.mjs'), source: 'path' }),
    spawnFn: withEnv({ FAKE_CLAUDE_FAILURES: JSON.stringify([
      { rateLimit: { status: 'rejected', resetsAt: RESETS_AT_SECONDS, rateLimitType: 'five_hour' }, error: 'rate_limit', status: 429 },
    ]) }),
  }),
  codex: () => new CodexAdapter({
    resolveBin: () => ({ command: fixture('fake-codex.mjs'), source: 'path' }),
    spawnFn: withEnv({ FAKE_CODEX_TURN_FAILS: '1', FAKE_CODEX_FAIL_MESSAGE: 'Rate limit reached', FAKE_CODEX_ERROR_INFO: '"rateLimitExceeded"' }),
  }),
  pi: (root: string, providerError = '429 You exceeded your current quota') => new PiAdapter({
    resolveBin: () => ({ command: fixture('fake-pi.mjs'), source: 'env' }),
    byokLauncher: { command: fixture('fake-pi.mjs'), profileDbPath: path.join(root, 'profiles.db'), sessionDir: path.join(root, 'sessions') },
    validateProviderProfileBinding: async () => {},
    spawnFn: withEnv({ FAKE_PI_AUTO_RETRY_FAIL: '1', FAKE_PI_AUTO_RETRY_FINAL_ERROR: providerError }, true),
  }),
} satisfies Record<string, (root: string) => RuntimeAdapter>;

let real: RealServerHandle | undefined;
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.stop();
  await real?.close();
  daemon = undefined;
  real = undefined;
  vi.unstubAllEnvs();
});

async function failedTask(runtime: keyof typeof ADAPTERS, providerError?: string) {
  if (runtime === 'agy') vi.stubEnv('FAKE_ACP_VERSION', '1.6.1');
  const productId = `failure-class-${runtime}`;
  real = await startRealServer({ productId, longPollHoldMs: 50 });
  const server = real;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-failure-class-'));
  daemon = createDaemonWithAdapters({
    storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' },
    productName: 'Failure class test', productId, serverUrl: server.url,
    storeDir: path.join(root, 'store'),
    agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, runWithoutAsking: true,
  }, [ADAPTERS[runtime](root, providerError)], { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } });
  const record = await daemon.pair((await server.createPairingCode()).code);
  await daemon.start();
  await vi.waitFor(async () => {
    expect((await server.byok.machines.list()).find((machine) => machine.deviceId === record.deviceId)?.connected).toBe(true);
  });
  const taskId = await submitAgentTask(server, {
    taskId: `task-failure-class-${runtime}`, deviceId: record.deviceId, instruction: 'say hi', runtime,
    ...(runtime !== 'pi' ? {} : { target: {
      lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', modelId: 'fixture', providerProfile: {
        profileRef: 'fixture', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [],
      } },
    } }),
  });
  return vi.waitFor(async () => {
    const snapshot = await server.byok.tasks.get(taskId);
    expect(snapshot?.state).toBe('Failed');
    return snapshot!.result!;
  }, { timeout: 15_000 });
}

describe('the runtime failure class through the real embedded server (#869)', () => {
  it('reads an agy worker-exit start failure as retryable runtime_exited (#3252)', async () => {
    const result = await failedTask('agy');
    expect(result).toMatchObject({
      state: 'Failed',
      retryable: true,
      failure: { class: 'runtime_exited' },
      reason: AGY_WORKER_EXIT_MESSAGE,
    });
    const terminal = await real!.byok.tasks.deviceTerminal('task-failure-class-agy');
    expect(terminal?.envelope).toMatchObject({
      type: 'task.fail',
      payload: {
        executor: { id: 'agy' },
        retryable: true,
        failure: { class: 'runtime_exited' },
        reason: AGY_WORKER_EXIT_MESSAGE,
      },
    });
  }, 30_000);

  it('reads a Claude quota failure with the time the runtime said it resets and its scope', async () => {
    const result = await failedTask('claude');
    expect(result.failure).toEqual({ class: 'quota', resetsAt: new Date(RESETS_AT_SECONDS * 1000).toISOString(), scope: 'account' });
    expect(result.reason).toBe('claude reported terminal task failure');
  }, 30_000);

  it('reads a Codex 429 as rate_limited', async () => {
    const result = await failedTask('codex');
    expect(result.failure).toEqual({ class: 'rate_limited' });
    expect(result.reason).toBe('Rate limit reached');
  }, 30_000);

  it('reads a Pi provider model refusal as a failed task after claim', async () => {
    const result = await failedTask('pi', '404 {"error":{"code":"model_not_found","message":"No such model"}}');
    expect(result.failure).toEqual({ class: 'model_unavailable' });
  }, 30_000);

  it('reads a Pi failure with no structured evidence as unknown', async () => {
    const result = await failedTask('pi');
    expect(result.failure).toEqual({ class: 'unknown' });
  }, 30_000);
});
