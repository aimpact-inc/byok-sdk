import { promises as fs } from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import {
  type ControlStatusResult,
  controlEndpointPath,
  controlTokenPath,
} from '@byok-sdk/device/internal/cli-control';
import { type DaemonLifecycle } from '@byok-sdk/device/internal';
import { daemonLifecycleHealth } from '@byok-sdk/device/internal';
import { OwnedProcessLedger, OwnedProcessResidueError } from '@byok-sdk/device/internal';
import {
  DaemonOwnerActiveError,
  type DaemonOwnerLease,
  DaemonOwnerReclaimingError,
  acquireDaemonOwner,
} from '@byok-sdk/device/internal/cli-control';
import { type PathMutationGate, PathMutationGateBusyError } from '@byok-sdk/platform';
import { acquirePathMutationGates } from '@byok-sdk/platform/internal';
import type { ManagedService } from '@byok-sdk/platform';
import type { ServiceDaemonStore, ServiceInstallationOptions } from './service-installation.js';
import { delay, exists, joinLater, type ServiceInstallationErrorCtor } from './service-installation-errors.js';
import { throwPublicCommandTimeout } from '@byok-sdk/platform/internal';
import { canonical } from './store-path-identity.js';

/** How long a stale-token probe waits for the control endpoint to accept or refuse. */
const CONTROL_PROBE_TIMEOUT_MS = 1_000;

/** The live daemon's lifecycle, or `undefined` while its control socket does not answer. */
async function liveDaemonLifecycle(storeDir: string, productId: string): Promise<DaemonLifecycle | undefined> {
  const connection = await connectControlClient({ storeDir, productId });
  if (!connection.ok) return undefined;
  try {
    return (await connection.client.request<ControlStatusResult>('status')).lifecycle;
  } catch {
    return undefined;
  } finally {
    connection.client.close();
  }
}

/**
 * The default health check: polls the daemon's control socket until its own
 * lifecycle reports a live run ({@link daemonLifecycleHealth}). A
 * service-enrollment daemon that has not paired yet is up, not a failed
 * upgrade, so `awaiting-enrollment` is healthy; a halted or crashed run fails
 * at once (#1097).
 */
export function defaultServiceHealthCheck(options: { storeDir: string; productId: string }): (signal: AbortSignal) => Promise<void> {
  return async (signal) => {
    while (!signal.aborted) {
      const lifecycle = await liveDaemonLifecycle(options.storeDir, options.productId);
      if (lifecycle !== undefined) {
        const health = daemonLifecycleHealth(lifecycle);
        if (health === 'up') return;
        if (health === 'ended') throw new Error(`the daemon is ${lifecycle.phase}`);
      }
      await delay(250);
    }
    throw new Error('the daemon did not report a live lifecycle in time');
  };
}

/** The daemon stores to quiesce, read now: the service has just stopped. */
async function readDaemonStores(
  opts: ServiceInstallationOptions,
  storeDir: string,
  Err: ServiceInstallationErrorCtor,
): Promise<readonly ServiceDaemonStore[]> {
  if (opts.daemonStores === undefined) return [{ storeDir, productId: opts.productId }];
  let listed: readonly ServiceDaemonStore[];
  try {
    listed = await opts.daemonStores();
  } catch {
    throw new Err('daemon_stores_invalid');
  }
  if (!Array.isArray(listed)) throw new Err('daemon_stores_invalid');
  const seen = new Set<string>();
  const stores: ServiceDaemonStore[] = [];
  for (const store of listed as Partial<ServiceDaemonStore>[]) {
    if (typeof store?.storeDir !== 'string' || !path.isAbsolute(store.storeDir) || typeof store.productId !== 'string' || store.productId === '') {
      throw new Err('daemon_stores_invalid');
    }
    // One store is one canonical path, the identity a snapshot restore uses too.
    const identity = await canonical(store.storeDir);
    if (typeof identity !== 'string' || seen.has(identity)) throw new Err('daemon_stores_invalid');
    seen.add(identity);
    stores.push({ storeDir: path.resolve(store.storeDir), productId: store.productId });
  }
  return stores;
}

/**
 * Takes an `installer` lease on a stopped daemon's store, retrying while its
 * last owner is still alive or another process is reclaiming its lease.
 */
async function leaseStore(
  storeDir: string,
  deadline: number,
  Err: ServiceInstallationErrorCtor,
): Promise<DaemonOwnerLease> {
  for (;;) {
    try {
      return await acquireDaemonOwner(storeDir, 'installer');
    } catch (error) {
      // On Windows the lease hardens the store root with icacls, whose timeout is public here (#1971).
      if (!(error instanceof DaemonOwnerActiveError) && !(error instanceof DaemonOwnerReclaimingError)) throwPublicCommandTimeout(error);
      if (Date.now() >= deadline) throw new Err('store_busy');
      await delay(100);
    }
  }
}

