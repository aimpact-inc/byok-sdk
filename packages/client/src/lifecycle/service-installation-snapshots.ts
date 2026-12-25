import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { StoreCompatibilityVerdict } from '@byok-sdk/core';
import type { HeldServiceLifecycle, ManagedServiceLifecycle } from './managed-lifecycle.js';
import type { ServiceInstallationOptions, ServiceStoreVerdict } from './service-installation.js';
import {
  exists,
  FailureList,
  INSTALL_SNAPSHOT_PREFIX,
  joinLater,
  listDir,
  PreparationFailure,
  REPAIR_SNAPSHOT_PREFIX,
  storePathError,
  typedParts,
  unfinishedFailure,
  writeFileAtomic,
  type ServiceInstallationErrorCtor,
} from './service-installation-errors.js';
import type { ServiceProgram } from './service-types.js';
import {
  canonical,
  checkRestoreTargets,
  checkStorePaths,
  directoryStorePath,
  mkdirReal,
  parseSnapshotRecord,
  SNAPSHOT_FORMAT,
  type SnapshotEntry,
  type SnapshotRecord,
} from './store-path-identity.js';

/** A SQLite store is its main file plus a WAL or a hot rollback journal; `-shm` is rebuilt and is removed on restore. */
const STORE_FILE_SUFFIXES = ['', '-wal', '-journal'] as const;
const STORE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const STORE_KINDS: ReadonlySet<unknown> = new Set([undefined, 'file', 'directory']);
/** A directory store's tree is copied as it is: links stay links, nothing is overwritten, a clone where the file system has one. */
const TREE_COPY = { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true, mode: fsConstants.COPYFILE_FICLONE } as const;
const VERDICTS: ReadonlySet<StoreCompatibilityVerdict> = new Set(['accepted', 'migration-required', 'new-path-repair', 'rejected', 'absent']);

export interface SnapshotOpsContext {
  readonly opts: ServiceInstallationOptions;
  readonly lifecycle: ManagedServiceLifecycle;
  readonly root: string;
  readonly versionsDir: string;
  readonly snapshotsDir: string;
  readonly platform: NodeJS.Platform;
  readonly Err: ServiceInstallationErrorCtor;
  getServiceDirs(): readonly string[];
  currentVersion(): Promise<string | undefined>;
  stopQuiescent(stopService?: boolean): Promise<() => Promise<unknown[]>>;
  removeUnit(held: HeldServiceLifecycle): Promise<void>;
}

