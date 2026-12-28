import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthManager } from '../daemon/auth-manager';
import { DeviceRevokedError } from '../daemon/auth-manager';
import { createDaemonWithAdapters, type Daemon } from '../daemon/create-daemon';
import { PresencePublisher } from '../daemon/presence-publisher';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { startRealCloud, type RealCloudHandle } from './fixtures/real-cloud';
import { TestServer } from './fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { GrokAdapter } from '@byok-sdk/worker/grok';
import { OpenCodeAdapter } from '@byok-sdk/worker/opencode';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { AgentExecutionInputSchema } from '@byok-sdk/host';
import { freshTestAgentRef } from './fixtures/test-agent';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** The two `AuthManager` methods `authedFetch` uses, and nothing else. */
function stubAuth(overrides: Partial<Pick<AuthManager, 'getValidAccessToken' | 'handleUnauthorized'>> = {}): AuthManager {
  return {
    getValidAccessToken: async () => 'token-1',
    handleUnauthorized: async () => 'token-2',
    ...overrides,
  } as unknown as AuthManager;
}

function jsonOk(): Response {
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('PresencePublisher', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    vi.useFakeTimers();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('rejects a cadence outside minimumIntervalMs < intervalMs < ttlMs at construction', () => {
    const auth = stubAuth();
    // Faster than the store's throttle: every other beat would come back 429.
    expect(
      () => new PresencePublisher({ serverUrl: 'https://example.test', auth, intervalMs: 4_000, minimumIntervalMs: 5_000, ttlMs: 90_000 }),
    ).toThrow(/minimumIntervalMs < intervalMs < ttlMs/);
    // Slower than the TTL: the device flickers offline between beats.
    expect(
      () => new PresencePublisher({ serverUrl: 'https://example.test', auth, intervalMs: 90_000, minimumIntervalMs: 5_000, ttlMs: 90_000 }),
    ).toThrow(/minimumIntervalMs < intervalMs < ttlMs/);
    expect(
      () => new PresencePublisher({ serverUrl: 'https://example.test', auth, intervalMs: 30_000, minimumIntervalMs: 5_000, ttlMs: 90_000 }),
    ).not.toThrow();
  });

  it('publishes only level online, immediately and then once per interval', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonOk();
    }) as typeof globalThis.fetch;

    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test/some/path',
      auth: stubAuth(),
      intervalMs: 30_000,
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://example.test/byok/presence');
    expect(calls[0]?.init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ level: 'online' });
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer token-1');

    await vi.advanceTimersByTimeAsync(29_000);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);

    publisher.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(2);
  });

  it('publishes configured logical IDs without projecting local MCP definitions', async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return jsonOk();
    }) as typeof globalThis.fetch;

    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth(),
      intervalMs: 30_000,
      getConfiguredToolsets: () => ['crm.readonly', 'crm.connectors'],
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(bodies).toEqual([
      {
        level: 'online',
        configuredToolsets: ['crm.readonly', 'crm.connectors'],
      },
    ]);
    expect(JSON.stringify(bodies)).not.toMatch(/command|args|env|header|secret/i);
    publisher.stop();
  });

  it('reads the current logical-id snapshot on every heartbeat', async () => {
    const bodies: Array<{ configuredToolsets?: string[] }> = [];
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { configuredToolsets?: string[] });
      return jsonOk();
    }) as typeof globalThis.fetch;
    let configuredToolsets = ['mail'];
    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth(),
      intervalMs: 30_000,
      getConfiguredToolsets: () => configuredToolsets,
    });

    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    configuredToolsets = ['crm', 'mail'];
    await vi.advanceTimersByTimeAsync(30_000);

    expect(bodies.map((body) => body.configuredToolsets)).toEqual([['mail'], ['crm', 'mail']]);
    publisher.stop();
  });

  it('renews the device token once on a 401 and keeps beating with the new one', async () => {
    const tokens: string[] = [];
    let renewals = 0;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const token = (init?.headers as Record<string, string>).Authorization ?? '';
      tokens.push(token);
      return token === 'Bearer token-1' ? new Response('', { status: 401 }) : jsonOk();
    }) as typeof globalThis.fetch;

    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth({
        handleUnauthorized: async () => {
          renewals += 1;
          return 'token-2';
        },
      }),
      intervalMs: 30_000,
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(renewals).toBe(1);
    expect(tokens).toEqual(['Bearer token-1', 'Bearer token-2']);

    // The cadence survived the renewal: the next beat is still on schedule.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tokens).toHaveLength(4);
  });

  it('stops permanently once the device is revoked, without retry spin', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response('', { status: 401 });
    }) as typeof globalThis.fetch;

    const degraded: string[] = [];
    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth({
        handleUnauthorized: async () => {
          throw new DeviceRevokedError();
        },
      }),
      intervalMs: 30_000,
      onDegraded: (reason) => degraded.push(reason),
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(requests).toBe(1);
    expect(degraded).toEqual(['presence heartbeat stopped: device has been revoked; re-pair required']);

    // No further beat, ever — and a later `start()` cannot resurrect it either.
    await vi.advanceTimersByTimeAsync(300_000);
    publisher.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(requests).toBe(1);
  });

  it('keeps its cadence when a renewed token is still rejected, and renews once per beat', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response('', { status: 401 });
    }) as typeof globalThis.fetch;

    const degraded: string[] = [];
    let renewals = 0;
    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth({
        handleUnauthorized: async () => {
          renewals += 1;
          return 'token-2';
        },
      }),
      intervalMs: 30_000,
      onDegraded: (reason) => degraded.push(reason),
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);

    // The original request plus `authedFetch`'s one retry after one renewal;
    // only `AuthManager` may call the device revoked.
    expect(requests).toBe(2);
    expect(renewals).toBe(1);
    expect(degraded).toEqual(['presence heartbeat failed: HTTP 401']);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests).toBe(4);
    expect(renewals).toBe(2);
    publisher.stop();
  });

  it('records a failed publish and retries on the next beat rather than escalating', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return requests === 1 ? new Response('', { status: 503 }) : jsonOk();
    }) as typeof globalThis.fetch;

    const degraded: string[] = [];
    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth(),
      intervalMs: 30_000,
      onDegraded: (reason) => degraded.push(reason),
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(degraded).toEqual(['presence heartbeat failed: HTTP 503']);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests).toBe(2);
    expect(degraded).toHaveLength(1);
    publisher.stop();
  });

  it('waits only the remaining minimumIntervalMs on restart after a recent beat, and retries 429 at minimumIntervalMs', async () => {
    let requests = 0;
    const statusQueue = [200, 429, 200];
    globalThis.fetch = (async () => {
      requests += 1;
      return new Response('{}', { status: statusQueue.shift() ?? 200, headers: { 'content-type': 'application/json' } });
    }) as typeof globalThis.fetch;

    const degraded: string[] = [];
    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth(),
      intervalMs: 30_000,
      minimumIntervalMs: 5_000,
      onDegraded: (reason) => degraded.push(reason),
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toBe(1);

    // Restarting 1s after a successful publish defers to the 5s throttle floor rather than waiting 30s.
    await vi.advanceTimersByTimeAsync(1_000);
    publisher.stop();
    publisher.start();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(requests).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toBe(2);
    expect(degraded).toEqual(['presence heartbeat failed: HTTP 429']);

    // A 429 retries at minimumIntervalMs (5s) instead of waiting the 30s heartbeat cadence.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(requests).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toBe(3);
    publisher.stop();
  });

  it('publishes again after an in-flight beat when restarted mid-request', async () => {
    const firstResponse = Promise.withResolvers<Response>();
    const bodies: unknown[] = [];
    let state = 'before';
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? firstResponse.promise : jsonOk();
    }) as typeof globalThis.fetch;

    const publisher = new PresencePublisher({
      serverUrl: 'https://example.test',
      auth: stubAuth(),
      intervalMs: 30_000,
      minimumIntervalMs: 5_000,
      getConfiguredToolsets: () => [state],
    });
    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(bodies).toEqual([{ level: 'online', configuredToolsets: ['before'] }]);

    state = 'after';
    publisher.stop();
    publisher.start();
    firstResponse.resolve(jsonOk());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bodies).toEqual([
      { level: 'online', configuredToolsets: ['before'] },
      { level: 'online', configuredToolsets: ['after'] },
    ]);
    publisher.stop();
  });
});

