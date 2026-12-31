import { FRESH_DAEMON_EGRESS, FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RuntimeIdSchema, createEnvelope } from '@byok-sdk/wire';
import { HarnessIdSchema } from '@byok-sdk/wire/internal';
import { RUNTIME_IDS } from '@byok-sdk/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgyAdapter, ClaudeAdapter, CodexAdapter, DshAdapter, GrokAdapter, OpenCodeAdapter, PiAdapter,
  isWireRuntimeId, projectRuntimeObservation, taskRuntimeTarget, validateRuntimeDetectResult,
} from '../adapters/index';
import type { DriverDescriptor, DriverHost } from '../adapters/runtime-session.js';
import { fakeRuntime, type FakeRuntimeId } from '../testing/index';
import { type Daemon, createDaemonWithAdapters } from '@byok-sdk/device/internal';
import type { DaemonEvent } from '@byok-sdk/device';
import { observeAdmissionDetection, parseRuntimeObservations } from '@byok-sdk/runtime/internal';
import {
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import type { RuntimeAdapter, RuntimeAdapterDescriptor } from '../../../runtime/src/types.js';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';

const dirs: string[] = [];
const daemons: Daemon[] = [];
const servers: TestServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(daemons.splice(0).map(d => d.stop()));
  await Promise.all(servers.splice(0).map(s => s.close()));
  await Promise.all(dirs.splice(0).map(d => fs.rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-adapter-metadata-'));
  dirs.push(dir);
  return dir;
}

/** The real built-in adapters, constructed with their defaults. */
function builtIns(home: string): Record<FakeRuntimeId, DriverHost & { projectMcpEnvironment?: RuntimeAdapter['projectMcpEnvironment'] }> {
  return {
    claude: new ClaudeAdapter(),
    codex: new CodexAdapter(),
    pi: new PiAdapter(),
    grok: new GrokAdapter(),
    dsh: new DshAdapter({ resolveKey: async () => 'fixture-key', home, model: { provider: 'deepseek', model: 'deepseek-v4-flash' } }),
    agy: new AgyAdapter(),
  };
}

async function onPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
}

describe('session limits', () => {
  it.each([
    ['Claude', (limits: { interruptTimeoutMs?: number; maxRetainedBytes?: number }) => new ClaudeAdapter(limits)],
    ['Codex', (limits: { interruptTimeoutMs?: number; maxRetainedBytes?: number }) => new CodexAdapter(limits)],
    ['Grok', (limits: { interruptTimeoutMs?: number; maxRetainedBytes?: number }) => new GrokAdapter(limits)],
    ['agy', (limits: { interruptTimeoutMs?: number; maxRetainedBytes?: number }) => new AgyAdapter(limits)],
    ['dsh', (limits: { interruptTimeoutMs?: number; maxRetainedBytes?: number }) => new DshAdapter({ resolveKey: async () => 'fixture-key', home: path.join(os.tmpdir(), 'dsh-limits'), model: { provider: 'deepseek', model: 'test' }, ...limits })],
  ] as const)('%s validates limits', (label, create) => {
    expect(() => create({ interruptTimeoutMs: 0.5 })).not.toThrow();
    for (const interruptTimeoutMs of [0, Number.NaN, 2_147_483_648]) {
      expect(() => create({ interruptTimeoutMs })).toThrow(`invalid ${label} interrupt timeout`);
    }
    expect(() => create({ maxRetainedBytes: 1.5 })).toThrow(`invalid ${label} retention budget`);
  });
});

describe('selection target', () => {
  it('declares agy steering', async () => {
    const descriptor = builtIns(await tempDir()).agy.driverDescriptor;
    expect(descriptor.capabilities.steer).toBe(true);
    expect(descriptor.requiresMcpToolsetToolObservation).toBe(true);
  });

  it('uses the same harness ID namespace for built-in and custom executors', () => {
    expect(RuntimeIdSchema.options).toEqual([...RUNTIME_IDS]);
    for (const id of RUNTIME_IDS) expect(HarnessIdSchema.parse(id)).toBe(id);
  });

  it('selects every built-in adapter exactly as RuntimeIdSchema says', async () => {
    const adapters = builtIns(await tempDir());
    for (const adapter of Object.values(adapters)) {
      const { id } = adapter.driverDescriptor;
      const wire = RuntimeIdSchema.safeParse(id).success;
      expect(isWireRuntimeId(id)).toBe(wire);
      expect(taskRuntimeTarget(adapter.driverDescriptor)).toEqual({ lane: 'harness', harnessId: id, selection: { mode: 'device-default' } });
      expect(HarnessIdSchema.parse(id)).toBe(id);
    }
    expect(Object.values(adapters).map(adapter => taskRuntimeTarget(adapter.driverDescriptor))).toEqual([
      { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      { lane: 'harness', harnessId: 'grok', selection: { mode: 'device-default' } }, { lane: 'harness', harnessId: 'dsh', selection: { mode: 'device-default' } }, { lane: 'harness', harnessId: 'agy', selection: { mode: 'device-default' } },
    ]);
  });
});

describe('supported platforms', () => {
  it('every built-in adapter declares its platforms', async () => {
    const adapters = builtIns(await tempDir());
    expect(Object.fromEntries(Object.entries(adapters).map(([id, adapter]) => [id, adapter.driverDescriptor.platforms]))).toEqual({
      claude: ['darwin', 'linux', 'win32'],
      codex: ['darwin', 'linux', 'win32'],
      pi: ['darwin', 'linux', 'win32'],
      grok: ['darwin', 'linux'],
      dsh: ['darwin', 'linux'],
      agy: ['darwin', 'linux', 'win32'],
    });
    expect(new PiAdapter({ durableLane: true }).driverDescriptor.platforms).toEqual(['darwin', 'linux']);
    expect(Object.isFrozen(adapters.grok.driverDescriptor.platforms)).toBe(true);
  });

  it('a custom descriptor without platforms keeps no restriction', () => {
    const descriptor = freezeRuntimeAdapterDescriptor({ id: 'custom', selectionModes: ['device-default'], capabilities: { steer: false, resume: false, approvalInteractive: false } });
    expect(descriptor).not.toHaveProperty('platforms');
  });

  it.each(['grok'] as const)('Windows refuses %s with platform_unsupported before any probe', async (id) => {
    const resolveBin = vi.fn(() => { throw new Error('the probe must not run'); });
    const adapter = new GrokAdapter({ resolveBin });
    const detect = vi.spyOn(adapter, 'detect');
    const detected = await onPlatform('win32', () => observeAdmissionDetection(adapter));
    expect(detected).toEqual({ kind: 'refused', reason: 'platform_unsupported' });
    expect(detect).not.toHaveBeenCalled();
    expect(resolveBin).not.toHaveBeenCalled();
    expect(projectRuntimeObservation(adapter.driverDescriptor, detected)).toMatchObject({ id, present: false, outcome: 'refused', reason: 'platform_unsupported' });
  });

  it('Windows refuses dsh with platform_unsupported before any probe', async () => {
    const resolveBin = vi.fn(() => { throw new Error('the probe must not run'); });
    const adapter = new DshAdapter({ resolveKey: async () => 'fixture-key', home: await tempDir(), model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveBin });
    expect(await onPlatform('win32', () => observeAdmissionDetection(adapter))).toEqual({ kind: 'refused', reason: 'platform_unsupported' });
    expect(resolveBin).not.toHaveBeenCalled();
  });

  it('Windows still probes an adapter that supports it', async () => {
    const adapter = new ClaudeAdapter({ resolveBin: () => { throw new Error('resolver failed'); } });
    expect(await onPlatform('win32', () => observeAdmissionDetection(adapter))).toEqual({ kind: 'probe-failed' });
  });

  it('the strict decoders accept the platform refusal', () => {
    expect(validateRuntimeDetectResult({ kind: 'refused', reason: 'platform_unsupported' })).toEqual({ kind: 'refused', reason: 'platform_unsupported' });
    expect(parseRuntimeObservations([{ id: 'grok', present: false, outcome: 'refused', reason: 'platform_unsupported', steer: false, resume: true }], 'audit'))
      .toEqual([{ id: 'grok', present: false, outcome: 'refused', reason: 'platform_unsupported', steer: false, resume: true }]);
  });
});

describe('adapter-declared facts the daemon reads instead of the runtime id', () => {
  it('declares each built-in coordinator mode', async () => {
    const { agy, claude, codex, dsh, grok, pi } = builtIns(await tempDir());
    expect(await onPlatform('darwin', async () => agy.driverDescriptor.coordinator)).toBe('tools-off');
    for (const platform of ['linux', 'win32'] as const) {
      expect(await onPlatform(platform, async () => agy.driverDescriptor.coordinator)).toBe('prompt-only');
    }
    for (const adapter of [claude, codex, pi]) {
      expect(adapter.driverDescriptor.coordinator).toBe('tools-off');
    }
    for (const adapter of [new PiAdapter({ durableLane: true }), new OpenCodeAdapter(), grok, dsh]) {
      expect(adapter.driverDescriptor).not.toHaveProperty('coordinator');
    }
  });

  it('rejects an unknown coordinator mode when freezing a descriptor', () => {
    const coordinator = 'unknown' as RuntimeAdapterDescriptor['coordinator'];
    expect(() => freezeRuntimeAdapterDescriptor({ ...new AgyAdapter().driverDescriptor, coordinator })).toThrow(TypeError);
  });

  it('only Pi declares provider profile binding, also as the durable worker', async () => {
    const adapters = builtIns(await tempDir());
    expect(Object.fromEntries(Object.entries(adapters).map(([id, adapter]) => [id, {
      providerProfileBinding: adapter.driverDescriptor.providerProfileBinding,
    }]))).toEqual({
      claude: { providerProfileBinding: undefined },
      codex: { providerProfileBinding: undefined },
      pi: { providerProfileBinding: true },
      grok: { providerProfileBinding: undefined },
      dsh: { providerProfileBinding: undefined },
      agy: { providerProfileBinding: undefined },
    });
    const durable = new PiAdapter({ durableLane: true }).driverDescriptor;
    expect(durable.providerProfileBinding).toBe(true);
  });

  it('only Pi projects the MCP environment, keeping its private names from MCP servers', async () => {
    const adapters = builtIns(await tempDir());
    expect(Object.entries(adapters).filter(([, adapter]) => adapter.projectMcpEnvironment !== undefined).map(([id]) => id)).toEqual(['pi']);
    expect(adapters.pi.projectMcpEnvironment!({ PATH: '/bin', PI_CODING_AGENT_DIR: '/x', BYOK_PI_LAUNCH: '1', ANTHROPIC_API_KEY: 'k' }))
      .toEqual({ PATH: '/bin' });
  });

  it('a custom descriptor keeps its declarations through freezing', () => {
    const descriptor = freezeRuntimeAdapterDescriptor({
      id: 'acme', selectionModes: ['device-default', 'byok-profile'], providerProfileBinding: true,
      capabilities: { steer: false, resume: false, approvalInteractive: false },
    });
    expect(descriptor.providerProfileBinding).toBe(true);
    expect(freezeRuntimeAdapterDescriptor({ id: 'bare', selectionModes: ['device-default'], capabilities: { steer: false, resume: false, approvalInteractive: false } }))
      .not.toHaveProperty('providerProfileBinding');
  });
});

describe('daemon detection authority', () => {
  /** A real adapter descriptor narrowed to a platform this host is not. */
  function unsupportedHere(): RuntimeAdapter & { detect: ReturnType<typeof vi.fn> } {
    const real = new ClaudeAdapter();
    return {
      descriptor: freezeRuntimeAdapterDescriptor({ ...real.driverDescriptor, platforms: [process.platform === 'aix' ? 'sunos' : 'aix'] }),
      detect: vi.fn(real.detect.bind(real)),
      prepare: real.prepare.bind(real),
      runtimeEnvironment: real.runtimeEnvironment.bind(real),
    };
  }

  it('declines a platform-refused runtime with the typed reason and matches the local projection', async () => {
    const root = await tempDir();
    const server = await TestServer.start(); servers.push(server);
    const refused = unsupportedHere();
    const realCodex = new CodexAdapter();
    const available: RuntimeAdapter = {
      descriptor: realCodex.driverDescriptor,
      detect: async () => ({ kind: 'available', version: 'codex-cli 9.9.9', authPresent: true, versionVerdict: { state: 'allow', minimumVersion: '0.175.0' } }),
      prepare: realCodex.prepare.bind(realCodex),
      runtimeEnvironment: realCodex.runtimeEnvironment.bind(realCodex),
    };
    const daemon = createDaemonWithAdapters({
      storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Metadata', productId: 'metadata',
      storeDir: path.join(root, 'store'), serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,
    }, [refused, available]);
    daemons.push(daemon);
    const events: DaemonEvent[] = [];
    daemon.subscribe(event => { events.push(event); });
    await daemon.pair('pairing-code'); await daemon.start();

    const hello = await server.waitFor(e => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('wrong envelope');
    expect(hello.payload.harnesses.map(runtime => runtime.id)).toEqual(['codex']);
    expect(hello.payload.runtimeUnavailable).toContainEqual({ id: 'claude', cause: 'platform_unsupported', retryable: true });

    // The public, transport-free projection equals the daemon's event, field for field.
    const detected = events.find(event => event.kind === 'runtimes-detected');
    if (detected?.kind !== 'runtimes-detected') throw new Error('no runtimes-detected event');
    expect(detected.runtimes).toEqual(await Promise.all([refused, available].map(async adapter =>
      projectRuntimeObservation(adapter.descriptor, await observeAdmissionDetection({ driverDescriptor: adapter.descriptor, detect: adapter.detect.bind(adapter) })))));
    expect(detected.runtimes[0]).toMatchObject({ id: 'claude', outcome: 'refused', reason: 'platform_unsupported' });
    expect(detected.runtimes[1]).toMatchObject({ id: 'codex', version: 'codex-cli 9.9.9', versionVerdict: { state: 'allow', minimumVersion: '0.175.0' }, authPresent: true });

    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'no start', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } }, ...FRESH_OFFER }, { taskId: 'platform-refused', seq: server.nextSeq() }));
    const declined = await server.waitFor(e => e.type === 'task.decline');
    if (declined.type !== 'task.decline' || declined.payload.sealed !== undefined) throw new Error('wrong envelope');
    expect(declined.payload.reason).toBe('runtime "claude" has no advertised support for the requested selection or effort');
    expect(declined.payload.retryable).toBe(false);
    expect(refused.detect).not.toHaveBeenCalled();
  });
});

