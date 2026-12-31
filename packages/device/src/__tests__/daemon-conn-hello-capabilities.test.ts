import { testRuntimeEnvironment } from './fixtures/runtime-env';
import { testAgentHomeConfig } from './fixtures/test-agent';
import { builtAgentMemoryFilesystemHelperBin } from './fixtures/agent-memory-helper-build';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import { TestServer } from './fixtures/test-server';
import { scriptCommand } from '../../../cli/src/__tests__/fixtures/script-command';
import {
  AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY,
  EXTENDED_TOOLSET_SELECTION_CAPABILITY,
  HARNESS_SERVICE_TIER_CAPABILITY,
} from '@byok-sdk/wire/internal';
import { isAgentMemorySecureFilesystemAvailable } from '../daemon/agent-memory';
import * as memoryRuntime from '../daemon/agent-memory';
import * as helperClient from '../daemon/agent-memory-fs-helper-internal';
import {
  copyAgentMemoryHelperAssets,
  resolveAgentMemoryFilesystemHelper,
} from '@byok-sdk/platform';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const helperBuilt = builtAgentMemoryFilesystemHelperBin() !== undefined;
const itProvenBackend = process.platform === 'darwin' && !helperBuilt ? it.skip : it;
const itMacHelper = process.platform === 'darwin' && helperBuilt ? it : it.skip;
const itWindowsHelper = process.platform === 'win32' && helperBuilt ? it : it.skip;

const PI_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-pi.mjs', import.meta.url));
const CLAUDE_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));
const CODEX_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-codex.mjs', import.meta.url));

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * Wire v8 publishes each usable executor's selection modes and capabilities
 * in `conn.hello.harnesses`. The fixture launches the three bundled adapters
 * through their real detection paths and checks the inventory sent to the Host.
 */
