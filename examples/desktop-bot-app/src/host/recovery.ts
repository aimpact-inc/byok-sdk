/**
 * Recovery commands run by the Host executable re-entered after the shell
 * stopped the Host (`byok-desktop-start-fresh`, `byok-desktop-snapshot`,
 * `byok-desktop-snapshot-status`, `byok-desktop-restore`). Running here keeps
 * store layout resolution and file manipulation solely in the Host (#1499 D4,
 * #1917, #2459).
 */
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { DeviceCredentialStore, DeviceRoot, IdentityError, SqliteProviderProfileStore, forget, inspectProviderProfileStore } from '@byok-sdk/device';
import type { DeviceCredentialBackend } from '@byok-sdk/platform';
import { ByokKeysError, type KeyStore } from '@byok-sdk/platform';
import { RESTORE_COMMAND, SNAPSHOT_COMMAND, SNAPSHOT_STATUS_COMMAND, START_FRESH_COMMAND, type RestoreReceipt, type SnapshotReceipt, type SnapshotStatusReceipt, type StartFreshReceipt } from '../recovery/protocol.ts';
import { allRemoteSecretNames } from './connect/mobile-custody.ts';
import type { ProductAccountAdapter } from './connect/types.ts';
import { keysDbPath } from './keys/launcher.ts';
import { ciMacosKeychainPath, platformSecretStore } from './keys/secret-store.ts';
import {
  asideSets,
  completeSnapshot,
  moveAll,
  moveBack,
  MoveBackError,
  restoreSnapshot,
  snapshotStores,
  startFreshMoves,
  type Move,
  type StoreLayout,
} from '../recovery/stores.ts';

async function pathExists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export interface StartFreshOptions {
  readonly layout: StoreLayout;
  /** `HostIdentity.storageProductId`, whose device enrollment Start fresh clears. */
  readonly productId: string;
  /** `HostIdentity.secretServicePrefix`; omitted, the SDK default prefix of the default profile. */
  readonly secretServicePrefix?: string;
  readonly stamp: string;
  /** `DeviceEngineOptions.nativeAssetRoot` of a packaged Windows Host. */
  readonly nativeAssetRoot?: string;
  /** Tests inject the device credential backend, as the daemon takes one. */
  readonly deviceCredentials?: DeviceCredentialBackend;
  /** Tests inject an in-memory secret store for Host remote-control static keys. */
  readonly remoteSecrets?: Pick<KeyStore<string>, 'delete'>;
  /** CI-only macOS keychain override (defaults to `BYOK_CI_MACOS_KEYCHAIN_PATH` when `CI=true` on macOS). */
  readonly macosKeychainPath?: string;
  /** The user chose Start fresh after a store_not_bound refusal. */
  readonly replaceOtherStore?: true;
  /** Product builds supply their custody-owning adapter to the Start fresh role. */
  readonly productAccount?: Pick<ProductAccountAdapter, 'unpair'>;
}

/** Single-segment validation for stamps and snapshot version directory names (rejects traversal and separators). */
function requireSegment(value: string | undefined, pattern: RegExp, errorMessage: string): string {
  if (!value || value === '.' || value === '..' || !pattern.test(value)) throw new Error(errorMessage);
  return value;
}

const requireStamp = (args: readonly string[], index: number, command: string): string =>
  requireSegment(args[index], /^[0-9TZ.-]+$/, `${command} requires a single-segment aside stamp`);

const requireVersion = (args: readonly string[], index: number, command: string): string =>
  requireSegment(args[index], /^[0-9A-Za-z._+-]+$/, `${command} requires a single-segment version`);

const writeReceipt = async <T extends { readonly ok: boolean }>(receipt: T): Promise<number> => {
  await new Promise<void>((resolve, reject) => process.stdout.write(`${JSON.stringify(receipt)}\n`, error => (error ? reject(error) : resolve())));
  return receipt.ok ? 0 : 1;
};

