import { createInProcessTaskEventsWake } from '../in-process-wake.js';
import type { TenantId } from '@byok-sdk/kernel';
import { readSqliteFileUnchanged } from '../../sqlite-node.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  closeSqliteDatabaseAfterInitializationFailure,
  openSqliteDatabase,
  secureSqliteFilePermissions,
  SqliteSchemaError,
} from '../../sqlite-support.js';
import { WakeHookMissingError, type WakeConsumer } from '../../wakes/types.js';
import { assertCurrent, SCHEMA_DDL } from './schema.js';

const TASK_CHANGED_FUNCTION = 'byok_task_changed';

/**
 * Connection-local triggers, never written to the file: every write to a
 * task's state, head approval row, or steer refusal names the task, and the
 * coordinator reports it after the commit (#1113 A4, ADR-0019).
 */
const TASK_EVENTS_WAKE_TRIGGERS = [
  ...['task_attempt', 'task_steer_refusal'].flatMap((table) =>
    (['INSERT', 'UPDATE', 'DELETE'] as const).map((event) => {
      const row = event === 'DELETE' ? 'OLD' : 'NEW';
      return `CREATE TEMP TRIGGER byok_task_events_wake_${table}_${event.toLowerCase()} AFTER ${event} ON main.${table}
        BEGIN SELECT ${TASK_CHANGED_FUNCTION}(${row}.tenant_id, ${row}.task_id); END;`;
    })),
  ...(['INSERT', 'UPDATE', 'DELETE'] as const).map((event) => {
    const row = event === 'DELETE' ? 'OLD' : 'NEW';
    return `CREATE TEMP TRIGGER byok_task_events_wake_extension_rows_${event.toLowerCase()} AFTER ${event} ON main.extension_rows
      WHEN ${row}.area = 'approvals'
      BEGIN SELECT ${TASK_CHANGED_FUNCTION}(${row}.tenant_id, ${row}.key); END;`;
  }),
].join('\n');

/** One serialized owner for the synchronous SQLite handle and every transaction on it. */
export class SqliteCoordinator {
  readonly db: DatabaseSync;
  readonly taskEventsWake = createInProcessTaskEventsWake();
  /** Tasks the open transaction changed, reported once it commits. */
  readonly #changedTasks = new Map<string, readonly [TenantId, string]>();
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(path: string, schemaVersion: string, expectedProtocolVersion: number, wake?: WakeConsumer) {
    // Decide the format before the open below writes to the file: switching a
    // rollback-journal file to WAL rewrites its header, and no rollback undoes
    // that.
    readSqliteFileUnchanged(path, (db) => assertCurrent(db, schemaVersion));
    this.db = openSqliteDatabase(path);
    try {
      let created = false;
      // openSqliteDatabase holds EXCLUSIVE ownership before this schema transaction.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (assertCurrent(this.db, schemaVersion) === 'empty') {
          for (const ddl of SCHEMA_DDL) this.db.exec(ddl);
          this.db.prepare("INSERT INTO byok_sqlite_meta (key, value) VALUES ('schema_version', ?)").run(schemaVersion);
          created = true;
        }
        if (wake === undefined && this.db.prepare("SELECT 1 FROM wake WHERE state = 'queued' LIMIT 1").get() !== undefined) {
          throw new WakeHookMissingError();
        }
        // The wire-major fence: a pending envelope of another major is refused
        // here, before routes repeatedly fail to decode the same row.
        for (const row of this.db.prepare("SELECT body FROM mailbox_message WHERE state = 'pending'").iterate()) {
          let envelope: unknown;
          try { envelope = JSON.parse(row.body as string); } catch { envelope = undefined; }
          if (typeof envelope !== 'object' || envelope === null ||
              !('v' in envelope) || envelope.v !== expectedProtocolVersion) {
            throw new SqliteSchemaError('SQLITE_MAILBOX_PROTOCOL_UNSUPPORTED',
              `Pending mailbox rows do not use protocol v${expectedProtocolVersion}; preserve the database and drain with the previous SDK before upgrading, or use a new state directory and enrollment`,
              schemaVersion, schemaVersion);
          }
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      // A new store moves its metadata into the main file at once, so the
      // read-only check of a later open sees it rather than an empty file.
      if (created) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.db.function(TASK_CHANGED_FUNCTION, (tenant, taskId) => {
        this.#changedTasks.set(JSON.stringify([tenant, taskId]), [tenant as TenantId, taskId as string]);
        return null;
      });
      this.db.exec(TASK_EVENTS_WAKE_TRIGGERS);
      secureSqliteFilePermissions(path);
    } catch (error) {
      closeSqliteDatabaseAfterInitializationFailure(
        this.db, error,
        'SQLite embedded composition initialization failed and its native handle could not be closed',
      );
    }
  }

  run<T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
    if (this.#closing) return Promise.reject(new Error('SQLite embedded composition is closed'));
    // A rollback has already dropped its changes, so only committed ones are reported.
    const result = this.#tail.then(() => operation(this.db)).finally(() => this.#reportChangedTasks());
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  #reportChangedTasks(): void {
    for (const [tenant, taskId] of this.#changedTasks.values()) this.taskEventsWake.changed(tenant, taskId);
    this.#changedTasks.clear();
  }

  /** `afterCommit` behaves as in {@link transactionSync}. */
  transaction<T>(
    operation: (db: DatabaseSync) => T | Promise<T>,
    afterCommit?: (result: T) => void | Promise<void>,
  ): Promise<T> {
    return this.run(async (db) => {
      db.exec('BEGIN IMMEDIATE');
      let result: T;
      try {
        result = await operation(db);
        db.exec('COMMIT');
      } catch (error) {
        this.#changedTasks.clear();
        try {
          db.exec('ROLLBACK');
        } catch {
          // The original failure remains authoritative.
        }
        throw error;
      }
      await afterCommit?.(result);
      return result;
    });
  }

  /**
   * `afterCommit` runs only once `body` committed, and still inside this
   * operation's queue slot: no other coordinator operation starts until it
   * settles. When it rejects, the commit stands and the call rejects.
   */
  transactionSync<T>(body: (db: DatabaseSync) => T, afterCommit: (result: T) => void | Promise<void>): Promise<T> {
    return this.run(async (db) => {
      db.exec('BEGIN IMMEDIATE');
      let result: T;
      try { result = body(db); db.exec('COMMIT'); }
      catch (cause) { this.#changedTasks.clear(); try { db.exec('ROLLBACK'); } catch { /* Preserve the original transaction error. */ } throw cause; }
      // No await splits the committed SQL state from its process-local ledger:
      // `afterCommit` starts synchronously, right after COMMIT.
      await afterCommit(result);
      return result;
    });
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    this.#closing = true;
    // Ownership outlives the handle by exactly the close: the next owner may
    // open the moment it is released, never while this handle still writes.
    this.#closePromise = this.#tail.then(() => this.#closeHandle());
    return this.#closePromise;
  }

  #closeHandle(): void {
    this.db.close();
  }
}