/**
 * The wiring, against the real `@byok-sdk/cloud` composition: whether the
 * daemon publishes at all is decided by the deployment's declaration and
 * nothing else (ADR-010), and stopping the daemon is the only offline signal
 * there is.
 */
describe('daemon presence wiring against the real @byok-sdk/cloud', () => {
  let cloud: RealCloudHandle | undefined;
  let daemon: Daemon | undefined;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await daemon?.stop();
    daemon = undefined;
    await cloud?.close();
    cloud = undefined;
  });

  async function startDaemon(
    handle: RealCloudHandle,
  ): Promise<{ daemon: Daemon; adapter: StubRuntimeAdapter; deviceId: string }> {
    const storeDir = await tmpDir('byok-presence-store-');
    const adapter = new StubRuntimeAdapter();
    const started = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test',
        productId: 'test-product',
        serverUrl: handle.url,
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir,
        presence: { intervalMs: 50, minimumIntervalMs: 10, ttlMs: 2_000 },
      },
      [adapter],
      {
        longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      },
    );
    const pairing = await handle.createPairingCode();
    const record = await started.pair(pairing.code);
    await started.start();
    return { daemon: started, adapter, deviceId: record.deviceId };
  }

  it('publishes an online hint when the deployment declares presence.hints, and lets it expire after shutdown', async () => {
    cloud = await startRealCloud({
      productId: 'test-product',
      longPollHoldMs: 200,
      mailboxFallbackMs: 20,
      presenceTtlMs: 1_000,
      presenceMinimumIntervalMs: 0,
    });
    daemon = (await startDaemon(cloud)).daemon;

    const handle = cloud;
    await vi.waitFor(async () => {
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.level).toBe('online');
      expect(hints[0]?.configuredToolsets).toEqual([]);
      expect(hints[0]?.clientVersion).toBe('0.0.0-test');
      // The conn.hello capability matrix reaches the Host through presence (#1103).
      expect(hints[0]?.harnesses).toMatchObject([{
        id: 'pi', version: '0.0.0', capabilities: { steer: true, resume: true, approvalInteractive: true, mcpToolsets: true },
      }]);
    });

    // Stopping IS the offline signal: no `offline` publish is issued, the hint
    // simply stops being renewed and its TTL takes it out of every read.
    await daemon.stop();
    daemon = undefined;
    await vi.waitFor(
      async () => {
        expect(await handle.listPresence()).toHaveLength(0);
      },
      { timeout: 5_000 },
    );
  }, 20000);

  it('issues zero presence requests when the deployment does not declare presence.hints', async () => {
    const presenceRequests: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/byok/presence')) presenceRequests.push(url);
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    cloud = await startRealCloud({
      productId: 'test-product',
      longPollHoldMs: 200,
      mailboxFallbackMs: 20,
      omitCapabilities: ['presence.hints'],
    });
    daemon = (await startDaemon(cloud)).daemon;

    // Several heartbeat intervals' worth of wall clock, with nothing to show
    // for it: the gate is the declaration, not a probe of the route.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(presenceRequests).toEqual([]);
    expect(await cloud.listPresence()).toHaveLength(0);
  }, 20000);

  it('fails closed when the declaration cannot be read: no publishing, daemon otherwise unaffected', async () => {
    const presenceRequests: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/byok/capabilities')) throw new Error('capability discovery is unreachable in this test');
      if (url.includes('/byok/presence')) presenceRequests.push(url);
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    cloud = await startRealCloud({ productId: 'test-product', longPollHoldMs: 200, mailboxFallbackMs: 20 });
    const started = await startDaemon(cloud);
    daemon = started.daemon;

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(presenceRequests).toEqual([]);
    expect(await cloud.listPresence()).toHaveLength(0);

    // "Otherwise unaffected" proven by real work, not by a transport flag: a
    // full offer -> claim -> complete round trip still travels while discovery
    // is broken, because nothing on the task path ever consults a declaration.
    const handle = cloud;
    const offer = await handle.submitFreshAgent(started.deviceId, { instruction: 'work while discovery is broken' });
    await vi.waitFor(() => expect(started.adapter.sessions).toHaveLength(1));
    const session = started.adapter.sessions[0]!;
    session.emit({ type: 'progress', text: 'still working' });
    session.emit({ type: 'turn_end' });
    await vi.waitFor(async () => {
      expect((await handle.readTaskAttempt(offer.taskId))?.status).toBe('complete');
    });
    expect(presenceRequests).toEqual([]);
  }, 20000);

  it('reports needs_user_consent while runWithoutAsking is off, keeps macOS agy main chat accepted, and refreshes presence promptly on toggle (#3563)', async () => {
    cloud = await startRealCloud({
      productId: 'test-product',
      longPollHoldMs: 200,
      mailboxFallbackMs: 20,
      presenceTtlMs: 90_000,
      presenceMinimumIntervalMs: 20,
    });
    const withDescriptor = (id: string, descriptor: ReturnType<typeof freezeRuntimeAdapterDescriptor>) => {
      const stub = new StubRuntimeAdapter(id);
      Object.defineProperty(stub, 'descriptor', { value: descriptor });
      return stub;
    };
    const pi = new StubRuntimeAdapter('pi');
    const agy = withDescriptor('agy', freezeRuntimeAdapterDescriptor({ ...new AgyAdapter().descriptor, coordinator: 'tools-off' }));
    const grok = withDescriptor('grok', freezeRuntimeAdapterDescriptor({ ...new GrokAdapter().descriptor, platforms: [process.platform] }));
    const opencode = withDescriptor('opencode', freezeRuntimeAdapterDescriptor({
      ...new OpenCodeAdapter({ models: ['fixture/model'] }).descriptor, platforms: [process.platform],
    }));

    let consent = false;
    const storeDir = await tmpDir('byok-presence-consent-');
    daemon = createDaemonWithAdapters(
      {
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Consent Test',
        productId: 'test-product',
        serverUrl: cloud.url,
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        runWithoutAsking: () => consent,
        storeDir,
        // Real 30s heartbeat proves toggles refresh promptly rather than waiting for the periodic heartbeat or 60s scan.
        presence: { intervalMs: 30_000, minimumIntervalMs: 50, ttlMs: 90_000 },
      },
      [pi, agy, grok, opencode],
      { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
    );
    const pairing = await cloud.createPairingCode();
    const record = await daemon.pair(pairing.code);
    await daemon.start();

    const handle = cloud;
    await vi.waitFor(async () => {
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.harnesses?.map(h => h.id)).toEqual(['pi', 'agy']);
      expect(hints[0]?.runtimeUnavailable).toEqual([
        { id: 'agy', cause: 'needs_user_consent', retryable: false },
        { id: 'grok', cause: 'needs_user_consent', retryable: false },
        { id: 'opencode', cause: 'needs_user_consent', retryable: false },
      ]);
    }, { timeout: 5_000 });

    // Negative: agy's read-only main chat on macOS (`coordinator: 'tools-off'`) is still accepted at enqueue and claimed while off.
    const mainChatTaskId = globalThis.crypto.randomUUID();
    await handle.cloud.submitAgentExecution(handle.tenant, AgentExecutionInputSchema.parse({
      taskId: mainChatTaskId,
      deviceId: record.deviceId,
      payload: {
        instruction: 'main chat while consent is off',
        coordinator: true,
        target: { lane: 'harness', harnessId: 'agy', selection: { mode: 'device-default' } },
        agentRef: freshTestAgentRef(),
        session: { mode: 'fresh' },
        egressPolicy: DEFAULT_AGENT_EGRESS_POLICY,
        terminalProjection: { mode: 'none' },
      },
    }));
    await vi.waitFor(() => expect(agy.sessions).toHaveLength(1), { timeout: 5_000 });
    agy.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(async () => {
      expect((await handle.readTaskAttempt(mainChatTaskId))?.status).toBe('complete');
    }, { timeout: 5_000 });

    // Grok is not in harnesses while off, so cloud enqueue rejects it before reaching the device.
    await expect(handle.submitFreshAgent(record.deviceId, { instruction: 'grok while off', harnessId: 'grok' }))
      .rejects.toThrow(/does not advertise the requested harness/);

    // Turning the setting on publishes all three as available without restarting the daemon or waiting 30s/60s.
    consent = true;
    await vi.waitFor(async () => {
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.harnesses?.map(h => h.id)).toEqual(['pi', 'agy', 'grok', 'opencode']);
      expect(hints[0]?.runtimeUnavailable).toEqual([]);
    }, { timeout: 5_000 });

    const grokOffer = await handle.submitFreshAgent(record.deviceId, { instruction: 'grok after consent', harnessId: 'grok' });
    await vi.waitFor(() => expect(grok.sessions).toHaveLength(1), { timeout: 5_000 });
    grok.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(async () => {
      expect((await handle.readTaskAttempt(grokOffer.taskId))?.status).toBe('complete');
    }, { timeout: 5_000 });

    // Turning it back off promptly restores needs_user_consent on presence.
    consent = false;
    await vi.waitFor(async () => {
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.harnesses?.map(h => h.id)).toEqual(['pi', 'agy']);
      expect(hints[0]?.runtimeUnavailable).toEqual([
        { id: 'agy', cause: 'needs_user_consent', retryable: false },
        { id: 'grok', cause: 'needs_user_consent', retryable: false },
        { id: 'opencode', cause: 'needs_user_consent', retryable: false },
      ]);
    }, { timeout: 5_000 });
  }, 20000);

  it('recovers presence after a transient runWithoutAsking callback error without double-reading a transition (#3563)', async () => {
    cloud = await startRealCloud({
      productId: 'test-product',
      longPollHoldMs: 200,
      mailboxFallbackMs: 20,
      presenceTtlMs: 90_000,
      presenceMinimumIntervalMs: 20,
    });
    const grok = new StubRuntimeAdapter('grok');
    Object.defineProperty(grok, 'descriptor', {
      value: freezeRuntimeAdapterDescriptor({ ...new GrokAdapter().descriptor, platforms: [process.platform] }),
    });

    // Armed after startup presence settles: `true -> throw -> true`.
    // A double-read on the first `true` would consume `throw` during projection,
    // leaving `last = true` with Grok stranded in `needs_user_consent`.
    let armed = false;
    const sequence: Array<'true' | 'throw'> = ['true', 'throw', 'true'];
    let consumed = 0;
    const storeDir = await tmpDir('byok-presence-consent-transient-');
    daemon = createDaemonWithAdapters(
      {
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Consent Transient Test',
        productId: 'test-product',
        serverUrl: cloud.url,
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        runWithoutAsking: () => {
          if (!armed) return false;
          const next = sequence[consumed];
          if (next !== undefined) consumed += 1;
          if (next === 'throw') throw new Error('transient consent read error');
          return true;
        },
        storeDir,
        presence: { intervalMs: 30_000, minimumIntervalMs: 50, ttlMs: 90_000 },
      },
      [grok],
      { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
    );
    const pairing = await cloud.createPairingCode();
    await daemon.pair(pairing.code);
    await daemon.start();

    const handle = cloud;
    await vi.waitFor(async () => {
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.harnesses).toEqual([]);
      expect(hints[0]?.runtimeUnavailable).toEqual([
        { id: 'grok', cause: 'needs_user_consent', retryable: false },
      ]);
    }, { timeout: 5_000 });

    armed = true;
    await vi.waitFor(async () => {
      expect(consumed).toBe(sequence.length);
      const hints = await handle.listPresence();
      expect(hints).toHaveLength(1);
      expect(hints[0]?.harnesses?.map(h => h.id)).toEqual(['grok']);
      expect(hints[0]?.runtimeUnavailable).toEqual([]);
    }, { timeout: 5_000 });
  }, 20000);
});