describe('conn.hello harnesses', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;
  // Windows spawns no script without a shell: each fixture runs behind a
  // compiled launcher there (POSIX keeps the script).
  let piCommand: string;
  let claudeCommand: string;
  let codexCommand: string;

  beforeAll(async () => {
    const launchers = await tmpDir('byok-conn-hello-launchers-');
    const launcher = async (script: string, name: string) => {
      const directory = path.join(launchers, name);
      await fs.mkdir(directory);
      return scriptCommand(script, directory);
    };
    piCommand = await launcher(PI_FIXTURE, 'pi');
    claudeCommand = await launcher(CLAUDE_FIXTURE, 'claude');
    codexCommand = await launcher(CODEX_FIXTURE, 'codex');
  }, 60_000);

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    await server.close();
  });

  it('advertises truthful, per-runtime capabilities for all three bundled runtimes', async () => {
    const storeDir = await tmpDir('byok-conn-hello-store-');
    const pi = new PiAdapter({
      resolveBin: () => ({ command: piCommand, source: 'env' }),
      byokLauncher: { command: piCommand, profileDbPath: path.join(storeDir, 'profiles.db'), sessionDir: path.join(storeDir, 'sessions') },
    });
    const claude = new ClaudeAdapter({ resolveBin: () => ({ command: claudeCommand, source: 'path' }) });
    const codex = new CodexAdapter({ resolveBin: () => ({ command: codexCommand, source: 'path' }) });
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(),
        storeDir,
        mcpToolsets: {
          'crm.connectors': {
            mcpServers: {
              acme: { command: '/private/device/acme-connector', args: ['--stdio'] },
            },
          },
          'crm.readonly': {
            mcpServers: {
              crm: { command: '/private/device/crm-connector' },
            },
          },
        },
      },
      [pi, claude, codex],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((e) => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');

    expect(hello.payload.clientVersion).toBe('0.0.0-test');
    const runtimes = hello.payload.harnesses ?? [];
    expect(hello.payload.capabilities).toContain('toolset-selection');
    expect(hello.payload.capabilities).toContain('skill-selection');
    expect(hello.payload.capabilities).toContain('input-images');
    expect(hello.payload.capabilities).toContain(HARNESS_SERVICE_TIER_CAPABILITY);
    expect(hello.payload.configuredToolsets).toEqual(['crm.connectors', 'crm.readonly']);
    expect(JSON.stringify(hello.payload)).not.toContain('/private/device/acme-connector');
    expect(JSON.stringify(hello.payload)).not.toContain('/private/device/crm-connector');
    expect(JSON.stringify(hello.payload)).not.toContain('--stdio');
    expect(runtimes).toHaveLength(3);
    const byId = new Map(runtimes.map((r) => [r.id, r.capabilities]));

    // pi: the only bundled runtime that can express mid-turn steering; its
    // task-scoped pi-mcp-adapter bridge also consumes selected MCP toolsets.
    expect(byId.get('pi')).toMatchObject({
      skills: true,
      selectionModes: ['device-default', 'adapter-model', 'byok-profile'],
      defaultModelModes: ['byok-profile'],
      images: true,
      steer: true,
      resume: true,
      mcpToolsets: true,
      messageDraft: true,
      approvalInteractive: false,
      // The capability matrix (#1103) rides on the same object.
      toolAuthorizationAuto: true,
      preparedLane: true,
      isolation: { userInstructions: false, userOutputStyle: true, userMemory: true, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    });

    // Claude still supports plan; its private confirm/approval MCP path has been removed.
    expect(byId.get('claude')).toMatchObject({
      skills: true,
      selectionModes: ['device-default', 'subscription'],
      images: true,
      steer: false,
      resume: true,
      approvalInteractive: false,
      mcpToolsets: true,
      messageDraft: true,
      toolAuthorizationAuto: true,
      preparedLane: false,
      isolation: { userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    });

    // codex: persistent app-server steering with YOLO-only auto permission mode.
    expect(byId.get('codex')).toMatchObject({
      skills: true,
      selectionModes: ['device-default', 'subscription'],
      images: true,
      steer: true,
      resume: true,
      approvalInteractive: false,
      mcpToolsets: true,
      messageDraft: true,
      preparedLane: false,
      isolation: { userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    });

    for (const id of ['codex', 'claude']) expect(byId.get(id)).toMatchObject({ serviceTier: true, serviceTierFallback: true });
    expect(byId.get('pi')).not.toHaveProperty('serviceTier');
    expect(byId.get('pi')).not.toHaveProperty('serviceTierFallback');

    // The wire value remains adapter-generated. The shipped adapters all
    // report false after removal of Claude's private interactive approval lane.
    expect(byId.get('pi')?.approvalInteractive).toBe(false);
    expect(byId.get('claude')?.approvalInteractive).toBe(false);
    expect(byId.get('codex')?.approvalInteractive).toBe(false);

    daemon.reloadMcpToolsets(
      { mail: { mcpServers: { gmail: { command: '/private/device/gmail-connector' } } } },
      daemon.status().toolsets.revision,
    );
    // Memory proof may independently refresh hello while the toolset reload is
    // in flight. Select the reload's snapshot by its exact declared toolsets.
    const reconnectedHello = await server.waitFor((envelope) => envelope.type === 'conn.hello' && JSON.stringify(envelope.payload.configuredToolsets) === JSON.stringify(['mail']));
    if (reconnectedHello?.type !== 'conn.hello') throw new Error('unreachable');
    expect(reconnectedHello.payload.configuredToolsets).toEqual(['mail']);
    expect(JSON.stringify(reconnectedHello.payload)).not.toContain('/private/device/gmail-connector');
  });
});

/**
 * `conn.hello.capabilities` carries the CONNECTION-level flags, distinct from
 * the per-runtime `conn.hello.runtimes[].capabilities` matrix the describe
 * block above covers. Wire v4 has no approval flag: every approval request
 * and decision names its approval.
 */
describe('conn.hello.capabilities', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    await server.close();
  });

  it('advertises exactly the connection flags, with no approval flag', async () => {
    const pi: RuntimeAdapter = {
      runtimeEnvironment: async () => testRuntimeEnvironment(),
      descriptor: freezeRuntimeAdapterDescriptor({
        id: 'pi',
        supportsEffort: true,
        selectionModes: ['device-default', 'subscription'],
        capabilities: { images: true, mcpToolsets: true, steer: false, resume: false, approvalInteractive: false },
      }),
      async detect() { return { kind: 'available' }; },
      async prepare() { return { kind: 'reject', reason: 'not used by capability handshake test', retryable: false }; },
    };

    const storeDir = await tmpDir('byok-conn-hello-capflags-store-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product', serverUrl: server.url, storeDir },
      [pi],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((e) => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');

    expect(hello.payload.capabilities).toEqual(['toolset-selection', EXTENDED_TOOLSET_SELECTION_CAPABILITY, 'input-images']);
  });

  it.each([
    ['durable Pi', () => [new PiAdapter({ durableLane: true })]],
  ] as const)('withholds skill-selection with %s only', async (_label, makeAdapters) => {
    const adapters = makeAdapters();
    for (const adapter of adapters) vi.spyOn(adapter, 'detect').mockResolvedValue({ kind: 'available' });
    daemon = createTestDaemonWithAdapters({
      storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test Product', productId: 'test-product', serverUrl: server.url,
      agentHome: testAgentHomeConfig(), storeDir: await tmpDir('byok-conn-hello-no-skills-'),
    }, adapters);
    await daemon.pair('pairing-code');
    await daemon.start();
    const hello = await server.waitFor((e) => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).not.toContain('skill-selection');
  });

  it('withholds dispatch-selection when a custom built-in-id adapter has not opted into exact target semantics', async () => {
    const opaquePi: RuntimeAdapter = {
      runtimeEnvironment: async () => testRuntimeEnvironment(),
      descriptor: freezeRuntimeAdapterDescriptor({
        id: 'pi',
        selectionModes: ['device-default'],
        capabilities: {
          steer: false,
          resume: false,
          approvalInteractive: false,
        },
      }),
      async detect() {
        return { kind: 'available' };
      },
      async prepare() {
        return { kind: 'reject', reason: 'not used by capability handshake test', retryable: false };
      },
    };
    const storeDir = await tmpDir('byok-conn-hello-capflags-custom-store-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product', serverUrl: server.url, storeDir },
      [opaquePi],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).not.toContain('dispatch-selection');
    expect(hello.payload.capabilities).not.toContain('task-execution-options');
  });

  it('withholds dispatch-selection when no selectable runtime adapter is configured', async () => {
    const storeDir = await tmpDir('byok-conn-hello-capflags-empty-store-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product', serverUrl: server.url, storeDir },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).not.toContain('dispatch-selection');
  });

  it('advertises agent-home-contract only when an absolute hostStorageRoot is configured', async () => {
    const storeDir = await tmpDir('byok-conn-hello-agent-store-');
    const hostStorageRoot = await tmpDir('byok-conn-hello-agent-root-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
      },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).toContain('agent-home-contract');
  });

  // #614: `none` runs on every Agent-home daemon, so the flag does not follow memory admission.
  it('advertises agent-memory-selection with the Agent home, also when agentMemoryMcp is off', async () => {
    const storeDir = await tmpDir('byok-conn-hello-memory-store-');
    const hostStorageRoot = await tmpDir('byok-conn-hello-memory-root-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentMemoryMcp: 'off',
      },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).toContain('agent-memory-selection');
  });

  // #815: `read-if-admitted` runs as `none` without admission, so its flag does not follow admission either.
  it('advertises agent-memory-read-if-admitted with the Agent home, also when agentMemoryMcp is off', async () => {
    const storeDir = await tmpDir('byok-conn-hello-memory-if-store-');
    const hostStorageRoot = await tmpDir('byok-conn-hello-memory-if-root-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentMemoryMcp: 'off',
      },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).toContain('agent-memory-read-if-admitted');
  });

  // #833: `read-write-if-admitted` runs as `none` without admission, so its flag does not follow admission either.
  it('advertises agent-memory-read-write-if-admitted with the Agent home, also when agentMemoryMcp is off', async () => {
    const storeDir = await tmpDir('byok-conn-hello-memory-rw-if-store-');
    const hostStorageRoot = await tmpDir('byok-conn-hello-memory-rw-if-root-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
        agentMemoryMcp: 'off',
      },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).toContain('agent-memory-read-write-if-admitted');
  });

  it('fails start before advertising Agent capability when hostStorageRoot is not a directory', async () => {
    const storeDir = await tmpDir('byok-conn-hello-agent-invalid-store-');
    const parent = await tmpDir('byok-conn-hello-agent-invalid-root-');
    const hostStorageRoot = path.join(parent, 'not-a-directory');
    await fs.writeFile(hostStorageRoot, 'not a directory');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        agentHome: { hostStorageRoot },
      },
      [],
    );
    await daemon.pair('pairing-code');

    await expect(daemon.start()).rejects.toThrow(/hostStorageRoot/);
    expect(server.received.some((event) => event.type === 'conn.hello')).toBe(false);
  });
});

