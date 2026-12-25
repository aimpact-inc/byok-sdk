import path from 'node:path';
import type { StoreCompatibilityVerdict } from '@byok-sdk/core';
import { createManagedServiceLifecycle, type CreateServiceLifecycleOptions } from './create-service-lifecycle.js';
import type { ManagedServiceLifecycle } from './managed-lifecycle.js';
import { type ServicePayloadManifest } from '../service-payload-manifest.js';
import type { ServiceDefinition, ServiceInstallOptions, ServiceLifecycle, ServiceProgram } from './service-types.js';
import { releaseStoreLeasesForUninstallWith } from './service-installation-errors.js';
import { createServiceInstallationOperations } from './service-installation-operations.js';
import { readPayload } from './service-installation-payload.js';
import { runsFromCurrent } from './service-installation-receipt.js';

/**
 * One store the candidate's precheck reports (#1328): an SDK `LocalStoreId`
 * or a Host store id, with the verdict the candidate gives it. The snapshot
 * covers exactly the reported stores.
 */
export interface ServiceStoreVerdict {
  /** An SDK `LocalStoreId` or a Host store id: 1-64 of `a-z 0-9 -`, starting with a letter or digit. */
  readonly store: string;
  /**
   * Absolute. No two stores share a path or lie inside each other, compared
   * both as written and with links resolved (#2106): a store under another,
   * also only through a link, is `precheck_failed`, and so is a snapshot
   * entry an earlier version recorded that way, before a restore changes
   * any store.
   */
  readonly path: string;
  /**
   * `file` (the default): the file plus its `-wal` and `-journal`, each a
   * regular file or absent. `directory`: the whole tree, a real directory
   * (not a symlink) or absent; symlinks inside it are copied as links.
   */
  readonly kind?: 'file' | 'directory';
  readonly verdict: StoreCompatibilityVerdict;
  /** The error code the store reported when it refused the store. */
  readonly code?: string;
  readonly reason: string;
}

/** A daemon store the service process owns (#1328): the `DaemonConfig.storeDir` and `productId` of one daemon it runs. */
export interface ServiceDaemonStore {
  readonly storeDir: string;
  readonly productId: string;
}

/**
 * What an installation is told to do (#1097). `program` and `precheck`
 * receive a version directory: `program` gets `<installRoot>/current`, so the
 * unit and launcher never change across versions; `precheck` gets the staged
 * candidate's own directory.
 */
export interface ServiceInstallationOptions {
  /** The service, without `program`: {@link ServiceInstallationOptions.program} supplies it. */
  service: Omit<ServiceDefinition, 'program'>;
  /** The daemon's product id; the default health check reaches its control socket with it. */
  productId: string;
  /**
   * A Host-owned directory outside the store. The SDK owns `versions/`,
   * `current`, `previous`, `snapshots/` and `upgrade-receipt.json` in it.
   */
  installRoot: string;
  /**
   * The service program, run from `versionDir` (`<installRoot>/current`):
   * the command or an argument must lie under it, or creating the
   * installation is `service_program_not_current` (#2011).
   */
  program(versionDir: string): ServiceProgram;
  /**
   * The candidate's store precheck, run from its staged `versionDir` while
   * every writer is stopped.
   */
  precheck(versionDir: string): ServiceProgram;
  /**
   * Releases the Agent-home lease markers of the stores this installation
   * serves and returns the ones it kept (#2333), or `'no-agent-home'` when
   * its daemon has no `agentHome`.
   */
  releaseStoreLeases: (() => Promise<{ kept: { own: number; foreignOwner: number; corrupt: number } }>) | 'no-agent-home';
  /**
   * The candidate's store migration, run from its staged `versionDir` after
   * the snapshot when the precheck reports a store as `migration-required`.
   */
  migrate?(versionDir: string): ServiceProgram;
  /**
   * Resolves when the started version is healthy and throws when it is not.
   * Default: the daemon's control socket reports a live `lifecycle`.
   */
  healthCheck?(signal: AbortSignal): Promise<void>;
  /**
   * How long the health check may take: an integer from 1 to 2147483647
   * (2^31-1) ms, or a TypeError when the installation is created. Default 60000.
   */
  healthTimeoutMs?: number;
  /**
   * Every daemon store the service process owns, leased on a first install
   * and when recover() restores stores.
   */
  daemonStores?(): Promise<readonly ServiceDaemonStore[]>;
  /** How long a stop may take to leave every daemon store quiescent, shared by all of them. Default 30000. */
  stopTimeoutMs?: number;
  /**
   * The Host's own payload policy (#1842), such as a Node floor, file-size
   * ceilings or file modes. Runs on a fresh staged copy after every digest passed.
   */
  verifyPayload?(stagedDir: string, manifest: ServicePayloadManifest): void | Promise<void>;
  /** Test seams for the underlying lifecycle. */
  lifecycle?: CreateServiceLifecycleOptions;
}