export function createSnapshotOps(ctx: SnapshotOpsContext) {
  const { opts, lifecycle, root, versionsDir, snapshotsDir, platform, Err } = ctx;

  /** Runs the staged candidate's precheck and returns its verdicts. */
  async function precheck(id: string): Promise<ServiceStoreVerdict[]> {
    const program = opts.precheck(path.join(versionsDir, id));
    const { code, stdout } = await runProgram(program);
    if (code !== 0 && code !== 2) throw new Err('precheck_failed');
    let stores: unknown;
    try {
      stores = (JSON.parse(stdout) as { stores?: unknown }).stores;
    } catch {
      throw new Err('precheck_failed');
    }
    if (!Array.isArray(stores) || !stores.every(isServiceStoreVerdict)) throw new Err('precheck_failed');
    const checked = await checkStorePaths(stores.map((store) => store.path), [root, ...ctx.getServiceDirs()], platform);
    if ('refusal' in checked) throw storePathError(checked.refusal, Err);
    if (stores.some(isRefused) !== (code === 2)) throw new Err('precheck_failed');
    return stores.map((store) => store.kind === 'directory' ? { ...store, path: directoryStorePath(store.path, platform) } : store);
  }

  /** A first install's store preparation, retaining the quiescent leases until the caller points `current` at the candidate. */
  async function prepareStores(candidate: string, snapshotId: string, stopService: boolean): Promise<{ release: () => Promise<unknown[]> }> {
    // A first install stops only a marked unit of our owner. Absent and
    // allowed-unmarked units rely on the store lease alone.
    let release: () => Promise<unknown[]>;
    try {
      release = await ctx.stopQuiescent(stopService);
    } catch (error) {
      throw new PreparationFailure(typedParts(error, Err));
    }
    let restoreOnFailure = false;
    try {
      const stores = await precheck(candidate);
      const refused = stores.find(isRefused);
      if (refused !== undefined) {
        throw new Err(refused.verdict === 'new-path-repair' ? 'store_repair_required' : 'store_rejected', stores);
      }
      await snapshot(snapshotId, stores);
      if (stores.some((store) => store.verdict === 'migration-required')) {
        restoreOnFailure = opts.migrate !== undefined;
        await migrateStores(candidate, stores);
      }
      return { release };
    } catch (error) {
      const errors = typedParts(error, Err);
      let unfinished: string | undefined;
      if (restoreOnFailure) {
        const failed = await restoreInstallSnapshot(snapshotId);
        if (failed !== undefined) {
          errors.push(...failed.errors);
          unfinished = `Store preparation failed and its stores could not be restored; the snapshot is retained at ${failed.kept}. Nothing was restarted.`;
        }
      }
      // A leftover is kept and never restored; its removal error must not replace the store code.
      if (unfinished === undefined) await fs.rm(path.join(snapshotsDir, snapshotId), { recursive: true, force: true }).catch(() => undefined);
      errors.push(...await release());
      throw new PreparationFailure(errors, unfinished);
    }
  }

  /**
   * Runs the Host's migration of the candidate's stores, after the snapshot
   * and while every writer is stopped, then the precheck again.
   */
  async function migrateStores(to: string, stores: readonly ServiceStoreVerdict[]): Promise<void> {
    if (opts.migrate === undefined) throw new Err('store_migration_required', stores);
    let code: number | null;
    let migrated: ServiceStoreVerdict[];
    try {
      code = await runMigrate(opts.migrate(path.join(versionsDir, to)));
      if (code !== 0) throw new Err('store_migration_failed', stores);
      migrated = await precheck(to);
    } catch (error) {
      if (error instanceof Err && error.code === 'store_migration_failed') throw error;
      throw new Err('store_migration_failed', stores, { cause: error });
    }
    if (!migrated.every((store) => store.verdict === 'accepted' || store.verdict === 'absent')) {
      throw new Err('store_migration_failed', migrated);
    }
  }

  /** Runs `migrate` and resolves to its exit code, or `null` when it cannot start. */
  function runMigrate(program: ServiceProgram): Promise<number | null> {
    return new Promise((resolve) => {
      const child = spawn(program.command, program.args, { cwd: program.cwd, stdio: 'ignore', windowsHide: true });
      child.once('error', () => resolve(null));
      child.once('exit', (code) => resolve(code));
    });
  }

  /**
   * Copies every listed store to `snapshots/<to>`: a file store's files as
   * `<index><suffix>`, a directory store's tree as `<index>.d`. `snapshot.json`
   * is written last and marks a complete snapshot.
   */
  async function snapshot(to: string, stores: readonly ServiceStoreVerdict[]): Promise<void> {
    const sources = await Promise.all(stores.map((store) => storeSources(store, Err)));
    const dir = path.join(snapshotsDir, to);
    await fs.rm(dir, { recursive: true, force: true });
    try {
      await fs.mkdir(dir, { recursive: true });
      const entries: SnapshotEntry[] = [];
      for (const [index, store] of stores.entries()) {
        const files: Record<string, string> = {};
        for (const suffix of sources[index]!) {
          const name = store.kind === 'directory' ? `${index}.d` : `${index}${suffix}`;
          if (store.kind === 'directory') await fs.cp(store.path, path.join(dir, name), TREE_COPY);
          else await fs.copyFile(`${store.path}${suffix}`, path.join(dir, name));
          files[suffix] = name;
        }
        const recorded = await canonical(store.path);
        if (typeof recorded !== 'string') throw storePathError(recorded, Err);
        entries.push({ store: store.store, path: store.path, canonical: recorded, ...(store.kind === 'directory' ? { kind: 'directory' as const } : {}), files });
      }
      await writeFileAtomic(path.join(dir, 'snapshot.json'), `${JSON.stringify({ format: SNAPSHOT_FORMAT, entries }, null, 2)}\n`);
    } catch (error) {
      // The cleanup is best effort: the receipt must say snapshot_failed, with the copy error as its cause.
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw new Err('snapshot_failed', undefined, { cause: error });
    }
  }

  /**
   * Checks every entry ({@link checkRestoreTargets}) before any store
   * changes, then restores each at the canonical path it recorded (#2106),
   * creating a missing parent as real directories.
   */
  async function restoreSnapshot(to: string): Promise<void> {
    const dir = path.join(snapshotsDir, to);
    const { entries } = await readSnapshot(to);
    const refusal = await checkRestoreTargets(entries, [root, ...ctx.getServiceDirs()], platform);
    if (refusal !== undefined) throw storePathError(refusal, Err);
    for (const entry of entries) {
      const target = entry.canonical;
      const refused = await mkdirReal(path.dirname(target));
      if (refused !== undefined) throw storePathError(refused, Err);
      if (entry.kind === 'directory') {
        await fs.rm(target, { recursive: true, force: true });
        if (entry.files[''] !== undefined) await fs.cp(path.join(dir, entry.files['']), target, TREE_COPY);
        continue;
      }
      for (const suffix of [...STORE_FILE_SUFFIXES, '-shm']) await fs.rm(`${target}${suffix}`, { force: true });
      for (const [suffix, name] of Object.entries(entry.files)) await fs.copyFile(path.join(dir, name), `${target}${suffix}`);
    }
  }

  /**
   * Restores a first install's snapshot. When the restore fails, one rename
   * marks the snapshot for repair and the result names where it is kept,
   * with every failure in order.
   */
  async function restoreInstallSnapshot(snapshotId: string): Promise<{ errors: unknown[]; kept: string } | undefined> {
    try {
      await restoreSnapshot(snapshotId);
      return undefined;
    } catch (error) {
      const kept = path.join(snapshotsDir, snapshotId);
      const repair = path.join(snapshotsDir, `${REPAIR_SNAPSHOT_PREFIX}${snapshotId.slice(INSTALL_SNAPSHOT_PREFIX.length)}`);
      try {
        await fs.rename(kept, repair);
        return { errors: [error], kept: repair };
      } catch (renameError) {
        return { errors: [error, renameError], kept: `${kept}, which recover() does not restore: restore or remove it by hand` };
      }
    }
  }

  /**
   * A symbolic link at `file` (`snapshots/` by default) is
   * `snapshots_symlinked` (#2061): each level a restore reads is checked
   * before anything under it is read or changed.
   */
  async function refuseLinkedSnapshots(file = snapshotsDir): Promise<void> {
    const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (stat?.isSymbolicLink()) {
      const error = new Err('snapshots_symlinked');
      error.message = `${error.message} (${file})`;
      throw error;
    }
  }

  /** The one reader of `snapshots/<name>/snapshot.json`. */
  async function readSnapshot(name: string): Promise<SnapshotRecord> {
    const dir = path.join(snapshotsDir, name);
    const record = parseSnapshotRecord(await fs.readFile(path.join(dir, 'snapshot.json'), 'utf8'));
    const copies = record === undefined ? [] : record.entries.flatMap((entry) => Object.values(entry.files));
    if (record !== undefined && (await Promise.all(copies.map((copyName) => exists(path.join(dir, copyName))))).every(Boolean)) return record;
    const error = new Err('snapshot_upgrade_required');
    error.message = `${error.message} (${dir})`;
    throw error;
  }

  /** Checks `snapshots/<name>` and every copy in it a restore reads, and reads its record, before the operation's first side effect. */
  async function refuseLinkedSnapshot(name: string): Promise<void> {
    const dir = path.join(snapshotsDir, name);
    const index = path.join(dir, 'snapshot.json');
    await refuseLinkedSnapshots(dir);
    await refuseLinkedSnapshots(index);
    if (!(await exists(index))) return;
    const { entries } = await readSnapshot(name);
    for (const entry of entries) {
      for (const file of Object.values(entry.files)) {
        let at = dir;
        for (const part of file.split(/[\\/]/u)) await refuseLinkedSnapshots(at = path.join(at, part));
      }
    }
  }

  async function listInstallSnapshots(): Promise<string[]> {
    return (await listDir(snapshotsDir)).filter((entry) => entry.startsWith(INSTALL_SNAPSHOT_PREFIX));
  }

  /**
   * Run first by every operation, recover() included, holding the
   * install-root gate (#2010). When an earlier first install could not restore
   * its stores, restores them from its repair snapshot and retires it.
   */
  async function restoreRepairs(held: HeldServiceLifecycle): Promise<void> {
    if ((await ctx.currentVersion()) !== undefined) return;
    const repairs = (await listInstallSnapshots()).filter((name) => name.startsWith(REPAIR_SNAPSHOT_PREFIX));
    if (repairs.length === 0) return;
    const kept = repairs.map((name) => path.join(snapshotsDir, name)).join(', ');
    for (const name of repairs) await refuseLinkedSnapshot(name);
    let inspection: Awaited<ReturnType<typeof lifecycle.inspect>> | undefined;
    let note = `The stores of an earlier failed install were not restored; the snapshot is retained at ${kept}.`;
    try {
      inspection = await lifecycle.inspect();
      const stopMarked = inspection.state === 'exact' || inspection.state === 'repairable';
      if (repairs.length > 1) {
        note = `More than one install repair snapshot exists; nothing was restored. Keep the one to restore and remove the others: ${kept}.`;
        throw new Error('more than one repair snapshot');
      }
      const release = await ctx.stopQuiescent(stopMarked);
      try {
        await restoreSnapshot(repairs[0]!);
      } catch (error) {
        throw joinLater(error, await release(), Err);
      }
      // While the repair name stays, a later operation would restore it over
      // what a restarted service wrote, so a failed rename starts nothing.
      const done = path.join(snapshotsDir, `${INSTALL_SNAPSHOT_PREFIX}${randomUUID()}`);
      try {
        await fs.rename(path.join(snapshotsDir, repairs[0]!), done);
      } catch (error) {
        note = `The stores of an earlier failed install were restored, but its repair snapshot could not be retired; it is retained at ${kept} and is restored again first.`;
        throw joinLater(error, await release(), Err);
      }
      // Restored and retired: the copy is no longer needed. A failed removal
      // leaves an ordinary install snapshot the next install refuses: report it.
      const failures: unknown[] = [];
      await fs.rm(done, { recursive: true, force: true }).catch((error: unknown) => { failures.push(error); });
      const removed = failures.length === 0;
      failures.push(...await release());
      if (failures.length > 0) {
        note = `The stores of an earlier failed install were restored${removed ? '' : `, but the retired snapshot could not be removed; remove ${done} before the next install`}${failures.length > (removed ? 0 : 1) ? ', and their gates or leases could not be released' : ''}.`;
        throw new FailureList(failures, note);
      }
    } catch (error) {
      const later: unknown[] = [];
      if (inspection?.state === 'exact' || inspection?.state === 'repairable') {
        const { unitPath } = inspection;
        await ctx.removeUnit(held).catch((removal: unknown) => { later.push(removal); note = `${note} The marked service unit could not be removed: ${unitPath}.`; });
      }
      throw unfinishedFailure([error, ...later], note, Err);
    }
  }

  return {
    precheck,
    prepareStores,
    migrateStores,
    runMigrate,
    snapshot,
    restoreSnapshot,
    restoreInstallSnapshot,
    refuseLinkedSnapshots,
    readSnapshot,
    refuseLinkedSnapshot,
    listInstallSnapshots,
    restoreRepairs,
  };
}

