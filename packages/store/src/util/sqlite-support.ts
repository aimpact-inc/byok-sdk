import { existsSync } from 'node:fs';
import {
  SQLITE_USER_OBJECT,
  readSqliteFileUnchanged,
  secureSqliteFiles,
  sqliteFileUri,
  sqliteOpenPath,
} from '../sqlite-node.js';
import type { DatabaseSync } from 'node:sqlite';

export type JournalOpenStep =
  | 'after-open'
  | 'after-auto-vacuum'
  | 'after-wal'
  | 'after-foreign-keys'
  | 'after-synchronous'
  | 'after-header-read';

export interface JournalOpenFaultSeam {
  onStep?(step: JournalOpenStep): void;
  close?(db: DatabaseSync): void;
}

export class JournalHandleCleanupError extends Error {
  constructor(message: string, readonly failures: readonly unknown[]) {
    super(message);
    this.name = 'JournalHandleCleanupError';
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
    throw new Error(`node:sqlite requires Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+; detected ${process.versions.node}`);
  }
  const loaded = process.getBuiltinModule('node:sqlite');
  if (!loaded) throw new Error('node:sqlite is not available in this runtime');
  return (sqliteModule = loaded);
}

export function isSqliteAvailable(): boolean {
  try { loadSqliteModule(); return true; } catch { return false; }
}

const FOREIGN_KEYS_ON = 'PRAGMA foreign_keys = ON;';
// #2336: on darwin fsync() stops at the drive's volatile cache; F_FULLFSYNC flushes it.
const SYNCHRONOUS_FULL = process.platform === 'darwin' ? 'PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;' : 'PRAGMA synchronous = FULL;';

/** Open (or create) the journal database with §12.7.2 durability pragmas in order. */
export function openJournalDatabase(path: string, busyTimeoutMs: number, faults?: JournalOpenFaultSeam): DatabaseSync {
  const { DatabaseSync } = loadSqliteModule();
  const db = new DatabaseSync(sqliteOpenPath(path), { timeout: busyTimeoutMs });
  try {
    faults?.onStep?.('after-open');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    faults?.onStep?.('after-auto-vacuum');
    db.exec('PRAGMA journal_mode = WAL;');
    faults?.onStep?.('after-wal');
    db.exec(FOREIGN_KEYS_ON);
    faults?.onStep?.('after-foreign-keys');
    db.exec(SYNCHRONOUS_FULL);
    faults?.onStep?.('after-synchronous');
    db.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    faults?.onStep?.('after-header-read');
    return db;
  } catch (err) {
    try { (faults?.close ?? (handle => handle.close()))(db); }
    catch (closeError) {
      throw new JournalHandleCleanupError('local task journal initialization failed and its SQLite handle could not be closed', [err, closeError]);
    }
    throw err;
  }
}

/** Open a worker connection to an already-prepared journal (#2332). */
export function openJournalConnection(path: string, busyTimeoutMs: number): DatabaseSync {
  const { DatabaseSync } = loadSqliteModule();
  const db = new DatabaseSync(sqliteOpenPath(path), { timeout: busyTimeoutMs });
  try {
    db.exec(FOREIGN_KEYS_ON);
    db.exec(SYNCHRONOUS_FULL);
    return db;
  } catch (err) {
    try { db.close(); }
    catch (closeError) {
      throw new JournalHandleCleanupError('local task journal worker connection failed and its SQLite handle could not be closed', [err, closeError]);
    }
    throw err;
  }
}

/** Open a private SQLite copy read-only (#2371). */
export function openSqliteCopyReadOnly(path: string): DatabaseSync {
  const { DatabaseSync } = loadSqliteModule();
  const settled = !existsSync(`${path}-wal`) && !existsSync(`${path}-journal`);
  return new DatabaseSync(settled ? `${sqliteFileUri(path)}?mode=ro&immutable=1` : path, { readOnly: true });
}

/** Restrict the journal database and its WAL/SHM siblings to mode 0o600. */
export function secureJournalFilePermissions(dbPath: string): void {
  secureSqliteFiles(dbPath);
}

/** Store-owned SQLite safety probe structurally matching `runtime-contract/durable-replica.ts#SqliteFileProbe`. */
export const sqliteFileProbe = Object.freeze({
  userObjectFilter: SQLITE_USER_OBJECT,
  loadSqliteModule,
  openCopyReadOnly: openSqliteCopyReadOnly,
  readFileUnchanged: readSqliteFileUnchanged,
});
