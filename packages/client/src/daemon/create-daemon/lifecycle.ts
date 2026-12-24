import { startControlServer, AnotherControlServerRunningError } from '../control-server.js';
import { PROTOCOL_VERSION, ProtocolNegotiationError } from '@byok-sdk/protocol';
import {
  type DaemonCapabilitiesSettlement,
  type DaemonHalt,
  type DaemonLifecycle,
  type DaemonHaltReason,
  DaemonHaltError,
  DaemonNotOpenError,
} from '../daemon-lifecycle.js';
import { InsecureServerUrlError } from '../url.js';
import { DeviceRecordRePairRequiredError } from '../store.js';
import { DeviceStoreBindingMismatchError } from '../daemon-errors.js';
import { CursorUnreadableError } from '../cursor-store.js';
import { AuthRequestAbortedError, DeviceRevokedError } from '../auth-manager.js';
import { PrivateDirectoryRefusedError, PrivateSocketModeError, PrivateSocketPathError } from '../../util/private-unix-socket.js';
import { agentMemoryBackendProofState } from './services.js';
import { SHUTDOWN_TASK_TEARDOWN_DEADLINE_MS } from './support.js';
import type { DaemonScope } from './scope.js';

/** The daemon lifecycle: the serialized mutation slot, lifecycle phases, start and stop (#926). */

export async function runLifecycleMutation<T>(daemonScope: DaemonScope, operation: () => Promise<T>): Promise<T> {
  const { daemonState } = daemonScope;
  const predecessor = daemonState.lifecycleMutationTail;
  let release!: () => void;
  daemonState.lifecycleMutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await predecessor;
  try {
    return await operation();
  } finally {
    release();
  }
}

/**
 * Serves the full or the enrollment-only method table. A running endpoint
 * switches tables in place on its same listener and token: closing it would
 * publish "gone" (`isControlDaemonGone`) while this daemon still holds its
 * store lease, and a contender would then find the live mutex. A stopped
 * listener is replaced while its token still holds the liveness signal.
 */
export async function replaceControlServer(daemonScope: DaemonScope, required: boolean, enrollmentOnly = false): Promise<void> {
  const { daemonState, controlMethods, storeDir, config, operationalHealth } = daemonScope;
  const methods = enrollmentOnly
    ? {
        unary: {
          status: controlMethods.unary.status!,
          'enrollment.pair': controlMethods.unary['enrollment.pair']!,
          shutdown: controlMethods.unary.shutdown!,
        },
        stream: {},
      }
    : controlMethods;
  const previous = daemonState.controlServerHandle;
  if (previous?.isServing()) {
    previous.setMethods(methods);
    return;
  }
  let refusal: PrivateDirectoryRefusedError | PrivateSocketPathError | PrivateSocketModeError | undefined;
  try {
    // Keep the old token until the new listener atomically replaces it. The
    // new handle takes over cleanup at the same endpoint and fallback path.
    await previous?.stopServing();
    daemonState.controlServerHandle = await startControlServer({ storeDir, productId: config.productId, methods });
  } catch (err) {
    if (required || err instanceof AnotherControlServerRunningError) throw err;
    console.warn(
      `[byok/client] control socket failed to start (continuing without it): ${err instanceof Error ? err.message : String(err)}`,
    );
    // A stopped handle still owns token cleanup on the next clean stop.
    // doctor cannot ask a daemon without an endpoint, so a typed refusal is recorded in the health file.
    if (!(err instanceof PrivateDirectoryRefusedError || err instanceof PrivateSocketPathError || err instanceof PrivateSocketModeError)) return;
    refusal = err;
  }
  await operationalHealth.noteControlEndpoint(refusal && { code: refusal.code, path: refusal.path }).catch(warnHealthPersistFailure);
}

function warnHealthPersistFailure(err: unknown): void {
  console.warn(`[byok/client] failed to persist operational health: ${err instanceof Error ? err.message : String(err)}`);
}

function terminalLifecycleError(lifecycle: Extract<DaemonLifecycle, { phase: 'halted' | 'crashed' | 'stopped' }>): Error {
  switch (lifecycle.phase) {
    case 'halted':
      return lifecycle.reason === 'protocol_negotiation_failed'
        ? new DaemonHaltError(lifecycle.reason, { cause: new ProtocolNegotiationError({ localVersion: PROTOCOL_VERSION, httpStatus: lifecycle.httpStatus }) })
        : new DaemonHaltError(lifecycle.reason);
    case 'crashed':
    case 'stopped':
      return new DaemonNotOpenError(lifecycle.phase);
  }
}

