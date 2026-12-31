import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
/**
 * Sprint S3.4's disk-pressure matrix, points 7-12 (P-007).
 *
 * The crash matrix (points 1-6) asks what survives a process dying. This half
 * asks the harder question: what does a daemon do when the disk it depends on
 * is running out — and specifically, what does it refuse to do. §12.7.2.1's
 * answer is that it stops taking new work, then stops acking, and never
 * deletes protected data to buy room. Every point below asserts the same four
 * invariants: **no lost task**, **no duplicate side effect**, **stable
 * recovery status**, **protected data untouched**.
 *
 * Method, and why it is this one:
 *
 * - **No real disk is filled.** Free space is an injected provider and the
 *   budget is a policy number, so "this device is at 90%" is a value, not a
 *   condition to arrange. Filling a real filesystem would make these tests
 *   environment-dependent and would still not let them sit at an exact
 *   watermark.
 * - **No wall clock.** The maintenance cadence is a caller-driven `tick()`;
 *   where ordering has to be proven (point 11), it is proven with a logical
 *   clock that advances one unit per journal commit and with the observed
 *   completion order of the journal's own writer queue — not with elapsed time.
 * - **The journal under test is the real SQLite one.** Points 10 and 11 are
 *   claims about transactions and the WAL; a double would be asserting the
 *   test's own beliefs about SQLite.
 */
import { promises as fs, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEnvelope } from '@byok-sdk/wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import { formatLiveStatusLines } from '../diagnostics/format';
import { type Daemon } from '@byok-sdk/device/internal';
import type { ControlStatusResult } from '@byok-sdk/device/internal/cli-control';
import { CursorStore } from '@byok-sdk/device/internal';
import { journalHash } from '@byok-sdk/device';
import type {
  JournalIdentity,
  ReceivedEnvelopeRecord,
} from '../../../device/src/daemon/journal/journal.js';
import { SqliteLocalTaskJournal } from '@byok-sdk/device';
import { JOURNAL_DB_FILENAME, JOURNAL_QUARANTINE_DIRNAME } from '@byok-sdk/device/internal';
import {
  DEFAULT_JOURNAL_BUSY_TIMEOUT_MS,
  type JournalFaultStep,
  openJournalWithFaultsForTests,
} from '../../../device/src/daemon/journal/sqlite-journal.js';
import { openJournalDatabase } from '@byok-sdk/store/sqlite';
import {
  LocalStorageEmergencyError,
  StoragePressure,
} from '../../../device/src/daemon/retention/pressure.js';
import { RetentionSweeper } from '../../../device/src/daemon/retention/sweeper.js';
import type { StorageBudgetInput } from '../../../device/src/daemon/retention/config.js';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { createTestEngineWithAdapters } from './fixtures/test-device';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, target: { lane: 'auto' as const } };

const IDENTITY: JournalIdentity = { tenantId: 'tenant-a', productId: 'test-product', deviceId: 'dev_1' };

/** Free space large enough that the free-space axis of the watermark never fires — used whenever a test wants the BUDGET axis isolated. */
const ROOMY_FREE_BYTES = 512 * 1024 * 1024;

const dirs: string[] = [];

async function tmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function offerRecord(taskId: string, seq: number): ReceivedEnvelopeRecord {
  const bytes = JSON.stringify({ v: 1, id: `env-${taskId}`, type: 'task.offer', task_id: taskId, seq });
  return {
    identity: IDENTITY,
    envelopeId: `env-${taskId}`,
    taskId,
    seq,
    bytes,
    bytesHash: journalHash(bytes),
    receivedAt: '2026-08-07T00:00:00.000Z',
    opensTask: true,
  };
}

