import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HostExecutionCore,
  HostLedger,
  type ExecutionServer,
} from '@byok-sdk/server/execution-core';
import { template } from './test-support';

type Attempt = NonNullable<Awaited<ReturnType<ExecutionServer['tasks']['attempt']>>>;
type Terminal = NonNullable<Awaited<ReturnType<ExecutionServer['tasks']['deviceTerminal']>>>;

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await rm(roots.pop()!, { recursive: true, force: true });
});

async function tempLedgerPath(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'k4-r1c-'));
  roots.push(root);
  return path.join(root, 'host.sqlite');
}

function makeFakeServer(overrides: Partial<{
  submit: ExecutionServer['executions']['submit'];
  offer: ExecutionServer['tasks']['offer'];
  deviceTerminal: ExecutionServer['tasks']['deviceTerminal'];
  attempt: ExecutionServer['tasks']['attempt'];
  cancel: ExecutionServer['tasks']['cancel'];
  schedule: ExecutionServer['wakes']['schedule'];
  cancelWake: ExecutionServer['wakes']['cancel'];
  pending: ExecutionServer['wakes']['pending'];
}> = {}) {
  const offers = new Map<string, Awaited<ReturnType<ExecutionServer['tasks']['offer']>>>();
  const submit = overrides.submit ?? vi.fn(async input => {
    offers.set(input.taskId, {
      taskId: input.taskId,
      deviceId: input.deviceId,
      type: 'task.offer',
      payload: input.payload,
      delivered: true,
    } as NonNullable<Awaited<ReturnType<ExecutionServer['tasks']['offer']>>>);
    return {} as Awaited<ReturnType<ExecutionServer['executions']['submit']>>;
  });
  const offer = overrides.offer ?? vi.fn(async taskId => offers.get(taskId));
  const deviceTerminal = overrides.deviceTerminal ?? vi.fn(async () => undefined);
  const attempt = overrides.attempt ?? vi.fn(async () => undefined);
  const cancel = overrides.cancel ?? vi.fn(async () => undefined);
  const schedule = overrides.schedule ?? vi.fn(async () => ({} as Awaited<ReturnType<ExecutionServer['wakes']['schedule']>>));
  const cancelWake = overrides.cancelWake ?? vi.fn(async () => undefined);
  const pending = overrides.pending ?? vi.fn(async () => []);
  const server = {
    executions: { submit },
    tasks: { offer, deviceTerminal, attempt, cancel },
    wakes: { schedule, cancel: cancelWake, pending },
  } as unknown as ExecutionServer;
  return { server, offers, submit, offer, deviceTerminal, attempt, cancel, schedule, cancelWake, pending };
}

it('skips K4 row writes on unchanged state while committing ApplicationRows across connections', async () => {
  const file = await tempLedgerPath();
  const ledger = new HostLedger(file, 'tenant-a');
  const observer = new DatabaseSync(file);
  const peer = new HostLedger(file, 'tenant-a');
  const hints: number[] = [];
  const off = ledger.onOutbox(() => hints.push(Date.now()));
  try {
    observer.exec(`
      CREATE TABLE update_log (n INTEGER NOT NULL);
      CREATE TRIGGER log_k4_insert AFTER INSERT ON extension_rows WHEN NEW.area LIKE 'k4.%'
      BEGIN INSERT INTO update_log (n) VALUES (1); END;
      CREATE TRIGGER log_k4_update AFTER UPDATE ON extension_rows WHEN NEW.area LIKE 'k4.%'
      BEGIN INSERT INTO update_log (n) VALUES (1); END;
    `);
    const updateCount = () => Number(observer.prepare('SELECT count(*) AS count FROM update_log').get()!.count);

    const payload = { ok: true };
    const returned = ledger.transaction((_state, rows) => {
      rows.put('ns', 'row-1', payload);
      return payload;
    });
    expect(returned).toEqual({ ok: true });
    expect(returned).not.toBe(payload);
    expect(updateCount()).toBe(0);
    expect(hints).toHaveLength(0);
    expect(peer.transaction((_state, rows) => rows.get('ns', 'row-1'))).toEqual({ ok: true });

    // Mutating the ledger body still writes the changed K4 row and emits projection outbox hints.
    ledger.transaction(state => {
      state.outbox['projection:p1'] = { kind: 'projection', id: 'p1', value: { v: 1 } };
    });
    expect(updateCount()).toBe(1);
    expect(hints).toHaveLength(1);
  } finally {
    off();
    peer.close();
    observer.close();
    ledger.close();
  }
});

