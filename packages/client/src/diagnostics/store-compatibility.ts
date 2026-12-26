import { copyFileSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StoreCompatibility } from '@byok-sdk/core';
import { copySqliteStoreFiles, SqliteSnapshotError } from '@byok-sdk/core/sqlite-node';
import { JournalCorruptError, JournalUnavailableError } from '../daemon/journal/journal.js';
import { JOURNAL_DB_FILENAME, SqliteLocalTaskJournal } from '../daemon/journal/sqlite-journal.js';
import { loadSqliteModule, sqliteFileProbe } from '../util/sqlite-support.js';
import { DURABLE_REPLICA_DIRNAME, durableReplicaFiles, isReplicaWriterLock } from '../adapters/pi-durable/replica.js';
import { closeLocalDurableStorage, openExistingLocalDurableStorage } from '../adapters/pi-durable/storage.js';

export interface InspectDaemonStoresInput {
  /** The daemon's resolved store directory (`DaemonConfig.storeDir` or its default). */
  readonly storeDir: string;
}

/** Store compatibility precheck for the daemon journal and every pi-durable replica (#1102). */
export async function inspectDaemonStores(input: InspectDaemonStoresInput): Promise<readonly StoreCompatibility[]> {
  const storeDir = resolve(input.storeDir);
  loadSqliteModule();
  const results = [await inspectJournal(storeDir)];
  for (const replica of listReplicas(join(storeDir, DURABLE_REPLICA_DIRNAME))) {
    const result = await inspectDurableReplica(replica);
    if (result !== undefined) results.push(result);
  }
  return results;
}

async function inspectJournal(storeDir: string): Promise<StoreCompatibility> {
  return inspectCopy('client-journal', join(storeDir, JOURNAL_DB_FILENAME), async (copy) => {
    const journal = new SqliteLocalTaskJournal({ storeDir: resolve(copy, '..') });
    await journal.close();
  }, (error) => (error instanceof JournalUnavailableError || error instanceof JournalCorruptError)
    ? { verdict: 'rejected', code: error.name, reason: error.message } : undefined);
}

async function inspectDurableReplica(file: string): Promise<StoreCompatibility | undefined> {
  return inspectCopy('pi-durable', file, async (copy) => {
    const storage = await openExistingLocalDurableStorage(copy, sqliteFileProbe);
    await closeLocalDurableStorage(storage);
  }, () => undefined, (copy) => isReplicaWriterLock(copy, sqliteFileProbe));
}

type Refusal = Pick<StoreCompatibility, 'verdict' | 'code' | 'reason'>;

async function inspectCopy(
  store: StoreCompatibility['store'], file: string, open: (copy: string) => Promise<void>,
  classify: (error: unknown) => Refusal | undefined,
): Promise<StoreCompatibility>;
async function inspectCopy(
  store: StoreCompatibility['store'], file: string, open: (copy: string) => Promise<void>,
  classify: (error: unknown) => Refusal | undefined, omit: (copy: string) => boolean,
): Promise<StoreCompatibility | undefined>;
async function inspectCopy(
  store: StoreCompatibility['store'], file: string, open: (copy: string) => Promise<void>,
  classify: (error: unknown) => Refusal | undefined, omit?: (copy: string) => boolean,
): Promise<StoreCompatibility | undefined> {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return { store, path: file, verdict: 'absent', reason: 'No store file at this path' };
  if (!stat.isFile()) return { store, path: file, verdict: 'rejected', reason: 'The store path is not a regular file' };
  const directory = mkdtempSync(join(tmpdir(), 'byok-store-check-'));
  try {
    let copy: string;
    try { copy = copySqliteStoreFiles(file, directory, { expectedMain: stat, fs: { copyFileSync, statSync } }); }
    catch (error) {
      if (error instanceof SqliteSnapshotError && error.reason === 'changed') {
        throw new Error(`${file} changed while it was being checked; stop the daemon that owns it and check again`, { cause: error });
      }
      throw error;
    }
    try {
      if (omit?.(copy)) return undefined;
      await open(copy);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: unknown } | null)?.code;
      return { store, path: file, ...(classify(error) ?? { verdict: 'rejected', ...(typeof code === 'string' ? { code } : {}), reason }) };
    }
    return { store, path: file, verdict: 'accepted', reason: 'This build opens the store' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function listReplicas(root: string): string[] {
  const replicas: string[] = [];
  for (const binding of readDirectory(root)) {
    if (!binding.isDirectory()) continue;
    const directory = join(root, binding.name);
    const files = readDirectory(directory).filter((entry) => entry.isFile()).map((entry) => entry.name);
    for (const name of durableReplicaFiles(files)) replicas.push(join(directory, name));
  }
  return replicas.sort();
}

function readDirectory(directory: string): import('node:fs').Dirent[] {
  try { return readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
