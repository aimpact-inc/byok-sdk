import { freshTestAgentRef, testAgentHomeConfig, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner, testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectProcessNotLive } from '../../../platform/src/__tests__/support/process-liveness';
import { type Envelope, type RuntimeId, createEnvelope } from '@byok-sdk/wire';
import { ClaudeAdapter } from '@byok-sdk/worker/claude';
import { ClaudeStreamSession } from '../../../worker/src/adapters/claude/stream-session.js';
import { CodexAdapter } from '@byok-sdk/worker/codex';
import { PiAdapter } from '@byok-sdk/worker/pi';
import { PiRpcClient } from '../../../worker/src/adapters/pi/rpc-client.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { ApprovalRegistry } from '../daemon/approvals';
import { driverHostOf } from '../daemon/driver-adapter';
import { toDriverAdapter } from './fixtures/test-device';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { createTestDaemonWithAdapters } from './fixtures/test-device';
import type { RuntimeAdapter, DriverSession as Session } from '@byok-sdk/runtime/internal';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { TestServer } from './fixtures/test-server';
import { until } from './fixtures/until';
import { readyGate } from '../../../cli/src/__tests__/fixtures/start-ready';
import { cancellationTiming } from '../../../runtime/src/__tests__/fixtures/task-runner-cancel-timing';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_OFFER, freshOfferEgressDeps } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';

const fixture = fileURLToPath(new URL('./fixtures/task-runner-cancel-runtime.mjs', import.meta.url));

