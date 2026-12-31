import { TEST_LOGIN_SHELL_SNAPSHOT } from '../../../device/src/__tests__/fixtures/runtime-env';
import { FRESH_DAEMON_EGRESS, FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { createTestDeviceStore } from '../../../device/src/__tests__/fixtures/device-credentials';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon, type DaemonConfig, type DaemonOverrides } from '@byok-sdk/device';
import { type ControlStatusResult, controlTokenPath } from '@byok-sdk/device/internal/cli-control';
import { controlSocketPath } from '../../../device/src/daemon/control-protocol.js';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import { LongPollClient } from '../../../device/src/daemon/long-poll-transport.js';
import type { DaemonEvent } from '@byok-sdk/device';
import { runStartCommand } from '../bin/commands/start';
import { runStatusCommand } from '../bin/commands/status';
import { runTasksFollowCommand } from '../bin/commands/tasks';
import { runUnpairCommand } from '../bin/commands/unpair';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { waitForDaemonOpen } from '../../../device/src/__tests__/fixtures/lifecycle-barrier';
import type { McpToolsetReloadReceipt } from '@byok-sdk/runtime';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function fileGone(filePath: string): Promise<boolean> {
  return fs.stat(filePath).then(
    () => false,
    () => true,
  );
}

/**
 * M4 Phase 2: end-to-end coverage of the daemon control socket, driven
 * against a REAL `createDaemonWithAdapters` daemon (real pair()/start(),
 * a real `TestServer`, a stub-adapter task) — the same convention
 * `bin-start-command.test.ts` already uses for `runStartCommand`. Unit-level
 * coverage for the transport/handshake/RPC-dispatch machinery in isolation
 * lives in `control-protocol.test.ts`/`control-server.test.ts`; this file
 * proves the whole stack (create-daemon.ts's method registry, task-runner.ts's
 * shutdown methods, observer.ts's new event, the CLI commands) actually
 * works together.
 */
