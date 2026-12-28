import { copyFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StoreCompatibility } from '@byok-sdk/store';
import { SqliteSnapshotError, copySqliteStoreFiles } from '@byok-sdk/store/sqlite';
import { ByokKeysError } from '@byok-sdk/platform';
import { SqliteProviderProfileStore } from './sqlite-profile-store.js';
import { loadSqliteModule } from './sqlite-support.js';

/** Store compatibility precheck for the provider profile store (#1102). */
export async function inspectProviderProfileStore(path: string): Promise<StoreCompatibility> {
  const file = resolve(path);
  const stat = statSync(file, { throwIfNoEntry: false });
  if (stat === undefined) return { store: 'keys-profile-store', path: file, verdict: 'absent', reason: 'No store file at this path' };
  if (!stat.isFile()) return { store: 'keys-profile-store', path: file, verdict: 'rejected', reason: 'The store path is not a regular file' };
  loadSqliteModule();
  const directory = mkdtempSync(join(tmpdir(), 'byok-store-check-'));
  try {
    let copy: string;
    try { copy = copySqliteStoreFiles(file, directory, { expectedMain: stat, fs: { copyFileSync, statSync } }); }
    catch (error) {
      if (error instanceof SqliteSnapshotError && error.reason === 'changed') {
        throw new Error(`${file} changed while it was being checked; close the process that writes it and check again`, { cause: error });
      }
      throw error;
    }
    const refusal = await openRefusal(copy);
    if (refusal === undefined) return { store: 'keys-profile-store', path: file, verdict: 'accepted', reason: 'This build opens the store' };
    return refused(file, refusal);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function openRefusal(file: string): Promise<unknown> {
  try { await new SqliteProviderProfileStore({ path: file }).close(); return undefined; }
  catch (error) { return error; }
}

function refused(file: string, error: unknown): StoreCompatibility {
  const reason = error instanceof Error ? error.message : String(error);
  const code = error instanceof ByokKeysError ? error.code : (error as { code?: unknown } | null)?.code;
  const stale = error instanceof ByokKeysError && error.code === 'PROVIDER_STORE_SCHEMA_STALE';
  return {
    store: 'keys-profile-store', path: file, verdict: stale ? 'new-path-repair' : 'rejected',
    ...(typeof code === 'string' ? { code } : {}), reason,
  };
}
