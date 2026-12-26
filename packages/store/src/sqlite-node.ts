import type { DatabaseSync } from 'node:sqlite';

/**
 * SQL condition on a `sqlite_schema` row's `name` keeping user objects
 * (`name NOT LIKE 'sqlite_%'` would treat `_` as a wildcard).
 */
export const SQLITE_USER_OBJECT = "substr(name, 1, 7) <> 'sqlite_'";

const builtin = <K extends 'node:fs' | 'node:os' | 'node:path' | 'node:sqlite'>(name: K) => process.getBuiltinModule(name);

function loadSqlite() {
  const sqlite = builtin('node:sqlite');
  if (!sqlite) throw new Error('node:sqlite is not available in this runtime');
  return sqlite;
}

function readHead(fs: ReturnType<typeof builtin<'node:fs'>>, name: string, size: number): Buffer {
  const fd = fs.openSync(name, 'r');
  try {
    const buf = Buffer.alloc(size);
    return buf.subarray(0, fs.readSync(fd, buf, 0, size, 0));
  } finally { fs.closeSync(fd); }
}

/** An existing file could not be opened read-only for its format check. */
export class SqliteReadOnlyOpenError extends Error {
  constructor(readonly path: string, options: { cause: unknown }) {
    super(`SQLite file ${path} could not be opened read-only to check its format`, options);
    this.name = 'SqliteReadOnlyOpenError';
  }
}

/** Run `readMetadata` on an existing, non-empty SQLite file opened read-only and immutable. */
export function readSqliteFileUnchanged<T>(path: string, readMetadata: (db: DatabaseSync) => T): T | undefined {
  if (path === ':memory:') return undefined;
  let size: number;
  try { size = builtin('node:fs').statSync(path).size; }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SqliteReadOnlyOpenError(path, { cause });
  }
  if (size === 0) return undefined;
  const { DatabaseSync } = loadSqlite();
  let db: DatabaseSync;
  try { db = new DatabaseSync(`${sqliteFileUri(path)}?mode=ro&immutable=1`, { readOnly: true }); }
  catch (cause) { throw new SqliteReadOnlyOpenError(path, { cause }); }
  try { return readMetadata(db); } finally { db.close(); }
}

/** A consistent private snapshot could not be taken, or may need journal recovery. */
export class SqliteSnapshotError extends Error {
  constructor(readonly path: string, readonly reason: 'changed' | 'hot-journal', options?: { cause: unknown }) {
    super(`SQLite snapshot of ${path} unavailable: ${reason === 'changed' ? 'files changed while copying' : 'a potentially hot rollback journal exists'}`, options);
    this.name = 'SqliteSnapshotError';
  }
}

