import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INPUT_IMAGES_CAPABILITY } from '@byok-sdk/wire/internal';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Daemon } from '../daemon/create-daemon';
import { detectRuntimes } from '../daemon/create-daemon/support';
import { PresencePublisher } from '../daemon/presence-publisher';
import type { AuthManager } from '../daemon/auth-manager';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { GrokAdapter } from '@byok-sdk/worker/grok';
import { OpenCodeAdapter } from '@byok-sdk/worker/opencode';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { TestServer } from './fixtures/test-server';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import * as timerDelay from '../../../platform/src/util/timer-delay';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

const ALLOW = { state: 'allow' as const, minimumVersion: '1.8.0' };
const ALLOW_GROK = { state: 'allow' as const, minimumVersion: '1.0.100' };
const BLOCK = { state: 'block' as const, minimumVersion: '0.175.0', matched: '0.175.1' };

it('bounds concurrent probes and reports every unavailable executor in scan order', async () => {
  const adapters = Array.from({ length: 64 }, (_, index) => new StubRuntimeAdapter(`test-${index}`));
  let active = 0;
  let peak = 0;
  for (const adapter of adapters) {
    vi.spyOn(adapter, 'detect').mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return { kind: 'not-found' };
    });
  }

  const { runtimeUnavailable } = await detectRuntimes(adapters);
  expect(peak).toBe(8);
  expect(runtimeUnavailable.map(({ id }) => id)).toEqual(adapters.map(({ descriptor }) => descriptor.id));
});

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function stubAuth(): AuthManager {
  return {
    getValidAccessToken: async () => 'token-1',
    handleUnauthorized: async () => 'token-2',
  } as unknown as AuthManager;
}

