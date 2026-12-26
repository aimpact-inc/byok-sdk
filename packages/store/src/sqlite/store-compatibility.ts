import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StoreCompatibility } from '../store-compatibility.js';
import { SqliteSnapshotError, copySqliteStoreFiles } from '../sqlite-node.js';
import { openSqliteCoordinatorForCheck } from '../stores/sqlite/index.js';
import { SqliteSchemaError, SqliteUnavailableError } from '../sqlite-support.js';

/** Store compatibility precheck for the embedded server SQLite store (#1102). */
export async function inspectSqliteStore(path: string): Promise<StoreCompatibility> {
  const file = resolve(path);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return { store: 'server-sqlite', path: file, verdict: 'absent', reason: 'No store file at this path' };
  if (!stat.isFile()) return { store: 'server-sqlite', path: file, verdict: 'rejected', reason: 'The store path is not a regular file' };
  const directory = mkdtempSync(join(tmpdir(), 'byok-store-check-'));
  try {
    let copy: string;
    try { copy = copySqliteStoreFiles(file, directory, { expectedMain: stat, fs: { copyFileSync, statSync } }); }
    catch (error) {
      if (error instanceof SqliteSnapshotError && error.reason === 'changed') {
        throw new Error(`${file} changed while it was being checked; stop the server that owns it and check again`, { cause: error });
      }
      throw error;
    }
    try {
      const coordinator = openSqliteCoordinatorForCheck(copy, {
        consume: () => Promise.reject(new Error('the store precheck does not deliver wakes')),
      });
      await coordinator.close();
    } catch (error) {
      if (error instanceof SqliteUnavailableError) throw error;
      return { store: 'server-sqlite', path: file, ...refusal(error) };
    }
    return { store: 'server-sqlite', path: file, verdict: 'accepted', reason: 'This build opens the store' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function refusal(error: unknown): Pick<StoreCompatibility, 'verdict' | 'code' | 'reason'> {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof SqliteSchemaError) {
    const older = error.code === 'SQLITE_SCHEMA_UNSUPPORTED'
      && error.foundVersion !== undefined && /^\d+$/.test(error.foundVersion)
      && /^\d+$/.test(error.requiredVersion) && Number(error.foundVersion) < Number(error.requiredVersion);
    return { verdict: older ? 'new-path-repair' : 'rejected', code: error.code, reason };
  }
  const code = (error as { code?: unknown } | null)?.code;
  return { verdict: 'rejected', ...(typeof code === 'string' ? { code } : {}), reason };
}
