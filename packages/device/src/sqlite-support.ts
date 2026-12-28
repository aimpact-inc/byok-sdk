import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite';
import {
  closeSqliteOnInitFailure,
  secureSqliteFiles,
  sqliteFileUri,
  sqliteOpenPath,
} from '@byok-sdk/store/sqlite';
import { ByokKeysError } from '@byok-sdk/platform';

export type SqliteOpenStep = 'after-open' | 'after-wal' | 'after-synchronous';

/** Test-only seam for proving that post-open initialization failures release the native handle. */
export interface SqliteOpenFaultSeam {
  onStep?(step: SqliteOpenStep): void;
  close?(database: DatabaseSync): void;
}

/** Release an opened handle before propagating an initialization failure. */
export function closeSqliteDatabaseAfterInitializationFailure(
  database: DatabaseSync,
  initializationError: unknown,
  message: string,
  close?: (database: DatabaseSync) => void,
): never {
  return closeSqliteOnInitFailure(database, initializationError, message, close);
}

const SECURE_DIR_MODE = 0o700;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

interface SqliteModule {
  DatabaseSync: new (path: string, options?: DatabaseSyncOptions) => DatabaseSync;
}

/** Load `node:sqlite`, or fail with a `ByokKeysError`. */
export function loadSqliteModule(): SqliteModule {
  try {
    const loaded = process.getBuiltinModule('node:sqlite');
    if (!loaded) throw new Error('node:sqlite is not available in this runtime');
    return loaded;
  } catch (error) {
    throw new ByokKeysError(
      'PROVIDER_STORE_UNAVAILABLE',
      'node:sqlite is unavailable in this Node.js runtime. SqliteProviderProfileStore ' +
        'requires Node.js 22.5+ with the built-in `node:sqlite` module (no native ' +
        'dependency is used or allowed here). Upgrade Node.js, or use ' +
        'InMemoryProviderProfileStore instead.',
      { cause: error },
    );
  }
}

/** Whether `node:sqlite` can be loaded in the current runtime. */
export function isSqliteAvailable(): boolean {
  try { loadSqliteModule(); return true; } catch { return false; }
}

/** Open a database, creating its parent directory owner-only first. */
export function openSqliteDatabase(
  path: string,
  options?: DatabaseSyncOptions & { validateSchema?: (database: DatabaseSync) => void },
  faults?: SqliteOpenFaultSeam,
): DatabaseSync {
  const { DatabaseSync } = loadSqliteModule();
  const readOnly = options?.readOnly === true;
  if (path !== ':memory:' && !readOnly) mkdirSync(dirname(path), { mode: SECURE_DIR_MODE, recursive: true });
  const { validateSchema, readOnly: _readOnly, ...databaseOptions } = options ?? {};
  // Read-only stores open mode=rw without creating files (#2371): Bun 1.4.4 removes -wal/-shm on close.
  const target = path === ':memory:' ? path : readOnly ? `${sqliteFileUri(path)}?mode=rw` : sqliteOpenPath(path);
  const database = new DatabaseSync(target, { timeout: DEFAULT_BUSY_TIMEOUT_MS, ...databaseOptions });
  try {
    faults?.onStep?.('after-open');
    validateSchema?.(database);
    if (path !== ':memory:' && !readOnly) {
      database.exec('PRAGMA journal_mode = WAL');
      faults?.onStep?.('after-wal');
      database.exec('PRAGMA synchronous = FULL');
      faults?.onStep?.('after-synchronous');
    }
    return database;
  } catch (error) {
    closeSqliteOnInitFailure(database, error, 'provider profile SQLite open initialization failed and its native handle could not be closed', faults?.close);
  }
}

/** Restrict `databasePath` and its WAL/SHM siblings to owner-only read/write. No-op for `:memory:`. */
export function secureSqliteFilePermissions(databasePath: string): void {
  secureSqliteFiles(databasePath);
}