/**
 * `agent-memory-commit-on-success` is advertised only when an Agent home, the
 * secure memory filesystem and a backend whose ledger write is a proven durable
 * barrier are ALL present. Today that is the native Linux descriptor backend or
 * the SDK macOS helper after a real volume probe. Windows never advertises: its
 * helper admits recall and save without that proof.
 */
describe('conn.hello.capabilities (agent-memory-commit-on-success)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  async function helloCapabilities(overrides: { agentHome?: boolean; helperBin?: string; helperAssetRoot?: string; waitForProof?: boolean }): Promise<readonly string[]> {
    const storeDir = await tmpDir('byok-conn-hello-commit-store-');
    const hostStorageRoot = await tmpDir('byok-conn-hello-commit-root-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        storeDir,
        ...(overrides.agentHome === false ? {} : { agentHome: { hostStorageRoot } }),
        ...(overrides.helperBin === undefined ? {} : { agentMemoryFilesystem: { helperBin: overrides.helperBin } }),
        ...(overrides.helperAssetRoot === undefined ? {} : { agentMemoryHelperAssetRoot: overrides.helperAssetRoot }),
      },
      [],
    );
    await daemon.pair('pairing-code');
    await daemon.start();
    const hello = await server.waitFor((event) => event.type === 'conn.hello' && (!overrides.waitForProof || event.payload.capabilities?.includes(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY) === true));
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    return hello.payload.capabilities ?? [];
  }

  itProvenBackend('advertises with an Agent home and a proven Linux or SDK macOS backend', async () => {
    const capabilities = await helloCapabilities({ waitForProof: isAgentMemorySecureFilesystemAvailable(false) || process.platform === 'darwin' });
    if (isAgentMemorySecureFilesystemAvailable(false) || process.platform === 'darwin') {
      expect(capabilities).toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
    } else {
      // The Windows helper backend has no strict ledger barrier.
      expect(capabilities).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
    }
  });

  it('does not advertise without an Agent home', async () => {
    expect(await helloCapabilities({ agentHome: false })).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
  });

  itMacHelper('advertises on macOS only after the SDK helper passes the real volume probe', async () => {
    const capabilities = await helloCapabilities({ waitForProof: true });
    expect(capabilities).toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
  });

  itMacHelper('withholds the capability when the verified SDK helper loses executable permission', async () => {
    const assets = await tmpDir('byok-helper-no-exec-');
    try {
      await copyAgentMemoryHelperAssets({ outDir: assets });
      await fs.chmod(resolveAgentMemoryFilesystemHelper(assets), 0o600);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(await helloCapabilities({ helperAssetRoot: assets })).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
        expect(log).toHaveBeenCalledWith('[byok/client] agent memory backend refused: EACCES');
      } finally { log.mockRestore(); }
    } finally { await fs.rm(assets, { recursive: true, force: true }); }
  });

  itWindowsHelper('withholds the Windows capability with the SDK helper, before any volume probe', async () => {
    const probe = vi.spyOn(helperClient, 'openAgentMemoryFilesystemHelperWithBudget');
    try {
      expect(await helloCapabilities({})).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
      expect(probe).not.toHaveBeenCalled();
    } finally { probe.mockRestore(); }
  });

  itMacHelper.each(['ENOTSUP', 'EINVAL', 'EPERM', 'EIO'])('withholds the macOS capability when the real-volume helper probe refuses %s', async code => {
    const probe = vi.spyOn(helperClient, 'openAgentMemoryFilesystemHelperWithBudget').mockRejectedValue(Object.assign(new Error('strict volume barrier failed'), { code }));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const capabilities = await helloCapabilities({});
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(`[byok/client] agent memory backend refused: ${code}`));
      expect(probe).toHaveBeenCalledTimes(1);
      expect(capabilities).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
      expect(server.received.filter(event => event.type === 'conn.hello').every(event => event.type === 'conn.hello' && !event.payload.capabilities?.includes(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY))).toBe(true);
    } finally { probe.mockRestore(); log.mockRestore(); }
  });

  (process.platform === 'linux' ? it : it.skip).each(['EINVAL', 'EPERM', 'EIO'])('withholds the Linux capability after a real directory-probe %s', async code => {
    const originalProbe = memoryRuntime.probeAgentMemoryStrictDirectorySync;
    const originalOpen = fs.open.bind(fs);
    let probing = false;
    let refusals = 0;
    const probe = vi.spyOn(memoryRuntime, 'probeAgentMemoryStrictDirectorySync').mockImplementation(async directory => {
      probing = true;
      try { return await originalProbe(directory); } finally { probing = false; }
    });
    const open = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (probing) vi.spyOn(handle, 'sync').mockImplementation(async () => {
        refusals++;
        throw Object.assign(new Error('directory probe refused'), { code });
      });
      return handle;
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await helloCapabilities({})).not.toContain(AGENT_MEMORY_COMMIT_ON_SUCCESS_CAPABILITY);
      await vi.waitFor(() => expect(refusals).toBeGreaterThan(0));
    } finally { probe.mockRestore(); open.mockRestore(); errors.mockRestore(); }
  });

  it.each([['x64', true], ['arm64', false]] as const)('Windows %s has a secure memory backend only with a helper: %s', (arch, withHelper) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const actualArch = Object.getOwnPropertyDescriptor(process, 'arch');
    if (platform === undefined || actualArch === undefined) throw new Error('process descriptors are unavailable');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    Object.defineProperty(process, 'arch', { ...actualArch, value: arch });
    try {
      expect(isAgentMemorySecureFilesystemAvailable(false)).toBe(false);
      expect(isAgentMemorySecureFilesystemAvailable(true)).toBe(withHelper);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      Object.defineProperty(process, 'arch', actualArch);
    }
  });
});
