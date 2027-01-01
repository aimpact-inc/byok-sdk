import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { GrokAdapter } from '@byok-sdk/worker/grok';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { type Daemon, type DaemonConfig } from '../daemon/create-daemon';
import { createBrains } from '@byok-sdk/worker';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import type { BrainEnvironmentPolicy } from '@byok-sdk/brain';
import {
  type LoginShellSnapshot,
  BrainEnvironmentUnavailableError,
  setLoginShellSnapshotSource,
} from '@byok-sdk/platform';
import type { BrainAdapter } from '@byok-sdk/brain/internal';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { StubBrainAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { createTestDaemonWithAdapters, toDriverAdapter } from './fixtures/test-device';

/**
 * #1095: every adapter builds its children's environment from the login-shell
 * snapshot under its own policy, so a variable a Host puts into `process.env`
 * reaches a brain only when `pass` names it — also for an adapter the Host
 * constructs itself.
 */
const SHELL_ENV = Object.freeze({ PATH: '/usr/bin:/bin', HOME: os.homedir(), SHELL_ONLY_SENTINEL: 'from-rc' });
const HOST_NAMES = ['HOST_ONLY_SENTINEL', 'HOST_PASSED_SENTINEL'] as const;

function useSnapshot(snapshot: LoginShellSnapshot): void {
  setLoginShellSnapshotSource(async () => snapshot);
}

const captured: LoginShellSnapshot = { status: { source: 'login-shell', shell: 'zsh', durationMs: 1 }, env: SHELL_ENV };
const failed: LoginShellSnapshot = { status: { source: 'unavailable', code: 'shell-exit-nonzero' } };

const dirs: string[] = [];
async function tmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

beforeEach(() => {
  process.env.HOST_ONLY_SENTINEL = 'not-a-secret';
  process.env.HOST_PASSED_SENTINEL = 'passed';
});

afterEach(async () => {
  for (const name of HOST_NAMES) delete process.env[name];
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

type AdapterFactory = (brainEnvironment?: BrainEnvironmentPolicy) => Promise<BrainAdapter>;
const ADAPTERS: Array<[string, AdapterFactory]> = [
  ['claude', async (brainEnvironment) => toDriverAdapter(new ClaudeAdapter(brainEnvironment === undefined ? {} : { brainEnvironment }))],
  ['codex', async (brainEnvironment) => toDriverAdapter(new CodexAdapter(brainEnvironment === undefined ? {} : { brainEnvironment }))],
  ['grok', async (brainEnvironment) => toDriverAdapter(new GrokAdapter(brainEnvironment === undefined ? {} : { brainEnvironment }))],
  ['pi', async (brainEnvironment) => toDriverAdapter(new PiAdapter(brainEnvironment === undefined ? {} : { brainEnvironment }))],
];

it('captures the login shell again after a failed capture, and keeps the first complete one', async () => {
  const source = vi.fn(async () => captured).mockResolvedValueOnce({ status: { source: 'unavailable', code: 'timeout' } });
  setLoginShellSnapshotSource(source);
  const adapter = new ClaudeAdapter();
  const cold = await Promise.allSettled([adapter.brainEnvironment(), adapter.brainEnvironment()]);
  expect(cold.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(source).toHaveBeenCalledTimes(1);
  expect((await adapter.brainEnvironment()).env.SHELL_ONLY_SENTINEL).toBe('from-rc');
  await adapter.brainEnvironment();
  expect(source).toHaveBeenCalledTimes(2);
});

describe.each(ADAPTERS)('%s adapter constructed directly', (_id, create) => {
  it('default: the snapshot, without the Host variables', async () => {
    useSnapshot(captured);
    const { env } = await (await create()).brainEnvironment();
    expect(env.SHELL_ONLY_SENTINEL).toBe('from-rc');
    expect(env).not.toHaveProperty('HOST_ONLY_SENTINEL');
    expect(env).not.toHaveProperty('HOST_PASSED_SENTINEL');
    expect(env.NO_PROXY?.split(',')).toEqual(expect.arrayContaining(['127.0.0.1', 'localhost']));
  });

  it('pass: the named Host variable, read when the environment is built', async () => {
    useSnapshot(captured);
    const adapter = await create({ pass: ['HOST_PASSED_SENTINEL'] });
    process.env.HOST_PASSED_SENTINEL = 'written-after-construction';
    const { env, report } = await adapter.brainEnvironment();
    expect(env.HOST_PASSED_SENTINEL).toBe('written-after-construction');
    expect(env).not.toHaveProperty('HOST_ONLY_SENTINEL');
    // The report doctor shows comes from the same build.
    expect(report.names).toEqual(expect.arrayContaining([{ name: 'HOST_PASSED_SENTINEL', source: 'pass' }, { name: 'SHELL_ONLY_SENTINEL', source: 'login-shell' }]));
    expect(report.names.map(({ name }) => name).sort()).toEqual(Object.keys(env).sort());
  });

  it('a failed capture: the environment is refused, and detect reports brain_environment_unavailable with the code', async () => {
    useSnapshot(failed);
    const adapter = await create();
    await expect(adapter.brainEnvironment()).rejects.toBeInstanceOf(BrainEnvironmentUnavailableError);
    expect(await adapter.detect()).toEqual({ kind: 'refused', reason: 'brain_environment_unavailable', code: 'shell-exit-nonzero' });
  });

  it('allowlist: needs no snapshot and takes only the baseline from the live environment', async () => {
    useSnapshot(failed);
    const { env } = await (await create({ base: 'allowlist', pass: ['HOST_PASSED_SENTINEL'] })).brainEnvironment();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOST_PASSED_SENTINEL).toBe('passed');
    expect(env).not.toHaveProperty('HOST_ONLY_SENTINEL');
    expect(env).not.toHaveProperty('SHELL_ONLY_SENTINEL');
  });

  it('rejects an invalid policy at construction', async () => {
    await expect(create({ pass: ['BYOK_SECRET'] })).rejects.toThrow(/brainEnvironment\.pass must not name CLAUDECODE or BYOK_\*/);
  });
});

describe('Claude conflict rule', () => {
  it('a passed provider replaces the shell provider selection', async () => {
    useSnapshot({ ...captured, env: { ...SHELL_ENV, CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'shell-model', CLAUDE_CODE_OAUTH_TOKEN: 'shell-oauth' } });
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example';
    try {
      const { env, report } = await new ClaudeAdapter({ brainEnvironment: { pass: ['ANTHROPIC_BASE_URL'] } }).brainEnvironment();
      expect(report.removed).toEqual([
        { name: 'ANTHROPIC_MODEL', rule: 'conflict' },
        { name: 'CLAUDE_CODE_OAUTH_TOKEN', rule: 'conflict' },
        { name: 'CLAUDE_CODE_USE_BEDROCK', rule: 'conflict' },
      ]);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://gateway.example');
      expect(env).not.toHaveProperty('CLAUDE_CODE_USE_BEDROCK');
      expect(env).not.toHaveProperty('ANTHROPIC_MODEL');
      expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
      expect(env.SHELL_ONLY_SENTINEL).toBe('from-rc');
      const { env: unpassed } = await new ClaudeAdapter().brainEnvironment();
      expect(unpassed.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    } finally {
      delete process.env.ANTHROPIC_BASE_URL;
    }
  });
});

// #1315: brains.pi.packageDir is the one Pi asset root; no other brain gets it.
describe('brains.pi.packageDir', () => {
  it.skipIf(process.platform === 'win32')('is the PI_PACKAGE_DIR of Pi alone, over a Host and a login-shell value', async () => {
    process.env.PI_PACKAGE_DIR = '/host/pi-assets';
    try {
      useSnapshot(captured);
      const adapters = createBrains({ brainAllowlist: ['pi', 'claude', 'codex', 'grok'], brains: { pi: { packageDir: '/product/pi-assets' } } }).map(toDriverAdapter);
      const environments = await Promise.all(adapters.map(async (adapter) => [adapter.descriptor.id, await adapter.brainEnvironment()] as const));
      for (const [id, { env }] of environments) expect(env.PI_PACKAGE_DIR, id).toBe(id === 'pi' ? '/product/pi-assets' : undefined);
      expect(environments[0]![1].report.names).toContainEqual({ name: 'PI_PACKAGE_DIR', source: 'sdk' });
      useSnapshot({ ...captured, env: { ...SHELL_ENV, PI_PACKAGE_DIR: '/shell/pi-assets' } });
      const [configured, unset] = [...createBrains({ brainAllowlist: ['pi'], brains: { pi: { packageDir: '/product/pi-assets' } } }), ...createBrains({ brainAllowlist: ['pi'] })].map(toDriverAdapter);
      expect((await configured!.brainEnvironment()).env.PI_PACKAGE_DIR).toBe('/product/pi-assets');
      const { env, report } = await unset!.brainEnvironment();
      expect(env).not.toHaveProperty('PI_PACKAGE_DIR');
      expect(report.removed).toContainEqual({ name: 'PI_PACKAGE_DIR', rule: 'conflict' });
    } finally {
      delete process.env.PI_PACKAGE_DIR;
    }
  });
});

// #1759: brains.<id>.brainEnvironment replaces the top-level policy for that runtime alone.
describe('brains.<id>.brainEnvironment', () => {
  const envOf = async (brains: ReturnType<typeof createBrains>) => {
    const adapters = brains.map(toDriverAdapter);
    return Object.fromEntries(await Promise.all(adapters.map(async (adapter) => [adapter.descriptor.id, (await adapter.brainEnvironment()).env] as const)));
  };

  it('replaces the top-level policy wholesale: a top-level pass name does not reach that runtime', async () => {
    useSnapshot(captured);
    const env = await envOf(createBrains({
      brainAllowlist: ['claude', 'codex'], brainEnvironment: { pass: ['HOST_PASSED_SENTINEL'] },
      brains: { claude: { brainEnvironment: { pass: ['HOST_ONLY_SENTINEL'] } } },
    }));
    expect(env.claude).toMatchObject({ HOST_ONLY_SENTINEL: 'not-a-secret' });
    expect(env.claude).not.toHaveProperty('HOST_PASSED_SENTINEL');
    expect(env.codex).toMatchObject({ HOST_PASSED_SENTINEL: 'passed' });
    expect(env.codex).not.toHaveProperty('HOST_ONLY_SENTINEL');
  });

  it.skipIf(process.platform === 'win32')('a name passed only on brains.dsh reaches dsh and no other brain', async () => {
    useSnapshot(captured);
    process.env.TEST_DSH_SETTING = 'fixture-setting';
    try {
      const resolveKey = vi.fn(async () => 'fake-dsh-key');
      const dsh = { home: await tmpDir('byok-env-dsh-'), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey, brainEnvironment: { pass: ['TEST_DSH_SETTING'] } };
      const env = await envOf(createBrains({ brainAllowlist: ['pi', 'claude', 'codex', 'grok', 'dsh'], brains: { dsh } }));
      expect(Object.keys(env)).toEqual(['pi', 'claude', 'codex', 'grok', 'dsh']);
      for (const [id, childEnv] of Object.entries(env)) expect(childEnv.TEST_DSH_SETTING, id).toBe(id === 'dsh' ? 'fixture-setting' : undefined);
      expect(resolveKey).not.toHaveBeenCalled();
    } finally {
      delete process.env.TEST_DSH_SETTING;
    }
  });
});

describe('daemon wiring', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;
  beforeEach(async () => { server = await TestServer.start(); });
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  async function config(): Promise<DaemonConfig> {
    return {
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Test', productId: 'test-product', serverUrl: server.url, storeDir: await tmpDir('byok-env-store-'),
    };
  }

  it('createBrains applies brainEnvironment; createDaemonWithAdapters refuses the field', async () => {
    useSnapshot(captured);
    const base = await config();
    const [adapter] = createBrains({ brainAllowlist: ['claude'], brainEnvironment: { pass: ['HOST_PASSED_SENTINEL'] } }).map(toDriverAdapter);
    expect((await adapter!.brainEnvironment()).env.HOST_PASSED_SENTINEL).toBe('passed');
    expect(() => createTestDaemonWithAdapters({ ...base, brainEnvironment: {} }, [new StubBrainAdapter()]))
      .toThrow('DaemonConfig.brainEnvironment is only supported by createDaemon');
    expect(() => createBrains({ brainEnvironment: { base: 'inherit' } as never })).toThrow(new TypeError('DaemonConfig.brainEnvironment.base must be login-shell or allowlist'));
    expect(() => createBrains({ brainEnvironment: { base: 'inherit' } as never })).toThrow(TypeError);
    expect(() => createBrains({ brains: { codex: { brainEnvironment: { pass: ['BYOK_X'] } } } }))
      .toThrow(new TypeError('DaemonConfig.brains.codex.brainEnvironment.pass must not name CLAUDECODE or BYOK_*'));
  });

  it('a task child gets the adapter environment; a failed capture declines the offer and reports the refusal', async () => {
    useSnapshot(captured);
    const adapter = new StubBrainAdapter();
    adapter.brainEnvironment = async () => ({ env: { PATH: '/usr/bin', ADAPTER_ENV_SENTINEL: '1' }, report: { names: [], removed: [] } });
    daemon = createTestDaemonWithAdapters(await config(), [adapter]);
    await daemon.pair('code');
    await daemon.start();
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' }, instruction: 'go' }, { taskId: 'env-task', seq: server.nextSeq() }));
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'env-task');
    expect(adapter.startCalls).toHaveLength(1);
    expect(adapter.startCalls[0]!.ctx.env).toMatchObject({ PATH: '/usr/bin', ADAPTER_ENV_SENTINEL: '1' });
    expect(adapter.startCalls[0]!.ctx.env).not.toHaveProperty('HOST_ONLY_SENTINEL');

    adapter.brainEnvironment = async () => { throw new BrainEnvironmentUnavailableError('timeout'); };
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, target: { lane: 'auto' }, instruction: 'go' }, { taskId: 'env-declined', seq: server.nextSeq() }));
    const decline = await server.waitFor((e) => e.type === 'task.decline' && e.task_id === 'env-declined');
    expect(decline.payload).toMatchObject({
      reason: 'brain environment unavailable: timeout',
      code: 'brain_unavailable',
      retryable: false,
      brainUnavailable: { cause: 'environment_unavailable', code: 'timeout' },
    });
    expect(adapter.startCalls).toHaveLength(1);
  });

  it('status reports a failed capture as the environment and as each brain refusal', async () => {
    useSnapshot(failed);
    daemon = createTestDaemonWithAdapters(await config(), [new ClaudeAdapter()]);
    await daemon.pair('code');
    await daemon.start();
    expect(daemon.status().environment).toEqual({ source: 'unavailable', code: 'shell-exit-nonzero' });
    expect(daemon.status().brains).toMatchObject([{ id: 'claude', present: false, outcome: 'refused', reason: 'brain_environment_unavailable', code: 'shell-exit-nonzero' }]);
  });
});