/**
 * The suffixes of a store that exist now: a file store's regular files, or a
 * directory store's real directory under `''`. Anything else at a store path
 * (a symlink, a directory for a file store, a file for a directory store) is
 * `precheck_failed`.
 */
async function storeSources(store: ServiceStoreVerdict, Err: ServiceInstallationErrorCtor): Promise<string[]> {
  const suffixes = store.kind === 'directory' ? [''] : [...STORE_FILE_SUFFIXES];
  const present: string[] = [];
  for (const suffix of suffixes) {
    let stat: import('node:fs').Stats;
    try {
      stat = await fs.lstat(`${store.path}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (!(store.kind === 'directory' ? stat.isDirectory() : stat.isFile())) throw new Err('precheck_failed');
    present.push(suffix);
  }
  return present;
}

function isServiceStoreVerdict(value: unknown): value is ServiceStoreVerdict {
  if (typeof value !== 'object' || value === null) return false;
  const store = value as Record<string, unknown>;
  return typeof store.store === 'string' && STORE_ID.test(store.store) && typeof store.path === 'string' && path.isAbsolute(store.path)
    && STORE_KINDS.has(store.kind) && typeof store.reason === 'string' && VERDICTS.has(store.verdict as StoreCompatibilityVerdict);
}

/** A verdict that stops the install before the snapshot; `migration-required` is not one. */
function isRefused(store: ServiceStoreVerdict): boolean {
  return store.verdict === 'new-path-repair' || store.verdict === 'rejected';
}

function runProgram(program: ServiceProgram): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    execFile(program.command, program.args, { cwd: program.cwd, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null;
      resolve({ code, stdout });
    });
  });
}