function cancellationTarget(runtime: RuntimeId): import('@byok-sdk/wire').ExecutionTarget {
  if (runtime !== 'pi') return { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } };
  return {
    lane: 'harness', harnessId: 'pi', selection: {
      mode: 'byok-profile', providerProfile: {
        profileRef: 'fixture', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`,
        requiredCapabilities: [],
      },
    },
  };
}
const cases: Array<{ dir: string; gate: string; runner: TaskRunner; sessions: Session[];
  resultGate: string; startSettled: ReturnType<typeof deferred>; hasStarted: () => boolean;
  releaseStartupReceipt: () => void;
  restoreClock: () => void; stopTimers: () => void; saveEvidence: () => Promise<void>;
  cleanup?: () => Promise<void> }> = [];
const releaseDisposalFixtures: (() => void)[] = [];

/** A missing cleanup receipt is explicit, not inferred from a delayed init frame. */
function failClaudeDisposalUntilReleased() {
  let released = false;
  const realDispose = ClaudeStreamSession.prototype.dispose;
  const dispose = vi.spyOn(ClaudeStreamSession.prototype, 'dispose').mockImplementation(function (this: ClaudeStreamSession) {
    if (!released) return Promise.reject(new RuntimeDisposalFailure({ stage: 'cleanup', reason: 'fixture withholds startup disposal receipt' }));
    return realDispose.call(this);
  });
  const release = () => { released = true; };
  releaseDisposalFixtures.push(release);
  return { dispose, release };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
async function setup(runtime: RuntimeId, scenario: string, {
  holdStartupReceipt = false, interruptTimeoutMs = 60, ...overrides
}: Partial<Pick<TaskRunnerDeps, 'startupTimeoutMs' | 'shutdownInterruptTimeoutMs'>> & { holdStartupReceipt?: boolean; interruptTimeoutMs?: number } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-t1-native-'));
  const tree = path.join(dir, 'tree.json');
  const traceFile = path.join(dir, 'trace');
  const gate = path.join(dir, 'gate');
  const resultGate = path.join(dir, 'result-gate');
  const childTiming = process.env.T1_TIMING_EVIDENCE_DIR ? path.join(dir, 'native-timing.jsonl') : undefined;
  vi.stubEnv('T1_TIMING_TRACE', childTiming);
  const timing = cancellationTiming(runtime, scenario);
  const startupDisposed = deferred();
  let startupReceiptReleased = !holdStartupReceipt;
  const releaseStartupReceipt = () => {
    startupReceiptReleased = true;
    timing.record('startup.disposal.receipt.release');
  };
  if (runtime !== 'codex' && holdStartupReceipt) {
    // Claude and Pi abort native startup immediately. Run their REAL tree
    // disposal, then withhold only the acknowledgement so retention does not
    // depend on startup being uncancellable. A retry cannot claim quiescence
    // before release.
    const prototype: { dispose(): Promise<void> } = runtime === 'claude' ? ClaudeStreamSession.prototype : PiRpcClient.prototype;
    const dispose = prototype.dispose;
    vi.spyOn(prototype, 'dispose').mockImplementation(async function (this: unknown) {
      await dispose.call(this);
      timing.record('startup.disposal.real.complete');
      startupDisposed.resolve();
      if (!startupReceiptReleased) throw new RuntimeDisposalFailure({
        stage: 'quiescence', reason: 'fixture is withholding the completed startup disposal receipt',
      });
      timing.record('startup.disposal.receipt.return');
    });
  }
  for (const [name, value] of Object.entries({ T1_SCENARIO: scenario, T1_TREE: tree, T1_TRACE: traceFile, T1_GATE: gate, T1_RESULT_GATE: resultGate })) vi.stubEnv(name, value);
  const resolveBin = () => ({ command: fixture, source: 'path' as const });
  const adapter: RuntimeAdapter = toDriverAdapter(runtime === 'claude' ? new ClaudeAdapter({ resolveBin, interruptTimeoutMs, spawnFn: timing.spawnFn })
    : runtime === 'codex' ? new CodexAdapter({ resolveBin, interruptTimeoutMs, spawnFn: timing.spawnFn })
    : new PiAdapter({
        resolveBin: () => ({ command: fixture, source: 'env' }),
        spawnFn: timing.spawnFn,
        byokLauncher: { command: fixture, profileDbPath: path.join(dir, 'profiles.db'), sessionDir: dir },
        validateProviderProfileBinding: async () => {},
      }));
  if (scenario === 'startup') {
    // Freeze a REAL installation observation before timing the owned-start
    // window. Version/auth probe scheduling is a different cancellation phase
    // (covered below), and must not consume this startup fixture's deadline.
    const observation = await adapter.detect();
    expect(observation.kind).toBe('available');
    vi.spyOn(driverHostOf(adapter) as typeof adapter, 'detect').mockResolvedValue(observation);
  }
  timing.observeTimers();
  let clockFrozen = false;
  const restoreClock = () => {
    if (!clockFrozen) return;
    timing.stopTimers();
    vi.useRealTimers();
    clockFrozen = false;
    timing.record('clock.real');
    timing.observeTimers();
  };
  const synchronizeInterruptClock = () => {
    // Native IPC remains real. Only the adapter/runner budget is controlled:
    // normal settlement arrives before time advances; negative controls below
    // explicitly advance the SAME 60/100ms deadlines while the result is held.
    timing.stopTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    clockFrozen = true;
    timing.observeTimers();
    timing.record('clock.frozen');
  };
  const sessions: Session[] = [];
  const startSettled = deferred();
  let started = false;
  const prepare = adapter.prepare.bind(adapter);
  vi.spyOn(adapter, 'prepare').mockImplementation(async input => {
    const result = await prepare(input);
    if (result.kind !== 'prepared') return result;
    const start = result.operation.start.bind(result.operation);
    return { ...result, operation: { ...result.operation, start: async input => {
      started = true;
      try { const session = await start(input); timing.observeSession(session, restoreClock); sessions.push(session); return session; }
      finally { startSettled.resolve(); }
    } } };
  });
  const sent: Envelope[] = [];
  const terminalPublished = deferred();
  const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(),...testAgentHomeDeps(),  getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [adapter], deviceId: 't1-native-device', storeDir: dir, productId: 't1-cancel',
    send: event => {
      timing.observeTerminal(event); sent.push(event);
      if (['task.cancelled', 'task.fail', 'task.complete'].includes(event.type)) terminalPublished.resolve();
    },
    blobClient: {
      resolveInstruction: async () => { throw new Error('unexpected blob resolution'); },
      uploadArtifact: async () => { throw new Error('unexpected artifact upload'); },
    },
    approvalRegistry: new ApprovalRegistry(),
    localAgentRelease: Object.freeze({ version: '0.24.0-rc.1' }),
    shutdownInterruptTimeoutMs: 100,
    ...overrides,
  });
  const taskId = 'native-task';
  const offer = (limits?: { maxDurationMs: number }) => runner.handleEnvelope(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER,
    instruction: 'observe native cancellation', target: cancellationTarget(runtime), limits,
  }, { taskId, seq: 1 }));
  const cancel = () => {
    timing.record('cancel.request');
    return runner.handleEnvelope(createEnvelope('task.cancel', { reason: 'operator' }, { taskId, seq: 2 }));
  };
  const terminals = () => sent.filter(event => ['task.complete', 'task.fail', 'task.cancelled'].includes(event.type));
  const events = () => sent.flatMap(event => event.type === 'task.progress' && event.payload.sealed === undefined ? event.payload.events : []);
  const trace = async () => (await fs.readFile(traceFile, 'utf8')).trim().split('\n');
  const assertTreeReaped = async () => {
    const pids = JSON.parse(await fs.readFile(tree, 'utf8')) as Record<string, number>;
    expect(Object.keys(pids).sort()).toEqual(['descendantPid', 'grandchildPid', 'rootPid']);
    Object.values(pids).forEach(expectProcessNotLive);
  };
  const assertReaped = async () => {
    await assertTreeReaped();
    expect(runner.activeTaskCount).toBe(0);
  };
  // Ownership ends only after the terminal publishes and session.close()
  // returns its receipt. Await those two events instead of polling a fixed
  // budget that would also have to cover native detect/spawn time.
  const waitForRuntimeRelease = async () => {
    await terminalPublished.promise;
    await timing.waitFor(event => event.event === 'disposal.settled' || event.event === 'disposal.rejected');
  };
  const assertStartupReceiptRetained = async () => {
    if (runtime !== 'codex') {
      await startupDisposed.promise;
      await assertTreeReaped();
      expect(sessions).toHaveLength(0);
    }
    expect(runner.activeTaskCount).toBe(1);
  };
  const c = { runtime, dir, tree, gate, resultGate, adapter, runner, sent, sessions, startSettled, hasStarted: () => started,
    offer, cancel, terminals, events, trace, assertReaped, assertStartupReceiptRetained, releaseStartupReceipt,
    timing, synchronizeInterruptClock, restoreClock,
    cleanup: undefined as (() => Promise<void>) | undefined,
    stopTimers: timing.stopTimers, waitForTerminal: () => terminalPublished.promise, waitForRuntimeRelease,
    saveEvidence: () => timing.save(dir, childTiming, expect.getState().currentTestName) };
  cases.push(c);
  return c;
}
afterEach(async () => {
  // Always allow real native cleanup after a failed assertion as well.
  for (const release of releaseDisposalFixtures.splice(0)) release();
  try {
    for (const c of cases.splice(0)) {
      try {
        c.restoreClock();
        c.releaseStartupReceipt();
        await fs.writeFile(c.gate, 'release');
        await fs.writeFile(c.resultGate, 'release');
        // Daemon disposal can finish only after the native fixture gates open.
        await c.cleanup?.();
        c.runner.stopAcceptingOffers();
        if (c.hasStarted()) await c.startSettled.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        await c.runner.shutdownActiveTasks('test cleanup');
        await Promise.all(c.sessions.map(session => session.close()));
      } finally { c.stopTimers(); await c.saveEvidence(); }
      await fs.rm(c.dir, { recursive: true, force: true });
    }
  } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
function expectNoErrors(c: Awaited<ReturnType<typeof setup>>) { expect(c.events().filter(event => event.type === 'error')).toEqual([]); }
function expectUsage(c: Awaited<ReturnType<typeof setup>>, promptTokens: number, completionTokens: number) {
  expect(c.terminals()).toHaveLength(1);
  expect(c.terminals()[0]?.payload).toMatchObject({ usage: { runtime: c.runtime, promptTokens, completionTokens } });
}

describe('TaskRunner prompt Claude startup disposal', () => {
  it.each(['cancel', 'shutdown', 'deadline'] as const)('reaps on %s without releasing native init', async action => {
    const c = await setup('claude', 'startup', action === 'deadline' ? { startupTimeoutMs: 1000 } : {});
    // Own when the unchanged 1s startup deadline fires, so a slow fixture boot cannot expire it before native init is gated.
    if (action === 'deadline') c.synchronizeInterruptClock();
    const offered = c.offer();
    await c.timing.waitFor(event => event.event === 'startup.ready');
    expect(await c.trace()).toContain('startup');
    if (action === 'cancel') await c.cancel();
    else if (action === 'shutdown') {
      c.runner.stopAcceptingOffers();
      await c.runner.shutdownActiveTasks('operator');
    } else {
      await vi.advanceTimersByTimeAsync(1000);
      // Tree disposal polls on the same fake clock; vi.waitFor advances it until the start settles.
      let settled = false;
      void Promise.all([offered, c.startSettled.promise]).then(() => { settled = true; });
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 5_000 });
      c.restoreClock();
      await c.waitForTerminal();
    }
    await offered; await c.startSettled.promise;
    // The first cancellation may precede the adapter's rejected-start receipt.
    // Join that now-returned owner without opening the native init gate.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (action === 'cancel') await c.cancel();
    await expect(fs.stat(c.gate)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(c.sessions).toHaveLength(0);
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    expect(c.terminals()).toHaveLength(1);
    expect(c.terminals()[0]).toMatchObject(action === 'cancel' ? { type: 'task.cancelled' }
      : { type: 'task.fail', payload: { retryable: action === 'shutdown' } });
    expectNoErrors(c); await c.assertReaped();
    await c.cancel(); await c.runner.shutdownActiveTasks('repeat');
    expect(c.terminals()).toHaveLength(1);
  });
});

describe.each(['claude', 'codex', 'pi'] as const)('TaskRunner through native %s and an owned fixture tree', runtime => {
  it('cancels a queued offer without spawning; duplicate cancels are inert', async () => {
    const c = await setup(runtime, 'stream');
    await c.cancel(); await c.cancel(); await c.offer();
    expect(c.sent.map(event => event.type)).toEqual(['task.decline']);
    expect(c.adapter.prepare).not.toHaveBeenCalled(); expect(c.sessions).toHaveLength(0);
    await expect(fs.stat(c.tree)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('withdraws in-flight pre-claim admission without starting a process', async () => {
    const c = await setup(runtime, 'stream');
    const entered = deferred(); const release = deferred();
    const raw = driverHostOf(c.adapter) as typeof c.adapter;
    const detect = raw.detect.bind(raw);
    vi.spyOn(raw, 'detect').mockImplementation(async () => { entered.resolve(); await release.promise; return detect(); });
    const offered = c.offer(); await entered.promise; await c.cancel(); release.resolve(); await offered;
    expect(c.sent.map(event => event.type)).toEqual(['task.decline']); expect(c.sessions).toHaveLength(0);
    await expect(fs.stat(c.tree)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cancels gated native startup and reaps the late-returning owner once', async () => {
    const c = await setup(runtime, 'startup'); const offered = c.offer();
    await c.timing.waitFor(event => event.event === 'startup.ready');
    expect(await c.trace()).toContain('startup');
    expect(c.runner.activeTaskCount).toBe(0);
    await c.cancel(); await offered; await fs.writeFile(c.gate, 'release'); await c.startSettled.promise;
    await new Promise<void>(resolve => setImmediate(resolve)); // publish the wrapper's cleanup receipt
    await c.cancel(); // deterministic retry after the retained startup has settled
    expect(c.terminals().map(event => event.type)).toEqual(['task.cancelled']);
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    expectNoErrors(c); await c.assertReaped();
  });

  it('shutdown exposes a gated startup owner and reaps it on retry without a second terminal', async () => {
    const c = await setup(runtime, 'startup', { holdStartupReceipt: true }); const offered = c.offer();
    await c.timing.waitFor(event => event.event === 'startup.ready');
    expect(await c.trace()).toContain('startup');
    c.runner.stopAcceptingOffers();
    await expect(c.runner.shutdownActiveTasks('operator')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    await offered;
    expect(c.terminals()).toHaveLength(1);
    expect(c.terminals()[0]).toMatchObject({ type: 'task.fail', payload: { retryable: true } });
    await c.assertStartupReceiptRetained();
    await expect(c.runner.shutdownActiveTasks('receipt still held')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    expect(c.terminals()).toHaveLength(1);
    await fs.writeFile(c.gate, 'release'); await c.startSettled.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    c.releaseStartupReceipt();
    await c.runner.shutdownActiveTasks('retry'); await c.cancel();
    expect(c.terminals()).toHaveLength(1);
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    if (runtime !== 'codex') expect(c.sessions).toHaveLength(0);
    expectNoErrors(c); await c.assertReaped();
  });

  it('startup deadline publishes one failure and retains the late owner until its disposal receipt', async () => {
    const c = await setup(runtime, 'startup', { startupTimeoutMs: 1000, holdStartupReceipt: true });
    // Own when the unchanged 1s startup deadline fires, so a slow fixture boot cannot expire it before native init is gated.
    c.synchronizeInterruptClock();
    const offered = c.offer();
    await c.timing.waitFor(event => event.event === 'startup.ready');
    expect(await c.trace()).toContain('startup');
    await vi.advanceTimersByTimeAsync(1000);
    // Tree disposal polls on the same fake clock; vi.waitFor advances it until the offer and the held disposal settle.
    let settled = false;
    void offered.then(() => { settled = true; });
    await vi.waitFor(() => expect(settled && c.terminals().length === 1).toBe(true), { timeout: 5_000 });
    if (runtime !== 'codex') await vi.waitFor(() => expect(c.timing.events.some(event => event.event === 'startup.disposal.real.complete')).toBe(true), { timeout: 5_000 });
    // The abort grace for a start that has not returned (runtime-start.ts, 5s) is armed on the same fake clock.
    await vi.advanceTimersByTimeAsync(5_000);
    c.restoreClock();
    expect(c.terminals()[0]).toMatchObject({ type: 'task.fail', payload: { reason: 'runtime startup deadline exceeded', retryable: false } });
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    await c.assertStartupReceiptRetained();
    await expect(c.runner.shutdownActiveTasks('receipt still held')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    expect(c.terminals()).toHaveLength(1);
    await fs.writeFile(c.gate, 'release'); await c.startSettled.promise;
    await new Promise<void>(resolve => setImmediate(resolve));
    c.releaseStartupReceipt();
    await c.runner.shutdownActiveTasks('deadline owner disposal'); await c.cancel();
    expect(c.terminals()).toHaveLength(1);
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    if (runtime !== 'codex') expect(c.sessions).toHaveLength(0);
    expectNoErrors(c); await c.assertReaped();
  });

  it('delivers Host cancellation across the daemon transport to the native tree and returns metering once', async () => {
    // The daemon's long-poll loop sleeps on setTimeout between empty polls, so a
    // frozen clock can strand the queued cancel on the server. Keep real timers
    // here and give the native ACK a deadline that load cannot beat; the 60ms
    // deadline races stay covered by the runner-level cases in this suite.
    const c = await setup(runtime, 'tool', { interruptTimeoutMs: 5_000 });
    const server = await TestServer.start();
    const daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      productName: 'T1 cancellation integration', productId: 't1-native-host', serverUrl: server.url,
      storeDir: path.join(c.dir, 'host-store'),
      agentHome: testAgentHomeConfig(),
      agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      localAgentRelease: { version: '0.24.0-rc.1' },
    }, [c.adapter]);
    c.cleanup = async () => { await daemon.stop(); await server.close(); };
    await daemon.pair('pairing-code'); await daemon.start();
    server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'Host cancellation', target: cancellationTarget(runtime) },
      { taskId: 'host-task', seq: server.nextSeq() }));
    await server.waitFor(event => event.type === 'task.progress' && event.task_id === 'host-task'
      && event.payload.sealed === undefined && event.payload.events.some(event => event.type === 'tool_use'));
    server.send(createEnvelope('task.cancel', { reason: 'Host stop' }, { taskId: 'host-task', seq: server.nextSeq() }));
    const terminal = await server.waitFor(event => event.type === 'task.cancelled' && event.task_id === 'host-task');
    expect(terminal).toMatchObject({ type: 'task.cancelled', payload: { usage: { runtime, promptTokens: 456, completionTokens: 29 } } });
    await daemon.stop();
    expect(server.received.filter(event => event.task_id === 'host-task' && ['task.complete', 'task.fail', 'task.cancelled'].includes(event.type))).toHaveLength(1);
    await c.assertReaped();
  });

  it.each(['stream', 'tool'])('cancels during %s, retains interrupt usage and deduplicates terminal work', async scenario => {
    const c = await setup(runtime, scenario); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === (scenario === 'tool' ? 'tool_use' : 'progress'))).toBe(true));
    c.synchronizeInterruptClock();
    const progressCount = c.sent.filter(event => event.type === 'task.progress').length;
    await Promise.all([c.cancel(), c.cancel()]); await c.cancel(); await c.offer();
    expect(c.terminals().map(event => event.type)).toEqual(['task.cancelled']); expectUsage(c, 456, 29); expectNoErrors(c);
    expect(c.sent.filter(event => event.type === 'task.progress')).toHaveLength(progressCount);
    expect((await c.trace()).filter(label => label === 'interrupt')).toHaveLength(1);
    expect((await c.trace()).filter(label => label === 'spawn')).toHaveLength(1);
    await c.assertReaped();
  });

  it('shutdown races cancel with one retryable terminal and preserved usage', async () => {
    const c = await setup(runtime, 'tool'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'tool_use')).toBe(true));
    c.synchronizeInterruptClock();
    c.runner.stopAcceptingOffers(); await Promise.all([c.runner.shutdownActiveTasks('operator'), c.cancel()]);
    expect(c.terminals()[0], JSON.stringify(c.terminals())).toMatchObject({ type: 'task.fail', payload: { retryable: true } });
    expectUsage(c, 456, 29); expectNoErrors(c);
    await c.runner.shutdownActiveTasks('repeat'); await c.cancel(); expect(c.terminals()).toHaveLength(1); await c.assertReaped();
  });

  it('wall-clock timeout reaps with one non-retryable failure and final usage', async () => {
    const c = await setup(runtime, 'tool');
    c.synchronizeInterruptClock();
    await c.offer({ maxDurationMs: 100 });
    await c.timing.waitFor(event => event.event === 'agent.yield'
      && (event.detail as { type: string }).type === 'tool_use');
    await vi.advanceTimersByTimeAsync(100);
    await c.waitForTerminal(); await vi.waitFor(() => expect(c.runner.activeTaskCount).toBe(0));
    expect(c.terminals()[0]).toMatchObject({ type: 'task.fail', payload: { retryable: false, reason: expect.stringContaining('maxDurationMs') } });
    expectUsage(c, 456, 29); expectNoErrors(c); await c.cancel(); expect(c.terminals()).toHaveLength(1); await c.assertReaped();
  });

  it.each(['no-ack', 'ack-only'])('%s interrupt reaps without a competing failure or fabricated usage', async scenario => {
    const c = await setup(runtime, scenario); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true)); await c.cancel();
    expect(c.terminals().map(event => event.type)).toEqual(['task.cancelled']);
    if (runtime === 'claude') expect(c.terminals()[0]?.payload).not.toHaveProperty('usage'); else expectUsage(c, 123, 17);
    expectNoErrors(c); await c.assertReaped();
  });

  it('waits for usage arriving in a later native frame after the interrupt ACK', async () => {
    const c = await setup(runtime, 'delayed-result'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    c.synchronizeInterruptClock();
    await c.cancel(); expect(c.terminals().map(event => event.type)).toEqual(['task.cancelled']);
    expectUsage(c, 456, 29); expectNoErrors(c); await c.assertReaped();
  });

  it('repeated cancel after completion cannot change its result or charge twice', async () => {
    const c = await setup(runtime, 'complete'); await c.offer();
    await c.waitForRuntimeRelease(); await vi.waitFor(() => expect(c.runner.activeTaskCount).toBe(0));
    expect(c.terminals().map(event => event.type)).toEqual(['task.complete']); expectUsage(c, 123, 17);
    await Promise.all([c.cancel(), c.cancel(), c.runner.shutdownActiveTasks('already ended')]); await c.offer();
    expect(c.terminals()).toHaveLength(1); expectNoErrors(c); await c.assertReaped();
  });

  it('mid-turn native process exit yields one infrastructure failure and reaps descendants', async () => {
    const c = await setup(runtime, 'exit'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    await fs.writeFile(c.gate, 'exit');
    await vi.waitFor(() => expect(c.terminals()).toHaveLength(1)); await vi.waitFor(() => expect(c.runner.activeTaskCount).toBe(0));
    // Codex deliberately classifies infrastructure failures non-retryable;
    // Pi/Claude use retryable. Keep each bundled adapter's existing policy.
    expect(c.terminals()[0], JSON.stringify(c.terminals())).toMatchObject({ type: 'task.fail', payload: { retryable: runtime !== 'codex' } });
    if (runtime !== 'claude') expectUsage(c, 123, 17);
    await c.cancel(); expect(c.terminals()).toHaveLength(1); await c.assertReaped();
  });

  it('native interruption alone retains the existing turn_end contract without inventing Host cancellation', async () => {
    const c = await setup(runtime, 'native-abort'); await c.offer();
    await c.waitForRuntimeRelease(); await vi.waitFor(() => expect(c.runner.activeTaskCount).toBe(0));
    // The frozen AgentEvent turn_end has no cancellation cause. Only a Host
    // task.cancel reserves task.cancelled; preserve the bundled contract here.
    expect(c.terminals().map(event => event.type)).toEqual(['task.complete']);
    expectUsage(c, runtime === 'claude' ? 456 : 123, runtime === 'claude' ? 29 : 17);
    await c.cancel(); expect(c.terminals()).toHaveLength(1); expectNoErrors(c); await c.assertReaped();
  });
});

describe('native Claude with an explicitly failed startup disposal receipt', () => {
  it.each(['shutdown', 'deadline'] as const)('retains ownership after %s until a successful cleanup retry', async trigger => {
    const disposal = failClaudeDisposalUntilReleased();
    const c = await setup('claude', 'startup', trigger === 'deadline' ? { startupTimeoutMs: 1000 } : {});
    // This case tests withheld disposal receipts, not host scheduling while
    // Node boots the fixture tree. Keep native IPC real, but own exactly when
    // the unchanged startup deadline fires, as the interrupt cases do above.
    if (trigger === 'deadline') c.synchronizeInterruptClock();
    const offered = c.offer();
    await c.timing.waitFor(event => event.event === 'startup.ready');
    expect(await c.trace()).toContain('startup');
    const pids = JSON.parse(await fs.readFile(c.tree, 'utf8')) as Record<string, number>;
    expect(Object.keys(pids).sort()).toEqual(['descendantPid', 'grandchildPid', 'rootPid']);
    for (const pid of Object.values(pids)) expect(alive(pid), `PID ${pid} absent before cancellation`).toBe(true);
    if (trigger === 'shutdown') c.runner.stopAcceptingOffers();
    else {
      const armed = c.timing.events.find(event => event.event === 'deadline.arm'
        && (event.detail as { ms: number; source?: string }).ms === 1000
        && (event.detail as { source?: string }).source?.includes('task-runner/offer.ts'))!;
      expect(armed).toBeDefined();
      await vi.advanceTimersByTimeAsync(999);
      expect(c.terminals()).toHaveLength(0);
      expect(disposal.dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const fired = c.timing.events.find(event => event.event === 'deadline.fire'
        && (event.detail as { id: number }).id === (armed.detail as { id: number }).id)!;
      expect(fired).toBeDefined();
      expect(fired.wallMs - armed.wallMs).toBe(1000);
      // Native tree disposal/retry runs with its actual clock and OS receipts.
      c.restoreClock();
      await c.waitForTerminal();
    }
    await expect(c.runner.shutdownActiveTasks('receipt unavailable')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    await offered;
    expect(disposal.dispose).toHaveBeenCalled();
    expect(c.runner.activeTaskCount).toBe(1);
    expect(c.terminals()).toHaveLength(1);
    expect(c.terminals()[0]).toMatchObject({ type: 'task.fail', payload: { retryable: trigger === 'shutdown' } });
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    expect(c.sessions).toHaveLength(0);
    await expect(fs.stat(c.gate)).rejects.toMatchObject({ code: 'ENOENT' });
    // A second failed cleanup cannot release quarantine or republish terminal.
    await expect(c.runner.shutdownActiveTasks('still unavailable')).rejects.toMatchObject({ name: 'RuntimeDisposalFailure' });
    expect(c.runner.activeTaskCount).toBe(1);
    expect(c.terminals()).toHaveLength(1);
    const failedAttempts = disposal.dispose.mock.calls.length;
    disposal.release();
    await c.runner.shutdownActiveTasks('cleanup available');
    expect(disposal.dispose.mock.calls.length).toBeGreaterThan(failedAttempts);
    await c.assertReaped(); // All root/descendant/grandchild PIDs and owner gone.
    await fs.writeFile(c.gate, 'late init release');
    await c.startSettled.promise;
    await c.cancel();
    await c.runner.shutdownActiveTasks('idempotent retry');
    expect(c.terminals()).toHaveLength(1);
    expect(c.sessions).toHaveLength(0);
    expect(c.sent.some(event => event.type === 'task.started')).toBe(false);
    expectNoErrors(c);
    await c.assertReaped();
  });
});

describe('Codex interrupt result/deadline ordering', () => {
  it('preserves final usage when the gated native result arrives before the unchanged deadline', async () => {
    const c = await setup('codex', 'gated-result'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    c.synchronizeInterruptClock();
    const cancelled = c.cancel();
    const ack = await c.timing.waitFor(event => event.event === 'ack.receive');
    expect(c.terminals()).toHaveLength(0);
    await fs.writeFile(c.resultGate, 'release');
    await cancelled;
    expectUsage(c, 456, 29); expectNoErrors(c); await c.assertReaped();
    const result = c.timing.events.find(event => event.event === 'native.receive'
      && (event.detail as { method?: string }).method === 'turn/completed')!;
    const settled = c.timing.events.find(event => event.event === 'interrupt.settled')!;
    const disposal = c.timing.events.find(event => event.event === 'disposal.enter')!;
    expect(ack.seq).toBeLessThan(result.seq);
    expect(result.seq).toBeLessThan(settled.seq);
    expect(settled.seq).toBeLessThan(disposal.seq);
    expect(c.timing.events.filter(event => event.event === 'deadline.fire')).toEqual([]);
  });

  it('preserves observed usage when the same deadline wins before the gated final result', async () => {
    const c = await setup('codex', 'gated-result'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    c.synchronizeInterruptClock();
    const cancelled = c.cancel();
    const ack = await c.timing.waitFor(event => event.event === 'ack.receive');
    expect(c.terminals()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60);
    await cancelled;
    expectUsage(c, 123, 17); expectNoErrors(c); await c.assertReaped();
    const deadline = c.timing.events.find(event => event.event === 'deadline.fire'
      && (event.detail as { ms: number }).ms === 60)!;
    const disposal = c.timing.events.find(event => event.event === 'disposal.enter')!;
    expect(ack.seq).toBeLessThan(deadline.seq);
    expect(deadline.seq).toBeLessThan(disposal.seq);
    expect(c.timing.events.find(event => event.event === 'native.receive'
      && (event.detail as { method?: string }).method === 'turn/completed')).toBeUndefined();
    expect(c.timing.events.find(event => event.event === 'interrupt.rejected')?.detail).toContain('late interrupt timed out');
  });

  it('delivers usage observed before a no-ACK interrupt when the runner bound ends before the adapter deadline', async () => {
    // A runner bound shorter than the adapter's 60ms models a loaded host on
    // which the adapter deadline arms late: the runner finalizes first.
    const c = await setup('codex', 'no-ack', { shutdownInterruptTimeoutMs: 50 }); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    c.synchronizeInterruptClock();
    const cancelled = c.cancel();
    await c.timing.waitFor(event => event.event === 'interrupt.write');
    await vi.advanceTimersByTimeAsync(50);
    await cancelled;
    expect(c.terminals().map(event => event.type)).toEqual(['task.cancelled']);
    expectUsage(c, 123, 17); expectNoErrors(c); await c.assertReaped();
    const usage = c.timing.events.find(event => event.event === 'agent.yield'
      && (event.detail as { type: string }).type === 'usage')!;
    const disposal = c.timing.events.find(event => event.event === 'disposal.enter')!;
    expect(usage.seq).toBeLessThan(disposal.seq);
  });

  it('retains an already received final observation when the wall clock reaches the runner deadline before publication', async () => {
    const c = await setup('codex', 'gated-result'); await c.offer();
    await vi.waitFor(() => expect(c.events().some(event => event.type === 'progress')).toBe(true));
    c.synchronizeInterruptClock();
    const cancelled = c.cancel();
    await c.timing.waitFor(event => event.event === 'ack.receive');
    await fs.writeFile(c.resultGate, 'release');
    await c.timing.waitFor(event => event.event === 'native.receive'
      && (event.detail as { method?: string }).method === 'turn/completed');
    // This models a scheduling/wall-clock jump after the bytes are received;
    // it does not fire the timer before the native result or alter its budget.
    vi.setSystemTime(Date.now() + 100);
    c.timing.record('clock.at-runner-deadline');
    await cancelled;
    expectUsage(c, 456, 29); expectNoErrors(c); await c.assertReaped();
  });
});

// Real Vitest timeouts prove abort rejects the wait and permits async cleanup.
// Keep this coverage beside the native daemon cleanup it protects.
describe.each(['envelope', 'state', 'ready'] as const)('test wait cancellation: %s', { concurrent: false }, kind => {
  const order: string[] = [];
  let rejection: unknown;
  let cleaned: Promise<void>;
  let server: TestServer | undefined;
  afterEach(async () => { await cleaned; order.push('teardown'); });

  it.fails('rejects on the test timeout and finishes its cleanup', async () => {
    let done!: () => void;
    cleaned = new Promise<void>(resolve => { done = resolve; });
    try {
      if (kind === 'envelope') {
        server = await TestServer.start();
        await server.waitFor(envelope => envelope.type === 'task.started');
      } else if (kind === 'state') {
        await until(() => false, () => 'count=2');
      } else {
        await readyGate().ready(new Promise(() => {}));
      }
    } catch (error) {
      rejection = error;
      throw error;
    } finally {
      await new Promise<void>(resolve => setImmediate(resolve));
      await server?.close();
      order.push('cleanup');
      done();
    }
  }, 300);

  it('preserves the diagnostic and joins cleanup before teardown', async () => {
    expect(String(rejection)).toContain(kind === 'envelope' ? 'TestServer.waitFor: no envelope matched'
      : kind === 'state' ? 'until: still waiting; last observed count=2'
        : 'readyGate: runStartCommand never called onReady');
    expect(order).toEqual(['cleanup', 'teardown']);
  });
});
