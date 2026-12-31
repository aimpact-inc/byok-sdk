import { testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { type Daemon } from '../daemon/create-daemon';
import { DaemonHaltError, type DaemonLifecycle } from '../daemon/daemon-lifecycle';
import { OPERATIONAL_HEALTH_FILENAME } from '../daemon/operational-health';
import { TaskRunner } from '../daemon/task-runner';
import { CursorStore } from '../daemon/cursor-store';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { OPEN_LIFECYCLE, waitForDaemonOpen } from './fixtures/lifecycle-barrier';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

/**
 * Issue #391 acceptance: readiness is the server accepting this run's
 * `conn.hello`, reported through `status().lifecycle`; `start()` never waits
 * for the network.
 */

const roots: string[] = [];
let server: TestServer | undefined;
let daemon: Daemon | undefined;

async function tmpDir(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await server?.close();
  server = undefined;
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

function hellos(): Envelope[] {
  return server?.received.filter((envelope) => envelope.type === 'conn.hello') ?? [];
}

function eventsPolls(): number {
  return server?.httpRequests.filter((request) => request.pathname === '/byok/events').length ?? 0;
}

async function startDaemon(config: Record<string, unknown> = {}): Promise<{ lifecycles: DaemonLifecycle[] }> {
  const storeDir = await tmpDir('byok-lifecycle-store-');
  daemon = createTestDaemonWithAdapters(
    { storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-lifecycle-test' },
      productName: 'Lifecycle test',
      productId: 'lifecycle-test',
      serverUrl: server!.url,
      agentHome: testAgentHomeConfig(),
      storeDir,
      ...config,
    },
    [new StubRuntimeAdapter('pi')],
    { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
  );
  const lifecycles: DaemonLifecycle[] = [];
  daemon.subscribe((event) => {
    if (event.kind === 'lifecycle') lifecycles.push(event.lifecycle);
  });
  await daemon.pair('lifecycle-pair-code');
  await daemon.start();
  return { lifecycles };
}

describe('daemon lifecycle (#391)', () => {
  it('halts with handshake_rejected when the server rejects conn.hello, and stops talking to it', async () => {
    server = await TestServer.start();
    server.setRejectHello(true);
    await startDaemon();

    await expect(daemon!.whenOpen({ signal: AbortSignal.timeout(5_000) }))
      .rejects.toMatchObject({ name: 'DaemonHaltError', reason: 'handshake_rejected' });
    await vi.waitFor(() => {
      expect(daemon!.status().lifecycle).toMatchObject({ phase: 'halted', reason: 'handshake_rejected' });
    }, { timeout: 5_000 });
    // A rejected hello is a halt, not a retry: the server saw exactly one
    // hello and this device never polled.
    const pollsAtHalt = eventsPolls();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(hellos()).toHaveLength(1);
    expect(eventsPolls()).toBe(pollsAtHalt);
    expect(pollsAtHalt).toBe(0);
  });

  it('keeps running while the server is unreachable, retries the handshake, and opens once it recovers', async () => {
    server = await TestServer.start();
    server.setFailMessagesSends(true);
    const { lifecycles } = await startDaemon();

    // `start()` resolved with no server: the daemon runs and keeps re-sending
    // a fresh hello from its one reconnect loop.
    expect(daemon!.status().lifecycle).toEqual({ phase: 'running', connection: 'connecting' });
    await vi.waitFor(() => {
      expect(server!.httpRequests.filter((request) => request.method === 'POST' && request.pathname === '/byok/messages').length)
        .toBeGreaterThanOrEqual(3);
    }, { timeout: 5_000 });
    expect(daemon!.status().lifecycle).toEqual({ phase: 'running', connection: 'connecting' });
    expect(hellos()).toHaveLength(0);
    const host = new AbortController();
    const abandoned = daemon!.whenOpen({ signal: host.signal });
    host.abort(new Error('host gave up'));
    await expect(abandoned).rejects.toThrow('host gave up');

    server.setFailMessagesSends(false);
    await daemon!.whenOpen({ signal: AbortSignal.timeout(5_000) });
    expect(daemon!.status().lifecycle).toEqual(OPEN_LIFECYCLE);
    expect(lifecycles).toEqual([{ phase: 'running', connection: 'connecting' }, OPEN_LIFECYCLE]);
    await daemon!.stop();
    await expect(daemon!.whenOpen({ signal: AbortSignal.timeout(1_000) }))
      .rejects.toMatchObject({ name: 'DaemonNotOpenError', reason: 'stopped' });
  });

  it('a start failure that is not a halt is a crash: start() throws it and operational health records a lifecycle failure (#394)', async () => {
    server = await TestServer.start();
    const storeDir = await tmpDir('byok-lifecycle-store-');
    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-lifecycle-test' }, productName: 'Lifecycle test', productId: 'lifecycle-test', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter('pi')],
    );
    await daemon.pair('lifecycle-pair-code');
    // A local fault no halt reason names. (An unreadable cursor file is the
    // named halt `cursor_unreadable`, #1121.)
    vi.spyOn(CursorStore.prototype, 'load').mockRejectedValueOnce(new Error('injected local startup fault'));

    const failure = await daemon.start().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(DaemonHaltError);
    expect(daemon.status().lifecycle).toEqual({ phase: 'stopped' });
    const health = JSON.parse(await fs.readFile(path.join(storeDir, OPERATIONAL_HEALTH_FILENAME), 'utf8')) as {
      failures: Array<{ source: string }>;
    };
    expect(health.failures.map((entry) => entry.source)).toEqual(['lifecycle']);
  });

  it('a throwing open hook crashes the run through the defined path: lifecycle crashed, a lifecycle health failure, no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const hook = vi.spyOn(TaskRunner.prototype, 'retryRecoveredAgentMessages').mockImplementation(() => {
      throw new Error('open hook failed');
    });
    try {
      server = await TestServer.start();
      const storeDir = await tmpDir('byok-lifecycle-store-');
      daemon = createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(), localAgentRelease: { version: '0.0.0-lifecycle-test' }, productName: 'Lifecycle test', productId: 'lifecycle-test', serverUrl: server.url, storeDir },
        [new StubRuntimeAdapter('pi')],
        { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
      );
      const lifecycles: DaemonLifecycle[] = [];
      daemon.subscribe((event) => {
        if (event.kind === 'lifecycle') lifecycles.push(event.lifecycle);
      });
      await daemon.pair('lifecycle-pair-code');
      await daemon.start();

      await vi.waitFor(() => expect(daemon!.status().lifecycle).toMatchObject({ phase: 'crashed' }), { timeout: 5_000 });
      await expect(daemon.whenOpen({ signal: AbortSignal.timeout(1_000) }))
        .rejects.toMatchObject({ name: 'DaemonNotOpenError', reason: 'crashed' });
      expect(hook).toHaveBeenCalledTimes(1);
      expect(lifecycles.map((lifecycle) => lifecycle.phase)).toEqual(['running', 'running', 'crashed']);
      await vi.waitFor(async () => {
        const health = JSON.parse(await fs.readFile(path.join(storeDir, OPERATIONAL_HEALTH_FILENAME), 'utf8')) as {
          failures: Array<{ source: string }>;
        };
        expect(health.failures.map((entry) => entry.source)).toEqual(['lifecycle']);
      });
      // The connection stopped: no session polls or reconnects after the crash.
      const pollsAtCrash = eventsPolls();
      const hellosAtCrash = hellos().length;
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(eventsPolls()).toBe(pollsAtCrash);
      expect(hellos()).toHaveLength(hellosAtCrash);
      // A crash stays visible after stop(), until the next start().
      await daemon.stop();
      expect(daemon.status().lifecycle).toMatchObject({ phase: 'crashed' });
      expect(unhandled).toEqual([]);
    } finally {
      hook.mockRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
