import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ownedProcessGroupRuns } from '../adapters/process-tree.js';
import { acquirePathMutationGate, PathMutationGateBusyError, type PathMutationGate } from '../util/path-mutation-gate.js';
import {
  readInstallPointer,
  serviceInstallationRecordPath,
  type InstallPointer,
  type ServiceInstallationRecord,
} from '../util/service-installation-record.js';
import type { HeldServiceLifecycle, ManagedServiceLifecycle } from './managed-lifecycle.js';
import type {
  ServiceInstallation,
  ServiceInstallationOptions,
  ServiceUninstallResult,
  ServiceUpgradeReceipt,
} from './service-installation.js';
import {
  exists,
  FailureList,
  failureParts,
  INSTALL_SNAPSHOT_PREFIX,
  joinLater,
  listDir,
  migrateNote,
  PreparationFailure,
  RELEASE_NOTE,
  releaseStoreLeasesForUninstallWith,
  STOP_NOTE,
  unfinishedFailure,
  writeFileAtomic,
  type ServiceInstallationErrorCtor,
} from './service-installation-errors.js';
import { startHealthyService, stopQuiescentStores } from './service-installation-health.js';
import { readPayload, stagePayload } from './service-installation-payload.js';
import {
  readStoredReceipt,
  readUpgradeReceipt,
  RECOVER,
  ROLLED_BACK_CODES,
  setInstallPointer,
  writeBackReceipt,
  writeReceiptFile,
  type Journal,
  type StoredReceipt,
} from './service-installation-receipt.js';
import { createSnapshotOps } from './service-installation-snapshots.js';
import type { ServiceInstallOptions } from './service-types.js';
import { ServiceUnitError } from './service-unit.js';
import { resolveTrusted } from './store-path-identity.js';