describe('fakeRuntime', () => {
  it.each(['claude', 'codex', 'pi', 'grok', 'agy'] as const)('%s carries the real adapter descriptor', async (id) => {
    const real = builtIns(await tempDir())[id];
    const fake = fakeRuntime(id);
    expect(fake.descriptor()).toEqual((real as unknown as { descriptor(): DriverDescriptor }).descriptor());
  });

  it('runs only the behavior the test supplies', async () => {
    const fake = fakeRuntime('codex');
    await expect(fake.probe({ cwd: '/ws', scratch: '/sc', state: '/state', env: {}, subscription: false, mcpServers: [], readOnly: false, withoutAsking: false, images: false, skills: [] }))
      .resolves.toEqual({ executable: '/usr/bin/codex' });
    expect(await fake.prepare!({} as never)).toEqual({ kind: 'reject', reason: 'fake codex runtime has no prepare behavior', retryable: false });
    const prepare = vi.fn(async () => ({ kind: 'reject' as const, reason: 'custom', retryable: true }));
    const custom = fakeRuntime('pi', { detect: async () => ({ kind: 'not-found' }), prepare });
    await expect(custom.probe({ cwd: '/ws', scratch: '/sc', state: '/state', env: {}, subscription: false, mcpServers: [], readOnly: false, withoutAsking: false, images: false, skills: [] }))
      .rejects.toMatchObject({ name: 'OpenError', kind: 'unavailable', unavailable: { cause: 'not_installed' } });
    expect(await custom.prepare!({} as never)).toEqual({ kind: 'reject', reason: 'custom', retryable: true });
    expect(() => fakeRuntime('nope' as FakeRuntimeId)).toThrow('unknown runtime id: nope');
  });
});
