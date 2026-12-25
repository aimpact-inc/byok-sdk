// Host-level invariants for the `decideDevice` cutover, startup recovery,
// reconciled owner-lease proof (T34), stuck-startup reporting (T36), and
// single `expect_release` wakeup (T38). The full 3,478-case state-machine
// table lives in `device-rules.test.ts`.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVICE_MAX_WAITING_APPROVALS,
  decideDevice,
  executionReport,
  type DeviceExecution,
} from '../daemon/task-runner/device-machine';
import {
  createDeviceOffer,
  decodePersistedDeviceExecution,
  encodePersistedDeviceExecution,
  forgetHost,
  hostFor,
} from '../daemon/task-runner/host';
import { SqliteLocalTaskJournal } from '../daemon/journal/sqlite-journal';
import { journalHash } from '../daemon/journal/journal';
import { StartupOwnership } from '../daemon/startup-ownership';
import { reconcileOwnedProcessesUnderLease } from '../daemon/create-daemon/state';
import { waitForHomeProjectionFinalizations } from '../daemon/task-runner/finish';
import type { TaskRunnerContext } from '../daemon/task-runner/context';
import { RuntimeDisposalFailure } from '../platform/disposal-failure';
import type { TaskRunner } from '../daemon/task-runner';
import type { DaemonOwnerLease } from '../util/daemon-owner';
import type { OwnedProcessLedger } from '../daemon/owned-process-ledger';