/**
 * Ensures no custody child holds the keys configuration lock during S1 store
 * work (P1-6). Snapshot holds the SQLite configuration lock across its entire
 * copy, while restore/startFresh close the lock handle immediately before moving
 * `host/` so Windows does not reject directory renames (`EBUSY`), relying on the
 * shell `MaintenanceLock` custody exclusion against new custody spawns.
 */
export async function withKeysConfigurationIdle<T>(hostStorageRoot: string, action: () => Promise<T>): Promise<T> {
  const keysDb = keysDbPath(hostStorageRoot);
  const inspection = await inspectProviderProfileStore(keysDb);
  if (inspection.verdict !== 'accepted') return action();
  const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true, configurationLockWaitMs: 0 });
  let lock: Awaited<ReturnType<SqliteProviderProfileStore['acquireConfigurationLock']>> | undefined;
  try {
    lock = await store.acquireConfigurationLock();
    return await action();
  } finally {
    try {
      await lock?.release();
    } finally {
      await store.close();
    }
  }
}

async function assertKeysConfigurationIdle(hostStorageRoot: string): Promise<void> {
  await withKeysConfigurationIdle(hostStorageRoot, async () => {});
}

/**
 * Moves the SDK store, the Host stores with their snapshots, and the Agent homes
 * aside, then clears the device enrollment of the moved SDK store and deletes
 * the Host's remote-control static keys from `platformSecretStore`, so the next
 * Host pairs a new device and invalidates all prior phone pairings in one step.
 * The moves come first because they can be undone and the clears cannot: a
 * failed move, or a clear the SDK/keychain refuses, moves everything back.
 */
export async function startFresh(options: StartFreshOptions): Promise<readonly Move[]> {
  const macosKeychainPath = options.deviceCredentials === undefined
    ? (options.macosKeychainPath ?? ciMacosKeychainPath())
    : undefined;
  const hostDir = path.join(options.layout.hostStorageRoot, 'host');
  const remoteDir = path.join(options.layout.hostStorageRoot, 'remote');
  const hadRemoteBeforeMove = options.remoteSecrets !== undefined
    || await pathExists(remoteDir)
    || await pathExists(path.join(hostDir, 'remote-port'))
    || await pathExists(path.join(hostDir, 'remote-key-id'));
  const done = await moveAll([
    ...startFreshMoves(options.layout, options.stamp),
    { from: remoteDir, to: `${remoteDir}.aside-${options.stamp}` },
  ]);
  const store = done.find(move => move.from === options.layout.storeDir);
  try {
    if (options.productAccount) {
      try { await options.productAccount.unpair(AbortSignal.timeout(30_000)); }
      catch { throw new Error('Could not clear product account custody'); }
    }
    if (store !== undefined) {
      const root = await DeviceRoot.open(store.to);
      try {
        const credentials = options.deviceCredentials ?? new DeviceCredentialStore({
          productId: options.productId,
          storeDir: store.to,
          ...(options.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: options.nativeAssetRoot }),
          ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
        });
        await forget(root, options.productId, credentials, {
          ...(options.replaceOtherStore ? { replaceOtherStore: true } : {}),
        });
      } finally {
        await root.close();
      }
    }
    if (hadRemoteBeforeMove) {
      const remoteSecrets = options.remoteSecrets ?? platformSecretStore<string>({
        secretServicePrefix: options.secretServicePrefix,
        ...(options.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: options.nativeAssetRoot }),
        ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
      });
      for (const secretName of allRemoteSecretNames(options.productId)) {
        await remoteSecrets.delete(secretName);
      }
    }
  } catch (error) {
    await moveBack(done, error);
  }
  return done;
}

