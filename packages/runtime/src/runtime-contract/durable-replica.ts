import { promises as fs } from 'node:fs';

/** `<storeDir>/durable-replicas`: the replica root the daemon hands pi-durable. */
export const DURABLE_REPLICA_DIRNAME = 'durable-replicas';

/**
 * Store-supplied SQLite file safety probe. The replica code takes it as an
 * argument, so neither `runtime` nor `worker` imports `store`.
 */
export interface SqliteFileProbe {
  readonly userObjectFilter: string;
  loadSqliteModule(): typeof import('node:sqlite');
  openCopyReadOnly(file: string): import('node:sqlite').DatabaseSync;
  readFileUnchanged<T>(file: string, readMetadata: (db: import('node:sqlite').DatabaseSync) => T): T | undefined;
}

const LOCK_OWNER_SCHEMA = 'owner (slot INTEGER PRIMARY KEY CHECK(slot=1), lease_id TEXT NOT NULL)';

/** The lock database `acquireReplicaLock` holds for the replica database `file`. */
export function replicaLockPath(file: string): string {
  return `${file}.lock.sqlite`;
}

/** `'empty'` for a database with no schema objects, `'lock'` for exactly the writer-lock table, otherwise `'other'`. */
function lockSchema(db: import('node:sqlite').DatabaseSync): 'empty' | 'lock' | 'other' {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  if (objects.length === 0) return 'empty';
  const owner = objects[0];
  return objects.length === 1 && owner?.type === 'table' && owner.name === 'owner'
    && owner.tbl_name === 'owner' && owner.sql === `CREATE TABLE ${LOCK_OWNER_SCHEMA}` ? 'lock' : 'other';
}

/** Inspect a private copy; database errors must reach the compatibility refusal. */
export function isReplicaWriterLock(file: string, probe: SqliteFileProbe): boolean {
  const db = probe.openCopyReadOnly(file);
  try {
    if (lockSchema(db) !== 'lock') return false;
    const rows = db.prepare('SELECT slot, lease_id FROM owner').all();
    return rows.length === 1 && rows[0]?.slot === 1 && typeof rows[0].lease_id === 'string' && rows[0].lease_id.length > 0;
  } finally { db.close(); }
}

/** SQLite locking_mode=EXCLUSIVE retains the OS lock until close, including after commit. */
export async function acquireReplicaLock(file: string, leaseId: string, probe: SqliteFileProbe): Promise<{ release(): void }> {
  const lockPath = replicaLockPath(file);
  try {
    const stat = await fs.lstat(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid durable replica lock file');
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  // Lock names overlap valid task names, so the lock path can hold another
  // task's replica: it is never written unless it is a lock or empty.
  const OTHER = 'durable replica lock path holds another database';
  if (probe.readFileUnchanged(lockPath, lockSchema) === 'other') throw new Error(OTHER);
  const { DatabaseSync } = probe.loadSqliteModule();
  const db = new DatabaseSync(lockPath);
  let schema: 'empty' | 'lock' | 'other';
  try {
    // The main file cannot show another replica's schema that is still only in
    // its WAL; this connection can. Decide before the journal mode switch, DDL
    // or owner write.
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    try { schema = lockSchema(db); } finally { db.exec('ROLLBACK'); }
  } catch { db.close(); throw new Error('durable replica is locked or invalid'); }
  if (schema === 'other') { db.close(); throw new Error(OTHER); }
  try {
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; CREATE TABLE IF NOT EXISTS ${LOCK_OWNER_SCHEMA}; BEGIN EXCLUSIVE;`);
    db.prepare('INSERT OR REPLACE INTO owner(slot,lease_id) VALUES(1,?)').run(leaseId);
    db.exec('COMMIT');
  } catch { db.close(); throw new Error('durable replica is locked or invalid'); }
  let released = false;
  return { release() { if (!released) { db.close(); released = true; } } };
}

/** Called under the replica lock BEFORE Harness.open on a new execution. */
export async function resetReplica(file: string): Promise<void> {
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      const stat = await fs.lstat(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('untrusted durable replica pathname');
      await fs.unlink(candidate);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
