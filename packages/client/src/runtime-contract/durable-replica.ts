/** `<storeDir>/durable-replicas`: the replica root the daemon hands pi-durable. */
export const DURABLE_REPLICA_DIRNAME = 'durable-replicas';

/**
 * Store-supplied SQLite file safety probe injected into `worker`'s pi-durable
 * replica/storage modules so `worker` has zero static imports of `store`.
 */
export interface SqliteFileProbe {
  readonly userObjectFilter: string;
  loadSqliteModule(): typeof import('node:sqlite');
  openCopyReadOnly(file: string): import('node:sqlite').DatabaseSync;
  readFileUnchanged<T>(file: string, readMetadata: (db: import('node:sqlite').DatabaseSync) => T): T | undefined;
}

/** Worker-supplied durable replica lock/reset hooks injected into `device` retention. */
export interface DurableReplicaRetentionOps {
  acquireReplicaLock(file: string, leaseId: string): Promise<{ release(): void }>;
  resetReplica(file: string): Promise<void>;
}