/**
 * The receipt a Host UI reads (`upgrade-receipt.json`, version 2, #2011). A
 * same-id reinstall journals a `repair` in it; every other receipt is one an
 * upgrade or rollback by SDK 0.57 or older left, or what recover() made of it.
 */
export interface ServiceUpgradeReceipt {
  format: 'byok-service-upgrade-receipt';
  version: 2;
  state: 'pending' | 'switched' | 'rolled-back' | 'failed';
  /** What a `pending` receipt journals: an upgrade, a rollback, or a same-id reinstall (`repair`, `from` = `to`). */
  kind?: 'upgrade' | 'rollback' | 'repair';
  from: string;
  to: string;
  /** Where `previous` pointed before this upgrade; a restore of `from` puts it back. */
  previous?: string;
  at: string;
  code?: ServiceInstallationErrorCode;
  stores?: ServiceStoreVerdict[];
}

/**
 * Every mutation (install, recover, uninstall) first passes the
 * lifecycle's owner check and holds the install-root gate.
 */
export interface ServiceInstallation {
  /** The service lifecycle whose program runs `<installRoot>/current`. */
  readonly lifecycle: ServiceLifecycle;
  install(payloadDir: string, opts?: ServiceInstallOptions): Promise<void>;
  recover(): Promise<ServiceUpgradeReceipt | undefined>;
  uninstall(): Promise<ServiceUninstallResult>;
  /** The last receipt, or `undefined`. */
  receipt(): Promise<ServiceUpgradeReceipt | undefined>;
  /** The version `current` points at, or `undefined` before install. */
  currentVersion(): Promise<string | undefined>;
}

const ERROR_MESSAGES = {
  installation_exists: 'Another version is installed under this install root. Nothing was changed. To replace it, run uninstall() (CLI: byok-agent uninstall), then install this payload: the stores and the pairing stay, the installed version and its snapshots are removed.',
  payload_invalid: 'The payload manifest is missing, malformed, or does not match the payload files.',
  payload_name_collision: 'Two payload paths differ only in letter case or Unicode normalization, so a volume that ignores either stores them as one. Nothing was changed; rename one of',
  version_conflict: 'A different payload with the same version id is already staged.',
  upgrade_pending: 'An earlier upgrade, rollback or install was interrupted or left its stores unrestored. Run recover() (CLI: byok-agent upgrade recover) first.',
  store_preparation_failed: 'Store preparation failed with an error of its own (the cause). Nothing was switched; the stores are as before.',
  store_busy: 'A daemon store still has a running owner after the stop. Stop every process that uses it and retry.',
  daemon_stores_invalid: 'daemonStores() threw or listed an invalid store: each storeDir must be absolute and listed once, each productId not empty.',
  owned_process_residue: 'Processes from the previous daemon run survived; resolve them before upgrading.',
  precheck_failed: 'The candidate\'s store precheck did not produce a valid verdict.',
  snapshot_failed: 'The store snapshot could not be written. Nothing was switched; free space or remove what cannot be copied, then retry.',
  store_repair_required: 'The candidate needs a new store path and a new pairing. Nothing was switched; decide before upgrading.',
  store_rejected: 'The candidate refuses a store. Nothing was switched; resolve the store first.',
  store_migration_required: 'The candidate opens a store only after its migration, and no migrate program is configured. Nothing was switched and the store is unchanged.',
  store_migration_failed: 'The candidate\'s store migration failed or left a store it does not accept. The store snapshot was restored and nothing was switched.',
  install_health_check_failed: 'The service failed to install, activate or pass its health check; the installation was removed.',
  health_check_failed: 'The new version failed its health check; the previous version and its store snapshot were restored.',
  rollback_unhealthy: 'The previous version was restored but failed its health check too.',
  install_snapshot_leftover: 'An install snapshot from an earlier call remains under snapshots/ and may hold the only copy of the stores. Nothing was installed or started; compare its snapshot.json with the stores, remove it, then retry.',
  receipt_upgrade_required: 'Pending SDK 0.42 receipt: run recover() with SDK 0.42 first.',
  snapshot_upgrade_required: 'A snapshot SDK 0.42 took would be restored. Nothing was changed; with SDK 0.42, finish or abandon that upgrade (recover() or rollback()), then retry with this version.',
  receipt_state_inconsistent: 'The receipt does not match the version pointers. Nothing was changed.',
  switch_unhealthy: 'The new version stays current but is unhealthy. Its stores and the snapshot taken before it are kept; uninstall() removes that snapshot.',
  repair_interrupted: 'A same-version reinstall was interrupted. Run install() again.',
  service_program_not_current: 'The service program must run from <installRoot>/current: its command or an argument must lie under that directory.',
  install_root_foreign_owner: 'The install root belongs to another user. Nothing was changed; run the operation as that user or choose an install root this user owns.',
  install_root_ancestor_unsafe: 'Another user could replace the install root. Nothing was changed; move it, or fix the owner or mode of',
  snapshots_symlinked: 'A path under the install root\'s snapshots/ is a symbolic link. Nothing changed; replace the link, then retry.',
  store_overlaps_service_state: 'A store overlaps the install root or a daemon store\'s service/ directory.',
  agent_home_lease_held: 'A process of this store still writes an Agent home after the service stopped (the cause names it). The service is stopped and nothing was removed; end that process, then retry uninstall().',
} as const;

