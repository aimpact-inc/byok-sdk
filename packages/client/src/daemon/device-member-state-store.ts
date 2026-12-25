import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { readSqliteFileUnchanged, SQLITE_USER_OBJECT } from '@byok-sdk/core/sqlite-node';
import { openJournalDatabase, secureJournalFilePermissions } from '../util/sqlite-support.js';
import { DeviceMemberCustodyError } from './device-member-custody-error.js';

/** Single-row SQLite database for public device member state (`<storeDir>/member.db`). */
export const MEMBER_STATE_DB_FILENAME = 'member.db';

/** ASCII `"byoe"` (`0x62796f65`) — identifies this database's owner and format. */
const MEMBER_STATE_APPLICATION_ID = 0x6279_6f65;
const MEMBER_STATE_FORMAT_VERSION = 1;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS member (
  one    INTEGER NOT NULL PRIMARY KEY CHECK (one = 1),
  record TEXT    NOT NULL
) STRICT;
`;

function normalizeSqliteDdl(sql: string): string {
  return sql
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/\s*\(\s*/gu, '(')
    .replace(/\s*\)\s*/gu, ')')
    .replace(/\s*,\s*/gu, ', ')
    .replace(/\s*=\s*/gu, ' = ')
    .toUpperCase();
}

const CANONICAL_MEMBER_TABLE_DDL = normalizeSqliteDdl(
  'CREATE TABLE member (one INTEGER NOT NULL PRIMARY KEY CHECK (one = 1), record TEXT NOT NULL) STRICT',
);

/**
 * Storage boundary for public device member state (`DeviceMemberState` JSON).
 * Secret material (`member-keys`, `pairing-verification`) stays in the OS
 * credential store; public state is committed atomically in the device's
 * local SQLite database so its fields always move together.
 */
export interface DeviceMemberStateStore {
  read(signal?: AbortSignal): Promise<string | undefined>;
  save(value: string, signal?: AbortSignal): Promise<void>;
  delete(signal?: AbortSignal): Promise<void>;
}

function readPragmaNumber(db: DatabaseSync, pragma: 'application_id' | 'user_version'): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
  return Number(row?.[pragma] ?? 0);
}

function assertMemberStateFormat(db: DatabaseSync): 'empty' | 'current' {
  const applicationId = readPragmaNumber(db, 'application_id');
  const userVersion = readPragmaNumber(db, 'user_version');
  const objects = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE ${SQLITE_USER_OBJECT}`).get() as { n: number };
  if (Number(objects.n) === 0) {
    if (applicationId !== 0 || userVersion !== 0) {
      throw new DeviceMemberCustodyError('the stored device member state database is not in a supported format; re-pair the device');
    }
    return 'empty';
  }
  if (
    applicationId !== MEMBER_STATE_APPLICATION_ID ||
    userVersion !== MEMBER_STATE_FORMAT_VERSION
  ) {
    throw new DeviceMemberCustodyError('the stored device member state database is not in a supported format; re-pair the device');
  }
  const tables = db.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND ${SQLITE_USER_OBJECT}`).all() as Array<{ name: string; sql: string | null }>;
  const others = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type <> 'table' AND ${SQLITE_USER_OBJECT}`).get() as { n: number };
  if (tables.length !== 1 || tables[0]?.name !== 'member' || Number(others.n) !== 0) {
    throw new DeviceMemberCustodyError('the stored device member state database has an unexpected schema; re-pair the device');
  }
  const tableSql = tables[0]?.sql ?? '';
  if (normalizeSqliteDdl(tableSql) !== CANONICAL_MEMBER_TABLE_DDL) {
    throw new DeviceMemberCustodyError('the stored device member state database has an unexpected schema; re-pair the device');
  }
  const columns = db.prepare('SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?)').all('member') as Array<{
    name: string;
    type: string;
    notnull: number;
    pk: number;
    hidden: number;
  }>;
  const byName = new Map(columns.map((column) => [column.name, column]));
  const oneCol = byName.get('one');
  const recordCol = byName.get('record');
  if (
    columns.length !== 2 ||
    oneCol?.type.toUpperCase() !== 'INTEGER' ||
    Number(oneCol.notnull) !== 1 ||
    Number(oneCol.pk) !== 1 ||
    Number(oneCol.hidden) !== 0 ||
    recordCol?.type.toUpperCase() !== 'TEXT' ||
    Number(recordCol.notnull) !== 1 ||
    Number(recordCol.pk) !== 0 ||
    Number(recordCol.hidden) !== 0
  ) {
    throw new DeviceMemberCustodyError('the stored device member state database has an unexpected schema; re-pair the device');
  }
  const cardinality = db.prepare('SELECT count(*) AS total, count(CASE WHEN one = 1 THEN 1 END) AS valid FROM member').get() as {
    total: number;
    valid: number;
  };
  if (Number(cardinality.total) > 1 || Number(cardinality.total) !== Number(cardinality.valid)) {
    throw new DeviceMemberCustodyError('the stored device member state database has an unexpected schema; re-pair the device');
  }
  return 'current';
}