describe('TaskRunnerHost + decideDevice invariants', () => {
  it('commits every transition with persist first and reaches ended on worker_stopped + report_answered', () => {
    const runner = {} as TaskRunner;
    const host = hostFor(runner);
    const taskId = 'task-lifecycle';
    const order: string[] = [];
    host.registerHandler('persist', () => { order.push('persist'); });
    host.registerHandler('send', (effect) => {
      if (effect.kind === 'send') order.push(`send:${effect.message.kind}`);
    });
    host.registerHandler('stop_worker', () => { order.push('stop_worker'); });
    host.registerHandler('release_workspace', () => { order.push('release_workspace'); });

    host.beginOffer(taskId);
    const received = host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) });
    expect(received.decision.decision).toBe('commit');
    expect(received.decision.effects[0]).toEqual({ kind: 'persist' });

    host.dispatchSync(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: true } });
    host.dispatchSync(taskId, { kind: 'claim_accepted' });
    host.dispatchSync(taskId, { kind: 'worker_started' });
    host.dispatchSync(taskId, { kind: 'completed' });
    expect(host.current(taskId)?.phase.phase).toBe('ending');

    // Host answers before worker stops: `worker_and_answer` -> `worker`.
    const answered = host.dispatchSync(taskId, { kind: 'report_answered' });
    expect(answered.execution?.phase).toMatchObject({ phase: 'ending', open: 'worker' });

    // Worker stops: `worker` -> `ended` with `release_workspace`.
    const stopped = host.dispatchSync(taskId, { kind: 'worker_stopped' });
    expect(stopped.execution?.phase).toEqual({ phase: 'ended', report: { kind: 'completed' } });
    expect(order[0]).toBe('persist');
    expect(order).toContain('send:settle');
    expect(order).toContain('stop_worker');
    expect(order.at(-1)).toBe('release_workspace');
    forgetHost(runner);
  });

  it('promotes approvals[1] atomically in the same decision that resolves approvals[0]', () => {
    const runner = {} as TaskRunner;
    const host = hostFor(runner);
    const taskId = 'task-approvals';
    const asked: string[] = [];
    const answered: string[] = [];
    host.registerHandler('persist', () => undefined);
    host.registerHandler('ask_host', (effect) => {
      if (effect.kind === 'ask_host') asked.push(effect.approval);
    });
    host.registerHandler('answer', (effect) => {
      if (effect.kind === 'answer') answered.push(effect.approval);
    });

    host.beginOffer(taskId);
    host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) });
    host.dispatchSync(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: false } });
    host.dispatchSync(taskId, { kind: 'claim_accepted' });
    host.dispatchSync(taskId, { kind: 'worker_started' });
    host.dispatchSync(taskId, { kind: 'approval_requested', approval: 'a1' });
    host.dispatchSync(taskId, { kind: 'approval_requested', approval: 'a2' });
    expect(asked).toEqual(['a1']);

    const resolved = host.dispatchSync(taskId, {
      kind: 'host_decided',
      approval: 'a1',
      verdict: { kind: 'allow' },
    });
    expect(resolved.decision.decision).toBe('commit');
    expect(resolved.decision.effects[0]).toEqual({ kind: 'persist' });
    expect(answered).toEqual(['a1']);
    expect(asked).toEqual(['a1', 'a2']);
    expect(host.current(taskId)?.phase).toMatchObject({ phase: 'running', approvals: ['a2'] });
    forgetHost(runner);
  });

  it('decideRecovery re-admits received offers and interrupts claiming/running executions', () => {
    const offer = createDeviceOffer('task-recover', { sealsInput: true, sealsOutput: true });
    const received: DeviceExecution = { offer, phase: { phase: 'received' }, said: null };
    expect(decideDevice(received, { kind: 'recover' })).toEqual({
      decision: 'keep',
      effects: [{ kind: 'admit' }],
    });

    const running: DeviceExecution = {
      offer,
      phase: { phase: 'running', runner: { executor: 'pi', steer: false }, approvals: [] },
      said: null,
    };
    const interrupted = decideDevice(running, { kind: 'recover' });
    expect(interrupted.decision).toBe('commit');
    if (interrupted.decision !== 'commit') throw new Error('expected commit');
    expect(interrupted.effects[0]).toEqual({ kind: 'persist' });
    expect(executionReport(interrupted.next)).toEqual({ kind: 'interrupted' });
  });

  it('T36: StartupOwnership records stuck disposal failures and clears them once disposal succeeds', async () => {
    let fail = true;
    const ownership = new StartupOwnership({
      isOfferInFlight: () => false,
      allowRetry: () => false,
      awaitTerminalCommit: () => Promise.resolve(),
      onRegistered: () => undefined,
      onDisposed: () => undefined,
      onDisposalFailure: () => undefined,
    });
    ownership.register('task-stuck', {
      runtimeId: 'codex',
      dispose: async () => {
        if (fail) throw new RuntimeDisposalFailure({ stage: 'cleanup', reason: 'child process still alive' });
      },
      release: async () => undefined,
    });
    expect(await ownership.dispose('task-stuck')).toBe(false);
    expect(ownership.stuckRecords()).toEqual([expect.objectContaining({
      taskId: 'task-stuck',
      runtimeId: 'codex',
      stage: 'cleanup',
      reason: 'child process still alive',
      retries: 1,
    })]);

    expect(await ownership.dispose('task-stuck')).toBe(false);
    expect(ownership.stuckRecords()[0]?.retries).toBe(2);

    fail = false;
    expect(await ownership.dispose('task-stuck')).toBe(true);
    expect(ownership.stuckRecords()).toEqual([]);
  });

  it('T34: reconcileOwnedProcessesUnderLease mints a proof bound to the active owner lease only after reconcile resolves', async () => {
    const lease = { release: vi.fn(async () => undefined) } as unknown as DaemonOwnerLease;
    const ledger = {
      reconcile: vi.fn(async () => ({ recorded: 1, found: 1, terminated: 1, survived: 0, liveWriter: 0 })),
    } as unknown as OwnedProcessLedger;
    const result = await reconcileOwnedProcessesUnderLease(lease, ledger);
    expect(ledger.reconcile).toHaveBeenCalledOnce();
    expect(result.reconciledLease.lease).toBe(lease);
    expect(result.reconciliation.terminated).toBe(1);
  });

  it('enforces Persist-first: a throwing or rejecting persist handler leaves execution state unmutated and runs no later effects', async () => {
    const runner = {} as TaskRunner;
    const host = hostFor(runner);
    const taskId = 'task-persist-fail';
    const sent: string[] = [];
    host.registerHandler('send', (effect) => {
      if (effect.kind === 'send') sent.push(effect.message.kind);
    });
    host.beginOffer(taskId);
    // Unregistered persist handler fails closed without mutating execution state.
    expect(() => host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) }))
      .toThrow(/persist handler is not registered/);
    expect(host.current(taskId)).toBeUndefined();

    host.registerHandler('persist', () => undefined);
    host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) });

    // Synchronous persist failure leaves phase at `received` and sends no claim.
    host.registerHandler('persist', () => { throw new Error('sync persist failed'); });
    expect(() => host.dispatchSync(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: false } }))
      .toThrow('sync persist failed');
    expect(host.current(taskId)?.phase.phase).toBe('received');
    expect(sent).toEqual([]);

    // Async persist rejection leaves phase at `received` and sends no claim.
    host.registerHandler('persist', async () => { throw new Error('async persist failed'); });
    await expect(host.dispatch(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: false } }))
      .rejects.toThrow('async persist failed');
    expect(host.current(taskId)?.phase.phase).toBe('received');
    expect(sent).toEqual([]);

    // Once async persist succeeds, execution state advances and later effects run.
    host.registerHandler('persist', async () => undefined);
    const committed = await host.dispatch(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: false } });
    expect(committed.execution?.phase.phase).toBe('claiming');
    expect(host.current(taskId)?.phase.phase).toBe('claiming');
    expect(sent).toEqual(['claim']);
    forgetHost(runner);
  });

  it('T38: waitForHomeProjectionFinalizations ignores unleased expectRelease holders so they cannot mask an active non-releasing lease', async () => {
    const homeHolders = new Map([
      ['withdrawn-pre-lease', { canonicalHome: '/home/a', homeAccess: 'memory-writer' as const, leaseAcquired: false, expectRelease: true }],
      ['active-writer', { canonicalHome: '/home/a', homeAccess: 'memory-writer' as const, leaseAcquired: true, expectRelease: false }],
    ]);
    const ctx = {
      deps: {
        agentHome: {
          layout: { canonicalHomePath: async () => '/home/a' },
          executionLeaseManager: { activeAttemptCount: (_home: string, access: string) => (access === 'memory-writer' ? 1 : 0) },
        },
      },
      stoppingOffers: false,
      homeHolders,
      homeWaiters: [],
    } as unknown as TaskRunnerContext;
    const ac = new AbortController();
    // Must return immediately instead of waiting on the unleased entry to release.
    await waitForHomeProjectionFinalizations(ctx, { agentId: 'a', profileRevision: '1' }, ac.signal);
    expect(ctx.homeWaiters.length).toBe(0);
  });

  it('D5B-005: dispatchSync rejects async persist without leaving a live continuation that can resurrect a removed execution', async () => {
    const runner = {} as TaskRunner;
    const host = hostFor(runner);
    const taskId = 'task-sync-async-persist';
    let resolvePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => { resolvePersist = resolve; });
    const sent: string[] = [];
    host.registerHandler('persist', () => undefined);
    host.registerHandler('send', (effect) => {
      if (effect.kind === 'send') sent.push(effect.message.kind);
    });
    host.beginOffer(taskId);
    host.dispatchSync(taskId, { kind: 'offer', offer: createDeviceOffer(taskId) });

    host.registerHandler('persist', () => persistGate);
    expect(() => host.dispatchSync(taskId, { kind: 'admitted', runner: { executor: 'pi', steer: false } }))
      .toThrow(/synchronous dispatch produced an async persist barrier/);
    expect(host.current(taskId)?.phase.phase).toBe('received');
    expect(sent).toEqual([]);

    host.endOffer(taskId);
    expect(host.current(taskId)).toBeUndefined();
    resolvePersist();
    await persistGate;
    await new Promise((resolve) => setImmediate(resolve));
    expect(host.current(taskId)).toBeUndefined();
    expect(sent).toEqual([]);
    forgetHost(runner);
  });

  it('#508-4: encodePersistedDeviceExecution stays within journal size limit with 17 waiting approvals and oversized strings', async () => {
    const approvals = Array.from(
      { length: DEVICE_MAX_WAITING_APPROVALS + 1 },
      (_, idx) => `approval-${String(idx).padStart(2, '0')}-${'a'.repeat(160)}`,
    );
    const execution: DeviceExecution = {
      offer: createDeviceOffer('task-many-approvals', { agent: 'agent-with-long-name' }),
      phase: {
        phase: 'running',
        runner: { executor: 'pi', steer: true },
        approvals,
      },
      said: { message: 'm'.repeat(8_192), accepted: null },
    };
    const encoded = encodePersistedDeviceExecution(execution, { cancelReason: 'c'.repeat(8_192) });
    expect(Buffer.byteLength(encoded, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    const decoded = decodePersistedDeviceExecution(encoded);
    expect(decoded?.execution.phase).toMatchObject({ phase: 'running', approvals });

    const storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-exec-size-'));
    const journal = new SqliteLocalTaskJournal({ storeDir });
    try {
      const identity = { tenantId: 't1', productId: 'p1', deviceId: 'd1' };
      const bytes = JSON.stringify({ type: 'task.offer', task_id: 'task-many-approvals' });
      await journal.appendEnvelope({
        identity,
        envelopeId: 'env-1',
        taskId: 'task-many-approvals',
        seq: 1,
        bytes,
        bytesHash: journalHash(bytes),
        receivedAt: new Date().toISOString(),
        opensTask: true,
      });
      await expect(
        journal.recordDeviceExecution('task-many-approvals', encoded, new Date().toISOString()),
      ).resolves.toBeUndefined();
      const [row] = await journal.listRecoverable();
      expect(row?.deviceExecution).toBe(encoded);
    } finally {
      await journal.close();
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });
});