/** The re-entered command: one receipt line on stdout; exit 0 only when the stores moved and the enrollment cleared. */
export async function runStartFreshCommand(args: readonly string[], options: Omit<StartFreshOptions, 'stamp' | 'replaceOtherStore'>): Promise<number> {
  const replaceOtherStore = args.length === 3 && args[2] === '--replace-other-store';
  if (args.length !== 2 && !replaceOtherStore) {
    throw new Error(`${START_FRESH_COMMAND} requires the aside stamp and accepts --replace-other-store after a store_not_bound refusal`);
  }
  const stamp = requireStamp(args, 1, START_FRESH_COMMAND);
  let receipt: StartFreshReceipt;
  try {
    await assertKeysConfigurationIdle(options.layout.hostStorageRoot);
    receipt = { ok: true, moved: await startFresh({ ...options, stamp, ...(replaceOtherStore ? { replaceOtherStore } : {}) }) };
  } catch (error) {
    const failure = error instanceof MoveBackError ? error.cause : error;
    const code = failure instanceof ByokKeysError || failure instanceof IdentityError ? failure.code : 'start_fresh_failed';
    receipt = { ok: false, code, message: (error as Error).message, movedBack: !(error instanceof MoveBackError) };
  }
  return writeReceipt(receipt);
}

/** Re-entered S1 command: atomically copies current stores into `<hostStorageRoot>/host/snapshots/<version>`. */
export async function runSnapshotCommand(args: readonly string[], options: { readonly layout: StoreLayout }): Promise<number> {
  if (args.length !== 2) throw new Error(`${SNAPSHOT_COMMAND} takes one argument: the app version`);
  const version = requireVersion(args, 1, SNAPSHOT_COMMAND);
  let receipt: SnapshotReceipt;
  try {
    receipt = await withKeysConfigurationIdle(options.layout.hostStorageRoot, async () => ({
      ok: true,
      target: await snapshotStores(options.layout, version),
    }));
  } catch (error) {
    receipt = { ok: false, code: error instanceof ByokKeysError ? error.code : 'snapshot_failed', message: (error as Error).message };
  }
  return writeReceipt(receipt);
}

/** Re-entered S1 command: reports whether a complete snapshot of `<version>` exists on disk. */
export async function runSnapshotStatusCommand(args: readonly string[], options: { readonly layout: StoreLayout }): Promise<number> {
  if (args.length !== 2) throw new Error(`${SNAPSHOT_STATUS_COMMAND} takes one argument: the app version`);
  const version = requireVersion(args, 1, SNAPSHOT_STATUS_COMMAND);
  let receipt: SnapshotStatusReceipt;
  try {
    const [snapshot, aside] = await Promise.all([completeSnapshot(options.layout, version), asideSets(options.layout)]);
    receipt = { ok: true, snapshot: snapshot === undefined ? null : { version, target: snapshot.directory, at: snapshot.at }, aside };
  } catch (error) {
    receipt = { ok: false, code: 'snapshot_status_failed', message: (error as Error).message };
  }
  return writeReceipt(receipt);
}

/** Re-entered S1 command: atomically restores `<version>`'s complete snapshot after moving current stores aside with `<stamp>`. */
export async function runRestoreCommand(args: readonly string[], options: { readonly layout: StoreLayout }): Promise<number> {
  if (args.length !== 3) throw new Error(`${RESTORE_COMMAND} takes two arguments: the app version and aside stamp`);
  const version = requireVersion(args, 1, RESTORE_COMMAND);
  const stamp = requireStamp(args, 2, RESTORE_COMMAND);
  let receipt: RestoreReceipt;
  try {
    await assertKeysConfigurationIdle(options.layout.hostStorageRoot);
    receipt = { ok: true, asidePath: await restoreSnapshot(options.layout, version, stamp) };
  } catch (error) {
    receipt = {
      ok: false,
      code: error instanceof ByokKeysError ? error.code : 'restore_failed',
      message: (error as Error).message,
      movedBack: !(error instanceof MoveBackError),
    };
  }
  return writeReceipt(receipt);
}