/** Copy a SQLite store (`''`, `'-wal'`, `'-journal'`) into `directory`; throws {@link SqliteSnapshotError} on concurrent change. */
export function copySqliteStoreFiles(
  file: string,
  directory: string,
  options?: {
    readonly expectedMain?: { readonly size: number; readonly mtimeMs: number; readonly ino: number };
    readonly checkWalHeader?: boolean;
    readonly label?: string;
    readonly fs?: Pick<typeof import('node:fs'), 'copyFileSync' | 'statSync'>;
  },
): string {
  const fs = options?.fs ?? builtin('node:fs');
  const { join, basename } = builtin('node:path');
  const label = options?.label ?? file;
  const changed = (cause?: unknown) => new SqliteSnapshotError(label, 'changed', cause === undefined ? undefined : { cause });
  const fp = (s: { size: number; mtimeMs: number; ino: number } | undefined) => s && `${s.size}:${s.mtimeMs}:${s.ino}`;
  const suffixes = ['', '-wal', '-journal'];
  const fingerprint = (suffix: string) => {
    try { return fp(fs.statSync(file + suffix)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  };
  const copy = join(directory, basename(file));
  const before = suffixes.map(fingerprint);
  if (before[0] === undefined || (options?.expectedMain && before[0] !== fp(options.expectedMain))) throw changed();
  try {
    const beforeWal = options?.checkWalHeader && before[1] !== undefined ? readHead(builtin('node:fs'), `${file}-wal`, 32) : undefined;
    suffixes.forEach((suffix, i) => { if (before[i] !== undefined) fs.copyFileSync(file + suffix, copy + suffix); });
    if (beforeWal && (!beforeWal.equals(readHead(builtin('node:fs'), `${file}-wal`, 32)) || !beforeWal.equals(readHead(builtin('node:fs'), `${copy}-wal`, 32)))) {
      throw changed();
    }
    if (suffixes.some((suffix, i) => fingerprint(suffix) !== before[i])) throw changed();
  } catch (error) {
    if (error instanceof SqliteSnapshotError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && suffixes.some((suffix, i) => fingerprint(suffix) !== before[i])) {
      throw changed(error);
    }
    throw error;
  }
  return copy;
}

/** Close an opened SQLite handle before rethrowing an initialization error, or throw an `AggregateError` if close also fails. */
export function closeSqliteOnInitFailure(
  db: DatabaseSync,
  error: unknown,
  message: string,
  close: (db: DatabaseSync) => void = (handle) => handle.close(),
): never {
  try { close(db); } catch (closeError) { throw new AggregateError([error, closeError], message); }
  throw error;
}

/** Restrict `dbPath` and any existing `-wal`/`-shm` siblings to mode `0o600`. No-op for `:memory:`. */
export function secureSqliteFiles(dbPath: string, realpath = false): void {
  if (dbPath === ':memory:') return;
  const fs = builtin('node:fs');
  const base = realpath ? fs.realpathSync(dbPath) : dbPath;
  for (const file of [base, `${base}-wal`, `${base}-shm`]) {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  }
}

/** Read committed main-file and WAL data from a writable private copy, without opening the original. */
export function readSqliteSnapshot<T>(path: string, read: (db: DatabaseSync, copyPath: string) => T): T | undefined {
  if (path === ':memory:' || path === '') return undefined;
  const fs = builtin('node:fs');
  let file: string;
  let initial: ReturnType<typeof fs.statSync> | undefined;
  try {
    file = fs.realpathSync(path);
    initial = fs.statSync(file);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SqliteReadOnlyOpenError(path, { cause });
  }
  if (initial.size === 0) return undefined;
  const directory = fs.mkdtempSync(builtin('node:path').join(builtin('node:os').tmpdir(), 'byok-sqlite-snapshot-'));
  try {
    const copy = copySqliteStoreFiles(file, directory, { expectedMain: initial, checkWalHeader: true, label: path });
    const journal = `${copy}-journal`;
    if (fs.existsSync(journal) && fs.statSync(journal).size > 512
      && readHead(fs, journal, 8).equals(Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]))) {
      throw new SqliteSnapshotError(path, 'hot-journal');
    }
    const { DatabaseSync } = loadSqlite();
    // Bun needs a writable copy to create WAL/SHM and may remove them on close (#2371).
    const db = new DatabaseSync(`${sqliteFileUri(copy)}?mode=rw`);
    try { return read(db, copy); } finally { db.close(); }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

const EXTENDED = '\\\\?\\';

/** Apply the Windows extended-length prefix when a SQLite store path approaches MAX_PATH. */
export function sqliteOpenPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || path === ':memory:') return path;
  const absolute = builtin('node:path').win32.resolve(path);
  return absolute.startsWith(EXTENDED) || absolute.length < 240 ? absolute : EXTENDED + absolute;
}

/** A SQLite `file:` URI naming `path`, preserving Windows extended-length paths and percent-encoding special bytes. */
export function sqliteFileUri(path: string, platform: NodeJS.Platform = process.platform): string {
  const target = platform === 'win32' ? sqliteOpenPath(path, platform) : builtin('node:path').posix.resolve(path);
  let encoded = '';
  for (const byte of new TextEncoder().encode(target)) {
    const char = String.fromCharCode(byte);
    encoded += /[A-Za-z0-9._~/-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return `file:${encoded}`;
}

/** Store-owned SQLite safety probe injected into worker durable-replica helpers. */
export const sqliteFileProbe = Object.freeze({
  userObjectFilter: SQLITE_USER_OBJECT,
  loadSqliteModule: loadSqlite,
  openCopyReadOnly(path: string): DatabaseSync {
    const { DatabaseSync } = loadSqlite();
    const fs = builtin('node:fs');
    const settled = !fs.existsSync(`${path}-wal`) && !fs.existsSync(`${path}-journal`);
    return new DatabaseSync(settled ? `${sqliteFileUri(path)}?mode=ro&immutable=1` : path, { readOnly: true });
  },
  readFileUnchanged: readSqliteFileUnchanged,
});