export function createServiceInstallationOperations(
  opts: ServiceInstallationOptions,
  lifecycle: ManagedServiceLifecycle,
  Err: ServiceInstallationErrorCtor,
): ServiceInstallation {
  const root = path.resolve(opts.installRoot);
  const storeDir = opts.service.storeDir;
  const versionsDir = path.join(root, 'versions');
  const snapshotsDir = path.join(root, 'snapshots');
  const receiptPath = path.join(root, 'upgrade-receipt.json');
  const platform = opts.lifecycle?.platform ?? process.platform;

  /** The `service/` directories (leases, launcher, records) of the daemon stores the last stop quiesced; the precheck that follows reads them. */
  let serviceDirs: string[] = [];

  function foreignOwnerError() {
    const error = new Err('install_root_foreign_owner');
    error.message = `${error.message} (${root})`;
    return error;
  }

  /**
   * Checks the install root's whole lookup with {@link resolveTrusted}
   * before anything is created (#2028), then creates each missing directory
   * alone, never recursively, and checks again.
   */
  async function prepareInstallRoot(): Promise<void> {
    const euid = process.geteuid?.();
    if (euid === undefined) {
      await fs.mkdir(root, { recursive: true });
      return;
    }
    for (;;) {
      const walked = await resolveTrusted(opts.installRoot, euid);
      if ('untrusted' in walked) {
        // The root itself under another owner keeps its own code: run as that user.
        if (walked.final && walked.cause === 'owner') throw foreignOwnerError();
        const error = new Err('install_root_ancestor_unsafe');
        error.message = `${error.message} ${walked.untrusted} (${walked.reason}).`;
        throw error;
      }
      if (walked.missing === undefined) return;
      // 0o755 at most: a directory this call made must pass the next walk under any umask.
      await fs.mkdir(walked.missing, { mode: 0o755 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    }
  }

  async function assertOwnInstallRoot(): Promise<void> {
    const euid = process.geteuid?.();
    if (euid === undefined) return;
    if ((await fs.stat(root)).uid !== euid) throw foreignOwnerError();
  }

  function currentVersion(): Promise<string | undefined> {
    return readInstallPointer(root, 'current');
  }

  function setPointer(name: InstallPointer, id: string | undefined): Promise<void> {
    return setInstallPointer(root, versionsDir, platform, name, id);
  }

  function readReceipt(): Promise<StoredReceipt | undefined> {
    return readUpgradeReceipt(root, Err);
  }

  function writeReceipt(fields: Omit<StoredReceipt, 'format' | 'version' | 'at'>): Promise<ServiceUpgradeReceipt> {
    return writeReceiptFile(receiptPath, fields);
  }

  function writePending(journal: Journal): Promise<ServiceUpgradeReceipt> {
    return writeReceipt({ state: 'pending', ...journal });
  }

  function writeBack(prior: ServiceUpgradeReceipt | undefined): Promise<void> {
    return writeBackReceipt(receiptPath, prior);
  }

  /** Only `recover()` may act while a receipt is `pending`. */
  async function refusePending(): Promise<void> {
    if ((await readReceipt())?.state === 'pending') throw new Err('upgrade_pending');
  }

  async function writeRecord(): Promise<void> {
    const record: ServiceInstallationRecord = { format: 'byok-service-installation', version: 1, installRoot: root };
    await fs.mkdir(path.dirname(serviceInstallationRecordPath(storeDir)), { recursive: true });
    await writeFileAtomic(serviceInstallationRecordPath(storeDir), `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Uninstalls the unit where no `current` exists, so nothing has to go between its two steps. */
  async function removeUnit(held: HeldServiceLifecycle): Promise<void> {
    await held.deactivate();
    await held.removeFiles();
  }

  function stopQuiescent(stopService = true): Promise<() => Promise<unknown[]>> {
    return stopQuiescentStores(opts, lifecycle, storeDir, (dirs) => { serviceDirs = dirs; }, Err, stopService);
  }

  function startHealthy(): Promise<{ ok: true } | { ok: false; cause: unknown }> {
    return startHealthyService(opts, lifecycle, storeDir);
  }

  const snapshots = createSnapshotOps({
    opts,
    lifecycle,
    root,
    versionsDir,
    snapshotsDir,
    platform,
    Err,
    getServiceDirs: () => serviceDirs,
    currentVersion,
    stopQuiescent,
    removeUnit,
  });

  /**
   * Runs one operation inside `owned()` holding the `install-root` gate for
   * `root` (#2001). Always uses the default gate root so installations under
   * different gate roots that share an install root still exclude each other.
   */
  function rootOwned<T>(operation: (held: HeldServiceLifecycle) => Promise<T>): Promise<T> {
    return lifecycle.owned(async (held) => {
      let gate: PathMutationGate;
      await prepareInstallRoot();
      try {
        gate = await acquirePathMutationGate({ scope: 'install-root', targetPath: root }, { waitMs: 0 });
      } catch (error) {
        if (error instanceof PathMutationGateBusyError) throw new ServiceUnitError('lifecycle_owner_busy', { cause: error });
        throw error;
      }
      let result: T;
      try {
        await assertOwnInstallRoot();
        // Every operation reads or writes snapshots/: a link would lead it outside the root.
        await snapshots.refuseLinkedSnapshots();
        await snapshots.restoreRepairs(held);
        result = await operation(held);
      } catch (error) {
        const failures: unknown[] = [];
        await gate.release().catch((releaseError: unknown) => { failures.push(releaseError); });
        throw joinLater(error, failures, Err);
      }
      await gate.release();
      return result;
    });
  }

  /** Keeps `current` and `previous`, the snapshot of the last switch and every install snapshot; removes every other version and snapshot. */
  async function prune(current: string, previous: string): Promise<void> {
    for (const name of await listDir(versionsDir)) {
      if (name !== current && name !== previous) await fs.rm(path.join(versionsDir, name), { recursive: true, force: true });
    }
    for (const name of await listDir(snapshotsDir)) {
      // The switch is committed: a snapshot that cannot be removed stays until uninstall().
      if (name !== current && !name.startsWith(INSTALL_SNAPSHOT_PREFIX)) await fs.rm(path.join(snapshotsDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Starts `running`, the version `current` points at, and writes the final
   * receipt (#2011). A version that does not become healthy is the receipt's
   * `failed`, not an error.
   */
  async function settle(journal: Journal, running: string): Promise<ServiceUpgradeReceipt> {
    const health = await startHealthy();
    const code = journal.code ?? 'upgrade_pending';
    const fields = { from: journal.from, to: journal.to, ...(journal.previous === undefined ? {} : { previous: journal.previous }), ...(journal.stores === undefined ? {} : { stores: journal.stores }) };
    const final: Omit<StoredReceipt, 'format' | 'version' | 'at'> = running === journal.to
      ? (health.ok ? { state: 'switched', ...fields } : { state: 'failed', ...fields, code: 'switch_unhealthy' })
      : !health.ok ? { state: 'failed', ...fields, code: 'rollback_unhealthy' }
        : { state: ROLLED_BACK_CODES.has(code) ? 'rolled-back' : 'failed', ...fields, code };
    let receipt: ServiceUpgradeReceipt;
    try {
      receipt = await writeReceipt(final);
    } catch (error) {
      throw unfinishedFailure([...(health.ok ? [] : [health.cause]), error], 'The final receipt could not be written.', Err);
    }
    if (receipt.state === 'switched') await prune(journal.to, journal.from);
    else if (running === journal.from) await fs.rm(path.join(snapshotsDir, journal.to), { recursive: true, force: true }).catch(() => undefined);
    return receipt;
  }

  /**
   * With the service stopped, the stores leased and `current` absent,
   * restores the snapshot taken for `to` when it is complete, puts back
   * `previous`, then points `current` at `from` and settles.
   */
  async function restoreFrom(journal: Journal, release: () => Promise<unknown[]>): Promise<ServiceUpgradeReceipt> {
    try {
      if (await exists(path.join(snapshotsDir, journal.to, 'snapshot.json'))) await snapshots.restoreSnapshot(journal.to);
      await setPointer('previous', journal.previous);
      await setPointer('current', journal.from);
    } catch (error) {
      throw unfinishedFailure([error, ...await release()], `The stores or version pointers could not be restored; the snapshot is retained at ${path.join(snapshotsDir, journal.to)}.`, Err);
    }
    const released = await release();
    if (released.length > 0) throw unfinishedFailure(released, RELEASE_NOTE, Err);
    return settle(journal, journal.from);
  }

  /** A same-id reinstall rewrites the unit and launcher and must pass the same health check as a first install. */
  function install(payloadDir: string, installOpts: ServiceInstallOptions = {}): Promise<void> {
    return rootOwned(async (held) => {
      await refusePending();
      const inspection = await lifecycle.inspect();
      if (inspection.state === 'foreign' && installOpts.replaceUnmarked !== true) {
        throw new ServiceUnitError('service_unit_unmarked');
      }
      const installed = await currentVersion();
      const payload = await readPayload(payloadDir, Err);
      if (installed !== undefined && installed !== payload.manifest.id) throw new Err('installation_exists');
      const leftovers = installed === undefined ? await snapshots.listInstallSnapshots() : [];
      if (leftovers.length > 0) {
        const error = new Err('install_snapshot_leftover');
        error.message = `${error.message} ${leftovers.map((name) => path.join(snapshotsDir, name)).join(', ')}`;
        throw error;
      }
      const { id, created } = await stagePayload(payloadDir, payload, versionsDir, opts.verifyPayload, Err);
      const prior = installed === undefined ? undefined : await readReceipt();
      if (installed !== undefined) {
        await writePending({ kind: 'repair', from: id, to: id, ...(prior === undefined ? {} : { prior }) });
        // A unit rewrite interrupted part way must not run (#2011): stop first, start once it is whole.
        await lifecycle.stop();
      }
      const snapshotId = `${INSTALL_SNAPSHOT_PREFIX}${randomUUID()}`;
      const stopMarked = inspection.state === 'exact' || inspection.state === 'repairable';
      let prepared: Awaited<ReturnType<typeof snapshots.prepareStores>> | undefined;
      if (installed === undefined) {
        try {
          prepared = await snapshots.prepareStores(id, snapshotId, stopMarked);
        } catch (error) {
          if (!(error instanceof PreparationFailure)) throw error;
          const later: unknown[] = [];
          if (created) await fs.rm(path.join(versionsDir, id), { recursive: true, force: true }).catch((cleanup: unknown) => { later.push(cleanup); });
          if (error.unfinished === undefined) {
            if (stopMarked) await lifecycle.start().catch((restart: unknown) => { later.push(restart); });
            const [primary, ...rest] = error.errors;
            throw joinLater(primary, [...rest, ...later], Err);
          }
          let note = error.unfinished;
          if (stopMarked) await removeUnit(held).catch((removal: unknown) => { later.push(removal); note = `${note} The marked service unit could not be removed: ${inspection.unitPath}.`; });
          throw unfinishedFailure([...error.errors, ...later], note, Err);
        }
      }
      let storesHeld = prepared !== undefined;
      let activationAttempted = false;
      let health: Awaited<ReturnType<typeof startHealthy>>;
      try {
        if (installed === undefined) await setPointer('current', id);
        await writeRecord();
        if (prepared !== undefined) {
          // A failed release cannot prove the stores are still all held.
          storesHeld = false;
          const released = await prepared.release();
          if (released.length > 0) throw new FailureList(released, RELEASE_NOTE);
        }
        activationAttempted = true;
        await held.install(installOpts);
        health = await startHealthy();
      } catch (cause) {
        health = { ok: false, cause };
      }
      if (installed !== undefined) {
        await writeBack(prior);
        if (health.ok) return;
        throw new Err('install_health_check_failed', undefined, { cause: health.cause });
      }
      if (health.ok) {
        // Health commits the installation. Garbage collection cannot turn
        // that success into a rejection with migrated stores still live.
        if (prepared !== undefined) await fs.rm(path.join(snapshotsDir, snapshotId), { recursive: true, force: true }).catch(() => undefined);
        return;
      }

      let releaseRestored: (() => Promise<unknown[]>) | undefined;
      let leasesReleased = false;
      let repairKept: string | undefined;
      const ownsUnit = activationAttempted || stopMarked;
      const removals = [
        { name: 'service registration', remove: async () => { if (ownsUnit) await held.deactivate(); } },
        { name: 'current pointer', remove: () => setPointer('current', undefined) },
        { name: 'service unit and launcher', remove: async () => { if (ownsUnit) await held.removeFiles(); } },
        { name: 'installation record', remove: () => fs.rm(serviceInstallationRecordPath(storeDir), { force: true }) },
        { name: 'staged version directory', remove: () => fs.rm(path.join(versionsDir, id), { recursive: true, force: true }) },
        ...(prepared === undefined ? [] : [{ name: 'prepared store snapshot restoration', remove: async () => {
          const release = storesHeld ? prepared.release : await stopQuiescent(false);
          storesHeld = false;
          const failed = await snapshots.restoreInstallSnapshot(snapshotId);
          if (failed !== undefined) {
            repairKept = failed.kept;
            const released = await release();
            leasesReleased = released.length === 0;
            throw new FailureList([...failed.errors, ...released], `The prepared stores could not be restored; the snapshot is retained at ${failed.kept}.`);
          }
          releaseRestored = release;
        } }, { name: 'store lease release', remove: async () => {
          const released = await releaseRestored!();
          if (released.length > 0) throw new FailureList(released, RELEASE_NOTE);
        } },
        { name: 'install snapshot directory', remove: () => fs.rm(path.join(snapshotsDir, snapshotId), { recursive: true, force: true }) }]),
      ];
      for (const [index, removal] of removals.entries()) {
        try {
          await removal.remove();
        } catch (cause) {
          const later = failureParts(cause, Err);
          if (storesHeld && prepared !== undefined) later.push(...await prepared.release());
          const snapshotPath = path.join(snapshotsDir, snapshotId);
          const kept = repairKept !== undefined
            ? ` The prepared stores could not be restored; the snapshot is retained at ${repairKept}.`
            : prepared === undefined ? ''
              : releaseRestored === undefined ? ` The install snapshot is retained at ${snapshotPath}.`
                : ` The stores were restored; remove the install snapshot at ${snapshotPath} before the next install.`;
          const message = `The service failed to install, activate or pass its health check; removal failed. Remaining: ${removals.slice(index).filter((item) => !(leasesReleased && item.name === 'store lease release')).map((item) => item.name).join(', ')}.${kept}`;
          if (repairKept !== undefined) throw unfinishedFailure([health.cause, ...later], message, Err);
          const error = new Err('install_health_check_failed', undefined, { cause: new FailureList([health.cause, ...later], message) });
          error.message = message;
          throw error;
        }
      }
      throw new Err('install_health_check_failed', undefined, { cause: health.cause });
    });
  }

  /**
   * Resolves a pending receipt by {@link RECOVER}. A recorded migrate group
   * that still runs is left alone. A version 1 final receipt is rewritten
   * as version 2; a version 1 pending one is refused.
   */
  function recover(): Promise<ServiceUpgradeReceipt | undefined> {
    return rootOwned(async () => {
      const read = await readStoredReceipt(root, Err);
      if (read === undefined) return undefined;
      const { receipt: last, v1 } = read;
      if (last.state !== 'pending') {
        if (v1) await writeFileAtomic(receiptPath, `${JSON.stringify(last, null, 2)}\n`);
        return last;
      }
      if (last.migrate !== undefined && ownedProcessGroupRuns(last.migrate, platform)) {
        throw unfinishedFailure([], migrateNote(last.migrate.pgid), Err);
      }
      const current = await currentVersion();
      const at = current === undefined ? 'absent' : current === last.from ? 'from' : current === last.to ? 'to' : 'other';
      const codeClass = last.code === undefined ? 'none' : last.code === 'health_check_failed' ? 'health' : 'refusal';
      let action = RECOVER[`${last.kind} ${codeClass} ${at}`] ?? 'inconsistent';
      if (action === 'restore') {
        await snapshots.refuseLinkedSnapshot(last.to);
        // A migration runs only after a complete snapshot.
        if (last.migrate !== undefined && !(await exists(path.join(snapshotsDir, last.to, 'snapshot.json')))) action = 'inconsistent';
      }
      const journal = last as Journal;
      switch (action) {
        case 'inconsistent':
          throw new Err('receipt_state_inconsistent');
        case 'repair':
          // Clearing the pending receipt first lets the Host run the repair again.
          await writeBack(last.prior);
          throw new Err('repair_interrupted');
        case 'unhealthy':
          // The candidate's writes are kept, and so is the snapshot taken before them: the Host decides.
          return writeReceipt({ state: 'failed', from: last.from, to: last.to, ...(last.previous === undefined ? {} : { previous: last.previous }), code: 'switch_unhealthy' });
        case 'restore': {
          let release: () => Promise<unknown[]>;
          try {
            release = await stopQuiescent();
          } catch (error) {
            throw unfinishedFailure([error], STOP_NOTE, Err);
          }
          return restoreFrom(journal, release);
        }
        default:
          return settle(journal, current!);
      }
    });
  }

  function uninstall(): Promise<ServiceUninstallResult> {
    return rootOwned(async (held) => {
      await refusePending();
      // The Host's stop program may run from under `current` (Windows runs it
      // on every stop), so `current` goes only once the service is down
      // (#2274), and before the unit files, so a unit whose removal fails
      // starts no payload (#2279).
      await held.deactivate();
      const keptAgentHomeLeases = await releaseStoreLeasesForUninstallWith(opts.releaseStoreLeases, Err);
      await setPointer('current', undefined);
      await held.removeFiles();
      await setPointer('previous', undefined);
      await fs.rm(versionsDir, { recursive: true, force: true });
      // Install snapshots stay, and so does `snapshots/` around them.
      const entries = await listDir(snapshotsDir);
      if (entries.some((name) => name.startsWith(INSTALL_SNAPSHOT_PREFIX))) {
        for (const name of entries) {
          if (!name.startsWith(INSTALL_SNAPSHOT_PREFIX)) await fs.rm(path.join(snapshotsDir, name), { recursive: true, force: true });
        }
      } else {
        await fs.rm(snapshotsDir, { recursive: true, force: true });
      }
      await fs.rm(receiptPath, { force: true });
      await fs.rm(serviceInstallationRecordPath(storeDir), { force: true });
      return { keptAgentHomeLeases };
    });
  }

  return { lifecycle, install, recover, uninstall, receipt: readReceipt, currentVersion };
}
