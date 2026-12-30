import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ensureSecureDir } from '@byok-sdk/platform';
import type { SqliteFileProbe } from '@byok-sdk/runtime/internal';
export { DURABLE_REPLICA_DIRNAME, acquireReplicaLock, replicaLockPath, resetReplica } from '@byok-sdk/runtime/internal';
export type { SqliteFileProbe } from '@byok-sdk/runtime/internal';

const REPLICA_FILE_PREFIX = 'durable-';
const REPLICA_FILE_SUFFIX = '.sqlite';

/**
 * Every candidate `admitReplica` can produce. Lock names overlap valid task
 * names, so only the database contents can identify a writer lock.
 */
export function durableReplicaFiles(names: readonly string[]): string[] {
  return names.filter((name) => name.startsWith(REPLICA_FILE_PREFIX) && name.endsWith(REPLICA_FILE_SUFFIX));
}

/** Inspect an existing private copy and close its read-only handle even on refusal. */
export function inspectReplicaDatabase<T>(
  file: string,
  inspect: (db: import('node:sqlite').DatabaseSync) => T,
  probe: SqliteFileProbe,
): T {
  const db = probe.openCopyReadOnly(file);
  try { return inspect(db); } finally { db.close(); }
}

/**
 * Read a file whose format its main file cannot show, because the schema is
 * still in a WAL that was never checkpointed: on a writable connection, inside
 * a transaction that is rolled back, so nothing is written before the caller
 * decides. Opening still replays the WAL; that is the accepted residual.
 */
export function readInRolledBackTransaction<T>(
  file: string,
  read: (db: import('node:sqlite').DatabaseSync) => T,
  probe: SqliteFileProbe,
): T {
  const { DatabaseSync } = probe.loadSqliteModule();
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('BEGIN IMMEDIATE');
    try { return read(db); } finally { db.exec('ROLLBACK'); }
  } finally { db.close(); }
}

export interface DurableReplicaBinding {
  readonly agentRef: Readonly<{ tenantId: string; agentId: string; profileRevision: string }>;
  readonly taskId: string;
  readonly leaseId: string;
  readonly canonicalHome: string;
}
const within = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};
export function assertReplicaDisjoint(root: string, home: string): void {
  if (within(path.resolve(root), path.resolve(home)) || within(path.resolve(home), path.resolve(root))) {
    throw new Error('durable replica root overlaps canonical Agent home');
  }
}
export async function admitReplica(root: string, binding: DurableReplicaBinding): Promise<string> {
  if (!path.isAbsolute(root) || !path.isAbsolute(binding.canonicalHome) || !binding.taskId || !binding.leaseId) throw new Error('invalid durable replica authority');
  assertReplicaDisjoint(root, binding.canonicalHome);
  // Reject aliases before permission hardening or directory creation can touch the workspace.
  try { if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('durable replica root is a symlink'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const parent = await fs.realpath(path.dirname(root));
  assertReplicaDisjoint(path.join(parent, path.basename(root)), await fs.realpath(binding.canonicalHome));
  await ensureSecureDir(root);
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('durable replica root is not a regular private directory');
  const canonicalRoot = await fs.realpath(root), canonicalHome = await fs.realpath(binding.canonicalHome);
  assertReplicaDisjoint(canonicalRoot, canonicalHome);
  const agent = createHash('sha256').update(JSON.stringify([binding.agentRef.tenantId, binding.agentRef.agentId, binding.agentRef.profileRevision])).digest('hex');
  const directory = path.join(canonicalRoot, agent);
  await ensureSecureDir(directory);
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || await fs.realpath(directory) !== directory) throw new Error('durable replica binding directory drift');
  // taskId remains the request identity; percent encoding is only a filename representation.
  const name = encodeURIComponent(binding.taskId);
  if (Buffer.byteLength(name) > 180) throw new Error('durable task id exceeds filename budget');
  return path.join(directory, `${REPLICA_FILE_PREFIX}${name}${REPLICA_FILE_SUFFIX}`);
}