async function publishedPresence(inventory: Pick<ConstructorParameters<typeof PresencePublisher>[0], 'harnesses' | 'runtimeUnavailable'>) {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchStub = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const publisher = new PresencePublisher({
    serverUrl: 'https://example.test',
    auth: stubAuth(),
    intervalMs: 30_000,
    ...inventory,
  });
  vi.useFakeTimers();
  try {
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
  } finally {
    publisher.stop();
    vi.useRealTimers();
    fetchStub.mockRestore();
  }
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

it('publishes reader resource-folder support from the scanned runtime descriptor', async () => {
  const adapter = new StubRuntimeAdapter('pi');
  Object.assign(adapter, { descriptor: { ...adapter.descriptor, readerResourceFolders: true } });
  const { harnesses, runtimeUnavailable } = await detectRuntimes([adapter]);
  expect(await publishedPresence({ harnesses, runtimeUnavailable })).toMatchObject({
    harnesses: [{ id: 'pi', readerResourceFolders: true }],
  });
});

it('reports onlyWithoutAsking runtimes with needs_user_consent while off, keeping tools-off coordinator agy in harnesses', async () => {
  const withDescriptor = (id: string, descriptor: ReturnType<typeof freezeRuntimeAdapterDescriptor>, detected?: ConstructorParameters<typeof StubRuntimeAdapter>[1]) => {
    const stub = new StubRuntimeAdapter(id, detected);
    Object.defineProperty(stub, 'descriptor', { value: descriptor });
    return stub;
  };
  const agyMac = withDescriptor('agy', freezeRuntimeAdapterDescriptor({ ...new AgyAdapter().driverDescriptor, coordinator: 'tools-off' }));
  const grok = withDescriptor('grok', freezeRuntimeAdapterDescriptor({ ...new GrokAdapter().driverDescriptor, platforms: [process.platform] }));
  const opencode = withDescriptor('opencode', freezeRuntimeAdapterDescriptor({ ...new OpenCodeAdapter().driverDescriptor, platforms: [process.platform] }));
  const missingOnlyWithoutAsking = withDescriptor(
    'custom-consent',
    freezeRuntimeAdapterDescriptor({ ...new GrokAdapter().driverDescriptor, id: 'custom-consent', platforms: [process.platform] }),
    { kind: 'not-found' },
  );
  const pi = new StubRuntimeAdapter('pi');

  const off = await detectRuntimes([pi, agyMac, grok, opencode, missingOnlyWithoutAsking], undefined, undefined, false);
  expect(off.harnesses.map(h => h.id)).toEqual(['pi', 'agy']);
  expect(off.runtimeUnavailable).toEqual([
    { id: 'agy', cause: 'needs_user_consent', retryable: false },
    { id: 'grok', cause: 'needs_user_consent', retryable: false },
    { id: 'opencode', cause: 'needs_user_consent', retryable: false },
    { id: 'custom-consent', cause: 'not_installed', retryable: true },
  ]);

  const on = await detectRuntimes([pi, agyMac, grok, opencode, missingOnlyWithoutAsking], undefined, undefined, true);
  expect(on.harnesses.map(h => h.id)).toEqual(['pi', 'agy', 'grok', 'opencode']);
  expect(on.runtimeUnavailable).toEqual([
    { id: 'custom-consent', cause: 'not_installed', retryable: true },
  ]);

  // Non-macOS agy uses prompt-only coordinator and does not stay in harnesses while off.
  const agyPromptOnly = withDescriptor('agy', freezeRuntimeAdapterDescriptor({ ...new AgyAdapter().driverDescriptor, coordinator: 'prompt-only' }));
  const offPromptOnly = await detectRuntimes([agyPromptOnly], undefined, undefined, false);
  expect(offPromptOnly.harnesses).toEqual([]);
  expect(offPromptOnly.runtimeUnavailable).toEqual([{ id: 'agy', cause: 'needs_user_consent', retryable: false }]);
});

/**
 * #1103 B2b: the daemon's one start snapshot projects onto both discovery
 * surfaces. These tests drive the real detection/projection path (stub
 * adapters through `detectRuntimes`) and a real `conn.hello`, then feed the
 * exact same snapshot to the presence publisher.
 */
describe('conn.hello / presence version-policy and runtime-unavailable projection', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;
  const dirs: string[] = [];

  beforeEach(async () => { server = await TestServer.start(); });
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  async function startDaemon(): Promise<Daemon> {
    const storeDir = await tmpDir('byok-hello-presence-store-');
    dirs.push(storeDir);
    daemon = createTestDaemonWithAdapters(
      {
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Hello Presence',
        productId: 'hello-presence',
        serverUrl: server.url,
        storeDir,
      },
      [
        new StubRuntimeAdapter('pi', { kind: 'available', version: '1.8.0', versionVerdict: ALLOW }),
        new StubRuntimeAdapter('claude', { kind: 'not-found' }),
        new StubRuntimeAdapter('codex', { kind: 'available', version: '0.175.1', versionVerdict: BLOCK }),
        new StubRuntimeAdapter('grok', { kind: 'available', version: '1.0.105', versionVerdict: ALLOW_GROK }),
        new StubRuntimeAdapter('dsh', { kind: 'refused', reason: 'version_unsupported', unsupportedVersion: { installedVersion: '0.2.1-rc.5', requiredVersion: '0.2.2-rc.1' } }),
        // No policy: the projection must omit the field instead of inventing allow.
        new StubRuntimeAdapter('zeta', { kind: 'available', version: '2.0.0' }),
      ],
    );
    await daemon.pair('pairing-code');
    await daemon.start();
    return daemon;
  }

  it('projects policy states for runtimes and harnesses, and typed causes for failures', async () => {
    await startDaemon();
    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');

    const runtimes = new Map((hello.payload.harnesses ?? []).map((runtime) => [runtime.id, runtime]));
    expect(runtimes.get('pi')?.versionPolicy).toEqual(ALLOW);
    expect(runtimes.has('codex')).toBe(false);
    expect(runtimes.has('claude')).toBe(false);
    // A matched spec stays local; the wire carries state + minimumVersion only.
    expect(JSON.stringify(hello.payload)).not.toContain('"matched"');

    const harnesses = new Map((hello.payload.harnesses ?? []).map((harness) => [harness.id, harness]));
    expect(harnesses.get('grok')?.versionPolicy).toEqual(ALLOW_GROK);
    expect(harnesses.get('zeta')).not.toHaveProperty('versionPolicy');
    expect(harnesses.has('dsh')).toBe(false);

    expect(hello.payload.runtimeUnavailable).toEqual([
      { id: 'claude', cause: 'not_installed', retryable: true },
      { id: 'codex', cause: 'version_blocked', retryable: false },
      { id: 'dsh', cause: 'version_blocked', retryable: false },
    ]);
  });

  it.each([false, true])('publishes the new inventory after a scan with an older hello in flight: %s', async holdOldHello => {
    const sleep = timerDelay.abortableSleep;
    const nextScan = Promise.withResolvers<void>();
    const scanTimer = vi.spyOn(timerDelay, 'abortableSleep');
    scanTimer.mockImplementation((ms, signal) => ms === 60_000 ? nextScan.promise : sleep(ms, signal));
    let releaseOldHello: (() => void) | undefined;
    try {
      const adapter = new StubRuntimeAdapter('fixture');
      const storeDir = await tmpDir('byok-rescan-');
      dirs.push(storeDir);
      daemon = createTestDaemonWithAdapters({
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Rescan', productId: 'rescan', serverUrl: server.url, storeDir,
      }, [adapter]);
      await daemon.pair('pairing-code');
      await daemon.start();
      const first = await server.waitFor(event => event.type === 'conn.hello');
      if (first.type !== 'conn.hello') throw new Error('expected conn.hello');
      expect(first.payload).toMatchObject({ harnesses: [{ id: 'fixture' }] });
      expect(first.payload.capabilities).toContain(INPUT_IMAGES_CAPABILITY);
      if (holdOldHello) {
        await vi.waitFor(() => expect(daemon?.status().lifecycle).toEqual({ phase: 'running', connection: 'open' }));
        releaseOldHello = server.holdNextMessagesResponse(event => event.type === 'conn.hello');
        daemon.reloadMcpToolsets({}, daemon.status().toolsets.revision);
        await server.waitFor(event => event.type === 'conn.hello' && event.id !== first.id);
      }
      vi.spyOn(adapter, 'detect').mockResolvedValue({ kind: 'not-found' });
      scanTimer.mockRestore();
      nextScan.resolve();
      await vi.waitFor(() => expect(daemon?.status().runtimes).toMatchObject([{ id: 'fixture', outcome: 'not-found' }]));
      if (holdOldHello) {
        expect(server.received.some(event => event.type === 'conn.hello' && event.payload.harnesses.length === 0)).toBe(false);
      }
      releaseOldHello?.();
      const refreshed = await server.waitFor(event => event.type === 'conn.hello' && event.payload.harnesses.length === 0);
      if (refreshed.type !== 'conn.hello') throw new Error('expected conn.hello');
      expect(refreshed.payload).toMatchObject({
        harnesses: [], runtimeUnavailable: [{ id: 'fixture', cause: 'not_installed', retryable: true }],
      });
      expect(refreshed.payload.capabilities).not.toContain(INPUT_IMAGES_CAPABILITY);
      expect(daemon.status().runtimes).toMatchObject([{ id: 'fixture', outcome: 'not-found' }]);
    } finally {
      releaseOldHello?.();
      scanTimer.mockRestore();
      nextScan.resolve();
    }
  });

  it('advertises image input in the hello that adds a newly available harness', async () => {
    const sleep = timerDelay.abortableSleep;
    const nextScan = Promise.withResolvers<void>();
    const scanTimer = vi.spyOn(timerDelay, 'abortableSleep')
      .mockImplementation((ms, signal) => ms === 60_000 ? nextScan.promise : sleep(ms, signal));
    try {
      const adapter = new StubRuntimeAdapter('fixture', { kind: 'not-found' });
      const storeDir = await tmpDir('byok-rescan-images-');
      dirs.push(storeDir);
      daemon = createTestDaemonWithAdapters({
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Rescan Images', productId: 'rescan-images', serverUrl: server.url, storeDir,
      }, [adapter]);
      await daemon.pair('pairing-code');
      await daemon.start();
      const first = await server.waitFor(event => event.type === 'conn.hello');
      if (first.type !== 'conn.hello') throw new Error('expected conn.hello');
      expect(first.payload.harnesses).toEqual([]);
      expect(first.payload.capabilities).not.toContain(INPUT_IMAGES_CAPABILITY);
      await vi.waitFor(() => expect(daemon?.status().lifecycle).toEqual({ phase: 'running', connection: 'open' }));

      vi.spyOn(adapter, 'detect').mockResolvedValue({ kind: 'available', sessionCapabilities: { images: true } });
      scanTimer.mockRestore();
      nextScan.resolve();
      const refreshed = await server.waitFor(event => event.type === 'conn.hello' && event.id !== first.id);
      if (refreshed.type !== 'conn.hello') throw new Error('expected conn.hello');
      expect(refreshed.payload.harnesses).toMatchObject([{ id: 'fixture', capabilities: { images: true } }]);
      expect(refreshed.payload.capabilities).toContain(INPUT_IMAGES_CAPABILITY);
    } finally {
      scanTimer.mockRestore();
      nextScan.resolve();
    }
  });

  it('publishes the same projection on presence, with harness ids in runtimeUnavailable', async () => {
    await startDaemon();
    const hello = await server.waitFor((event) => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');

    const body = await publishedPresence(hello.payload);
    expect((body.harnesses as typeof hello.payload.harnesses).map(({ id, versionPolicy }) => [id, versionPolicy]))
      .toEqual([['pi', ALLOW], ['grok', ALLOW_GROK], ['zeta', undefined]]);
    expect(body.runtimeUnavailable).toEqual(hello.payload.runtimeUnavailable);
  });
});
