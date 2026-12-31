import { FRESH_DAEMON_EGRESS, FRESH_OFFER, resumeSession } from './fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import { getEventListeners } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentEvent, CONFIGURED_TOOLSETS_MAX_ITEMS, createEnvelope } from '@byok-sdk/wire';
import { type Daemon, type DaemonConfig } from '../daemon/create-daemon';
import { DaemonObserver, MAX_TRACKED_TASKS, type DaemonEvent } from '../daemon/observer';
import { StubRuntimeAdapter, type StubSession } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/** Every event this test session's listener(s) recorded that's scoped to one task. */
function taskEvents(events: DaemonEvent[], taskId: string): DaemonEvent[] {
  return events.filter((e) => 'taskId' in e && e.taskId === taskId);
}

/**
 * M3-2a: local observability API (`DaemonObserver` via `daemon.subscribe`/
 * `daemon.tasks`/`daemon.unpair`/`daemon.approve`/`daemon.reject`) — sourced
 * entirely from hooks `create-daemon.ts` already owned (`TaskRunnerDeps.send`,
 * `ConnectionManagerOptions.onEnvelope`/`onStateChange`) without any change to
 * `task-runner.ts`. See `daemon/observer.ts`'s module doc comment.
 */
describe('daemon local observability (DaemonObserver)', () => {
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

  it('emits runtime disposal evidence without creating a semantic task projection', () => {
    const observer = new DaemonObserver();
    const events: DaemonEvent[] = [];
    observer.subscribe((event) => events.push(event));
    observer.noteRuntimeDisposalFailure({
      taskId: 'task-disposal',
      runtimeId: 'claude',
      stage: 'cleanup',
      reason: 'claude task-scoped MCP configuration could not be removed',
    });
    expect(events).toEqual([expect.objectContaining({
      kind: 'runtime-disposal-failed',
      taskId: 'task-disposal',
      runtimeId: 'claude',
      stage: 'cleanup',
    })]);
    expect(observer.tasks()).toEqual([]);
  });

  function buildDaemon(adapter: StubRuntimeAdapter, storeDir: string, config?: Partial<DaemonConfig>): Daemon {
    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product-observer', serverUrl: server.url, storeDir, ...config },
      [adapter],
    );
    return daemon;
  }

  async function setupDaemon(adapter: StubRuntimeAdapter, storeDirOverride?: string): Promise<{ daemon: Daemon; storeDir: string }> {
    const storeDir = storeDirOverride ?? (await tmpDir('byok-observer-store-'));
    const d = buildDaemon(adapter, storeDir);
    await d.pair('pairing-code');
    await d.start();
    return { daemon: d, storeDir };
  }

  describe('in-process task MCP observations', () => {
    const taskId = 'mcp-observations';
    const mcp = { server: 'connector', tool: 'read' };
    const mcpToolsets = { local: { mcpServers: { connector: { command: process.execPath } } } };
    const unavailable = { status: 'unavailable' };

    async function prepare(config: Partial<DaemonConfig> = {}) {
      const adapter = new StubRuntimeAdapter('pi', undefined, undefined, false);
      const storeDir = await tmpDir('byok-observer-mcp-');
      // Keep the marker within the index limit but outside the activity policy.
      const policy = { ...FRESH_OFFER.egressPolicy, activity: { ...FRESH_OFFER.egressPolicy.activity, maxEventBytes: 1024 } };
      const d = buildDaemon(adapter, storeDir, { mcpToolsets, agentEgress: { policy }, ...config });
      const startTask = async (requiredToolsets?: string[]) => {
        await d.pair('pairing-code');
        await d.start();
        server.send(createEnvelope('task.offer', {
          ...FRESH_OFFER, egressPolicy: policy, agentRef: freshTestAgentRef(), instruction: 'read', target: { lane: 'auto' },
          ...(requiredToolsets === undefined ? {} : { requiredToolsets }),
        }, { taskId, seq: server.nextSeq() }));
        await server.waitFor((e) => e.type === 'task.started' && e.task_id === taskId);
        return adapter.sessions[0]!;
      };
      const wait = (revision: number, signal = AbortSignal.timeout(3000)) => d.waitForTaskMcpObservations(taskId, revision, signal);
      const read = () => d.readTaskMcpObservations(taskId);
      const cancel = () => server.send(createEnvelope('task.cancel', {}, { taskId, seq: server.nextSeq() }));
      return { d, storeDir, startTask, wait, read, cancel };
    }

    it('admits a reserved toolset after user reload and exposes its server binding in the live index', async () => {
      const userToolsets = Object.fromEntries(Array.from({ length: CONFIGURED_TOOLSETS_MAX_ITEMS }, (_, i) =>
        [`user-${i}`, mcpToolsets.local]));
      const { d, startTask, read } = await prepare({
        mcpToolsets: userToolsets,
        hostReservedToolsets: { widgets: { mcpServers: { widget: { command: process.execPath } } } },
      });
      const { revision, toolsets } = d.status().toolsets;
      expect(toolsets.map(({ id }) => id)).toEqual(Object.keys(userToolsets).sort());
      expect(d.reloadMcpToolsets({}, revision)).toMatchObject({ changed: true, toolsets: [] });
      await startTask(['widgets']);
      expect(read()).toMatchObject({
        status: 'active',
        toolsetServers: { widget: { toolsetId: 'widgets' } },
      });
      const hello = await server.waitFor((event) => event.type === 'conn.hello');
      expect(hello).toMatchObject({ payload: { configuredToolsets: [] } });
    });

    it('distinguishes an empty active index from tasks unavailable before start, after completion and after restart', async () => {
      const { d, storeDir, startTask, read, wait } = await prepare();
      expect(read()).toEqual(unavailable);
      const session = await startTask();
      expect(read()).toEqual({ status: 'active', revision: 0, toolsetServers: {}, entries: [] });
      expect(d.readTaskMcpObservations('unknown')).toEqual(unavailable);
      await expect(d.waitForTaskMcpObservations('unknown', 0, AbortSignal.timeout(3000))).resolves.toBeUndefined();
      const pending = wait(0);
      session.emit({ type: 'turn_end' });
      await pending;
      expect(read()).toEqual(unavailable);
      await d.whenTaskSettled(taskId);
      await d.stop();
      const restarted = buildDaemon(new StubRuntimeAdapter(), storeDir);
      await restarted.start();
      expect(restarted.readTaskMcpObservations(taskId)).toEqual(unavailable);
    });

    it('indexes only root Host MCP events, copies payloads, and closes before interrupt can yield more events', async () => {
      const { d, startTask, wait, read, cancel } = await prepare();
      const observed: DaemonEvent[] = [];
      d.subscribe((event) => observed.push(event));
      const session = await startTask(['local']);
      const marker = 'indexed-payload-marker';
      const input = { arg: 1 };
      const output = { data: marker + 'x'.repeat(2048), nested: { size: 1 } };
      const use = { type: 'tool_use', tool: 'read', toolCallId: 'call', input, mcp } as const;
      const result = { type: 'tool_result', tool: 'read', toolCallId: 'call', output, isError: false, mcp } as const;
      const { mcp: _identity, ...nonMcp } = use;
      const ignoredResults: AgentEvent[] = [
        nonMcp,
        { ...result, agentPath: ['child'] },
        { ...result, mcp: { server: 'byokagentmemory', tool: 'memory_recall' } },
        { ...result, mcp: { server: 'unlisted', tool: 'read' } },
      ];
      for (const event of ignoredResults) session.emit(event);
      session.emit(use);
      await wait(0);
      session.emit(result);
      await wait(1);
      input.arg = 2;
      output.nested.size = 2;
      expect(read()).toEqual({
        status: 'active', revision: 2, toolsetServers: { connector: { toolsetId: 'local' } },
        entries: [
          { type: 'tool_use', mcp, toolCallId: 'call', input: { arg: 1 } },
          { type: 'tool_result', mcp, toolCallId: 'call', isError: false, output: { data: output.data, nested: { size: 1 } } },
        ],
      });
      d.reloadMcpToolsets({ replacement: mcpToolsets.local }, d.status().toolsets.revision);
      expect(read()).toMatchObject({ toolsetServers: { connector: { toolsetId: 'local' } } });

      let duringInterrupt: ReturnType<typeof read> | undefined;
      vi.spyOn(session, 'interrupt').mockImplementationOnce(async () => {
        session.emit({ ...result, toolCallId: 'late' });
        duringInterrupt = read();
      });
      const pending = wait(2);
      cancel();
      await pending;
      expect(read()).toEqual(unavailable);
      await d.whenTaskSettled(taskId);
      expect(duringInterrupt).toEqual(unavailable);
      expect(JSON.stringify(observed)).not.toContain(marker);
    });

    it('isolates nested payload mutations between reads of the same revision', async ({ signal }) => {
      const { startTask, wait, read } = await prepare();
      const session = await startTask(['local']);
      session.emit({ type: 'tool_result', tool: 'read', mcp, output: { structuredContent: { rows: [1, 2] } } });
      await wait(0, signal);

      const first = read();
      if (first.status !== 'active' || first.entries[0]?.type !== 'tool_result') throw new Error('expected an indexed tool result');
      const output = first.entries[0].output as { structuredContent: { rows: number[] } };
      output.structuredContent.rows.splice(0, 1);

      expect(read()).toMatchObject({
        status: 'active', revision: first.revision, entries: [{ output: { structuredContent: { rows: [1, 2] } } }],
      });
    });

    it('waits for revision changes, returns immediately for a stale revision, and releases abort listeners', async () => {
      const { startTask, wait, read } = await prepare();
      const session = await startTask(['local']);
      const result = { type: 'tool_result', tool: 'read', output: 42, mcp } as const;
      const signal = AbortSignal.timeout(3000);
      let resolved = false;
      const first = wait(0, signal).then(() => { resolved = true; });
      await Promise.resolve();
      expect(resolved).toBe(false);
      session.emit({ ...result, toolCallId: 'first' });
      await first;
      const later = wait(1, signal);
      session.emit({ ...result, toolCallId: 'later' });
      await later;
      expect(read()).toMatchObject({ revision: 2, entries: [{ toolCallId: 'first' }, { toolCallId: 'later' }] });
      await expect(wait(1, signal)).resolves.toBeUndefined();
      expect(getEventListeners(signal, 'abort')).toHaveLength(0);

      const controller = new AbortController();
      const reason = new Error('Host stopped waiting');
      const pending = wait(2, controller.signal);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      await expect(wait(1, controller.signal)).rejects.toBe(reason);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    it.each(['stop', 'unpair'] as const)('closes the index as soon as daemon.%s is called', async (operation) => {
      const { d, startTask, wait, read } = await prepare();
      const session = await startTask(['local']);
      const next = wait(0);
      session.emit({ type: 'tool_use', tool: 'read', input: 42, mcp });
      await next;
      const pending = wait(1);
      const stopping = d[operation]();
      try {
        expect(read()).toEqual(unavailable);
        await expect(Promise.race([pending, Promise.resolve('still pending')])).resolves.toBeUndefined();
      } finally {
        await stopping;
      }
      expect(read()).toEqual(unavailable);
    });
  });

  it('emits the expected DaemonEvent sequence for a stub-adapter task end-to-end (offered -> ... -> completed), plus pairing/connection/runtime-detection events', async () => {
    const adapter = new StubRuntimeAdapter();
    const events: DaemonEvent[] = [];
    const storeDir = await tmpDir('byok-observer-store-');
    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product-observer', serverUrl: server.url, storeDir },
      [adapter],
    );
    // Subscribe BEFORE pair()/start() so `paired`/`runtimes-detected`/`connection` are all caught too.
    daemon.subscribe((e) => events.push(e));
    await daemon.pair('pairing-code');
    await daemon.start();

    expect(events.some((e) => e.kind === 'paired')).toBe(true);
    expect(events.some((e) => e.kind === 'runtimes-detected')).toBe(true);
    expect(events.some((e) => e.kind === 'lifecycle')).toBe(true);

    // A resume offer without an egress policy reaches the Host event by event;
    // a fresh offer's latest-value lane would coalesce the batch below. The
    // session it resumes comes from a first, fresh task.
    const agentRef = freshTestAgentRef();
    server.send(createEnvelope('task.offer', { agentRef, instruction: 'start the session', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'task-seed', seq: server.nextSeq() }));
    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'task-seed');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const seed = adapter.sessions[0]!;
    seed.emit({ type: 'turn_end' });
    await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-seed');

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef, instruction: 'do the thing', target: { lane: 'auto' }, ...resumeSession(seed.sessionRef) },
        { taskId: 'task-seq-1', seq: server.nextSeq() },
      ),
    );

    await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'task-seq-1');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(2));
    const session = adapter.sessions[1];

    session?.emit({ type: 'progress', text: 'working...' });
    session?.emit({ type: 'turn_end' });

    await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-seq-1');

    // `progress` + `turn_end` land in the SAME flushed task.progress batch
    // (matches daemon-task-loop.test.ts's identical assertion) — the
    // observer emits one `progress` DaemonEvent per normalized AgentEvent,
    // so that single envelope yields two local `progress` events here.
    //
    // Octop ③ (#553): a started task's execution record follows its terminal event.
    await vi.waitFor(() => expect(taskEvents(events, 'task-seq-1').some((event) => event.kind === 'execution-record')).toBe(true));
    const kinds = taskEvents(events, 'task-seq-1').map((e) => e.kind);
    expect(kinds).toEqual(['offered', 'claimed', 'started', 'progress', 'progress', 'completed', 'execution-record']);

    const completed = events.find((e) => e.kind === 'completed' && e.taskId === 'task-seq-1');
    if (completed?.kind !== 'completed') throw new Error('unreachable');
    expect(completed.summary).toBe('working...');
    expect(completed.sessionRef).toBe(session?.sessionRef);

    const offered = events.find((e) => e.kind === 'offered' && e.taskId === 'task-seq-1');
    expect(offered).toMatchObject({ kind: 'offered', taskId: 'task-seq-1' });
  });

  it('a pre-claim task.decline maps to a `failed` DaemonEvent with preClaim:true (protocol\'s Offered -> Failed convention), and tasks() reflects declined:true', async () => {
    // Exercises a non-retryable pre-claim decline: a custom harness id
    // combined with a built-in runtime selection is refused before claim.
    const adapter = new StubRuntimeAdapter();
    const storeDir = await tmpDir('byok-observer-store-');
    daemon = createTestDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
        productId: 'test-product-observer-decline',
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS,
        storeDir,
      },
      [adapter],
    );
    await daemon.pair('pairing-code');
    await daemon.start();
    const d = daemon;
    const events: DaemonEvent[] = [];
    d.subscribe((e) => events.push(e));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'do something risky', ...FRESH_OFFER, target: { lane: 'harness', harnessId: 'acme-harness', selection: { mode: 'device-default' } } },
        { taskId: 'task-decline-1', seq: server.nextSeq() },
      ),
    );
    await server.waitFor((e) => e.type === 'task.decline');

    await vi.waitFor(() => {
      const info = d.tasks().find((t) => t.taskId === 'task-decline-1');
      expect(info?.state).toBe('Failed');
      expect(info?.declined).toBe(true);
    });

    const failedEvent = events.find((e) => e.kind === 'failed' && e.taskId === 'task-decline-1');
    if (failedEvent?.kind !== 'failed') throw new Error('unreachable');
    expect(failedEvent.preClaim).toBe(true);
    expect(failedEvent.retryable).toBe(false);
  });

  it('tasks() reflects an in-flight then completed task', async () => {
    const adapter = new StubRuntimeAdapter();
    const { daemon: d } = await setupDaemon(adapter);

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'do work', ...FRESH_OFFER, target: { lane: 'auto' } },
        { taskId: 'task-list-1', seq: server.nextSeq() },
      ),
    );
    await server.waitFor((e) => e.type === 'task.started');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const [session] = adapter.sessions;

    await vi.waitFor(() => expect(d.tasks().find((task) => task.taskId === 'task-list-1')?.state).toBe('Running'));
    const inFlight = d.tasks().find((t) => t.taskId === 'task-list-1');
    expect(inFlight?.state).toBe('Running');

    session?.emit({ type: 'progress', text: 'partial summary' });
    session?.emit({ type: 'turn_end' });
    await server.waitFor((e) => e.type === 'task.complete');

    await vi.waitFor(() => expect(d.tasks().find((task) => task.taskId === 'task-list-1')?.state).toBe('Complete'));
    const done = d.tasks().find((t) => t.taskId === 'task-list-1');
    expect(done?.state).toBe('Complete');
    expect(done?.summary).toBe('partial summary');
    expect(done?.sessionRef).toBe(session?.sessionRef);
  });

  it('unpair() clears the device store so a subsequent start() requires re-pair', async () => {
    const adapter = new StubRuntimeAdapter();
    const { daemon: d, storeDir } = await setupDaemon(adapter);
    const events: DaemonEvent[] = [];
    d.subscribe((e) => events.push(e));

    expect(d.status().paired).toBe(true);
    await expect(fs.readFile(path.join(storeDir, 'device.json'), 'utf8')).resolves.toEqual(expect.any(String));

    await d.unpair();

    expect(d.status().paired).toBe(false);
    expect(events.some((e) => e.kind === 'unpaired')).toBe(true);
    await expect(fs.readFile(path.join(storeDir, 'device.json'), 'utf8')).rejects.toThrow();
    await expect(d.start()).rejects.toMatchObject({ reason: 'unpaired' });

    // Re-pairing after unpair still works (fresh device identity, same store dir).
    await d.pair('pairing-code-2');
    await d.start();
    expect(d.status().paired).toBe(true);
  });

  it('unpair() is safe to call on a daemon that was never paired/started', async () => {
    const storeDir = await tmpDir('byok-observer-store-');
    daemon = createTestDaemonWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product-observer-fresh', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter()],
    );
    await expect(daemon.unpair()).resolves.toBeUndefined();
    expect(daemon.status().paired).toBe(false);
  });

  it('subscribe/unsubscribe is leak-free: unsubscribe stops delivery to that listener without affecting others', async () => {
    const adapter = new StubRuntimeAdapter();
    const { daemon: d } = await setupDaemon(adapter);
    const eventsA: DaemonEvent[] = [];
    const eventsB: DaemonEvent[] = [];
    const unsubscribeA = d.subscribe((e) => eventsA.push(e));
    d.subscribe((e) => eventsB.push(e));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } },
        { taskId: 'task-unsub-1', seq: server.nextSeq() },
      ),
    );
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-unsub-1');
    await vi.waitFor(() => expect(taskEvents(eventsA, 'task-unsub-1').length).toBeGreaterThan(0));
    expect(taskEvents(eventsB, 'task-unsub-1').length).toEqual(taskEvents(eventsA, 'task-unsub-1').length);

    unsubscribeA();
    const beforeA = eventsA.length;
    const beforeB = eventsB.length;

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'y', ...FRESH_OFFER, target: { lane: 'auto' } },
        { taskId: 'task-unsub-2', seq: server.nextSeq() },
      ),
    );
    await server.waitFor((e) => e.type === 'task.claim' && e.task_id === 'task-unsub-2');
    await vi.waitFor(() => expect(eventsB.length).toBeGreaterThan(beforeB));

    // The unsubscribed listener received nothing further; the still-subscribed one did.
    expect(eventsA.length).toBe(beforeA);
    expect(taskEvents(eventsA, 'task-unsub-2')).toHaveLength(0);
    expect(taskEvents(eventsB, 'task-unsub-2').length).toBeGreaterThan(0);
  });

  it('a throwing listener is caught and logged — it never breaks other listeners or the real task pipeline', async () => {
    const adapter = new StubRuntimeAdapter();
    const { daemon: d } = await setupDaemon(adapter);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const goodEvents: DaemonEvent[] = [];

    d.subscribe(() => {
      throw new Error('listener boom');
    });
    d.subscribe((e) => goodEvents.push(e));

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(),  instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } },
        { taskId: 'task-throw-1', seq: server.nextSeq() },
      ),
    );

    // The real pipeline (claim goes out over the wire) is unaffected by the throwing listener.
    const claim = await server.waitFor((e) => e.type === 'task.claim');
    expect(claim.task_id).toBe('task-throw-1');

    await vi.waitFor(() => expect(taskEvents(goodEvents, 'task-throw-1').length).toBeGreaterThan(0));
    expect(consoleErrorSpy).toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it('finding #6: an async (rejecting) listener does not produce an unhandled promise rejection, and does not break delivery to other subscribers or the real task pipeline', async () => {
    const adapter = new StubRuntimeAdapter();
    const { daemon: d } = await setupDaemon(adapter);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const goodEvents: DaemonEvent[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      // Typed as `DaemonEventListener` (`(event) => void`) but actually
      // `async` — TypeScript's structural typing allows this at every real
      // call site too (a promise satisfies a `void`-expected return), so this
      // is exactly the shape a real subscriber (e.g. a CLI's async renderer)
      // could hand `subscribe()` today.
      d.subscribe(async () => {
        throw new Error('async listener boom');
      });
      d.subscribe((e) => goodEvents.push(e));

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(),  instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } },
          { taskId: 'task-async-throw-1', seq: server.nextSeq() },
        ),
      );

      // The real pipeline (claim goes out over the wire) is unaffected by the rejecting async listener.
      const claim = await server.waitFor((e) => e.type === 'task.claim');
      expect(claim.task_id).toBe('task-async-throw-1');
      await vi.waitFor(() => expect(taskEvents(goodEvents, 'task-async-throw-1').length).toBeGreaterThan(0));

      // Give the rejected promise's microtask — and any unhandledRejection
      // Node would schedule for it — a real chance to surface before
      // asserting its absence.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandledRejections).toEqual([]);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[byok/client] daemon event listener rejected (async)',
        expect.any(Error),
      );
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      consoleErrorSpy.mockRestore();
    }
  });

  describe('DaemonObserver: standalone unit tests (no daemon/server needed)', () => {
    it('finding P2/#11 (observer half): the task registry is bounded even when every tracked task stays nonterminal — evicts the oldest rather than growing without limit', () => {
      const observer = new DaemonObserver();
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Every one of these is offered and never resolved (no claim/complete/
      // fail/cancel follows) — i.e. every tracked entry stays nonterminal,
      // exactly the case `evictIfNeeded`'s "no terminal entry available"
      // branch has to handle without just giving up.
      const total = MAX_TRACKED_TASKS * 2;
      for (let i = 0; i < total; i++) {
        observer.handleInboundEnvelope(
          createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'x', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: `t-${i}`, seq: i + 1 }),
        );
      }

      const tasks = observer.tasks();
      expect(tasks).toHaveLength(MAX_TRACKED_TASKS);
      expect(tasks.some((t) => t.taskId === 't-0')).toBe(false); // oldest evicted
      expect(tasks.some((t) => t.taskId === `t-${total - MAX_TRACKED_TASKS - 1}`)).toBe(false);
      expect(tasks.some((t) => t.taskId === `t-${total - MAX_TRACKED_TASKS}`)).toBe(true); // oldest SURVIVOR
      expect(tasks.some((t) => t.taskId === `t-${total - 1}`)).toBe(true); // newest survives
      expect(consoleWarnSpy).toHaveBeenCalled();

      consoleWarnSpy.mockRestore();
    });

    describe('claimed runtime reporting', () => {
      it('records the actual task.claim runtime separately from the requested offer runtime', () => {
        const observer = new DaemonObserver();
        const events: DaemonEvent[] = [];
        observer.subscribe((e) => events.push(e));

        observer.handleInboundEnvelope(
          createEnvelope(
            'task.offer',
            { agentRef: freshTestAgentRef(),  instruction: 'run it', ...FRESH_OFFER, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } },
            { taskId: 'task-runtime-1', seq: 1 },
          ),
        );
        observer.handleOutboundEnvelope(
          createEnvelope('task.claim', { deviceId: 'device-1', executor: { id: 'pi' } }, { taskId: 'task-runtime-1' }),
        );

        expect(events).toEqual([
          { kind: 'offered', ts: expect.any(String), taskId: 'task-runtime-1', runtime: 'claude' },
          { kind: 'claimed', ts: expect.any(String), taskId: 'task-runtime-1', claimedRuntime: 'pi' },
        ]);
        expect(observer.tasks()[0]).toMatchObject({
          taskId: 'task-runtime-1',
          state: 'Claimed',
          runtime: 'claude',
          claimedRuntime: 'pi',
        });
      });

      it('reports the claimed ID for a custom harness', () => {
        const observer = new DaemonObserver();
        const events: DaemonEvent[] = [];
        observer.subscribe((e) => events.push(e));

        observer.handleOutboundEnvelope(
          createEnvelope('task.claim', { deviceId: 'device-1', executor: { id: 'acme-harness' } }, { taskId: 'task-runtime-legacy' }),
        );

        expect(events[0]).toEqual({ kind: 'claimed', ts: expect.any(String), taskId: 'task-runtime-legacy', claimedRuntime: 'acme-harness' });
        expect(observer.tasks()[0]?.claimedRuntime).toBe('acme-harness');
      });
    });

    describe('finding F4: noteApprovalDispatched attaches approvalId to the matching awaiting-approval DaemonEvent', () => {
      it('attaches the stashed approvalId to the awaiting-approval event for the matching taskId', () => {
        const observer = new DaemonObserver();
        const events: DaemonEvent[] = [];
        observer.subscribe((e) => events.push(e));

        observer.noteApprovalDispatched('task-a', 'appr-1');
        { const queued = createEnvelope('task.await_approval', { summary: 'Bash: rm -rf /tmp', approvalId: 'appr-1' }, { taskId: 'task-a' }); observer.captureOutboundApproval(queued); observer.handleOutboundEnvelope(queued); }

        const awaiting = events.find((e) => e.kind === 'awaiting-approval');
        if (awaiting?.kind !== 'awaiting-approval') throw new Error('unreachable');
        expect(awaiting.approvalId).toBe('appr-1');
      });

      it('is read-and-delete: a second task.await_approval for the SAME task with no fresh dispatch call never inherits the already-consumed id', () => {
        const observer = new DaemonObserver();
        const events: DaemonEvent[] = [];
        observer.subscribe((e) => events.push(e));

        observer.noteApprovalDispatched('task-a', 'appr-1');
        { const queued = createEnvelope('task.await_approval', { summary: 'first', approvalId: 'appr-1' }, { taskId: 'task-a' }); observer.captureOutboundApproval(queued); observer.handleOutboundEnvelope(queued); }
        { const queued = createEnvelope('task.await_approval', { summary: 'second', approvalId: 'appr-2' }, { taskId: 'task-a' }); observer.captureOutboundApproval(queued); observer.handleOutboundEnvelope(queued); }

        const awaitingEvents = events.filter((e) => e.kind === 'awaiting-approval');
        expect(awaitingEvents).toHaveLength(2);
        if (awaitingEvents[0]?.kind !== 'awaiting-approval' || awaitingEvents[1]?.kind !== 'awaiting-approval') {
          throw new Error('unreachable');
        }
        expect(awaitingEvents[0].approvalId).toBe('appr-1');
        expect(awaitingEvents[1].approvalId).toBeUndefined();
      });

      it('never leaks a DIFFERENT task\'s stashed approvalId onto this one\'s awaiting-approval event', () => {
        const observer = new DaemonObserver();
        const events: DaemonEvent[] = [];
        observer.subscribe((e) => events.push(e));

        observer.noteApprovalDispatched('task-other', 'appr-other');
        { const queued = createEnvelope('task.await_approval', { summary: 'x', approvalId: 'appr-b' }, { taskId: 'task-b' }); observer.captureOutboundApproval(queued); observer.handleOutboundEnvelope(queued); }

        const awaiting = events.find((e) => e.kind === 'awaiting-approval');
        if (awaiting?.kind !== 'awaiting-approval') throw new Error('unreachable');
        expect(awaiting.approvalId).toBeUndefined();
      });
    });
  });

  describe('approve()/reject() — local wiring onto the same code path a server-sent task.approve/task.reject drives', () => {
    /** Has the stub session ask for an approval and returns the id the daemon sent. */
    async function awaitApproval(session: StubSession, taskId: string): Promise<string> {
      void session.requestApproval('needs a human');
      const request = await server.waitFor((e) => e.type === 'task.await_approval' && e.task_id === taskId);
      if (request.type !== 'task.await_approval') throw new Error('unreachable');
      return request.payload.approvalId;
    }

    it('approve() resolves approval(true) on the active session and reports the local decision to the server', async () => {
      const adapter = new StubRuntimeAdapter();
      const { daemon: d } = await setupDaemon(adapter);

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(),  instruction: 'needs a human', ...FRESH_OFFER, target: { lane: 'auto' } },
          { taskId: 'task-approve-local-1', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const [session] = adapter.sessions;
      const approvalId = await awaitApproval(session!, 'task-approve-local-1');

      await d.approve('task-approve-local-1', { approvalId });

      await vi.waitFor(() => expect(session?.approvalResults).toEqual([{ approved: true }]));
      // Wire v4: the server learns of a local decision only from this report.
      await server.waitFor((e) => e.type === 'task.approval_resolved' && e.task_id === 'task-approve-local-1');
      expect(server.received.filter((e) => e.type === 'task.approval_resolved').map((e) => e.payload)).toEqual([
        expect.objectContaining({ approvalId, decision: 'approve', resolvedBy: 'local' }),
      ]);
    });

    it('approve() with a stale approvalId resolves and reports nothing', async () => {
      const adapter = new StubRuntimeAdapter();
      const { daemon: d } = await setupDaemon(adapter);

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(),  instruction: 'needs a human', ...FRESH_OFFER, target: { lane: 'auto' } },
          { taskId: 'task-approve-local-stale', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const [session] = adapter.sessions;
      const approvalId = await awaitApproval(session!, 'task-approve-local-stale');

      await d.approve('task-approve-local-stale', { approvalId: 'not-the-pending-approval' });
      expect(session?.approvalResults).toEqual([]);
      await d.approve('task-approve-local-stale', { approvalId });

      // Reports keep their send order, so a report of the stale decision would arrive first.
      await server.waitFor((e) => e.type === 'task.approval_resolved' && e.task_id === 'task-approve-local-stale');
      expect(server.received.filter((e) => e.type === 'task.approval_resolved').map((e) => e.payload)).toEqual([
        expect.objectContaining({ approvalId, decision: 'approve' }),
      ]);
    });

    it('approve() reports the local decision before the next queued approval is requested', async () => {
      const adapter = new StubRuntimeAdapter();
      const { daemon: d } = await setupDaemon(adapter);

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(),  instruction: 'two approvals', ...FRESH_OFFER, target: { lane: 'auto' } },
          { taskId: 'task-approve-local-queued', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const [session] = adapter.sessions;
      // Both requests reach the pump together: the second waits behind the
      // first before the first's task.await_approval reaches the server.
      void session!.requestApproval('first');
      void session!.requestApproval('second');
      const request = await server.waitFor((e) => e.type === 'task.await_approval' && e.task_id === 'task-approve-local-queued');
      const first = (request.payload as { approvalId: string }).approvalId;

      await d.approve('task-approve-local-queued', { approvalId: first });

      const second = await server.waitFor((e) => e.type === 'task.await_approval' && e.task_id === 'task-approve-local-queued'
        && (e.payload as { approvalId: string }).approvalId !== first);
      const order = server.received
        .filter((e) => e.task_id === 'task-approve-local-queued' && (e.type === 'task.await_approval' || e.type === 'task.approval_resolved'))
        .map((e) => `${e.type}:${(e.payload as { approvalId: string }).approvalId}`);
      // The relay moves a task to Running on task.approval_resolved, so it must not follow the next request.
      expect(order).toEqual([
        `task.await_approval:${first}`,
        `task.approval_resolved:${first}`,
        `task.await_approval:${(second.payload as { approvalId: string }).approvalId}`,
      ]);
    });

    it('reject() resolves approval(false, reason) and reports task.fail', async () => {
      const adapter = new StubRuntimeAdapter();
      const { daemon: d } = await setupDaemon(adapter);

      server.send(
        createEnvelope(
          'task.offer',
          { agentRef: freshTestAgentRef(),  instruction: 'needs a human', ...FRESH_OFFER, target: { lane: 'auto' } },
          { taskId: 'task-reject-local-1', seq: server.nextSeq() },
        ),
      );
      await server.waitFor((e) => e.type === 'task.started');
      await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
      const [session] = adapter.sessions;
      const approvalId = await awaitApproval(session!, 'task-reject-local-1');

      await d.reject('task-reject-local-1', { approvalId, reason: 'not allowed locally' });

      await vi.waitFor(() => expect(session?.approvalResults).toEqual([{ approved: false, reason: 'not allowed locally' }]));
      const resolved = await server.waitFor((e) => e.type === 'task.approval_resolved' && e.task_id === 'task-reject-local-1');
      expect(resolved.payload).toMatchObject({ approvalId, decision: 'reject', resolvedBy: 'local' });
      const fail = await server.waitFor((e) => e.type === 'task.fail' && e.task_id === 'task-reject-local-1');
      expect(fail.payload).toMatchObject({ reason: 'not allowed locally', retryable: false });
    });

    it('approve() on an unknown/inactive taskId is a safe no-op', async () => {
      const adapter = new StubRuntimeAdapter();
      const { daemon: d } = await setupDaemon(adapter);
      await expect(d.approve('no-such-task', { approvalId: 'no-such-approval' })).resolves.toBeUndefined();
    });

    it('approve()/reject() before start() throw a clear precondition error', async () => {
      const storeDir = await tmpDir('byok-observer-store-');
      daemon = createTestDaemonWithAdapters(
        {agentHome: testAgentHomeConfig(), agentEgress: FRESH_DAEMON_EGRESS, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product-observer-not-started', serverUrl: server.url, storeDir },
        [new StubRuntimeAdapter()],
      );
      await expect(daemon.approve('task-x', { approvalId: 'approval-x' })).rejects.toThrow(/not started/i);
      await expect(daemon.reject('task-x', { approvalId: 'approval-x' })).rejects.toThrow(/not started/i);
    });
  });
});

