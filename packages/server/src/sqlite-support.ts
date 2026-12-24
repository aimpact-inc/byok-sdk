import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite';
import { closeSqliteOnInitFailure, secureSqliteFiles, sqliteOpenPath } from '@byok-sdk/core/sqlite-node';

export type SqliteOpenStep = 'after-open' | 'after-wal';

/** Test-only seam for proving that post-open initialization failures release the native handle. */
export interface SqliteOpenFaultSeam {
  onStep?(step: SqliteOpenStep): void;
  close?(db: DatabaseSync): void;
}

/** Preserve the initialization error after deterministically releasing an already-open SQLite handle. */
export function closeSqliteDatabaseAfterInitializationFailure(
  db: DatabaseSync,
  initializationError: unknown,
  message: string,
  close?: (db: DatabaseSync) => void,
): never {
  return closeSqliteOnInitFailure(db, initializationError, message, close);
}

/** Thrown when `node:sqlite` is unavailable in the running Node.js binary. */
export class SqliteUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      'node:sqlite is unavailable in this Node.js runtime. The SQLite-backed reference ' +
        'store composition requires Node.js 22.5+ with the built-in ' +
        '`node:sqlite` module (no native dependency is used or allowed here). Upgrade Node.js.',
    );
    this.name = 'SqliteUnavailableError';
    this.cause = cause;
  }
}

export type SqliteSchemaErrorCode = 'SQLITE_SCHEMA_UNSUPPORTED' | 'SQLITE_SCHEMA_INVALID' | 'SQLITE_MAILBOX_PROTOCOL_UNSUPPORTED';

export class SqliteSchemaError extends Error {
  readonly code: SqliteSchemaErrorCode;
  readonly foundVersion: string | undefined;
  readonly requiredVersion: string;

  constructor(code: SqliteSchemaErrorCode, message: string, foundVersion: string | undefined, requiredVersion: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SqliteSchemaError';
    this.code = code;
    this.foundVersion = foundVersion;
    this.requiredVersion = requiredVersion;
  }
}

/** Thrown when a SQLite database file is already owned by another open server. */
export class SqliteOwnershipError extends Error {
  readonly code = 'SQLITE_DATABASE_OWNED';
  readonly path: string;

  constructor(path: string, options?: ErrorOptions) {
    super(
      `SQLite database ${path} is already owned by another open BYOK server (this or another process). ` +
        'Close that server first; one SQLite file serves exactly one server process.',
      options,
    );
    this.name = 'SqliteOwnershipError';
    this.path = path;
  }
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 5;

export function isSqliteCapableNodeVersion(nodeVersion: string): boolean {
  const [majorStr, minorStr] = nodeVersion.split('.');
  const major = Number(majorStr);
  const minor = Number(minorStr);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return true;
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

let sqliteModule: typeof import('node:sqlite') | undefined;

export function loadSqliteModule(): typeof import('node:sqlite') {
  if (sqliteModule) return sqliteModule;
  if (!isSqliteCapableNodeVersion(process.versions.node)) {
    throw new SqliteUnavailableError(new Error(`node:sqlite requires Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+; detected ${process.versions.node}`));
  }
  try {
    const loaded = process.getBuiltinModule('node:sqlite');
    if (!loaded) throw new Error('node:sqlite is not available in this runtime');
    return (sqliteModule = loaded);
  } catch (err) {
    throw new SqliteUnavailableError(err);
  }
}

export function isSqliteAvailable(): boolean {
  try { loadSqliteModule(); return true; } catch { return false; }
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_BUSY = 5;
const SECURE_DIR_MODE = 0o700;

function sqliteOpenError(path: string, error: unknown): unknown {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return path !== ':memory:' && typeof code === 'number' && (code & 0xff) === SQLITE_BUSY
    ? new SqliteOwnershipError(path, { cause: error })
    : error;
}

export function openSqliteDatabase(path: string, options?: DatabaseSyncOptions, faults?: SqliteOpenFaultSeam): DatabaseSync {
  const { DatabaseSync } = loadSqliteModule();
  if (path !== ':memory:') {
    const { existsSync, mkdirSync, statSync } = process.getBuiltinModule('node:fs');
    const { dirname } = process.getBuiltinModule('node:path');
    mkdirSync(dirname(path), { recursive: true, mode: SECURE_DIR_MODE });
    if (existsSync(path) && statSync(path).nlink !== 1) {
      throw new Error('SQLite ownership requires a database file with exactly one hard link');
    }
  }
  let db: DatabaseSync;
  try { db = new DatabaseSync(sqliteOpenPath(path), { timeout: DEFAULT_BUSY_TIMEOUT_MS, ...options }); }
  catch (error) { throw sqliteOpenError(path, error); }
  try {
    faults?.onStep?.('after-open');
    if (path !== ':memory:') {
      db.exec('PRAGMA locking_mode = EXCLUSIVE;');
      db.exec('PRAGMA journal_mode = WAL;');
      faults?.onStep?.('after-wal');
    }
    return db;
  } catch (error) {
    closeSqliteOnInitFailure(db, sqliteOpenError(path, error), 'SQLite open initialization failed and its native handle could not be closed', faults?.close);
  }
}

export function secureSqliteFilePermissions(dbPath: string): void {
  secureSqliteFiles(dbPath, true);
}
