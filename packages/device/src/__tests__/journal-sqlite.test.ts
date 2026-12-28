/**
 * `SqliteLocalTaskJournal` unit suite (L-001).
 *
 * Every test here is about one of the four things the journal has to be true
 * for the mailbox cursor to be allowed to move: the multi-table write is
 * atomic, a replay is a no-op, a reopened database still knows everything it
 * committed, and an unreadable database is preserved rather than replaced.

 *
 * Every supported runtime has `node:sqlite` (#924). The fail-closed
 * construction on a runtime without it is covered by `journal-unavailable.test.ts`.
 */
import { promises as fs, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import {
  JournalCorruptError,
  JournalRecordTooLargeError,
  JournalUnavailableError,
  JournalUnknownTaskError,
  journalHash,
  type JournalIdentity,
  type ReceivedEnvelopeRecord,
} from '../daemon/journal/journal';
import {
  DEFAULT_JOURNAL_BUSY_TIMEOUT_MS,
  JOURNAL_DB_FILENAME,
  JOURNAL_QUARANTINE_DIRNAME,
  JournalHandleCleanupError,
  SqliteLocalTaskJournal,
  type JournalFaultStep,
  type JournalTestFaults,
  openJournalWithFaultsForTests,
  type SqliteLocalTaskJournalOptions,
} from '../daemon/journal/sqlite-journal';
import { TASK_ENVELOPE_ROWS } from '../daemon/journal/journal-store';
import { openJournalDatabase } from '@byok-sdk/store/sqlite';
import type { JournalOpenStep } from '../../../store/src/util/sqlite-support.js';

const IDENTITY: JournalIdentity = { tenantId: 'tenant-a', productId: 'test-product', deviceId: 'dev_1' };

function envelopeRecord(overrides: Partial<ReceivedEnvelopeRecord> = {}): ReceivedEnvelopeRecord {
  const bytes = overrides.bytes ?? JSON.stringify({ v: 1, id: 'env-1', type: 'task.offer', task_id: 'task-1' });
  return {
    identity: IDENTITY,
    envelopeId: 'env-1',
    taskId: 'task-1',
    seq: 1,
    bytes,
    bytesHash: journalHash(bytes),
    receivedAt: '2026-08-07T00:00:00.000Z',
    opensTask: true,
    ...overrides,
  };
}

/** Reads straight off the database file through its OWN connection — the tests never see the journal's private handle, so an assertion here is about what actually landed on disk. */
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

/** Throws once, at exactly one named step. Later passes through the same step proceed — so a test can inject a failure and then prove the NEXT attempt succeeds. */
function faultOnce(step: JournalFaultStep): { onStep(step: JournalFaultStep): void; fired: () => boolean } {
  let fired = false;
  return {
    onStep(current) {
      if (current !== step || fired) return;
      fired = true;
      throw new Error(`injected fault at ${step}`);
    },
    fired: () => fired,
  };
}

const OPEN_STEPS: readonly JournalOpenStep[] = [
  'after-open',
  'after-auto-vacuum',
  'after-wal',
  'after-foreign-keys',
  'after-synchronous',
  'after-header-read',
];

describe('SqliteLocalTaskJournal', () => {
  const dirs: string[] = [];
  const open: SqliteLocalTaskJournal[] = [];

  async function tmpStore(prefix = 'byok-journal-'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  function build(storeDir: string, options: Partial<SqliteLocalTaskJournalOptions> & JournalTestFaults = {}): SqliteLocalTaskJournal {
    const { faults, openFaults, ...rest } = options;
    const journal = openJournalWithFaultsForTests({ storeDir, ...rest }, {
      ...(faults === undefined ? {} : { faults }),
      ...(openFaults === undefined ? {} : { openFaults }),
    });
    open.push(journal);
    return journal;
  }

  afterEach(async () => {
    for (const journal of open.splice(0)) {
      await journal.close().catch(() => undefined);
    }
    for (const dir of dirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  describe('stored task cancellation', () => {
    it('returns original cancellation bytes and hash after reopen, ignoring other task envelopes', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      await expect(journal.readTaskCancellation('task-1', IDENTITY, 1)).resolves.toBeUndefined();
      const bytes = JSON.stringify({ v: 1, id: 'cancel-1', type: 'task.cancel', task_id: 'task-1' });
      const later = JSON.stringify({ v: 1, id: 'cancel-later', type: 'task.cancel', task_id: 'task-1' });
      await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-later', seq: 4, bytes: later, bytesHash: journalHash(later), opensTask: false }));
      await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-1', seq: 2, bytes, bytesHash: journalHash(bytes), opensTask: false }));
      const otherBytes = JSON.stringify({ v: 1, id: 'cancel-2', type: 'task.cancel', task_id: 'task-2' });
      await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-2', taskId: 'task-2', seq: 3, bytes: otherBytes, bytesHash: journalHash(otherBytes), opensTask: false }));
      await journal.close();
      const reopened = build(storeDir);
      await expect(reopened.readTaskCancellation('task-1', IDENTITY, 1)).resolves.toEqual({ identity: IDENTITY, bytes, bytesHash: journalHash(bytes) });
      await expect(reopened.readTaskCancellation('task-1', IDENTITY, 2)).resolves.toEqual({ identity: IDENTITY, bytes: later, bytesHash: journalHash(later) });
      await expect(reopened.readTaskCancellation('task-1', IDENTITY, 4)).resolves.toBeUndefined();
      await expect(reopened.readTaskCancellation('unknown', IDENTITY, 1)).resolves.toBeUndefined();
      expect((await reopened.readTask('task-1', IDENTITY))?.localState).toBe('received');
      expect(await reopened.listPendingTerminals(IDENTITY)).toEqual([]);
    });

    it.each(['changed-type', 'invalid-json', 'after-valid-cancel'] as const)('refuses corrupt stored cancellation candidates: %s', async (kind) => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      const bytes = JSON.stringify({ v: 1, id: 'cancel-corrupt', type: 'task.cancel', task_id: 'task-1' });
      if (kind === 'after-valid-cancel') {
        const first = JSON.stringify({ v: 1, id: 'cancel-first', type: 'task.cancel', task_id: 'task-1' });
        await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-first', seq: 2, bytes: first, bytesHash: journalHash(first), opensTask: false }));
      }
      await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-corrupt', seq: 3, bytes, bytesHash: journalHash(bytes), opensTask: false }));
      const corrupted = kind === 'invalid-json' ? '{' : bytes.replace('task.cancel', 'task.started');
      const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), DEFAULT_JOURNAL_BUSY_TIMEOUT_MS);
      try {
        db.prepare('UPDATE journal_envelope SET bytes = ? WHERE envelope_id = ?').run(corrupted, 'cancel-corrupt');
      } finally {
        db.close();
      }
      await expect(journal.readTaskCancellation('task-1', IDENTITY, 1)).rejects.toMatchObject({ name: 'JournalIntegrityError', cause: expect.objectContaining({ message: expect.stringContaining('durable cancellation candidate bytes/hash mismatch') }) });
      expect(readRows(storeDir, "SELECT bytes_hash FROM journal_envelope WHERE envelope_id = 'cancel-corrupt'"))
        .toEqual([{ bytes_hash: journalHash(bytes) }]);
      expect((await journal.readTask('task-1', IDENTITY))?.localState).toBe('received');
      expect(await journal.listPendingTerminals(IDENTITY)).toEqual([]);
    });

    it('uses the task index for cancellation reads', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await expect(journal.readTaskCancellation('task-1', IDENTITY, 0)).resolves.toBeUndefined();
      // Plan the statement the journal's store prepares, not a copy of its text.
      const plan = readRows(storeDir, `EXPLAIN QUERY PLAN ${TASK_ENVELOPE_ROWS}`).map((row) => String(row.detail));
      expect(plan.join('\n')).toMatch(/SEARCH journal_envelope USING INDEX journal_envelope_task \(task_id=\?\)/);
    });

    it.each(['tenantId', 'productId', 'deviceId'] as const)('refuses a cancellation read with another %s', async (field) => {
      const journal = build(await tmpStore());
      const bytes = JSON.stringify({ v: 1, id: 'cancel-1', type: 'task.cancel', task_id: 'task-1' });
      await journal.appendEnvelope(envelopeRecord({ envelopeId: 'cancel-1', bytes, bytesHash: journalHash(bytes), opensTask: false }));
      await expect(journal.readTaskCancellation('task-1', { ...IDENTITY, [field]: 'other' }, 1)).rejects.toMatchObject({ name: 'JournalIntegrityError', cause: expect.objectContaining({ message: expect.stringContaining('journal enrollment identity mismatch') }) });
    });
  });

  describe('durability settings', () => {
    it.each(OPEN_STEPS)('closes the native handle when initialization fails at %s', async (step) => {
      const storeDir = await tmpStore(`byok-journal-open-fault-${step}-`);
      expect(() =>
        openJournalWithFaultsForTests({ storeDir }, {
          openFaults: {
            onStep(current) {
              if (current === step) throw new Error(`injected open fault at ${step}`);
            },
          },
        }),
      ).toThrow(`injected open fault at ${step}`);

      // On Windows this reopen would fail if quarantine tried to rename an
      // open DB/WAL/SHM. On every host it proves ownership was returned before
      // the constructor published a normal JournalCorruptError path.
      build(storeDir);
    });

    it('preserves a typed barrier failure and does not quarantine when handle cleanup cannot be proven', async () => {
      const storeDir = await tmpStore('byok-journal-open-cleanup-failure-');
      expect(() =>
        openJournalWithFaultsForTests({ storeDir }, {
          openFaults: {
            onStep(step) {
              if (step === 'after-open') throw new Error('injected post-open failure');
            },
            close(db) {
              db.close();
              throw new Error('injected close-report failure');
            },
          },
        }),
      ).toThrow(JournalHandleCleanupError);
      await expect(fs.stat(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('applies the four §12.7.2 pragmas in an order that makes each of them real', async () => {
      const storeDir = await tmpStore();
      build(storeDir);

      const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), 1_000);
      try {
        // WAL is persisted in the file header, so a fresh connection observing
        // it proves the journal set it on the DATABASE, not just on its own
        // handle.
        expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
        // `auto_vacuum` is likewise persistent, and only settable before any
        // table exists — observing INCREMENTAL (2) here is what proves
        // `compact()`'s incremental_vacuum is not a no-op that reports success.
        expect((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(2);
        // These two are per-connection, so this asserts what `openJournalDatabase`
        // does for every connection it hands out — the journal's included.
        expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
        expect((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2); // FULL
      } finally {
        db.close();
      }
    });

    it('creates journal tables and drops producerless GC tables', async () => {
      const storeDir = await tmpStore();
      build(storeDir);

      const tables = readRows(storeDir, "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
        .map((row) => row.name as string)
        .filter((name) => !name.startsWith('sqlite_'));

      expect(tables).toEqual([
        'journal_envelope',
        'journal_idempotency',
        'journal_task',
        'journal_terminal',
        'journal_transition',
      ]);
    });
  });

  describe('appendEnvelope', () => {
    it('commits the envelope, the task record, and the receipt as one unit', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);

      const receipt = await journal.appendEnvelope(envelopeRecord());

      expect(receipt.created).toBe(true);
      expect(receipt.seq).toBe(1);
      expect(countRows(storeDir, 'journal_envelope')).toBe(1);
      expect(countRows(storeDir, 'journal_task')).toBe(1);
      expect(countRows(storeDir, 'journal_idempotency')).toBe(1);
    });

    it('is idempotent by envelope id: a redelivery returns the ORIGINAL receipt and writes nothing', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);

      const first = await journal.appendEnvelope(envelopeRecord());
      const replay = await journal.appendEnvelope(envelopeRecord());

      expect(replay.created).toBe(false);
      // Same commit instant, not "now" — the caller is being told about the
      // original durable write, not a new one.
      expect(replay.committedAt).toBe(first.committedAt);
      expect(replay.bytesHash).toBe(first.bytesHash);
      expect(countRows(storeDir, 'journal_envelope')).toBe(1);
      expect(countRows(storeDir, 'journal_idempotency')).toBe(1);
    });

    it('rolls the WHOLE transaction back when a later table fails, leaving no half-row behind', async () => {
      const storeDir = await tmpStore();
      // Fires after the envelope row is inserted and before the task row — the
      // exact window a non-transactional implementation would leave an
      // envelope with no task record in.
      const fault = faultOnce('append:after-envelope');
      const journal = build(storeDir, { faults: fault });

      await expect(journal.appendEnvelope(envelopeRecord())).rejects.toThrow(/injected fault/);
      expect(fault.fired()).toBe(true);

      expect(countRows(storeDir, 'journal_envelope')).toBe(0);
      expect(countRows(storeDir, 'journal_task')).toBe(0);
      expect(countRows(storeDir, 'journal_idempotency')).toBe(0);

      // And the rollback left a usable database, not a wedged one: the retry
      // that a redelivery would bring is a clean first append.
      const retry = await journal.appendEnvelope(envelopeRecord());
      expect(retry.created).toBe(true);
      expect(countRows(storeDir, 'journal_envelope')).toBe(1);
    });

    it('leaves no half-row across a reopen either — the rollback is on disk, not just in memory', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir, { faults: faultOnce('append:after-receipt') });

      await expect(journal.appendEnvelope(envelopeRecord())).rejects.toThrow(/injected fault/);
      await journal.close();

      const reopened = build(storeDir);
      expect(await reopened.listRecoverable()).toEqual([]);
      expect(countRows(storeDir, 'journal_envelope')).toBe(0);
    });

    it('refuses an oversized record instead of truncating it', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir, { maxRecordBytes: 512 });

      // An envelope record may reach the sealed envelope floor (#654), so this one is above it.
      const huge = 'x'.repeat(512 * 1024);
      await expect(
        journal.appendEnvelope(envelopeRecord({ bytes: huge, bytesHash: journalHash(huge) })),
      ).rejects.toBeInstanceOf(JournalRecordTooLargeError);
      expect(countRows(storeDir, 'journal_envelope')).toBe(0);
    });

    it('refuses a task-opening envelope with no task identity', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);

      const record = envelopeRecord();
      const { taskId: _dropped, ...withoutTaskId } = record;
      await expect(journal.appendEnvelope(withoutTaskId as ReceivedEnvelopeRecord)).rejects.toThrow(/opensTask/);
    });

    it('refuses an envelope whose bytes name another task id, writing no row', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      const bytes = JSON.stringify({ v: 1, id: 'env-1', type: 'task.offer', task_id: 'task-B' });

      await expect(journal.appendEnvelope(envelopeRecord({ taskId: 'task-A', bytes, bytesHash: journalHash(bytes) })))
        .rejects.toBeInstanceOf(TypeError);
      for (const table of ['journal_envelope', 'journal_task', 'journal_idempotency']) expect(countRows(storeDir, table)).toBe(0);
    });

    it('refuses bytes that are not JSON before its transaction begins', async () => {
      const storeDir = await tmpStore();
      const steps: JournalFaultStep[] = [];
      const journal = build(storeDir, { faults: { onStep: (step) => { steps.push(step); } } });

      await expect(journal.appendEnvelope(envelopeRecord({ bytes: 'not json', bytesHash: journalHash('not json') })))
        .rejects.toBeInstanceOf(TypeError);
      expect(steps).toEqual([]);
      for (const table of ['journal_envelope', 'journal_task', 'journal_idempotency']) expect(countRows(storeDir, table)).toBe(0);
    });

    it('refuses bytes that are not a string, writing no row', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      const bytes = Buffer.from(JSON.stringify({ v: 1, id: 'env-1', type: 'task.offer', task_id: 'task-1' }));

      await expect(journal.appendEnvelope(envelopeRecord({ bytes: bytes as unknown as string })))
        .rejects.toBeInstanceOf(TypeError);
      for (const table of ['journal_envelope', 'journal_task', 'journal_idempotency']) expect(countRows(storeDir, table)).toBe(0);
    });

    it('writes the task id it checked when the caller changes the record before the append runs', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      const record = envelopeRecord({ taskId: 'task-1' });

      const appended = journal.appendEnvelope(record);
      (record as { taskId?: string }).taskId = 'task-B';
      await appended;
      for (const table of ['journal_envelope', 'journal_task', 'journal_idempotency']) {
        expect(readRows(storeDir, `SELECT task_id FROM ${table}`)).toEqual([{ task_id: 'task-1' }]);
      }
    });
  });

  describe('restart', () => {
    // A released 0.43.0 journal in rollback-journal mode, reshaped into each refused format.
    it.each([
      ['a hash-only terminal table', 'ALTER TABLE journal_terminal DROP COLUMN bytes'],
      ['an envelope table from before #826', 'ALTER TABLE journal_envelope DROP COLUMN withheld_bytes'],
      ['a table this build does not have', 'CREATE TABLE local_storage_usage (category TEXT PRIMARY KEY)'],
      // `_` is a LIKE wildcard, so NOT LIKE 'sqlite_%' would not see this table (#2318).
      ['a user table named like an SQLite one', 'CREATE TABLE sqliteX_notes (v TEXT)'],
      // A Host's own index, trigger or view in the journal file (#2356).
      ['a Host index', 'CREATE INDEX host_terminal_state ON journal_terminal (truth_state)'],
      ['a Host trigger', 'CREATE TRIGGER host_task_audit AFTER INSERT ON journal_task BEGIN SELECT 1; END'],
      ['a Host view', 'CREATE VIEW host_tasks AS SELECT task_id FROM journal_task'],
      // An index this build creates that is missing, or whose definition differs (#2356).
      ['a journal without one of its indexes', 'DROP INDEX journal_envelope_seq'],
      ['a journal without the task index', 'DROP INDEX journal_envelope_task'],
      ['a journal index with another definition', 'DROP INDEX journal_terminal_retention; CREATE INDEX journal_terminal_retention ON journal_terminal (updated_at)'],
    ])('refuses %s before any write, leaving the file and its directory unchanged', async (_label, reshape) => {
      const storeDir = await tmpStore();
      const dbPath = path.join(storeDir, JOURNAL_DB_FILENAME);
      await fs.copyFile(new URL('../../../../scripts/release/fixtures/stores/0.43.0/daemon-store/daemon.db', import.meta.url), dbPath);
      const fixture = new DatabaseSync(dbPath);
      fixture.exec(reshape);
      fixture.close();
      const before = createHash('sha256').update(await fs.readFile(dbPath)).digest('hex');
      expect(() => build(storeDir)).toThrow(JournalUnavailableError);
      expect(createHash('sha256').update(await fs.readFile(dbPath)).digest('hex')).toBe(before);
      expect(await fs.readdir(storeDir)).toEqual([JOURNAL_DB_FILENAME]);
    });

    it('refuses a file whose only table is named like an SQLite one before any write (#2318)', async () => {
      const storeDir = await tmpStore();
      const dbPath = path.join(storeDir, JOURNAL_DB_FILENAME);
      const fixture = new DatabaseSync(dbPath);
      fixture.exec('CREATE TABLE sqliteX_notes (v TEXT)');
      fixture.close();
      const before = createHash('sha256').update(await fs.readFile(dbPath)).digest('hex');
      expect(() => build(storeDir)).toThrow(JournalUnavailableError);
      expect(createHash('sha256').update(await fs.readFile(dbPath)).digest('hex')).toBe(before);
      expect(await fs.readdir(storeDir)).toEqual([JOURNAL_DB_FILENAME]);
    });

    // A file the read-only check cannot open (here, no read permission) is not corruption.
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses a journal it cannot open read-only without quarantining it', async () => {
      const storeDir = await tmpStore();
      const dbPath = path.join(storeDir, JOURNAL_DB_FILENAME);
      await fs.copyFile(new URL('../../../../scripts/release/fixtures/stores/0.43.0/daemon-store/daemon.db', import.meta.url), dbPath);
      await fs.chmod(dbPath, 0o000);
      expect(() => build(storeDir)).toThrow(JournalUnavailableError);
      expect(await fs.readdir(storeDir)).toEqual([JOURNAL_DB_FILENAME]);
      await fs.chmod(dbPath, 0o600);
    });

    it('checkpoints a new journal so its main file holds the format at once', async () => {
      const storeDir = await tmpStore();
      build(storeDir);
      const url = pathToFileURL(path.join(storeDir, JOURNAL_DB_FILENAME));
      url.searchParams.set('immutable', '1');
      const main = new DatabaseSync(url, { readOnly: true });
      try {
        expect(main.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'journal_envelope'").get()).toEqual({ n: 1 });
      } finally {
        main.close();
      }
      // The checkpoint runs after the schema transaction commits, and leaves nothing in the WAL.
      expect((await fs.stat(`${path.join(storeDir, JOURNAL_DB_FILENAME)}-wal`)).size).toBe(0);
    });

    it('recovers everything it committed after a clean close and reopen', async () => {
      const storeDir = await tmpStore();
      const first = build(storeDir);
      await first.appendEnvelope(envelopeRecord());
      await first.recordAdmission({ taskId: 'task-1', admitted: true, claimedRuntime: 'claude', decidedAt: '2026-08-07T00:00:01.000Z' });
      await first.close();

      const second = build(storeDir);
      const recoverable = await second.listRecoverable();

      expect(recoverable).toHaveLength(1);
      expect(recoverable[0]).toMatchObject({ taskId: 'task-1', envelopeId: 'env-1', seq: 1, localState: 'admitted', claimedRuntime: 'claude' });
      expect(recoverable[0]?.identity).toEqual(IDENTITY);
    });

    it('tolerates a second close — the daemon shutdown sequence is documented idempotent', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());

      await journal.close();
      // Not `JournalClosedError`: closing an already-closed journal is the one
      // operation whose postcondition already holds, and `runShutdownSequence`
      // is allowed to run twice.
      await expect(journal.close()).resolves.toBeUndefined();
    });

    it('recovers everything it committed when the instance is DROPPED with no close at all', async () => {
      const storeDir = await tmpStore();
      // Deliberately not registered for teardown-close: the point is a process
      // that died holding this handle, so nothing here gets to run a shutdown
      // path. `synchronous=FULL` is what makes the committed rows survive that.
      const abandoned = new SqliteLocalTaskJournal({ storeDir });
      await abandoned.appendEnvelope(envelopeRecord());
      await abandoned.recordTransition({ transitionId: 'tr-1', taskId: 'task-1', to: 'Running', occurredAt: '2026-08-07T00:00:02.000Z' });

      const reopened = build(storeDir);
      const recoverable = await reopened.listRecoverable();

      expect(recoverable).toHaveLength(1);
      expect(recoverable[0]?.localState).toBe('Running');
      expect(countRows(storeDir, 'journal_transition')).toBe(1);
    });
  });

  describe('idempotency beyond the envelope', () => {
    it('records a transition once per transition id, and never drags local state backwards on a replay', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());

      await journal.recordTransition({ transitionId: 'tr-1', taskId: 'task-1', to: 'Claimed', occurredAt: '2026-08-07T00:00:01.000Z' });
      await journal.recordTransition({ transitionId: 'tr-2', taskId: 'task-1', from: 'Claimed', to: 'Running', occurredAt: '2026-08-07T00:00:02.000Z' });
      // The replay: an old transition arriving again (recovery re-walking a
      // stored sequence, or a redelivered envelope driving the same move).
      await journal.recordTransition({ transitionId: 'tr-1', taskId: 'task-1', to: 'Claimed', occurredAt: '2026-08-07T00:00:03.000Z' });

      expect(countRows(storeDir, 'journal_transition')).toBe(2);
      expect((await journal.listRecoverable())[0]?.localState).toBe('Running');
    });

    it.each(['complete', 'failed'] as const)('preserves committed %s task state when a new transition arrives late', async (terminalType) => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      const recordedAt = '2026-08-07T00:00:05.000Z';
      await journal.recordTerminal({
        taskId: 'task-1', terminalType, bytes: 'committed-terminal',
        payloadHash: journalHash('committed-terminal'), truthState: 'pending',
        attempt: 1, recordedAt,
      });
      const terminalBefore = readRows(storeDir, 'SELECT * FROM journal_terminal');

      // A distinct transition id exercises a late first write, not duplicate replay.
      await journal.recordTransition({
        transitionId: 'tr-late', taskId: 'task-1', from: 'Claimed', to: 'Running',
        occurredAt: '2026-08-07T00:00:06.000Z',
      });

      expect(readRows(storeDir, 'SELECT local_state, updated_at FROM journal_task')).toEqual([
        { local_state: `terminal:${terminalType}`, updated_at: recordedAt },
      ]);
      expect(readRows(storeDir, 'SELECT transition_id, task_id, to_state FROM journal_transition')).toEqual([
        { transition_id: 'tr-late', task_id: 'task-1', to_state: 'Running' },
      ]);
      expect(readRows(storeDir, 'SELECT * FROM journal_terminal')).toEqual(terminalBefore);
      expect(await journal.listRecoverable()).toEqual([]);
    });

    it('keeps the FIRST terminal and folds a same-hash retry into retry state only', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());

      await journal.recordTerminal({
        taskId: 'task-1',
        terminalType: 'complete',
        bytes: 'first',
        payloadHash: journalHash('first'),
        truthState: 'pending',
        attempt: 1,
        recordedAt: '2026-08-07T00:00:05.000Z',
      });
      await journal.recordTerminal({
        taskId: 'task-1',
        terminalType: 'complete',
        bytes: 'first',
        payloadHash: journalHash('first'),
        truthState: 'confirmed',
        attempt: 2,
        recordedAt: '2026-08-07T00:00:06.000Z',
      });
      // A DIFFERENT terminal for a task that already has one: first fact wins,
      // exactly as the cloud's own receipt does.
      await journal.recordTerminal({
        taskId: 'task-1',
        terminalType: 'failed',
        bytes: 'second',
        payloadHash: journalHash('second'),
        truthState: 'pending',
        attempt: 1,
        recordedAt: '2026-08-07T00:00:07.000Z',
      });

      const [terminal] = readRows(storeDir, 'SELECT * FROM journal_terminal');
      expect(countRows(storeDir, 'journal_terminal')).toBe(1);
      expect(terminal?.terminal_type).toBe('complete');
      expect(terminal?.payload_hash).toBe(journalHash('first'));
      expect(terminal?.truth_state).toBe('confirmed');
      expect(Number(terminal?.attempt)).toBe(2);
      // A task with a terminal is no longer "in the middle of something".
      expect(await journal.listRecoverable()).toEqual([]);
    });

    it('refuses a transition or terminal for a task it has no row for', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);

      await expect(
        journal.recordTransition({ transitionId: 'tr-x', taskId: 'ghost', to: 'Running', occurredAt: '2026-08-07T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(JournalUnknownTaskError);
      await expect(
        journal.recordTerminal({ taskId: 'ghost', terminalType: 'complete', bytes: 'x', payloadHash: journalHash('x'), truthState: 'pending', attempt: 1, recordedAt: '2026-08-07T00:00:00.000Z' }),
      ).rejects.toBeInstanceOf(JournalUnknownTaskError);
    });

    it('rejects terminal bytes whose hash does not bind the supplied payload', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());

      await expect(journal.recordTerminal({
        taskId: 'task-1', terminalType: 'complete', bytes: 'canonical-terminal',
        payloadHash: journalHash('different-terminal'), truthState: 'pending', attempt: 1,
        recordedAt: '2026-08-07T00:00:00.000Z',
      })).rejects.toThrow('terminal bytes do not match their canonical hash');
      expect(countRows(storeDir, 'journal_terminal')).toBe(0);
    });

    it('refuses corrupted durable terminal bytes rather than replaying a different payload', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      await journal.recordTerminal({
        taskId: 'task-1', terminalType: 'complete', bytes: 'canonical-terminal',
        payloadHash: journalHash('canonical-terminal'), truthState: 'pending', attempt: 1,
        recordedAt: '2026-08-07T00:00:00.000Z',
      });
      const db = openJournalDatabase(path.join(storeDir, JOURNAL_DB_FILENAME), DEFAULT_JOURNAL_BUSY_TIMEOUT_MS);
      try {
        db.prepare("UPDATE journal_terminal SET bytes = 'corrupted-terminal' WHERE task_id = 'task-1'").run();
      } finally {
        db.close();
      }

      await expect(journal.listPendingTerminals(IDENTITY)).rejects.toThrow('durable terminal bytes/hash mismatch');
    });

    it('requires the exact enrollment identity for reads and pending terminal replay', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      await journal.recordTerminal({
        taskId: 'task-1', terminalType: 'complete', bytes: 'canonical-terminal',
        payloadHash: journalHash('canonical-terminal'), truthState: 'pending', attempt: 1,
        recordedAt: '2026-08-07T00:00:00.000Z',
      });
      const secondBytes = JSON.stringify({ v: 1, id: 'env-2', type: 'task.offer', task_id: 'task-2' });
      await journal.appendEnvelope(envelopeRecord({ taskId: 'task-2', envelopeId: 'env-2', seq: 2, bytes: secondBytes, bytesHash: journalHash(secondBytes) }));
      await journal.recordAdmission({ taskId: 'task-2', admitted: true, claimedRuntime: 'pi', decidedAt: '2026-08-07T00:00:00.000Z' });
      const wrongIdentity: JournalIdentity = { ...IDENTITY, deviceId: 'dev_other' };

      await expect(journal.readTask('task-1', wrongIdentity)).rejects.toThrow('journal enrollment identity mismatch');
      await expect(journal.listRecoveryTasks(wrongIdentity)).rejects.toThrow('journal enrollment identity mismatch');
      await expect(journal.listPendingTerminals(wrongIdentity)).rejects.toThrow('journal enrollment identity mismatch');
    });

    it('leaves an offer that an earlier enrollment received and never claimed out of recovery', async () => {
      const journal = build(await tmpStore());
      await journal.appendEnvelope(envelopeRecord());
      const repaired: JournalIdentity = { ...IDENTITY, deviceId: 'dev_other' };
      await expect(journal.listRecoveryTasks(repaired)).resolves.toEqual([]);
      await expect(journal.listRecoveryTasks(IDENTITY)).resolves.toHaveLength(1);
      await journal.recordAdmission({ taskId: 'task-1', admitted: true, claimedRuntime: 'pi', decidedAt: '2026-08-07T00:00:00.000Z' });
      await expect(journal.listRecoveryTasks(repaired)).rejects.toThrow('journal enrollment identity mismatch');
    });

    it('confirms the exact terminal idempotently and rejects a mismatched acknowledgement', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      const bytes = 'canonical-terminal';
      const payloadHash = journalHash(bytes);
      await journal.appendEnvelope(envelopeRecord());
      await journal.recordTerminal({
        taskId: 'task-1', terminalType: 'complete', bytes, payloadHash,
        truthState: 'pending', attempt: 1, recordedAt: '2026-08-07T00:00:00.000Z',
      });

      await expect(journal.confirmTerminal('task-1', journalHash('wrong-terminal'))).rejects.toThrow('terminal acknowledgement does not match durable terminal');
      await journal.confirmTerminal('task-1', payloadHash);
      await journal.confirmTerminal('task-1', payloadHash);
      expect(await journal.listPendingTerminals(IDENTITY)).toEqual([]);
      expect(readRows(storeDir, "SELECT truth_state FROM journal_terminal WHERE task_id = 'task-1'")[0]?.truth_state).toBe('confirmed');
    });
  });

  describe('replacing a refused terminal (#654 §77b)', () => {
    const terminal = (bytes: string, terminalType: 'complete' | 'failed' = 'complete', recordedAt = '2026-08-07T00:00:05.000Z') => ({
      taskId: 'task-1', terminalType, bytes, payloadHash: journalHash(bytes), truthState: 'pending' as const, attempt: 1, recordedAt,
    });
    const refused = terminal('refused-terminal');
    const replacement = terminal('replacement-terminal', 'failed', '2026-08-07T00:00:09.000Z');

    async function refusedJournal(options: Partial<SqliteLocalTaskJournalOptions> & JournalTestFaults = {}) {
      const storeDir = await tmpStore();
      const journal = build(storeDir, options);
      await journal.appendEnvelope(envelopeRecord());
      await journal.recordTerminal(refused);
      await journal.rejectTerminal('task-1', refused.payloadHash, 'payload_invalid');
      return { storeDir, journal };
    }

    it('makes the replacement the pending terminal, and keeps the refused hash as a transition', async () => {
      const { storeDir, journal } = await refusedJournal();
      await journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement);

      expect(await journal.listPendingTerminals(IDENTITY)).toEqual([{
        taskId: 'task-1', terminalType: 'failed', bytes: 'replacement-terminal', payloadHash: replacement.payloadHash,
        truthState: 'pending', attempt: 1, recordedAt: refused.recordedAt,
      }]);
      expect(readRows(storeDir, 'SELECT local_state FROM journal_task')).toEqual([{ local_state: 'terminal:failed' }]);
      expect(readRows(storeDir, 'SELECT transition_id, from_state, to_state, detail FROM journal_transition')).toEqual([{
        transition_id: `terminal-replaced:task-1:${refused.payloadHash}`, from_state: 'terminal:complete', to_state: 'terminal:failed',
        detail: `refused ${refused.payloadHash}: payload_invalid`,
      }]);
      await journal.confirmTerminal('task-1', replacement.payloadHash);
      expect(await journal.listPendingTerminals(IDENTITY)).toEqual([]);
    });

    it('ignores a late disposition of the refused bytes, and repeats of the same replacement', async () => {
      const { storeDir, journal } = await refusedJournal();
      await journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement);
      await journal.rejectTerminal('task-1', refused.payloadHash, 'payload_invalid');
      await journal.confirmTerminal('task-1', refused.payloadHash);
      await journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement);

      expect((await journal.listPendingTerminals(IDENTITY)).map((row) => [row.payloadHash, row.truthState])).toEqual([[replacement.payloadHash, 'pending']]);
      expect(countRows(storeDir, 'journal_transition')).toBe(1);
      await expect(journal.confirmTerminal('task-1', journalHash('never-recorded'))).rejects.toThrow('terminal acknowledgement does not match durable terminal');
    });

    it('refuses a second, different replacement once the first is current', async () => {
      const { journal } = await refusedJournal();
      await journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement);
      await expect(journal.replaceRefusedTerminal('task-1', refused.payloadHash, terminal('another-replacement', 'failed')))
        .rejects.toThrow('terminal replacement does not match a refused durable terminal');
      expect((await journal.listPendingTerminals(IDENTITY))[0]?.bytes).toBe('replacement-terminal');
    });

    it.each([
      ['a pending terminal', async (journal: SqliteLocalTaskJournal) => { await journal.recordTerminal(refused); }],
      ['a confirmed terminal', async (journal: SqliteLocalTaskJournal) => {
        await journal.recordTerminal(refused);
        await journal.confirmTerminal('task-1', refused.payloadHash);
      }],
      ['a task with no terminal', async () => {}],
    ] as const)('refuses to replace %s', async (_label, setup) => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      await setup(journal);
      const before = readRows(storeDir, 'SELECT * FROM journal_terminal');
      await expect(journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement))
        .rejects.toThrow('terminal replacement does not match a refused durable terminal');
      expect(readRows(storeDir, 'SELECT * FROM journal_terminal')).toEqual(before);
      expect(countRows(storeDir, 'journal_transition')).toBe(0);
    });

    it('refuses a replacement that names another refused hash, or whose bytes do not match their hash', async () => {
      const { journal } = await refusedJournal();
      await expect(journal.replaceRefusedTerminal('task-1', journalHash('other'), replacement))
        .rejects.toThrow('terminal replacement does not match a refused durable terminal');
      await expect(journal.replaceRefusedTerminal('task-1', refused.payloadHash, { ...replacement, payloadHash: journalHash('not-these-bytes') }))
        .rejects.toThrow('terminal bytes do not match their canonical hash');
      expect((await journal.listPendingTerminals(IDENTITY))[0]).toMatchObject({ bytes: 'refused-terminal', truthState: 'failed' });
    });

    it('commits the replacement and its transition together, on neither side of a failed transaction', async () => {
      const { storeDir, journal } = await refusedJournal({ faults: faultOnce('replace:before-commit') });
      await expect(journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement)).rejects.toThrow('injected fault at replace:before-commit');
      expect(readRows(storeDir, 'SELECT bytes, truth_state FROM journal_terminal')).toEqual([{ bytes: 'refused-terminal', truth_state: 'failed' }]);
      expect(countRows(storeDir, 'journal_transition')).toBe(0);
      await journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement);
      expect(readRows(storeDir, 'SELECT bytes, truth_state FROM journal_terminal')).toEqual([{ bytes: 'replacement-terminal', truth_state: 'pending' }]);
    });

    it('keeps the replacement after a post-commit failure, and a reopened journal replays it', async () => {
      const { storeDir, journal } = await refusedJournal({ faults: faultOnce('replace:after-commit') });
      await expect(journal.replaceRefusedTerminal('task-1', refused.payloadHash, replacement)).rejects.toThrow('injected fault at replace:after-commit');
      await journal.close();
      const reopened = build(storeDir);
      expect((await reopened.listPendingTerminals(IDENTITY)).map((row) => [row.bytes, row.truthState])).toEqual([['replacement-terminal', 'pending']]);
    });
  });

  describe('recovery markers', () => {
    it('commits an interruption marker and its terminal together, on neither side of a failed transaction', async () => {
      const storeDir = await tmpStore('byok-journal-recovery-before-commit-');
      const journal = build(storeDir, { faults: faultOnce('recovery:before-commit') });
      await journal.appendEnvelope(envelopeRecord());
      const bytes = 'interrupted-terminal';

      await expect(journal.recordTerminal({
        taskId: 'task-1', terminalType: 'failed', bytes, payloadHash: journalHash(bytes),
        truthState: 'pending', attempt: 1, recordedAt: '2026-08-07T00:01:00.000Z',
        recovery: { disposition: 'interrupted', reason: 'daemon_interrupted' },
      })).rejects.toThrow('injected fault at recovery:before-commit');
      expect(countRows(storeDir, 'journal_terminal')).toBe(0);
      expect(readRows(storeDir, "SELECT recovery_marker FROM journal_task WHERE task_id = 'task-1'")[0]?.recovery_marker).toBeNull();
    });

    it('keeps both the interruption marker and original terminal after a post-commit failure', async () => {
      const storeDir = await tmpStore('byok-journal-recovery-after-commit-');
      const journal = build(storeDir, { faults: faultOnce('recovery:after-commit') });
      await journal.appendEnvelope(envelopeRecord());
      const bytes = 'interrupted-terminal';

      await expect(journal.recordTerminal({
        taskId: 'task-1', terminalType: 'failed', bytes, payloadHash: journalHash(bytes),
        truthState: 'pending', attempt: 1, recordedAt: '2026-08-07T00:01:00.000Z',
        recovery: { disposition: 'interrupted', reason: 'daemon_interrupted' },
      })).rejects.toThrow('injected fault at recovery:after-commit');
      expect(countRows(storeDir, 'journal_terminal')).toBe(1);
      expect(readRows(storeDir, "SELECT recovery_marker FROM journal_task WHERE task_id = 'task-1'")[0]?.recovery_marker).toContain('daemon_interrupted');
    });

    it('takes a task out of the recoverable set without deleting it, and keeps the FIRST decision', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());

      await journal.markRecovered('task-1', { disposition: 'interrupted', reason: 'daemon restarted', occurredAt: '2026-08-07T00:01:00.000Z' });
      await journal.markRecovered('task-1', { disposition: 'abandoned', reason: 'second opinion', occurredAt: '2026-08-07T00:02:00.000Z' });

      expect(await journal.listRecoverable()).toEqual([]);
      // The row is still there — §12.7.2.1 forbids auto-deleting a
      // recovery-marked record — and it still says what the first pass decided.
      const [task] = readRows(storeDir, 'SELECT task_id, recovery_marker FROM journal_task');
      expect(task?.task_id).toBe('task-1');
      expect(JSON.parse(task?.recovery_marker as string)).toMatchObject({ disposition: 'interrupted', reason: 'daemon restarted' });
    });

    it('leaves a declined task out of the recoverable set', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(envelopeRecord());
      await journal.recordAdmission({ taskId: 'task-1', admitted: false, reason: 'no capable runtime', retryable: true, decidedAt: '2026-08-07T00:00:01.000Z' });

      expect(await journal.listRecoverable()).toEqual([]);
      expect(countRows(storeDir, 'journal_task')).toBe(1);
    });
  });

  describe('worker thread (#2332)', () => {
    function offer(n: number): ReceivedEnvelopeRecord {
      const bytes = JSON.stringify({ v: 1, id: `env-${n}`, type: 'task.offer', task_id: `task-${n}` });
      return envelopeRecord({ envelopeId: `env-${n}`, taskId: `task-${n}`, seq: n, bytes, bytesHash: journalHash(bytes) });
    }

    // Appends 2-4 are called while the worker waits inside batch 1's COMMIT, so they form the next batch.
    function batchBehindFirstCommit(storeDir: string, atStep: (step: JournalFaultStep, commits: number) => void) {
      const steps: JournalFaultStep[] = [];
      let behind: Array<Promise<unknown>> = [];
      const journal = build(storeDir, {
        faults: {
          onStep(step) {
            if (step !== 'append:before-commit' && step !== 'batch:commit') return;
            steps.push(step);
            const commits = steps.filter((seen) => seen === 'batch:commit').length;
            if (step === 'batch:commit' && commits === 1) behind = [2, 3, 4].map((n) => journal.appendEnvelope(offer(n)));
            atStep(step, commits);
          },
        },
      });
      const first = journal.appendEnvelope(offer(1));
      return { journal, steps, settle: async () => [await Promise.allSettled([first]), await Promise.allSettled(behind)].flat() };
    }

    it('commits the writes queued behind a commit in one COMMIT, rolling back only the write that failed', async () => {
      const storeDir = await tmpStore();
      let ran = 0;
      const { steps, settle } = batchBehindFirstCommit(storeDir, (step) => {
        if (step === 'append:before-commit' && ++ran === 2) throw new Error('injected fault in write 2');
      });
      expect((await settle()).map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
      expect(steps).toEqual(['append:before-commit', 'batch:commit', 'append:before-commit', 'append:before-commit', 'append:before-commit', 'batch:commit']);
      expect(readRows(storeDir, 'SELECT envelope_id FROM journal_envelope ORDER BY envelope_id').map((row) => row.envelope_id)).toEqual(['env-1', 'env-3', 'env-4']);
    });

    it('rejects every write of a batch whose COMMIT fails and keeps none of them', async () => {
      const storeDir = await tmpStore();
      const { journal, settle } = batchBehindFirstCommit(storeDir, (step, commits) => {
        if (step === 'batch:commit' && commits === 2) throw new Error('injected COMMIT failure');
      });
      expect((await settle()).map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected']);
      for (const [table, key] of [['journal_envelope', 'envelope_id'], ['journal_task', 'task_id'], ['journal_idempotency', 'task_id']] as const) {
        expect(readRows(storeDir, `SELECT ${key} AS k FROM ${table}`).map((row) => row.k), table).toEqual([table === 'journal_envelope' ? 'env-1' : 'task-1']);
      }
      // The failed batch leaves the journal open: the next write commits.
      await expect(journal.appendEnvelope(offer(5))).resolves.toMatchObject({ created: true });
    });

    it('fails closed when the worker ends mid-commit: nothing in flight or queued counts as durable, and the handle barrier holds', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir, { faults: { exitWorkerAt: 'append:before-commit' } });
      const inFlight = journal.appendEnvelope(offer(1));
      const queued = journal.appendEnvelope(offer(2));
      await expect(inFlight).rejects.toBeInstanceOf(JournalUnavailableError);
      await expect(queued).rejects.toBeInstanceOf(JournalUnavailableError);
      // No restart behind the caller's back: every later operation fails the same way.
      await expect(journal.readTask('task-1', IDENTITY)).rejects.toBeInstanceOf(JournalUnavailableError);
      await expect(journal.close()).rejects.toBeInstanceOf(JournalHandleCleanupError);
      expect(countRows(storeDir, 'journal_envelope')).toBe(0);
    });

    it('fails closed within its bound when the worker never answers the open handshake', async () => {
      const storeDir = await tmpStore();
      const started = performance.now();
      // A worker that never answered may still hold a handle, so the barrier holds as on close().
      expect(() => build(storeDir, { faults: { exitWorkerAt: 'open', workerOpenTimeoutMs: 200 } })).toThrow(JournalHandleCleanupError);
      expect(performance.now() - started).toBeLessThan(5_000);
    });
  });

  describe('corrupt database quarantine', () => {
    it('moves the unreadable file aside with a manifest and fails closed, rebuilding nothing', async () => {
      const storeDir = await tmpStore();
      const dbPath = path.join(storeDir, JOURNAL_DB_FILENAME);
      writeFileSync(dbPath, 'this is definitively not a sqlite database');

      let thrown: unknown;
      try {
        new SqliteLocalTaskJournal({ storeDir });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(JournalCorruptError);

      // Nothing was rebuilt in its place: an empty journal reporting "no
      // recoverable tasks" is the silent failure this path exists to prevent.
      await expect(fs.access(dbPath)).rejects.toThrow();

      const quarantined = await fs.readdir(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME));
      const manifestName = quarantined.find((name) => name.endsWith('.manifest.json'));
      expect(manifestName).toBeDefined();
      const dbCopy = quarantined.find((name) => name.endsWith(JOURNAL_DB_FILENAME));
      expect(dbCopy).toBeDefined();

      // The evidence survived byte-for-byte.
      const preserved = await fs.readFile(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME, dbCopy ?? ''), 'utf8');
      expect(preserved).toBe('this is definitively not a sqlite database');

      const manifest = JSON.parse(
        await fs.readFile(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME, manifestName ?? ''), 'utf8'),
      ) as { reason: string; originalPath: string; files: string[]; quarantinedAt: string };
      expect(manifest.originalPath).toBe(dbPath);
      expect(manifest.reason).toBeTruthy();
      expect(manifest.files.length).toBeGreaterThan(0);
      expect(Date.parse(manifest.quarantinedAt)).not.toBeNaN();
    });

    it('does not overwrite an earlier quarantine when it happens again in the same millisecond', async () => {
      const storeDir = await tmpStore();
      const dbPath = path.join(storeDir, JOURNAL_DB_FILENAME);
      // A frozen clock is exactly the restart-loop-against-a-corrupt-file case:
      // every attempt stamps the same instant.
      const clock = () => new Date('2026-08-07T00:00:00.000Z');

      for (const contents of ['first corruption', 'second corruption']) {
        writeFileSync(dbPath, contents);
        expect(() => new SqliteLocalTaskJournal({ storeDir, clock })).toThrow(JournalCorruptError);
      }

      const quarantined = (await fs.readdir(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME))).filter((name) =>
        name.endsWith(JOURNAL_DB_FILENAME),
      );
      expect(quarantined).toHaveLength(2);
    });
  });

  describe('cancelled offer retention', () => {
    const at = (iso: string) => () => new Date(iso);
    const cancel = (taskId: string, seq: number, bound: { taskId?: string; seq?: number } = {}) => {
      const bytes = encodeEnvelope(createEnvelope('task.cancel', { reason: 'cancelled' }, { taskId: bound.taskId ?? taskId, seq: bound.seq ?? seq }));
      return envelopeRecord({ envelopeId: `cancel-${taskId}-${seq}`, taskId, seq, bytes, bytesHash: journalHash(bytes), opensTask: false });
    };
    const offer = (taskId: string, seq: number) => envelopeRecord({ envelopeId: `offer-${taskId}`, taskId, seq,
      bytes: JSON.stringify({ v: 1, id: `offer-${taskId}`, type: 'task.offer', task_id: taskId }),
      bytesHash: journalHash(JSON.stringify({ v: 1, id: `offer-${taskId}`, type: 'task.offer', task_id: taskId })) });

    it('prunes a received offer only after a later cancellation older than the cutoff', async () => {
      const storeDir = await tmpStore();
      const old = build(storeDir, { clock: at('2026-08-01T00:00:00.000Z') });
      await old.appendEnvelope(offer('cancelled', 1));
      await old.appendEnvelope(cancel('cancelled', 2));
      await old.appendEnvelope(cancel('pre-cancel', 3));
      await old.appendEnvelope(offer('pre-cancel', 4));
      await old.appendEnvelope(offer('admitted', 5));
      await old.recordAdmission({ taskId: 'admitted', admitted: true, decidedAt: '2026-08-01T00:00:00.000Z' });
      await old.appendEnvelope(cancel('admitted', 6));
      await old.appendEnvelope(offer('marked', 7));
      await old.appendEnvelope(cancel('marked', 8));
      await old.markRecovered('marked', { disposition: 'interrupted' });
      await old.appendEnvelope(offer('recent', 9));
      await old.appendEnvelope(offer('confirmed-recent', 11));
      await old.close();
      const journal = build(storeDir, { clock: at('2026-09-01T00:00:00.000Z') });
      await journal.appendEnvelope(cancel('recent', 10));
      const terminalBytes = 'confirmed-recent terminal';
      await journal.recordTerminal({ taskId: 'confirmed-recent', terminalType: 'complete', bytes: terminalBytes, payloadHash: journalHash(terminalBytes),
        truthState: 'confirmed', attempt: 1, recordedAt: '2026-09-01T00:00:00.000Z' });
      const cutoff = new Date('2026-08-15T00:00:00.000Z');
      expect(await journal.measureUsage()).toMatchObject({ confirmedEntries: 3, oldestConfirmedAt: '2026-08-01T00:00:00.000Z' });
      await expect(journal.listPrunableConfirmedTasks(cutoff, 10)).resolves.toEqual(['cancelled']);
      // Pruning rechecks the cutoff under the write lock, so a direct call cannot remove unexpired evidence.
      for (const taskId of ['pre-cancel', 'admitted', 'marked', 'recent', 'confirmed-recent']) {
        await expect(journal.pruneConfirmedJournalTask(taskId, cutoff)).resolves.toBe(false);
      }
      await expect(journal.pruneConfirmedJournalTask('cancelled', cutoff)).resolves.toBe(true);
      for (const table of ['journal_envelope', 'journal_task', 'journal_idempotency']) {
        expect(readRows(storeDir, `SELECT task_id FROM ${table} WHERE task_id = 'cancelled'`)).toEqual([]);
      }
      expect(readRows(storeDir, 'SELECT task_id FROM journal_task ORDER BY task_id').map((row) => row.task_id))
        .toEqual(['admitted', 'confirmed-recent', 'marked', 'pre-cancel', 'recent']);
    });

    it('does not prune a listed candidate replaced by fresh evidence under the same task id', async () => {
      const storeDir = await tmpStore();
      const old = build(storeDir, { clock: at('2026-08-01T00:00:00.000Z') });
      await old.appendEnvelope(offer('cancelled', 1));
      await old.appendEnvelope(cancel('cancelled', 2));
      const cutoff = new Date('2026-08-15T00:00:00.000Z');
      await expect(old.listPrunableConfirmedTasks(cutoff, 10)).resolves.toEqual(['cancelled']);
      // Another pass removes the listed task, then the same task id is offered and cancelled again.
      await expect(old.pruneConfirmedJournalTask('cancelled', cutoff)).resolves.toBe(true);
      await old.close();
      const fresh = build(storeDir, { clock: at('2026-09-01T00:00:00.000Z') });
      await fresh.appendEnvelope(offer('cancelled', 3));
      await fresh.appendEnvelope(cancel('cancelled', 4));
      await expect(fresh.pruneConfirmedJournalTask('cancelled', cutoff)).resolves.toBe(false);
      expect(countRows(storeDir, 'journal_envelope')).toBe(2);
    });

    it.each([
      ['task id', [{ taskId: 'other' }]],
      ['earlier sequence', [{ seq: 1 }]],
      // Hash-valid bytes whose sequence is later than, but not equal to, the row's.
      ['row sequence', [{ seq: 3 }]],
      // A valid cancellation does not excuse another cancellation row of the task.
      ['second row', [{}, { taskId: 'other' }]],
    ] as const)('refuses to prune when a cancellation row binds another %s, keeping all evidence', async (_kind, rows) => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(offer('cancelled', 1));
      for (const [index, bound] of (rows as readonly { taskId?: string; seq?: number }[]).entries()) {
        const seq = 2 + index;
        // appendEnvelope refuses bytes naming another task (#2054), so that corruption is written to the store directly.
        await journal.appendEnvelope(cancel('cancelled', seq, bound.taskId === undefined ? bound : {}));
        if (bound.taskId === undefined) continue;
        const { bytes, bytesHash } = cancel('cancelled', seq, bound);
        readRows(storeDir, `UPDATE journal_envelope SET bytes = '${bytes}', bytes_hash = '${bytesHash}' WHERE envelope_id = 'cancel-cancelled-${seq}'`);
      }
      await expect(journal.pruneConfirmedJournalTask('cancelled', new Date(Date.now() + 60_000))).rejects.toMatchObject({ name: 'JournalIntegrityError', cause: expect.objectContaining({ message: expect.stringContaining('invalid durable cancellation binding') }) });
      expect(countRows(storeDir, 'journal_envelope')).toBe(1 + rows.length);
      expect(countRows(storeDir, 'journal_task')).toBe(1);
    });

    describe.each(['confirmed', 'cancelled'] as const)('%s task envelope integrity', (state) => {
      it.each([
        ['cancel task id', 'cancel-cancelled-3', { task_id: 'other' }, '', 'invalid durable cancellation binding'],
        ['cancel sequence', 'cancel-cancelled-3', { seq: 4 }, '', 'invalid durable cancellation binding'],
        ['non-cancel task id', 'offer-cancelled', { task_id: 'other' }, '', 'invalid durable envelope task binding'],
        ['hash', 'cancel-cancelled-3', undefined, "bytes_hash = 'wrong'", 'bytes/hash mismatch'],
        ['enrollment', 'cancel-cancelled-3', undefined, "device_id = 'other'", 'enrollment identity mismatch'],
        ['withheld bytes', 'cancel-cancelled-3', undefined, 'withheld_bytes = length(bytes)', 'withheld offer row carries bytes'],
        ['withheld enrollment', 'cancel-cancelled-3', undefined, "withheld_bytes = length(bytes), bytes = '', tenant_id = 'other'", 'enrollment identity mismatch'],
        // A parser error can quote stored bytes; it stays in cause, out of the fixed message.
        ['non-JSON bytes', 'offer-cancelled', undefined, `bytes = 'secret-text', bytes_hash = '${journalHash('secret-text')}'`, 'is not valid JSON'],
      ] as const)('preserves all evidence for invalid %s', async (_kind, envelopeId, binding, mutation, error) => {
        const storeDir = await tmpStore();
        const journal = build(storeDir, { clock: at('2026-08-01T00:00:00.000Z') });
        await journal.appendEnvelope(offer('cancelled', 1));
        await journal.appendEnvelope(cancel('cancelled', 2));
        // A valid first cancellation must not hide any later corrupt row.
        await journal.appendEnvelope(cancel('cancelled', 3));
        if (state === 'confirmed') {
          await journal.recordTerminal({ taskId: 'cancelled', terminalType: 'complete', bytes: 'terminal', payloadHash: journalHash('terminal'),
            truthState: 'confirmed', attempt: 1, recordedAt: '2026-08-01T00:00:00.000Z' });
        }
        await journal.recordTransition({ taskId: 'cancelled', transitionId: 'retained', to: 'received', occurredAt: '2026-08-01T00:00:00.000Z' });
        if (binding) {
          const [row] = readRows(storeDir, `SELECT bytes FROM journal_envelope WHERE envelope_id = '${envelopeId}'`);
          const bytes = JSON.stringify({ ...JSON.parse(row!.bytes as string), ...binding });
          readRows(storeDir, `UPDATE journal_envelope SET bytes = '${bytes}', bytes_hash = '${journalHash(bytes)}' WHERE envelope_id = '${envelopeId}'`);
        } else {
          readRows(storeDir, `UPDATE journal_envelope SET ${mutation} WHERE envelope_id = '${envelopeId}'`);
        }
        const tables = ['journal_envelope', 'journal_task', 'journal_terminal', 'journal_transition', 'journal_idempotency'];
        const snapshot = () => tables.map((table) => readRows(storeDir, `SELECT * FROM ${table} ORDER BY rowid`));
        const before = snapshot();
        const refused = journal.pruneConfirmedJournalTask('cancelled', new Date('2026-08-15T00:00:00.000Z'));
        await expect(refused).rejects.toMatchObject({ name: 'JournalIntegrityError', taskId: 'cancelled',
          message: 'journal integrity check failed (task "cancelled")', cause: expect.objectContaining({ message: expect.stringContaining(error) }) });
        expect(snapshot()).toEqual(before);
      });
    });

    it('prunes a valid confirmed withheld offer without hashing its absent bytes', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir, { clock: at('2026-08-01T00:00:00.000Z') });
      const decline = { bytes: 'declined', payloadHash: journalHash('declined') };
      await journal.appendWithheldOffer({ identity: IDENTITY, envelopeId: 'withheld', taskId: 'withheld', seq: 1,
        bytesHash: journalHash('original withheld bytes'), byteLength: 24, receivedAt: '2026-08-01T00:00:00.000Z', decline });
      await journal.confirmTerminal('withheld', decline.payloadHash);
      await expect(journal.pruneConfirmedJournalTask('withheld', new Date('2026-08-15T00:00:00.000Z'))).resolves.toBe(true);
      for (const table of ['journal_envelope', 'journal_task', 'journal_terminal', 'journal_idempotency']) {
        expect(countRows(storeDir, table)).toBe(0);
      }
    });

    it('refuses to prune when a stored envelope of the cancelled task no longer matches its hash', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await journal.appendEnvelope(offer('cancelled', 1));
      await journal.appendEnvelope(cancel('cancelled', 2));
      readRows(storeDir, "UPDATE journal_envelope SET bytes = replace(bytes, 'task.cancel', 'task.started') WHERE envelope_id = 'cancel-cancelled-2'");
      await expect(journal.pruneConfirmedJournalTask('cancelled', new Date())).rejects.toMatchObject({ name: 'JournalIntegrityError', cause: expect.objectContaining({ message: expect.stringContaining('durable cancellation candidate bytes/hash mismatch') }) });
      expect(countRows(storeDir, 'journal_envelope')).toBe(2);
      expect((await journal.readTask('cancelled', IDENTITY))?.localState).toBe('received');
    });
  });

  describe('storage accounting and maintenance', () => {
    it('measures physical journal footprint and logical rows without Host-reported categories', async () => {
      const journal = build(await tmpStore());
      await journal.appendEnvelope(envelopeRecord());
      const usage = await journal.measureUsage();
      expect(usage.journalBytes).toBeGreaterThan(0);
      expect(usage.quarantineBytes).toBe(0);
      expect(usage.journalEntries).toBe(1);
      expect(usage.confirmedEntries).toBe(0);
      expect(usage).not.toHaveProperty('categories');
    });

    it('measures an absent quarantine directory as 0 but rejects any other stat error', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      await expect(journal.measureUsage()).resolves.toMatchObject({ quarantineBytes: 0 });
      // A regular file where the directory should be makes readdir fail with ENOTDIR.
      writeFileSync(path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME), 'x');
      await expect(journal.measureUsage()).rejects.toMatchObject({ code: 'ENOTDIR' });
    });

    it('checkpoints the WAL and returns a bounded, honest result', async () => {
      const storeDir = await tmpStore();
      const journal = build(storeDir);
      for (let i = 0; i < 20; i += 1) {
        const bytes = JSON.stringify({ v: 1, id: `env-${i}`, type: 'task.offer', task_id: `task-${i}` });
        await journal.appendEnvelope(envelopeRecord({ envelopeId: `env-${i}`, taskId: `task-${i}`, seq: i, bytes, bytesHash: journalHash(bytes) }));
      }

      const result = await journal.compact({ checkpoint: 'truncate', incrementalVacuumPages: 32 });

      expect(result.checkpointed).toBe(true);
      expect(result.walFramesRemaining).toBe(0);
      expect(result.pagesVacuumed).toBeGreaterThanOrEqual(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('path handling', () => {
    it('works under a store directory whose name would break naive Windows path handling', async () => {
      // Spaces, parentheses, a hash, an ampersand and non-ASCII: the shapes a
      // real `%LOCALAPPDATA%\<Product Name (Beta)>` path actually carries, and
      // the ones an unquoted/naively-concatenated path breaks on. Same intent
      // as the win32 coverage in `secure-dir.test.ts`: exercise the shape from
      // whatever host is running the suite.
      const base = await tmpStore();
      const storeDir = path.join(base, 'Product Name (Beta) #2 & 存储');
      const journal = build(storeDir);

      const receipt = await journal.appendEnvelope(envelopeRecord());
      expect(receipt.created).toBe(true);
      await journal.close();

      const reopened = build(storeDir);
      expect(await reopened.listRecoverable()).toHaveLength(1);
    });
  });
});