it('freezes approval identity at queue time across delayed settlement and a newer dispatch', () => {
  const observer = new DaemonObserver();
  const events: DaemonEvent[] = [];
  observer.subscribe((event) => events.push(event));
  const first = createEnvelope('task.await_approval', { summary: 'first', approvalId: 'approval-first' }, { taskId: 'task' });
  const second = createEnvelope('task.await_approval', { summary: 'second', approvalId: 'approval-second' }, { taskId: 'task' });
  observer.noteApprovalDispatched('task', 'approval-first'); observer.captureOutboundApproval(first);
  observer.noteApprovalDispatched('task', 'approval-second'); observer.captureOutboundApproval(second);
  expect(events).toEqual([]);
  observer.handleOutboundEnvelope(first); observer.handleOutboundEnvelope(second);
  expect(events.filter((event) => event.kind === 'awaiting-approval').map((event) => event.approvalId)).toEqual(['approval-first', 'approval-second']);
});

it('projects a refused terminal after restart without an accepted lifecycle event; progress refusal is not terminal delivery', () => {
  const observer = new DaemonObserver();
  const events: DaemonEvent[] = [];
  observer.subscribe((event) => events.push(event));
  const terminal = createEnvelope('task.complete', { summary: 'local terminal truth', sessionRef: 'session', executor: { id: 'pi' } }, { taskId: 'recovered' });
  observer.noteOutboundRejected(terminal, { envelopeId: terminal.id, type: terminal.type, taskId: 'recovered', reason: 'not_permitted', terminal: true });
  expect(observer.tasks()).toMatchObject([{ taskId: 'recovered', state: 'Complete', delivery: 'rejected', summary: 'local terminal truth' }]);
  expect(events.map((event) => event.kind)).toEqual(['outbound-rejected']);
  const offer = createEnvelope('task.offer', { agentRef: freshTestAgentRef(),  instruction: 'new', ...FRESH_OFFER, target: { lane: 'auto' } }, { taskId: 'active', seq: 1 });
  observer.handleInboundEnvelope(offer);
  const progress = createEnvelope('task.progress', { seq: 1, events: [{ type: 'progress', text: 'partial' }] }, { taskId: 'active' });
  observer.noteOutboundRejected(progress, { envelopeId: progress.id, type: progress.type, taskId: 'active', reason: 'limit_exceeded', terminal: false });
  expect(observer.tasks().find((task) => task.taskId === 'active')?.delivery).toBeUndefined();
});