/**
 * Under the store's lease no daemon can serve it, so a `control.token` whose
 * endpoint refuses connections was left by a crashed run and is removed. An
 * endpoint that answers, or whose state is unknown (including no answer
 * within {@link CONTROL_PROBE_TIMEOUT_MS}), is `store_busy`.
 */
async function removeStaleControlToken(
  store: ServiceDaemonStore,
  Err: ServiceInstallationErrorCtor,
): Promise<void> {
  const token = controlTokenPath(store.storeDir);
  if (!(await exists(token))) return;
  const refused = await new Promise<boolean>((resolve) => {
    const socket = createConnection(controlEndpointPath(store.productId, store.storeDir));
    const timer = setTimeout(() => finish(false), CONTROL_PROBE_TIMEOUT_MS);
    const finish = (result: boolean): void => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ECONNREFUSED' || error.code === 'ENOENT'));
  });
  if (!refused) throw new Err('store_busy');
  await fs.rm(token, { force: true });
}

/**
 * Stops the service and takes an `installer` owner lease on every daemon
 * store before one shared deadline, then holds every store gate and reconciles
 * owned-process ledgers. Returns a release function that frees gates then leases.
 */
export async function stopQuiescentStores(
  opts: ServiceInstallationOptions,
  lifecycle: ManagedService,
  storeDir: string,
  setServiceDirs: (dirs: string[]) => void,
  Err: ServiceInstallationErrorCtor,
  stopService = true,
): Promise<() => Promise<unknown[]>> {
  if (stopService) await lifecycle.stop();
  const deadline = Date.now() + (opts.stopTimeoutMs ?? 30_000);
  const leases: DaemonOwnerLease[] = [];
  let gates: readonly PathMutationGate[] = [];
  const release = async (): Promise<unknown[]> => {
    const failures: unknown[] = [];
    for (const gate of gates) await gate.release().catch((error: unknown) => { failures.push(error); });
    for (const lease of leases) await lease.release().catch((error: unknown) => { failures.push(error); });
    return failures;
  };
  try {
    const stores = await readDaemonStores(opts, storeDir, Err);
    setServiceDirs(stores.map((store) => path.join(store.storeDir, 'service')));
    for (const store of stores) {
      leases.push(await leaseStore(store.storeDir, deadline, Err));
      await removeStaleControlToken(store, Err);
    }
    try {
      gates = await acquirePathMutationGates(stores.map((store) => ({ scope: 'store', targetPath: store.storeDir })), { waitMs: 5_000 });
    } catch (error) {
      if (error instanceof PathMutationGateBusyError) throw new Err('store_busy');
      throw error;
    }
    for (const store of stores) await new OwnedProcessLedger(store.storeDir).reconcile();
  } catch (error) {
    // The stop's own error decides the outcome; release failures join it.
    const failure = error instanceof OwnedProcessResidueError ? new Err('owned_process_residue') : error;
    throw joinLater(failure, await release(), Err);
  }
  return release;
}

/**
 * Starts the service and runs its health check against `healthTimeoutMs`,
 * counted from when start settles. A check that ignores its abort signal
 * or succeeds after the deadline fails.
 */
export async function startHealthyService(
  opts: ServiceInstallationOptions,
  lifecycle: ManagedService,
  storeDir: string,
): Promise<{ ok: true } | { ok: false; cause: unknown }> {
  const controller = new AbortController();
  const timeoutMs = opts.healthTimeoutMs ?? 60_000;
  const timedOut = new Error(`the service health check timed out after ${timeoutMs} ms`);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // Platform commands are outside the health-check deadline and have
    // their own bounds (#1971). Await start before checking health or
    // cleaning up; abandoning it could start a service after its removal.
    await lifecycle.start();
    const check = opts.healthCheck ?? defaultServiceHealthCheck({ storeDir, productId: opts.productId });
    const deadline = Date.now() + timeoutMs;
    timeout = setTimeout(() => controller.abort(), timeoutMs);
    const expired = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(timedOut);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    await Promise.race([check(controller.signal), expired]);
    if (Date.now() >= deadline) throw timedOut;
    return { ok: true };
  } catch (cause) {
    return { ok: false, cause };
  } finally {
    clearTimeout(timeout);
    if (onAbort !== undefined) controller.signal.removeEventListener('abort', onAbort);
  }
}