/**
 * Re-discovery on reconnect. A declaration is a deployment fact, and a
 * long-lived daemon can outlive a rollout that changes it — so every
 * connection re-settle re-reads it. This is also the ONLY healing path a
 * failed startup discovery gets: no retry timer, by decision.
 *
 * Driven against `TestServer` (a real WS reconnect, which the stateless cloud
 * fixture has no WS half to offer), with only `/byok/capabilities` and
 * `/byok/presence` answered by the interceptor — pairing, renewal and the WS
 * lifecycle are the fixture's own.
 */
describe('presence re-discovery on reconnect', () => {
  let server: TestServer | undefined;
  let daemon: Daemon | undefined;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await daemon?.stop();
    daemon = undefined;
    await server?.close();
    server = undefined;
  });

  function declarationResponse(capabilities: string[]): Response {
    return new Response(JSON.stringify({ schema: 'byok-capabilities-v1', version: 1, capabilities }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  interface Intercepted {
    /** Declaration reads so far — the reconnect signal this suite waits on. */
    discoveries: () => number;
    /** Every `PUT /byok/presence` this daemon issued. */
    presenceRequests: () => number;
  }

  function intercept(opts: { onDiscovery: (attempt: number) => Response }): Intercepted {
    let discoveries = 0;
    let presenceRequests = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes('/byok/capabilities')) {
        discoveries += 1;
        return opts.onDiscovery(discoveries);
      }
      if (url.includes('/byok/presence')) {
        presenceRequests += 1;
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;
    return { discoveries: () => discoveries, presenceRequests: () => presenceRequests };
  }

  async function startDaemon(url: string): Promise<Daemon> {
    const storeDir = await tmpDir('byok-presence-reconnect-store-');
    const started = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test',
        productId: 'test-product',
        serverUrl: url,
        agentHome: testAgentHomeConfig(),
        storeDir,
        presence: { intervalMs: 50, minimumIntervalMs: 10, ttlMs: 2_000 },
      },
      [new StubRuntimeAdapter()],
      {} ,
    );
    await started.pair('code');
    await started.start();
    return started;
  }

  it('heals a failed startup discovery on the next reconnect', async () => {
    server = await TestServer.start();
    const seen = intercept({
      onDiscovery: (attempt) => {
        if (attempt === 1) throw new Error('capability discovery is unreachable in this test');
        return declarationResponse(['presence.hints']);
      },
    });
    daemon = await startDaemon(server.url);

    // Discovery runs off the connection path: wait for the failed first read,
    // then hold a window of several beat intervals in which nothing publishes.
    await vi.waitFor(() => expect(seen.discoveries()).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen.discoveries()).toBe(1);
    expect(seen.presenceRequests()).toBe(0);
    server.setFailEventsPolls(true);
    await vi.waitFor(() => expect(daemon?.status().lifecycle).toEqual({ phase: 'running', connection: 'connecting' }), { timeout: 5_000 });
    server.setFailEventsPolls(false);
    await vi.waitFor(() => expect(seen.presenceRequests()).toBeGreaterThan(0), { timeout: 5_000 });
  }, 20000);

  it('stops publishing when a reconnect returns a declaration without presence.hints', async () => {
    server = await TestServer.start();
    const seen = intercept({
      onDiscovery: (attempt) => declarationResponse(attempt === 1 ? ['presence.hints'] : ['events.longpoll']),
    });
    daemon = await startDaemon(server.url);

    await vi.waitFor(() => expect(seen.presenceRequests()).toBeGreaterThan(0), { timeout: 5_000 });
    server.setFailEventsPolls(true);
    await vi.waitFor(() => expect(daemon?.status().lifecycle).toEqual({ phase: 'running', connection: 'connecting' }), { timeout: 5_000 });
    server.setFailEventsPolls(false);
    await vi.waitFor(() => expect(seen.discoveries()).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

    // Let any beat that was already in flight land, then prove the cadence is
    // actually over rather than merely slow.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const settled = seen.presenceRequests();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(seen.presenceRequests()).toBe(settled);
  }, 20000);
});