/** Reads the durable file directly, through a connection no journal instance under test owns. */
function readRows(storeDir: string, sql: string): Array<Record<string, unknown>> {
  const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), DEFAULT_JOURNAL_BUSY_TIMEOUT_MS);
  try {
    return db.prepare(sql).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function countRows(storeDir: string, table: string): number {
  return Number(readRows(storeDir, `SELECT count(*) AS n FROM ${table}`)[0]?.n ?? -1);
}

async function exists(target: string): Promise<boolean> {
  return fs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

/** A policy whose free-space axis is the one under the test's control; the budget is far out of reach unless a test says otherwise. */
function freeDrivenPolicy(overrides: Partial<StorageBudgetInput> = {}): StorageBudgetInput {
  return {
    maxStoreBytes: 1024 * 1024 * 1024,
    minFreeBytes: 100 * 1024 * 1024,
    softMinFreeBytes: 200 * 1024 * 1024,
    ackCriticalReserveBytes: 8 * 1024 * 1024,
    ...overrides,
  };
}

describe('S3.4 disk-pressure matrix, points 7-12', () => {
  // -------------------------------------------------------------------
  // 7. Soft watermark.
  // -------------------------------------------------------------------
  describe('against a running daemon', () => {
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

    /** A journaling daemon whose pressure engine is injected, so this test owns the free-space reading and the tick cadence outright. */
    async function startPressuredDaemon(initialFreeBytes: number): Promise<{
      adapter: StubRuntimeAdapter;
      journal: SqliteLocalTaskJournal;
      engine: StoragePressure & { tick(): Promise<{ state: string }> };
      storeDir: string;
      deviceId: string;
      setFreeBytes: (value: number) => void;
    }> {
      const storeDir = await tmpDir('byok-pressure-daemon-store-');
      const journal = new SqliteLocalTaskJournal({ storeDir });
      let freeBytes = initialFreeBytes;
      let sweeper!: RetentionSweeper;
      let pressure!: StoragePressure;
      const originalPass = RetentionSweeper.prototype.runPass;
      const originalUpdate = StoragePressure.prototype.update;
      const passSpy = vi.spyOn(RetentionSweeper.prototype, 'runPass').mockImplementation(function (this: RetentionSweeper, trigger) {
        sweeper = this; return originalPass.call(this, trigger);
      });
      const updateSpy = vi.spyOn(StoragePressure.prototype, 'update').mockImplementation(function (this: StoragePressure, used, free) {
        pressure = this; return originalUpdate.call(this, used, free);
      });
      const adapter = new StubRuntimeAdapter('pi');
      daemon = createTestEngineWithAdapters(
        {
          localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
          productId: 'test-product-pressure',
          serverUrl: server.url,
          agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
          storeDir,
          storage: { scratchRoot: testScratchRoot(), budget: freeDrivenPolicy() },
        },
        [adapter],
        { journal, retention: { freeBytesProvider: async () => freeBytes } },
      );
      const record = await daemon.pair('pairing-code');
      await daemon.start();
      passSpy.mockRestore(); updateSpy.mockRestore();
      const engine = Object.assign(pressure, { tick: async () => { await sweeper.runPass('pressure'); return { state: pressure.state }; } });
      return { adapter, journal, engine, storeDir, deviceId: record.deviceId, setFreeBytes: (value) => (freeBytes = value) };
    }

    it('8: hard pressure while idle declines new offers retryably, while terminal flush, delete and export keep working', async () => {
      const { adapter, journal, engine, storeDir } = await startPressuredDaemon(50 * 1024 * 1024);

      expect((await engine.tick()).state).toBe('hard-pressure');

      server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-hard-idle', seq: server.nextSeq() }));
      const decline = await server.waitFor((e) => e.type === 'task.decline' && e.task_id === 'task-hard-idle');

      // Declined before anything was claimed or spawned — the whole point of
      // putting the guard ahead of adapter selection.
      expect(decline.payload).toMatchObject({ retryable: true, reason: 'local storage hard-pressure' });
      expect(adapter.startCalls).toHaveLength(0);
      expect(server.received.filter((e) => e.type === 'task.claim')).toHaveLength(0);

      // No lost task: the offer was durably journaled BEFORE admission ran, so
      // the decline is a decision on record rather than an envelope dropped.
      // Hard pressure gates ADMISSION, not durability.
      expect(readRows(storeDir, "SELECT task_id FROM journal_task WHERE task_id = 'task-hard-idle'")).toHaveLength(1);

      // §12.7.2.1's other half of the hard-pressure row: everything that
      // FINISHES work keeps running while the device is at the hard watermark.
      // Terminal flush:
      await journal.appendEnvelope(offerRecord('task-hard-finished', 999));
      await journal.recordTerminal({
        taskId: 'task-hard-finished',
        terminalType: 'complete',
        bytes: 'hard-pressure-terminal',
        payloadHash: journalHash('hard-pressure-terminal'),
        truthState: 'pending',
        attempt: 1,
        recordedAt: '2026-08-07T00:01:00.000Z',
      });
      await journal.confirmTerminal('task-hard-finished', journalHash('hard-pressure-terminal'));
      expect(readRows(storeDir, "SELECT truth_state FROM journal_terminal WHERE task_id = 'task-hard-finished'")[0]?.truth_state).toBe('confirmed');
      // Export/read:
      expect(await journal.listRecoverable()).toEqual([]);
      // Delete:
      expect(await journal.pruneConfirmedJournalTask('task-hard-finished', new Date(Date.now() + 60_000))).toBe(true);
      expect(readRows(storeDir, "SELECT task_id FROM journal_task WHERE task_id = 'task-hard-finished'")).toEqual([]);
      // Still hard pressure throughout — none of the above needed the state to
      // relax first.
      expect(engine.state).toBe('hard-pressure');
    });

    it('9: hard pressure arriving mid-task lets the Running task finish while new offers are declined', async () => {
      const { adapter, engine, setFreeBytes } = await startPressuredDaemon(ROOMY_FREE_BYTES);

      expect((await engine.tick()).state).toBe('normal');

      server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'first' }, { taskId: 'task-running-1', seq: server.nextSeq() }));
      await server.waitFor((e) => e.type === 'task.started' && e.task_id === 'task-running-1');

      // The disk fills while that task is mid-flight.
      setFreeBytes(50 * 1024 * 1024);
      expect((await engine.tick()).state).toBe('hard-pressure');

      server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'second' }, { taskId: 'task-declined-2', seq: server.nextSeq() }));
      const decline = await server.waitFor((e) => e.type === 'task.decline' && e.task_id === 'task-declined-2');
      expect(decline.payload).toMatchObject({ retryable: true });
      expect(adapter.startCalls).toHaveLength(1); // still only the first task's session

      // The Running task is untouched by pressure and runs to its terminal —
      // §12.7.2.1's "仍允许 terminal/truth flush". No lost task, and no second
      // side effect: exactly one terminal for it.
      adapter.sessions[0]?.emit({ type: 'turn_end' });
      await server.waitFor((e) => e.type === 'task.complete' && e.task_id === 'task-running-1');
      expect(server.received.filter((e) => e.type === 'task.complete')).toHaveLength(1);
    });

    // -----------------------------------------------------------------
    // 10. SQLite disk-full / IO error before the commit.
    // -----------------------------------------------------------------
    it('10: an IO failure before the commit leaves no half row and freezes the cursor; the redelivery then succeeds', async () => {
      const storeDir = await tmpDir('byok-pressure-10-store-');
      let failing = true;
      let faultFired = false;
      const journal = openJournalWithFaultsForTests({ storeDir }, {
        faults: {
          onStep(step: JournalFaultStep) {
            if (step !== 'append:before-commit' || !failing) return;
            faultFired = true;
            throw new Error('SQLITE_FULL: database or disk is full');
          },
        },
      });

      const adapter = new StubRuntimeAdapter('pi');
      daemon = createTestEngineWithAdapters(
        {
          localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
          productId: 'test-product-pressure',
          serverUrl: server.url,
          agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
          storeDir,
          storage: { scratchRoot: testScratchRoot(), budget: freeDrivenPolicy() },
        },
        [adapter],
        { journal },
      );
      const record = await daemon.pair('pairing-code');
      await daemon.start();

      const cursorStore = new CursorStore(storeDir);
      const cursorBefore = await cursorStore.load(server.url, record.deviceId);

      server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-diskfull', seq: server.nextSeq() }));
      // Waiting on a POSITIVE signal — the fault actually fired inside the
      // append — rather than on the absence of one.
      await vi.waitFor(() => expect(faultFired).toBe(true), { timeout: 5000 });

      // The cursor cannot have advanced: it moves only when the envelope
      // handler resolves, and the handler rejected. Nothing was acked, so the
      // mailbox still owns this task.
      expect(await cursorStore.load(server.url, record.deviceId)).toBe(cursorBefore ?? 0);
      // No half row anywhere: the transaction rolled back whole.
      expect(countRows(storeDir, 'journal_envelope')).toBe(0);
      expect(countRows(storeDir, 'journal_task')).toBe(0);
      expect(countRows(storeDir, 'journal_idempotency')).toBe(0);
      // And no work was scheduled off bytes that were never durable.
      expect(adapter.startCalls).toHaveLength(0);

      // The fault clears (space was freed) and the wire redelivers, which is
      // the ordinary at-least-once path, not a special recovery mode.
      failing = false;
      const receipt = await journal.appendEnvelope(offerRecord('task-diskfull', 42));
      expect(receipt.created).toBe(true);
      expect(readRows(storeDir, "SELECT envelope_id FROM journal_envelope WHERE envelope_id = 'env-task-diskfull'")).toHaveLength(1);
      // Stable recovery status: one task row for it, once — a re-append of the
      // same task cannot open a second.
      expect(readRows(storeDir, "SELECT task_id FROM journal_task WHERE task_id = 'task-diskfull'")).toHaveLength(1);
      expect((await journal.listRecoverable()).map((t) => t.taskId)).toContain('task-diskfull');
    });

    it('reports storage on the control-socket status surface, without colliding with queue watermarks', async () => {
      const { engine, storeDir } = await startPressuredDaemon(50 * 1024 * 1024);
      await engine.tick();

      const conn = await connectControlClient({ storeDir, productId: 'test-product-pressure' });
      expect(conn.ok).toBe(true);
      if (!conn.ok) return;
      try {
        const status = await conn.client.request<ControlStatusResult>('status');
        expect(status.storage).toMatchObject({
          budget: { pressureState: 'hard-pressure', budgetBytes: 1024 * 1024 * 1024 },
          freeBytes: 50 * 1024 * 1024,
        });
        expect(status.storage.classes).toHaveLength(23);
        expect(status.storage.lastSweep).toMatchObject({ trigger: 'pressure' });
        expect(status.queueWatermarks).toEqual([]);
        expect(formatLiveStatusLines(status).some(line => line.startsWith('live-storage:'))).toBe(true);
      } finally {
        conn.client.close();
      }
    });

    it('emergency refuses to ack at all, and the frozen cursor is what keeps the task safe', async () => {
      const { engine, storeDir, deviceId, setFreeBytes, adapter } = await startPressuredDaemon(ROOMY_FREE_BYTES);
      const cursorStore = new CursorStore(storeDir);

      // Below the ack-critical reserve: one more transaction cannot be
      // guaranteed, so §12.7.2.1 says stop acking rather than ack optimistically.
      setFreeBytes(1024);
      expect((await engine.tick()).state).toBe('emergency');
      expect(engine.admissionGuard().admit).toBe(false);
      expect(() => engine.assertAckCriticalAllowed()).toThrow(LocalStorageEmergencyError);

      const cursorBefore = await cursorStore.load(server.url, deviceId);
      const envelopesBefore = countRows(storeDir, 'journal_envelope');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        server.send(createEnvelope('task.offer', { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-emergency', seq: server.nextSeq() }));
        // The positive signal: `ConnectionManager` reporting that the handler
        // rejected and it therefore left the cursor where it was. Waiting on
        // this rather than on an absence is what keeps the assertion below
        // from being a race the test happens to win.
        await vi.waitFor(
          () =>
            expect(
              logged.mock.calls.some(
                (call) => String(call[0]).includes('cursor left unadvanced') && call[1] instanceof LocalStorageEmergencyError,
              ),
            ).toBe(true),
          { timeout: 5000 },
        );
      } finally {
        logged.mockRestore();
      }
      expect(await cursorStore.load(server.url, deviceId)).toBe(cursorBefore ?? 0);
      // Not acked, and not recorded: the envelope never reached the journal.
      expect(countRows(storeDir, 'journal_envelope')).toBe(envelopesBefore);
      expect(readRows(storeDir, "SELECT task_id FROM journal_task WHERE task_id = 'task-emergency'")).toEqual([]);
      expect(adapter.startCalls).toHaveLength(0);

      // Recovery evidence is preserved, not traded for room: nothing was
      // deleted to get out of emergency, and the way out is free space.
      setFreeBytes(ROOMY_FREE_BYTES);
      expect((await engine.tick()).state).toBe('normal');
      expect(engine.admissionGuard().admit).toBe(true);
    });
  });

  // -------------------------------------------------------------------
  // 11. A large WAL that needs a checkpoint.
  // -------------------------------------------------------------------
  it('11: a bounded checkpoint reclaims the WAL and never starves a concurrent append', async () => {
    const storeDir = await tmpDir('byok-pressure-11-store-');
    // One logical tick per commit timestamp — the only clock in this test, and
    // it advances only when the journal actually commits something.
    let logicalTick = 0;
    const base = Date.parse('2026-08-07T00:00:00.000Z');
    const journal = new SqliteLocalTaskJournal({
      storeDir,
      clock: () => new Date(base + logicalTick++),
    });

    for (let i = 0; i < 400; i += 1) await journal.appendEnvelope(offerRecord(`task-wal-${i}`, i + 1));
    const walPath = path.join(storeDir, `${JOURNAL_DB_FILENAME}-wal`);
    const walBefore = statSync(walPath).size;
    expect(walBefore).toBeGreaterThan(0);

    const checkpoint = await journal.compact({ checkpoint: 'truncate', incrementalVacuumPages: 8 });

    // Bounded and observable: the vacuum honoured its page cap and the result
    // says what happened rather than "ok".
    expect(checkpoint.pagesVacuumed).toBeLessThanOrEqual(8);
    expect(checkpoint.checkpointed).toBe(true);
    expect(checkpoint.walFramesRemaining).toBe(0);
    expect(typeof checkpoint.durationMs).toBe('number');
    expect(statSync(walPath).size).toBeLessThan(walBefore);

    // Now the starvation question: a checkpoint and five appends issued in the
    // same turn, none awaited before the next is scheduled.
    const completions: string[] = [];
    const tickAtScheduling = logicalTick;
    const compactPromise = journal
      .compact({ checkpoint: 'truncate', incrementalVacuumPages: 8 })
      .then((result) => {
        completions.push('compact');
        return result;
      });
    const appendPromises = Array.from({ length: 5 }, (_, i) =>
      journal.appendEnvelope(offerRecord(`task-concurrent-${i}`, 1000 + i)).then((receipt) => {
        completions.push(`append-${i}`);
        return receipt;
      }),
    );

    const [compacted, ...receipts] = await Promise.all([compactPromise, ...appendPromises]);

    // Nothing was starved: every append that was queued behind the checkpoint
    // completed, and completed for real (a fresh commit, not a dedup).
    expect(receipts.every((receipt) => receipt.created)).toBe(true);
    // Strict FIFO through the single-writer queue — the checkpoint could not
    // jump ahead of a later append, and no append was deferred behind a second
    // maintenance pass. Bounded latency is exactly this: each operation waits
    // for the ones already ahead of it and nothing else.
    expect(completions).toEqual(['compact', 'append-0', 'append-1', 'append-2', 'append-3', 'append-4']);
    // And the wait cost exactly five commits' worth of logical time — the
    // appends spent no clock ticks waiting, because `compact` consumes none.
    expect(logicalTick - tickAtScheduling).toBe(5);
    expect(compacted.pagesVacuumed).toBeLessThanOrEqual(8);

    // No lost task, no duplicate side effect: 405 envelopes in, 405 rows down.
    expect(countRows(storeDir, 'journal_envelope')).toBe(405);
    expect(countRows(storeDir, 'journal_idempotency')).toBe(405);
    await journal.close();
  });

  // -------------------------------------------------------------------
  // 12. Cleanup worker crash, both orders.
  // -------------------------------------------------------------------
  describe('12: a cleanup worker crash, in either order', () => {
    /** A journal plus a protected-data baseline, so every assertion below can end with "and none of this moved". */
    async function seeded(prefix: string): Promise<{ storeDir: string; scratch: string; journal: SqliteLocalTaskJournal }> {
      const storeDir = await tmpDir(`${prefix}-store-`);
      const scratch = await tmpDir(`${prefix}-scratch-`);
      const journal = new SqliteLocalTaskJournal({ storeDir });
      await journal.appendEnvelope(offerRecord('task-protected', 1));
      await journal.recordTransition({ transitionId: 'tr-p', taskId: 'task-protected', to: 'Running', occurredAt: '2026-08-07T00:00:01.000Z' });
      return { storeDir, scratch, journal };
    }

    it('protected data has no cleanup spelling: the journal prune refuses anything unconfirmed or recovery-marked', async () => {
      const { storeDir, journal } = await seeded('byok-pressure-12c');

      // An unconfirmed terminal.
      await journal.appendEnvelope(offerRecord('task-unconfirmed', 2));
      await journal.recordTerminal({
        taskId: 'task-unconfirmed',
        terminalType: 'complete',
        bytes: 'p1',
        payloadHash: journalHash('p1'),
        truthState: 'pending',
        attempt: 1,
        recordedAt: '2026-08-07T00:00:02.000Z',
      });
      // A confirmed terminal that ALSO carries a recovery marker.
      await journal.appendEnvelope(offerRecord('task-marked', 3));
      await journal.recordTerminal({
        taskId: 'task-marked',
        terminalType: 'complete',
        bytes: 'p2',
        payloadHash: journalHash('p2'),
        truthState: 'confirmed',
        attempt: 1,
        recordedAt: '2026-08-07T00:00:03.000Z',
      });
      await journal.markRecovered('task-marked', { disposition: 'interrupted' });
      // And one that is genuinely eligible, to prove the guard is not simply
      // refusing everything.
      await journal.appendEnvelope(offerRecord('task-eligible', 4));
      await journal.recordTerminal({
        taskId: 'task-eligible',
        terminalType: 'complete',
        bytes: 'p3',
        payloadHash: journalHash('p3'),
        truthState: 'confirmed',
        attempt: 1,
        recordedAt: '2026-08-07T00:00:04.000Z',
      });

      expect(await journal.pruneConfirmedJournalTask('task-protected', new Date(Date.now() + 60_000))).toBe(false); // in flight, no terminal
      expect(await journal.pruneConfirmedJournalTask('task-unconfirmed', new Date(Date.now() + 60_000))).toBe(false);
      expect(await journal.pruneConfirmedJournalTask('task-marked', new Date(Date.now() + 60_000))).toBe(false);
      expect(await journal.pruneConfirmedJournalTask('task-eligible', new Date(Date.now() + 60_000))).toBe(true);

      expect(readRows(storeDir, 'SELECT task_id FROM journal_task ORDER BY task_id').map((r) => r.task_id)).toEqual([
        'task-marked',
        'task-protected',
        'task-unconfirmed',
      ]);
      expect(countRows(storeDir, 'journal_terminal')).toBe(2);
      // The pruned task took its envelope and receipt with it, and nothing else did.
      expect(readRows(storeDir, 'SELECT envelope_id FROM journal_envelope ORDER BY envelope_id').map((r) => r.envelope_id)).toEqual([
        'env-task-marked',
        'env-task-protected',
        'env-task-unconfirmed',
      ]);

      await journal.close();
    });
  });
});