/** Re-evaluates all pending `whenCapabilitiesSettled` waiters (#2471). */
export function notifyCapabilitySettlement(daemonScope: DaemonScope): void {
  const listeners = daemonScope.daemonState.capabilitySettlementListeners;
  if (listeners === undefined || listeners.size === 0) return;
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) listener();
  }
}

/** One report path per lifecycle fact: `status().lifecycle` and the `lifecycle` event change together. */
export function setLifecycle(daemonScope: DaemonScope, next: DaemonLifecycle): void {
  const { daemonState, observer } = daemonScope;
  if (JSON.stringify(next) === JSON.stringify(daemonState.lifecycle)) return;
  if (next.phase !== 'running' || next.connection !== 'open') daemonState.acceptedHello = undefined;
  daemonState.lifecycle = next;
  observer.noteLifecycle(next);
  notifyCapabilitySettlement(daemonScope);
}

/**
 * Settles on the first lifecycle that decides it: `running/open` resolves,
 * `halted`, `crashed` and `stopped` reject, `connecting` and
 * `awaiting-enrollment` wait. The observer emits synchronously from
 * {@link setLifecycle}, so no change between the read and the subscription is lost.
 */
export function whenOpen(daemonScope: DaemonScope, options: { readonly signal: AbortSignal }): Promise<void> {
  const { daemonState, observer } = daemonScope;
  const { signal } = options;
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const decide = (lifecycle: DaemonLifecycle): boolean => {
      switch (lifecycle.phase) {
        case 'running':
          if (lifecycle.connection !== 'open') return false;
          resolve();
          return true;
        case 'awaiting-enrollment':
          return false;
        case 'halted':
        case 'crashed':
        case 'stopped':
          reject(terminalLifecycleError(lifecycle));
          return true;
      }
    };
    if (decide(daemonState.lifecycle)) return;
    const onAbort = (): void => {
      unsubscribe();
      reject(signal.reason);
    };
    const unsubscribe = observer.subscribe((event) => {
      if (event.kind !== 'lifecycle' || !decide(event.lifecycle)) return;
      unsubscribe();
      signal.removeEventListener('abort', onAbort);
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits until this daemon's initial local memory proof, deployment capability
 * discovery, and server HTTP-200 `conn.hello` acknowledgment have all settled
 * for one open connection generation (#2471).
 */
export function whenCapabilitiesSettled(
  daemonScope: DaemonScope,
  options: { readonly signal: AbortSignal },
): Promise<DaemonCapabilitiesSettlement> {
  const { daemonState } = daemonScope;
  const { signal } = options;
  return new Promise<DaemonCapabilitiesSettlement>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    let boundGeneration: number | undefined;
    const evaluate = (): boolean => {
      const { lifecycle } = daemonState;
      switch (lifecycle.phase) {
        case 'halted':
        case 'crashed':
        case 'stopped':
          reject(terminalLifecycleError(lifecycle));
          return true;
        case 'awaiting-enrollment':
          return false;
        case 'running':
          break;
      }
      if (lifecycle.connection !== 'open') {
        if (boundGeneration !== undefined) {
          resolve({ status: 'disconnected', connectionGeneration: boundGeneration });
          return true;
        }
        return false;
      }
      const currentGeneration = daemonState.connectionGeneration;
      if (boundGeneration === undefined) {
        boundGeneration = currentGeneration;
      } else if (boundGeneration !== currentGeneration) {
        resolve({ status: 'disconnected', connectionGeneration: boundGeneration });
        return true;
      }
      if (daemonState.shuttingDown) return false;
      const memoryBackend = agentMemoryBackendProofState(daemonScope);
      if (memoryBackend === 'verifying') return false;
      const discovery = daemonState.presenceDiscoveryPass;
      if (discovery === undefined || discovery.generation !== boundGeneration) return false;
      if (discovery.outcome === 'pending' || discovery.outcome === 'aborted') return false;
      const accepted = daemonState.acceptedHello;
      if (accepted === undefined || accepted.generation !== boundGeneration) return false;
      if (accepted.revision < daemonState.helloCapabilityRevision) return false;
      resolve({
        status: 'settled',
        connectionGeneration: boundGeneration,
        capabilities: [...accepted.capabilities],
        memoryBackend,
        deploymentDiscovery: discovery.outcome,
      });
      return true;
    };
    if (evaluate()) return;
    const onAbort = (): void => {
      daemonState.capabilitySettlementListeners.delete(onChange);
      reject(signal.reason);
    };
    const onChange = (): void => {
      if (!evaluate()) return;
      daemonState.capabilitySettlementListeners.delete(onChange);
      signal.removeEventListener('abort', onAbort);
    };
    daemonState.capabilitySettlementListeners.add(onChange);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function halted(daemonScope: DaemonScope, halt: DaemonHalt): void {
  const { setLifecycle } = daemonScope;
  setLifecycle({ phase: 'halted', ...halt, at: new Date().toISOString() });
  endActiveTasks(daemonScope, `halted: ${halt.reason}`);
}

/**
 * #394's crash path for a run that already started: the connection has
 * stopped itself; record the `lifecycle` health failure and report the
 * crash. Like a halt, the daemon stays up for its owner to stop.
 */
export function crashed(daemonScope: DaemonScope): void {
  const { setLifecycle, operationalHealth } = daemonScope;
  setLifecycle({ phase: 'crashed', at: new Date().toISOString() });
  endActiveTasks(daemonScope, 'crashed');
  void operationalHealth.recordFailure('lifecycle').catch(warnHealthPersistFailure);
}

/**
 * #1119: a run that ended (halted or crashed) takes no more offers and ends
 * its active tasks now, whether or not its owner ever calls `stop()`, so an
 * embedded Host and `byok-agent` behave the same. Each `task.fail` is
 * journaled (the connection has ended) and reported by the next `start()`.
 * Each soft interrupt is capped at the shutdown grace, so every task reaches
 * close and its fail is journaled within it even when a runtime never answers.
 * The pass is a late mutation barrier: `stop()` waits for it, bounded by the
 * shutdown grace, before its own pass and before releasing ownership.
 */
function endActiveTasks(daemonScope: DaemonScope, reason: string): void {
  const { daemonState, pendingLateMutationBarriers, config } = daemonScope;
  // The resume would try for ever. A member that is ready stays: the terminals below seal with it.
  if (daemonState.memberResuming) daemonState.memberAbort?.abort();
  const runner = daemonState.runner;
  if (runner === undefined) return;
  runner.stopAcceptingOffers();
  const graceMs = config.shutdownGraceMs ?? SHUTDOWN_TASK_TEARDOWN_DEADLINE_MS;
  const teardown = runner.shutdownActiveTasks(reason, graceMs).catch((err: unknown) => {
    console.warn(`[byok/client] ending active tasks after the run ${reason} failed: ${err instanceof Error ? err.message : String(err)}`);
  });
  pendingLateMutationBarriers.add(teardown);
  void teardown.finally(() => pendingLateMutationBarriers.delete(teardown));
}

export async function start(daemonScope: DaemonScope): Promise<void> {
  const { checkServerUrl, startUnderLease } = daemonScope;
  try {
    checkServerUrl();
  } catch (err) {
    if (err instanceof InsecureServerUrlError) throw new DaemonHaltError('config_invalid', { cause: err });
    throw err;
  }
  await runAuthOperation(daemonScope, startUnderLease);
}

/**
 * Resume only in the operation's lifecycle slot: an earlier shutdown must
 * finish before auth is re-armed. A later stop invalidates the queued request
 * synchronously, so entering its slot cannot undo that cancellation.
 * `cancellationEpoch` is the epoch the request was made in; an operation that
 * continues an earlier request (service enrollment's start) passes that one.
 */
export async function runAuthOperation<T>(
  daemonScope: DaemonScope,
  operation: (cancellationEpoch: number) => Promise<T>,
  cancellationEpoch = daemonScope.daemonState.authCancellationEpoch,
): Promise<T> {
  const { daemonState } = daemonScope;
  daemonState.pendingAuthOperations += 1;
  try {
    return await daemonScope.runLifecycleMutation(async () => {
      if (cancellationEpoch !== daemonState.authCancellationEpoch) throw new AuthRequestAbortedError('stopped');
      daemonState.auth.resume();
      return operation(cancellationEpoch);
    });
  } finally {
    daemonState.pendingAuthOperations -= 1;
  }
}

/**
 * The halts a start can find locally. Anything else thrown from startup is
 * a crash. `store_owned` is found before this process owns the store, so it
 * is thrown only (see {@link DaemonHaltError}). A refused wire major is
 * found only by the connection loop's handshake, never by a start.
 */
export function startupHaltReason(daemonScope: DaemonScope, err: unknown): Exclude<DaemonHaltReason, 'protocol_negotiation_failed'> | undefined {
  if (err instanceof DaemonHaltError && err.reason !== 'protocol_negotiation_failed') return err.reason;
  if (err instanceof AnotherControlServerRunningError) return 'store_owned';
  if (err instanceof DeviceRecordRePairRequiredError) return 're_pair_required';
  if (err instanceof DeviceStoreBindingMismatchError) return 'store_not_bound';
  if (err instanceof DeviceRevokedError) return 'device_revoked';
  if (err instanceof CursorUnreadableError) return 'cursor_unreadable';
  return undefined;
}

/** `requestEpoch` is the `authCancellationEpoch` the start was requested in. */
export async function startUnderLease(daemonScope: DaemonScope, requestEpoch: number): Promise<void> {
  const { daemonState, runStartUnderLease } = daemonScope;
  daemonState.startInProgress = true;
  try {
    await runStartUnderLease(requestEpoch);
  } finally {
    daemonState.startInProgress = false;
  }
}

/**
 * Public `Daemon.stop()` (also `unpair()`'s own teardown, below) — see
 * `runShutdownSequence`'s own doc comment for the sequence this now runs.
 * `opts` is an internal-only extension of the public `stop(): Promise<void>`
 * interface (this file already has the analogous `performControlShutdown`
 * convention of calling this closure directly with extra options a plain
 * `Daemon.stop()` caller never needs to pass): `performControlShutdown`
 * below supplies its own `reason` instead of this default.
 */
export async function stop(daemonScope: DaemonScope, opts: { drainTimeoutMs?: number; reason?: string } = {}): Promise<void> {
  const { requestShutdown } = daemonScope;
  // Plan `device-assertion-broker` (codex round-2 F1): arm the minting latch
  // the INSTANT `stop()` is called, before `requestShutdown` enqueues the
  // teardown behind any in-progress lifecycle mutation. `runShutdownSequence`
  // sets it too, but that runs only AFTER `runLifecycleMutation` awaits its
  // predecessor — so a `stop()` queued behind an in-progress `start()`/
  // `pair()` would otherwise leave the control socket minting with
  // `shuttingDown === false` for the whole duration of that predecessor.
  // Setting it here, synchronously, before the first await, closes that gap.
  armDaemonShutdown(daemonScope);
  cancelAuthOperations(daemonScope);
  await requestShutdown(opts.reason ?? 'operator', { drainTimeoutMs: opts.drainTimeoutMs });
}

/** Closes local reads and wakes waiters before shutdown can queue behind lifecycle work. */
export function armDaemonShutdown({ daemonState }: DaemonScope): void {
  daemonState.shuttingDown = true;
  daemonState.runner?.closeTaskMcpObservations();
}

/**
 * Invalidates queued starts and pairs before any shutdown wait. By default,
 * also aborts an in-flight credential operation.
 */
export function cancelAuthOperations(daemonScope: DaemonScope, { abortInFlight = true } = {}): void {
  const { daemonState } = daemonScope;
  daemonState.authCancellationEpoch += 1;
  // A start or pair may be blocked in an OS credential call (a locked
  // keychain) and the teardown queues behind it. Signal first: the auth
  // manager's stop is the one cancellation for those calls; then await the
  // operation settling.
  if (abortInFlight && daemonState.pendingAuthOperations > 0) void daemonState.auth.stop().catch(() => undefined);
}

export function requestShutdown(
  daemonScope: DaemonScope,
  reason: string,
  opts: { drainTimeoutMs?: number; beforeTeardown?: () => Promise<void> | void } = {},
): Promise<void> {
  const { daemonState, runLifecycleMutation, runShutdownSequence } = daemonScope;
  if (daemonState.shutdownPromise) return daemonState.shutdownPromise;
  const current = runLifecycleMutation(async () => {
    await opts.beforeTeardown?.();
    await runShutdownSequence(reason, { drainTimeoutMs: opts.drainTimeoutMs });
  });
  daemonState.shutdownPromise = current;
  void current.finally(() => {
    if (daemonState.shutdownPromise === current) daemonState.shutdownPromise = undefined;
  }).catch(() => undefined);
  return current;
}