export type ServiceInstallationErrorCode = keyof typeof ERROR_MESSAGES;

/** What uninstall() left behind (#2333). */
export interface ServiceUninstallResult {
  /** Agent-home lease markers it could not prove free; `byok-agent doctor` lists each with what clears it. */
  keptAgentHomeLeases: number;
}

/**
 * Run `release` for an uninstall whose service is stopped, and count what it
 * kept: only a writer of the store that still runs refuses (#2333).
 *
 * @internal
 */
export function releaseStoreLeasesForUninstall(release: ServiceInstallationOptions['releaseStoreLeases']): Promise<number> {
  return releaseStoreLeasesForUninstallWith(release, ServiceInstallationError);
}

/** Closed codes; a store refusal carries the precheck verdicts, and `snapshot_failed` the copy error as `cause`. */
export class ServiceInstallationError extends Error {
  constructor(readonly code: ServiceInstallationErrorCode, readonly stores?: readonly ServiceStoreVerdict[], options?: ErrorOptions) {
    super(ERROR_MESSAGES[code], options);
    this.name = 'ServiceInstallationError';
  }
}

export function createServiceInstallation(opts: ServiceInstallationOptions): ServiceInstallation {
  const current = path.join(path.resolve(opts.installRoot), 'current');
  const program = opts.program(current);
  if (!runsFromCurrent(program, current, opts.lifecycle?.platform ?? process.platform)) throw new ServiceInstallationError('service_program_not_current');
  return serviceInstallationOver(opts, createManagedServiceLifecycle({ ...opts.service, program }, opts.lifecycle));
}

/**
 * @internal The installation over a given lifecycle; tests drive it with a
 * fake service manager. Every mutation runs inside `lifecycle.owned()`, so
 * another recorded lifecycle owner is refused before anything is written.
 */
export function serviceInstallationOver(opts: ServiceInstallationOptions, lifecycle: ManagedServiceLifecycle): ServiceInstallation {
  if (opts.daemonStores !== undefined && opts.healthCheck === undefined) {
    throw new TypeError('ServiceInstallationOptions.daemonStores requires healthCheck: the default health check reaches only productId\'s daemon');
  }
  // setTimeout takes at most 2^31-1 ms; a larger delay fires at once.
  if (opts.healthTimeoutMs !== undefined && !(Number.isInteger(opts.healthTimeoutMs) && opts.healthTimeoutMs > 0 && opts.healthTimeoutMs <= 2 ** 31 - 1)) {
    throw new TypeError('ServiceInstallationOptions.healthTimeoutMs must be an integer from 1 to 2147483647');
  }
  return createServiceInstallationOperations(opts, lifecycle, ServiceInstallationError);
}

export async function readPayloadManifest(payloadDir: string): Promise<ServicePayloadManifest> {
  return (await readPayload(payloadDir, ServiceInstallationError)).manifest;
}