it('runs zero write transactions and at most two snapshots on idle and post-settlement drain()', async () => {
  const file = await tempLedgerPath();
  const ledger = new HostLedger(file, 'tenant-a');
  let now = 1_000;
  let terminal: Terminal | undefined;
  let attemptState: Attempt | undefined;
  const onSettled = vi.fn();
  const fake = makeFakeServer({
    deviceTerminal: vi.fn(async () => terminal),
    attempt: vi.fn(async () => attemptState),
  });
  const core = new HostExecutionCore(fake.server, ledger, { now: () => now, onSettled, reconcileMs: 1_000 });
  const txSpy = vi.spyOn(ledger, 'transaction');
  const snapSpy = vi.spyOn(ledger, 'snapshot');
  try {
    await core.drain();
    expect(txSpy).toHaveBeenCalledTimes(0);
    expect(snapSpy.mock.calls.length).toBeLessThanOrEqual(2);

    const intent = await core.enqueue({
      key: 'job-1',
      source: 'bot',
      execution: template('device-1'),
      waitUntil: now + 60_000,
    });
    expect(intent.phase).toBe('inflight');
    expect(fake.offer).toHaveBeenCalled();

    attemptState = {
      taskId: intent.taskId,
      deviceId: 'device-1',
      agentRef: intent.execution.payload.agentRef,
      status: 'running',
      ownerDeviceId: 'device-1',
      claimedExecutor: { id: 'pi' },
    } as unknown as Attempt;
    await core.drain();
    txSpy.mockClear();
    // Same attempt & started=true: reconcile skips attempt/started write and armScan keeps satisfied scanWake.
    await core.drain();
    expect(txSpy).toHaveBeenCalledTimes(0);

    terminal = {
      envelope: {
        task_id: intent.taskId,
        type: 'task.complete',
        payload: { document: { text: 'done' } },
      },
    } as unknown as Terminal;
    await core.drain();
    expect(core.intent('job-1')?.conclusion).toBe('succeeded');
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(ledger.snapshot().scanWake).toBeNull();

    txSpy.mockClear();
    snapSpy.mockClear();
    await core.drain();
    expect(txSpy).toHaveBeenCalledTimes(0);
    expect(snapSpy.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {
    await core.close();
    ledger.close();
  }
});

it('preserves schedule_retrying, queuedExpiry, armScan, and yieldUnclaimed behavior', async () => {
  const file = await tempLedgerPath();
  const ledger = new HostLedger(file, 'tenant-b');
  let now = 10_000;
  let yieldReason: string | undefined;
  const fake = makeFakeServer();
  const core = new HostExecutionCore(fake.server, ledger, {
    now: () => now,
    reconcileMs: 5_000,
    yieldUnclaimed: () => yieldReason,
  });
  const txSpy = vi.spyOn(ledger, 'transaction');
  try {
    await core.addRoutine({
      id: 'r-retry',
      version: 1,
      timeZone: 'UTC',
      rule: { anchorMs: now + 60_000, everyMs: 60_000 },
      execution: template('device-1'),
      waitMs: 10_000,
      lateAfterMs: 1_000,
    });
    // Mark the routine schedule_retrying in the future; drain skips scheduling until scheduleRetryAt <= now.
    ledger.transaction(state => {
      const routine = Object.values(state.routines)[0]!;
      routine.status = 'schedule_retrying';
      routine.scheduleRetryAt = now + 5_000;
    });
    txSpy.mockClear();
    await core.drain();
    expect(txSpy).toHaveBeenCalledTimes(0);
    expect(Object.values(ledger.snapshot().routines)[0]!.status).toBe('schedule_retrying');

    now += 5_000;
    await core.drain();
    expect(Object.values(ledger.snapshot().routines)[0]!.status).toBe('ok');
    expect(Object.values(ledger.snapshot().routines)[0]!.next).not.toBeNull();

    // Verify queuedExpiry skips writes before expiry and settles once expired.
    ledger.transaction(state => {
      const id = 'queued-exp';
      state.intents[id] = {
        id,
        key: id,
        source: 'bot',
        agent: 'agent-1',
        sequence: 1,
        execution: template('device-1'),
        waitUntil: now + 100,
        retry: { maxAttempts: 1, delaysMs: [], retryFailures: false },
        phase: 'queued',
        generation: 0,
        taskId: 't-exp',
        notBefore: 0,
        attempts: 0,
      };
      state.executions['t-exp'] = {
        input: { ...template('device-1'), taskId: 't-exp' },
        submission: 'reserved',
        started: false,
      };
      state.outbox[`intent:${id}`] = { kind: 'intent', intentId: id };
      // Hold off submit via expired notBefore in backoff phase to observe queuedExpiry directly.
      state.intents[id]!.phase = 'backoff';
      state.intents[id]!.notBefore = now + 10_000;
    });
    txSpy.mockClear();
    await core.drain();
    // Only armScan runs on the first drain because scanWake is null; once armed, a repeat drain does 0 writes.
    txSpy.mockClear();
    await core.drain();
    expect(txSpy).toHaveBeenCalledTimes(0);

    now += 100;
    await core.drain();
    expect(ledger.snapshot().intents['queued-exp']?.conclusion).toBe('expired');

    // Verify yieldUnclaimed still issues ifUnclaimed cancel on delivered unclaimed inflight intent.
    const inflight = await core.enqueue({
      key: 'yield-1',
      source: 'bot',
      execution: template('device-1'),
      waitUntil: now + 60_000,
    });
    yieldReason = 'quota_yield';
    await core.drain();
    expect(fake.cancel).toHaveBeenCalledWith(inflight.taskId, 'quota_yield', { ifUnclaimed: true });
  } finally {
    await core.close();
    ledger.close();
  }
});