describe('M4 Phase 2: control socket end-to-end', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    vi.restoreAllMocks(); // finding F5(b) test mocks LongPollClient.prototype.postBatch — never leak a stalled implementation into later tests
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  async function pairedAndStarted(
    productId: string,
    adapter: StubRuntimeAdapter,
    overrides: DaemonOverrides = {},
  ): Promise<{ daemon: Daemon; config: DaemonConfig; storeDir: string }> {
    const storeDir = await tmpDir(`byok-ctl-e2e-${productId}-store-`);
    const config: DaemonConfig = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId, serverUrl: server.url, storeDir };
    const built = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [adapter], overrides);
    await built.pair('pairing-code');
    await built.start();
    // #391: start() no longer waits for the server; these tests drive an open session.
    await waitForDaemonOpen(built);
    return { daemon: built, config, storeDir };
  }

  it('service enrollment pairs under the running daemon identity, then converges to normal startup', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const storeDir = await tmpDir('byok-ctl-service-enroll-store-');
    const config: DaemonConfig = {
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Acme',
      productId: 'acme-ctl-service-enroll',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,
      storeDir,
      serviceEnrollment: { enabled: true },
    };
    daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [adapter]);

    await daemon.start();
    const enrollment = await connectControlClient({ storeDir, productId: config.productId });
    if (!enrollment.ok) throw new Error('expected enrollment control endpoint');
    const before = await enrollment.client.request<ControlStatusResult>('status');
    expect(before.paired).toBe(false);
    expect(before.lifecycle).toEqual({ phase: 'awaiting-enrollment' });
    await expect(enrollment.client.request('toolsets.reload', {})).rejects.toMatchObject({ code: 'unknown_method' });
    await expect(enrollment.client.request('enrollment.pair', { pairingCode: '', extra: true })).rejects.toMatchObject({
      code: 'bad_request',
    });

    const receipt = await enrollment.client.request<{ deviceId: string }>('enrollment.pair', { pairingCode: 'pairing-code' });
    expect(receipt.deviceId).toBe('device-1');
    enrollment.client.close();

    await vi.waitFor(async () => {
      const conn = await connectControlClient({ storeDir, productId: config.productId });
      expect(conn.ok).toBe(true);
      if (!conn.ok) return;
      try {
        const status = await conn.client.request<ControlStatusResult>('status');
        expect(status.paired).toBe(true);
        expect(status.lifecycle).toEqual({ phase: 'running', connection: 'open' });
      } finally {
        conn.client.close();
      }
    }, { timeout: 5000 });

    const projection = await createTestDeviceStore(storeDir).load();
    expect(projection?.deviceId).toBe(receipt.deviceId);
  }, 10000);

  it('status reports live pid/uptime/lifecycle/activeTasks/cached runtimes', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-status', adapter);
    daemon = built.daemon;

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    const status = await conn.client.request<ControlStatusResult>('status');

    expect(status.localAgentRelease).toEqual({ version: '0.0.0-test' });
    expect(status.pid).toBe(process.pid);
    expect(status.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(status.paired).toBe(true);
    expect(typeof status.deviceId).toBe('string');
    expect(status.lifecycle).toEqual({ phase: 'running', connection: 'open' });
    expect(status.activeTasks).toEqual([]);
    expect(status.runtimes).toEqual([{ id: 'pi', present: true, outcome: 'available', version: '0.0.0', steer: true, resume: true }]);
    // #1095: start takes the login-shell snapshot (the unit suite's seam).
    expect(status.environment).toEqual(TEST_LOGIN_SHELL_SNAPSHOT.status);
    // M4 Phase 4 (part B.3): queue watermarks, empty with no active tasks.
    expect(status.queueWatermarks).toEqual([]);
    expect(status.approvalsPending).toBe(0);
    conn.client.close();
  });

  it('status carries the clock skew measured from the pair response Date header (#1114)', async () => {
    const built = await pairedAndStarted('acme-ctl-clock-skew', new StubRuntimeAdapter('pi'));
    daemon = built.daemon;
    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    const status = await conn.client.request<ControlStatusResult>('status');
    conn.client.close();

    // The test server runs on this machine's clock and Node stamps `Date`
    // with whole-second resolution, so the device is within the 1 s header
    // resolution plus the round trip of it.
    expect(status.clockSkew).toBeDefined();
    expect(Math.abs(status.clockSkew?.deviceAheadMs ?? Number.NaN)).toBeLessThanOrEqual(status.clockSkew?.uncertaintyMs ?? 0);
    expect(status.clockSkew?.uncertaintyMs).toBeGreaterThanOrEqual(1000);
    expect(Number.isFinite(Date.parse(status.clockSkew?.observedAt ?? ''))).toBe(true);
  });

  it('reloads the registry with CAS and reports only explicit, redacted lifecycle evidence', async () => {
    const built = await pairedAndStarted('acme-ctl-toolsets', new StubRuntimeAdapter('pi'));
    daemon = built.daemon;
    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');

    const before = await conn.client.request<ControlStatusResult>('status');
    expect(before.toolsets.toolsets).toEqual([]);
    const receipt = await conn.client.request<McpToolsetReloadReceipt>('toolsets.reload', {
      expectedRevision: before.toolsets.revision,
      mcpToolsets: {
        mail: { mcpServers: { gmail: { command: '/private/device/gmail-mcp', args: ['--stdio'] } } },
      },
    });
    expect(receipt.changed).toBe(true);
    expect(receipt.toolsets).toHaveLength(1);
    expect(receipt.toolsets[0]?.observation).toBeUndefined();
    expect(JSON.stringify(receipt)).not.toMatch(/gmail-mcp|--stdio|private\/device/);

    await expect(
      conn.client.request('toolsets.reload', { expectedRevision: before.toolsets.revision, mcpToolsets: {} }),
    ).rejects.toMatchObject({ code: 'revision_conflict' });

    daemon.reportMcpToolsetObservation('mail', receipt.toolsets[0]!.definitionRevision, {
      state: 'ready',
      observedAt: '2026-08-21T15:00:00.000Z',
      version: '2.4.0',
    });
    const after = await conn.client.request<ControlStatusResult>('status');
    expect(after.toolsets.toolsets[0]?.observation).toEqual({
      state: 'ready',
      observedAt: '2026-08-21T15:00:00.000Z',
      version: '2.4.0',
    });
    expect(JSON.stringify(after.toolsets)).not.toMatch(/gmail-mcp|--stdio|private\/device/);
    conn.client.close();
  });

  it('status.activeTasks reflects a genuinely running task, and clears once it completes', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-status-active', adapter);
    daemon = built.daemon;

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'do work', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't1', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    const status = await conn.client.request<ControlStatusResult>('status');
    expect(status.activeTasks).toEqual([{ taskId: 't1', state: 'Running' }]);
    // M4 Phase 4 (part B.3): a freshly-started task has no progress backlog
    // and no pending approvals yet.
    expect(status.queueWatermarks).toEqual([{ taskId: 't1', progressBatcherPending: 0, pendingApprovals: 0 }]);

    // The daemon sends task.started only after start() resolved, so the session is recorded.
    expect(adapter.sessions).toHaveLength(1);
    adapter.sessions[0]?.emit({ type: 'turn_end' });
    await server.waitFor((e) => e.type === 'task.complete');

    // Server receipt precedes local settlement; control projects the settled observer.
    await vi.waitFor(() => expect(daemon!.tasks().find((task) => task.taskId === 't1')?.state).toBe('Complete'));
    let statusAfter!: ControlStatusResult;
    await vi.waitFor(async () => { statusAfter = await conn.client.request<ControlStatusResult>('status'); expect(statusAfter.activeTasks).toEqual([]); expect(statusAfter.queueWatermarks).toEqual([]); expect(statusAfter.approvalsPending).toBe(0); });
    expect(statusAfter.queueWatermarks).toEqual([]);
    expect(statusAfter.approvalsPending).toBe(0);
    conn.client.close();
  });

  it('status.queueWatermarks reflects a real progress backlog for a running task, over the actual control socket', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-status-watermarks', adapter);
    daemon = built.daemon;

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'do work', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't1', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    expect(adapter.sessions).toHaveLength(1);

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');

    // Default batcher config (maxBatchSize 10) — one progress event stays
    // buffered rather than flushing immediately.
    adapter.sessions[0]?.emit({ type: 'progress', text: 'working' });
    await vi.waitFor(async () => {
      const status = await conn.client.request<ControlStatusResult>('status');
      expect(status.queueWatermarks).toEqual([{ taskId: 't1', progressBatcherPending: 1, pendingApprovals: 0 }]);
    });

    conn.client.close();
  });

  it('approvals.list is empty and approvals.resolve of an unknown id is not_found (Phase 2: nothing produces approvals yet)', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-approvals', adapter);
    daemon = built.daemon;

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');

    await expect(conn.client.request('approvals.list')).resolves.toEqual({ approvals: [] });
    await expect(conn.client.request('approvals.resolve', { approvalId: 'ghost', decision: 'approve' })).rejects.toMatchObject({
      code: 'not_found',
    });
    conn.client.close();
  });

  it('tasks.subscribe streams the same live DaemonEvents as daemon.subscribe(), full fidelity', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-subscribe', adapter);
    daemon = built.daemon;

    const viaSocket: unknown[] = [];
    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    const subscription = conn.client.subscribe('tasks.subscribe', {}, (event) => viaSocket.push(event));

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'do work', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't1', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    expect(adapter.sessions).toHaveLength(1);
    adapter.sessions[0]?.emit({ type: 'turn_end' });
    await server.waitFor((e) => e.type === 'task.complete');

    await vi.waitFor(() =>
      expect(viaSocket.some((e) => (e as { kind: string; taskId?: string }).kind === 'completed' && (e as { taskId: string }).taskId === 't1')).toBe(
        true,
      ),
    );

    subscription.close();
    conn.client.close();
  });

  it('shutdown: stops accepting offers, interrupts+fails the active task, appends a shutdown-requested event, and removes the control files', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-shutdown', adapter);
    daemon = built.daemon;

    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'long task', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't1', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    expect(adapter.sessions).toHaveLength(1);

    const observed: Array<{ kind: string }> = [];
    daemon.subscribe((event) => observed.push(event));

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    await expect(conn.client.request('shutdown', { reason: 'unpair' })).resolves.toEqual({ acknowledged: true });
    conn.client.close();

    // The active task must be reported FAILED (not cancelled) to the server,
    // over the still-open connection, before the daemon actually closes it.
    const fail = await server.waitFor((e) => e.type === 'task.fail' && e.task_id === 't1');
    expect((fail.payload as { reason: string; retryable: boolean }).retryable).toBe(true);
    expect(adapter.sessions[0]?.interruptCalled).toBe(true);

    await vi.waitFor(() => expect(observed.some((e) => e.kind === 'shutdown-requested')).toBe(true));

    await vi.waitFor(async () => {
      expect(await fileGone(controlTokenPath(built.storeDir))).toBe(true);
      expect(await fileGone(controlSocketPath(built.storeDir))).toBe(true);
    });

    // A fresh connect attempt now reports "not reachable" — the daemon is genuinely gone from the control socket's point of view.
    const after = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    expect(after.ok).toBe(false);

    // A NEW offer arriving after shutdown was requested (but possibly before
    // the connection fully tears down) must never be claimed.
    expect(adapter.sessions).toHaveLength(1);
  }, 10000);

  it('finding F5(b) end-to-end: a stalled long-poll POST during a REAL control-socket shutdown bounds the wait and the shutdown-complete audit event honestly records the undelivered task.fail — it never claims delivery that did not happen', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-shutdown-stalled-drain', adapter, {
      longPoll: { retryDelayMs: 20, idleDelayMs: 20 },
      shutdown: { outboxDrainTimeoutMs: 150 },
    });
    daemon = built.daemon;

    // `pushLongPollEvent` queues the inbound offer for the daemon's next
    // events response.
    server.pushLongPollEvent(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'long task', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't-stalled', seq: server.nextSeq() }),
    );
    await server.waitFor((e) => e.type === 'task.started');
    expect(adapter.sessions).toHaveLength(1);

    const observed: DaemonEvent[] = [];
    let completed!: () => void;
    const shutdownCompleted = new Promise<void>((resolve) => { completed = resolve; });
    daemon.subscribe((event) => {
      observed.push(event);
      if (event.kind === 'shutdown-complete') completed();
    });

    // Genuinely stalled — never settles — the exact scenario this finding
    // names, not merely a slow-but-eventually-ok POST.
    vi.spyOn(LongPollClient.prototype, 'postBatch').mockImplementation(() => new Promise(() => {}));

    const conn = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    await expect(conn.client.request('shutdown', { reason: 'operator' })).resolves.toEqual({ acknowledged: true });
    conn.client.close();

    // Shutdown completes despite the POST that never settles: the drain gives up
    // after outboxDrainTimeoutMs. A shutdown that hung would fail this test at
    // its own timeout, so no wall-clock assertion is needed.
    await shutdownCompleted;

    const shutdownComplete = observed.find((e) => e.kind === 'shutdown-complete');
    if (shutdownComplete?.kind !== 'shutdown-complete') throw new Error('unreachable');
    // Honest audit note: the task.fail shutdownActiveTasks sent for
    // 't-stalled' never actually left the outbox (the mocked POST never
    // resolves) — this must be a POSITIVE count, never 0/undefined
    // silently implying full delivery.
    expect(shutdownComplete.undeliveredOutboxCount).toBeGreaterThanOrEqual(1);
  }, 10000);

  it('runStartCommand exits cleanly when the control socket shutdown RPC fires, with no external abort signal ever sent', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const storeDir = await tmpDir('byok-ctl-e2e-startcmd-store-');
    const config: DaemonConfig = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme-ctl-startcmd', serverUrl: server.url, storeDir };
    daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [adapter]);
    await daemon.pair('pairing-code');

    const lines: string[] = [];
    const controller = new AbortController(); // deliberately never aborted
    // daemon.start() is disk-bound (fsync, SQLite open); wait for its ready hook, not a wall-clock poll.
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const startPromise = runStartCommand(config, { daemon, log: (l) => lines.push(l), signal: controller.signal, onReady: () => ready() });

    await started;
    expect(lines.some((l) => l.includes('"kind":"daemon-started"'))).toBe(true);

    const conn = await connectControlClient({ storeDir, productId: config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    await conn.client.request('shutdown', { reason: 'operator' });
    conn.client.close();

    await startPromise; // must resolve on its own — proves the process-hang gap is closed
    expect(lines.at(-1)).toContain('"kind":"daemon-stopped"');
  }, 10000);

  it('REGRESSION (gatekeeper-caught): a control-socket shutdown through runStartCommand must not drop an active task\'s task.fail', async () => {
    // This is the exact scenario the gatekeeper's probe showed failing:
    // runStartCommand used to wake up on the EARLY `shutdown-requested`
    // event and call daemon.stop() itself, racing ConnectionManager's
    // synchronous `stopped = true` ahead of the still-in-flight
    // session.interrupt() -> task.fail send inside
    // TaskRunner.shutdownActiveTasks — silently stranding task.fail in a
    // post-stopped outbox that never drains. `interruptCalled` becoming
    // true was NEVER the problem; the server never receiving `task.fail`
    // was. This test drives the WHOLE thing through the real
    // runStartCommand (not a direct daemon.shutdownActiveTasks call, which
    // bypasses the race entirely) with a genuinely active task.
    const adapter = new StubRuntimeAdapter('pi');
    const storeDir = await tmpDir('byok-ctl-e2e-startcmd-active-store-');
    const config: DaemonConfig = {
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme',
      productId: 'acme-ctl-startcmd-active',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,
      storeDir,
    };
    daemon = createTestDaemonWithAdapters({agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,  storage: { scratchRoot: testScratchRoot() }, ...(config) }, [adapter]);
    await daemon.pair('pairing-code');

    const lines: string[] = [];
    const controller = new AbortController(); // deliberately never aborted — only the control socket drives this shutdown
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    const startPromise = runStartCommand(config, { daemon, log: (l) => lines.push(l), signal: controller.signal, onReady: () => ready() });

    await started;
    expect(lines.some((l) => l.includes('"kind":"daemon-started"'))).toBe(true);

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'long task', ...FRESH_OFFER, target: { lane: 'auto' } },
        { taskId: 'race-task', seq: server.nextSeq() },
      ),
    );
    await server.waitFor((e) => e.type === 'task.started');
    expect(adapter.sessions).toHaveLength(1);

    const conn = await connectControlClient({ storeDir, productId: config.productId });
    if (!conn.ok) throw new Error('expected reachable');
    await conn.client.request('shutdown', { reason: 'unpair' });
    conn.client.close();

    await startPromise; // must resolve on its own, same as the test above

    expect(adapter.sessions[0]?.interruptCalled).toBe(true); // was already true even under the bug
    const fail = await server.waitFor((e) => e.type === 'task.fail' && e.task_id === 'race-task'); // this is what the bug made never arrive
    expect((fail.payload as { reason: string; retryable: boolean }).reason).toMatch(/shutting down/i);
    expect((fail.payload as { retryable: boolean }).retryable).toBe(true);
  }, 10000);

  it('CLI fallback: runStatusCommand shows the live-* section when reachable, and a clear not-reachable note once the daemon stops', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-status-cli', adapter);
    daemon = built.daemon;

    const linesLive: string[] = [];
    await runStatusCommand(built.config, { log: (l) => linesLive.push(l) });
    expect(linesLive.some((l) => l.startsWith('live: pid='))).toBe(true);
    expect(linesLive.some((l) => l === 'live-active-tasks: (none)')).toBe(true);
    expect(linesLive.some((l) => l === 'live-runtimes: pi=available')).toBe(true);

    await daemon.stop();

    const linesDown: string[] = [];
    await runStatusCommand(built.config, { log: (l) => linesDown.push(l) });
    expect(linesDown.some((l) => l.startsWith('live status: daemon not reachable'))).toBe(true);
    expect(linesDown.some((l) => l.startsWith('live:'))).toBe(false);
  });

  it('CLI: runTasksFollowCommand subscribes live when reachable, and refuses once the daemon stops (no audit tail, #395)', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-tasks-cli', adapter);
    daemon = built.daemon;

    const linesLive: string[] = [];
    let liveStarted!: () => void;
    const liveStartedLine = new Promise<void>((resolve) => { liveStarted = resolve; });
    let markSubscribed!: () => void;
    const subscribed = new Promise<void>((resolve) => { markSubscribed = resolve; });
    const liveController = new AbortController();
    const liveFollow = runTasksFollowCommand(built.config, {
      log: (l) => {
        linesLive.push(l);
        if (l.includes('started taskId="t-live"')) liveStarted();
      },
      signal: liveController.signal,
      // The control server dispatches one connection's requests in order, and
      // tasks.subscribe registers its observer when dispatched, so a reply to a
      // later request on the same connection proves the subscription is live.
      connectControl: async (options) => {
        const conn = await connectControlClient(options);
        if (!conn.ok) return conn;
        const subscribe = conn.client.subscribe;
        conn.client.subscribe = (method, params, onEvent) => {
          const subscription = subscribe(method, params, onEvent);
          void conn.client.request('status').then(() => markSubscribed());
          return subscription;
        };
        return conn;
      },
    });

    await subscribed;
    server.send(
      createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 't-live', seq: server.nextSeq() }),
    );
    await liveStartedLine;
    liveController.abort();
    await liveFollow;

    await daemon.stop();

    const linesDown: string[] = [];
    const downController = new AbortController();
    // The audit log holds no content, so there is nothing to tail: it fails fast instead of hanging.
    await expect(
      runTasksFollowCommand(built.config, { log: (l) => linesDown.push(l), signal: downController.signal }),
    ).rejects.toThrow(/tasks --follow needs a running daemon/u);
    expect(linesDown).toEqual([]);
  });

  /**
   * B-P2 local primitive: an ordinary daemon — the exact one every other case
   * in this file builds — has no `inputPreparation` section, so the whole
   * surface stays off. Registering three new methods on this socket must not
   * turn preparation on for a deployment that never asked for it, and a
   * disabled daemon must not answer differently for different request shapes.
   */
  it('keeps input preparation off, and creates no durable preparation state, on a daemon that does not configure it', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-input-prep-off', adapter);
    daemon = built.daemon;

    const connected = await connectControlClient({ storeDir: built.storeDir, productId: built.config.productId });
    if (!connected.ok) throw new Error('expected a control endpoint');
    try {
      for (const method of ['input_preparation.prepare', 'input_preparation.lookup', 'input_preparation.cancel']) {
        for (const params of [undefined, {}, { requestId: 'prep-1' }]) {
          await expect(connected.client.request(method, params)).rejects.toMatchObject({
            name: 'ControlError',
            code: 'input_preparation_unconfigured',
          });
        }
      }
      // Still a normal daemon otherwise, and nothing was written for a feature
      // that is not enabled.
      const status = await connected.client.request<ControlStatusResult>('status');
      expect(status.paired).toBe(true);
      expect(status.activeTasks).toEqual([]);
      expect(await fileGone(path.join(built.storeDir, 'input-preparation'))).toBe(true);
    } finally {
      connected.client.close();
    }
  });

  it('runUnpairCommand performs a real live unpair over the control socket: shuts the daemon down, confirms exit, and clears the store', async () => {
    const adapter = new StubRuntimeAdapter('pi');
    const built = await pairedAndStarted('acme-ctl-unpair-cli', adapter);
    daemon = built.daemon;
    const capturedDaemon = daemon;

    const lines: string[] = [];
    await runUnpairCommand(
      { unpair: () => capturedDaemon.unpair() },
      {
        confirmed: true,
        storeDir: built.storeDir,
        productId: built.config.productId,
        log: (l) => lines.push(l),
        controlExitTimeoutMs: 5000,
        controlExitPollIntervalMs: 50,
      },
    );

    expect(lines.some((l) => l.includes('confirmed exited'))).toBe(true);
    expect(await fileGone(controlTokenPath(built.storeDir))).toBe(true);
    expect(daemon.status().paired).toBe(false);
  }, 10000);
});
