import { readSqliteFileUnchanged } from '../../sqlite-node.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  closeSqliteDatabaseAfterInitializationFailure,
  openSqliteDatabase,
  secureSqliteFilePermissions,
} from '../../sqlite-support.js';
import { assertCurrent, SCHEMA_DDL } from './schema.js';

/** One serialized owner for the synchronous SQLite handle and every transaction on it. */
export class SqliteCoordinator {
  readonly db: DatabaseSync;
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #closePromise: Promise<void> | undefined;

  constructor(path: string, schemaVersion: string) {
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
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      // A new store moves its metadata into the main file at once, so the
      // read-only check of a later open sees it rather than an empty file.
      if (created) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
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
    const result = this.#tail.then(() => operation(this.db));
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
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
      catch (cause) { try { db.exec('ROLLBACK'); } catch { /* Preserve the original transaction error. */ } throw cause; }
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