function wrapSqliteError(operation: string, error: unknown): DeviceMemberCustodyError {
  if (error instanceof DeviceMemberCustodyError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new DeviceMemberCustodyError(`device member state database failed to ${operation}: ${detail}`, { cause: error });
}

function assertRegularFileOrAbsent(filePath: string, operation: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new DeviceMemberCustodyError(
        `device member state database refused to ${operation}: ${filePath} is not a regular file`,
      );
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw wrapSqliteError(operation, error);
  }
}

function readStoredRecord(db: DatabaseSync): string | undefined {
  if (assertMemberStateFormat(db) === 'empty') return undefined;
  const row = db.prepare('SELECT record FROM member WHERE one = 1').get() as { record?: unknown } | undefined;
  return typeof row?.record === 'string' ? row.record : undefined;
}

export interface SqliteDeviceMemberStateStoreOptions {
  readonly storeDir: string;
  readonly busyTimeoutMs?: number;
}

/**
 * Production {@link DeviceMemberStateStore} backed by `<storeDir>/member.db`.
 * Opens and closes its SQLite handle per operation so one-shot callers
 * (`pair`, `unpair`, `clearDeviceEnrollment`) leave no open file descriptor or
 * WAL lock behind, while every write commits atomically with WAL + `synchronous=FULL`.
 */
export class SqliteDeviceMemberStateStore implements DeviceMemberStateStore {
  readonly dbPath: string;
  private readonly storeDir: string;
  private readonly busyTimeoutMs: number;

  constructor(options: SqliteDeviceMemberStateStoreOptions) {
    this.storeDir = options.storeDir;
    this.dbPath = path.join(options.storeDir, MEMBER_STATE_DB_FILENAME);
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  }

  async read(signal?: AbortSignal): Promise<string | undefined> {
    signal?.throwIfAborted();
    if (!this.assertPathSafe('read')) return undefined;
    try {
      const hasPendingJournal = existsSync(`${this.dbPath}-wal`) || existsSync(`${this.dbPath}-journal`);
      if (!hasPendingJournal) {
        const record = readSqliteFileUnchanged(this.dbPath, readStoredRecord);
        secureJournalFilePermissions(this.dbPath);
        return record;
      }
      this.assertExistingFormatReadOnly('read');
      return this.withWritableDb('read', (db) => readStoredRecord(db));
    } catch (error) {
      throw wrapSqliteError('read', error);
    }
  }

  async save(value: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.assertPathSafe('save')) this.assertExistingFormatReadOnly('save');
    mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
    this.withWritableDb('save', (db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (assertMemberStateFormat(db) === 'empty') {
          db.exec(SCHEMA);
          db.exec(`PRAGMA application_id = ${MEMBER_STATE_APPLICATION_ID};`);
          db.exec(`PRAGMA user_version = ${MEMBER_STATE_FORMAT_VERSION};`);
        }
        db.prepare(
          'INSERT INTO member (one, record) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET record = excluded.record',
        ).run(value);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* rollback best effort */ }
        throw error;
      }
    });
  }

  async delete(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.assertPathSafe('delete')) return;
    this.assertExistingFormatReadOnly('delete');
    this.withWritableDb('delete', (db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (assertMemberStateFormat(db) === 'current') {
          db.prepare('DELETE FROM member').run();
        }
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* rollback best effort */ }
        throw error;
      }
    });
  }

  private withWritableDb<T>(operation: string, fn: (db: DatabaseSync) => T): T {
    let db: DatabaseSync | undefined;
    let primaryError: unknown;
    try {
      db = openJournalDatabase(this.dbPath, this.busyTimeoutMs);
      return fn(db);
    } catch (error) {
      primaryError = wrapSqliteError(operation, error);
      throw primaryError;
    } finally {
      try {
        db?.close();
      } finally {
        if (existsSync(this.dbPath)) {
          try {
            secureJournalFilePermissions(this.dbPath);
          } catch (permError) {
            if (primaryError === undefined) throw wrapSqliteError(operation, permError);
          }
        }
      }
    }
  }

  private assertPathSafe(operation: string): boolean {
    const mainExists = assertRegularFileOrAbsent(this.dbPath, operation);
    if (mainExists || operation === 'save') {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        assertRegularFileOrAbsent(`${this.dbPath}${suffix}`, operation);
      }
    }
    return mainExists;
  }

  private assertExistingFormatReadOnly(operation: string): void {
    try {
      readSqliteFileUnchanged(this.dbPath, (db) => assertMemberStateFormat(db));
    } catch (error) {
      throw wrapSqliteError(operation, error);
    }
  }
}
