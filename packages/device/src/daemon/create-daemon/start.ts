import { acquireDaemonOwner, DaemonOwnerActiveError } from '../../util/daemon-owner.js';
import { DaemonHaltError } from '../daemon-lifecycle.js';
import { serviceEnvironmentStatus } from '@byok-sdk/platform/internal';
import { installationHoldsStart } from '@byok-sdk/platform/internal';
import { AuthRequestAbortedError } from '../auth-manager.js';
import { DeviceCredentialCommandAbortedError } from '../device-credential-store.js';
import path from 'node:path';
import {
  HARNESS_SERVICE_TIER_CAPABILITY,
  INPUT_IMAGES_CAPABILITY,
  RUNTIME_ACCOUNTS_CAPABILITY,
} from '@byok-sdk/wire/internal';
import { TaskRunner } from '../task-runner.js';
import { hasTaskCancellation } from '../task-settlement.js';
import type { DaemonScope } from './scope.js';
import { openStartRun } from './start-run.js';
import { composeStartLanes } from './start-lanes.js';
import { composeStartTerminals } from './start-terminals.js';
import { composeStartRunnerDeps } from './start-runner.js';
import { composeStartEnvelopes } from './start-envelopes.js';
import { createStartConnection } from './start-connection.js';
import { composeHeldOffers } from './held-offers.js';
import { detectRuntimes, presentRunWithoutAsking, projectHarnessInventory } from './support.js';
import { abortableSleep } from '@byok-sdk/platform/internal';

const HARNESS_SCAN_INTERVAL_MS = 60_000;
const RUN_WITHOUT_ASKING_WATCH_INTERVAL_MS = 250;

function applyHarnessInventory(scope: DaemonScope, runWithoutAsking: boolean): boolean {
  const { daemonState } = scope;
  const connection = daemonState.connection;
  if (connection === undefined) return false;
  const { harnesses, runtimeUnavailable } = projectHarnessInventory(
    daemonState.detectedRuntimeScan,
    runWithoutAsking,
  );
  daemonState.detectedHarnessFacts = harnesses;
  daemonState.detectedRuntimeUnavailable = runtimeUnavailable;
  const imagesChanged = scope.setHelloCapability(INPUT_IMAGES_CAPABILITY, harnesses.some(({ capabilities }) => capabilities.images !== false));
  const tierChanged = scope.setHelloCapability(HARNESS_SERVICE_TIER_CAPABILITY, harnesses.some(({ capabilities }) => capabilities.serviceTier === true));
  const accountsChanged = scope.setHelloCapability(RUNTIME_ACCOUNTS_CAPABILITY, harnesses.some(({ capabilities }) => capabilities.accounts === true));
  const inventoryChanged = connection.updateHarnessInventory(harnesses, runtimeUnavailable);
  if ((imagesChanged || tierChanged || accountsChanged) && !inventoryChanged) connection.refreshHello();
  return true;
}

async function refreshHarnessInventory(scope: DaemonScope, signal: AbortSignal): Promise<void> {
  const { adapters, config, daemonState } = scope;
  while (!signal.aborted) {
    await abortableSleep(HARNESS_SCAN_INTERVAL_MS, signal);
    if (signal.aborted) return;
    try {
      const scan = await detectRuntimes(adapters, config.runtimeAllowlist, signal);
      if (signal.aborted) return;
      const environment = serviceEnvironmentStatus();
      if (environment.source !== daemonState.resolvedEnvironment.source) {
        daemonState.resolvedEnvironment = { ...environment };
        daemonState.environmentResolvedAt = new Date().toISOString();
        scope.observer.noteEnvironmentResolved({ ...environment }, daemonState.environmentResolvedAt);
      }
      const previous = new Map(daemonState.runtimeObservations.map(observation => [observation.id, observation]));
      daemonState.runtimeObservations = scan.observations.map(observation => {
        const prior = previous.get(observation.id);
        const versionChange = prior?.version === observation.version ? prior?.versionChange : undefined;
        return Object.freeze({ ...observation, ...(versionChange === undefined ? {} : { versionChange }) });
      });
      daemonState.detectedRuntimeScan = scan.scanned;
      applyHarnessInventory(scope, presentRunWithoutAsking(config.runWithoutAsking));
    } catch {
      if (!signal.aborted) console.warn('[byok/client] executor inventory scan failed');
    }
  }
}

/**
 * Re-project the last runtime scan soon after a dynamic `runWithoutAsking`
 * callback flips, without waiting for the 60 s executable scan.
 */
async function watchRunWithoutAsking(scope: DaemonScope, initial: boolean, signal: AbortSignal): Promise<void> {
  const { config } = scope;
  let last = initial;
  while (!signal.aborted) {
    const next = presentRunWithoutAsking(config.runWithoutAsking);
    if (next !== last && applyHarnessInventory(scope, next)) {
      last = next;
    }
    await abortableSleep(RUN_WITHOUT_ASKING_WATCH_INTERVAL_MS, signal);
  }
}

/** One daemon start under the owner lease (#926). */

export async function runStartUnderLease(daemonScope: DaemonScope, requestEpoch: number): Promise<void> {
  const {
    terminalCommits, daemonState, setLifecycle, storeDir, config, startPresenceProducer,
    startDeviceMember, startupHaltReason, operationalHealth, halted, runShutdownSequence, observer,
  } = daemonScope;
  terminalCommits.resume();
  // A new run begins; a previous run's halt or crash no longer describes it.
  if (daemonState.lifecycle.phase === 'halted' || daemonState.lifecycle.phase === 'crashed') setLifecycle({ phase: 'stopped' });
  if (!daemonState.daemonOwnerLease) {
    try {
      daemonState.daemonOwnerLease = await acquireDaemonOwner(storeDir, 'daemon');
    } catch (err) {
      if (err instanceof DaemonOwnerActiveError) throw new DaemonHaltError('store_owned', { cause: err });
      throw err;
    }
  }
  try {
    if (requestEpoch !== daemonState.authCancellationEpoch) throw new AuthRequestAbortedError('stopped');
    daemonState.shuttingDown = false;
  // An installation mid-restore owns the stores even after its installer died (#2011).
  if (await installationHoldsStart(storeDir)) throw new DaemonHaltError('store_owned');
  // Offers resolve `target.account` against the stored accounts, so they are read before any offer arrives.
  await daemonScope.runtimeAccounts.load();
  const run = await openStartRun(daemonScope, requestEpoch);
  if (run === undefined) return;
  const {
    record, activeJournal, activePressureEngine, journalIdentity, resultReplyRecoveryTasks,
    sealedRun, recoveredHeldOffers, recoveredSealedEndings, recordRecoveryFailure, recordPersistedEndingTerminal,
    harnesses, runtimeUnavailable, runWithoutAsking, blobClient, agentMemoryBackend,
  } = run;
  const {
    capabilities, agentHomeProjectionCompletion, handleRemoteInputPreparation, opened,
  } = composeStartLanes(daemonScope, { agentMemoryBackend, record, blobClient, sealedRun, harnesses });
  for (const entry of recoveredSealedEndings) {
    await recordPersistedEndingTerminal(entry.task, entry.offer, entry.execution, entry.report, entry.persisted);
  }

  const {
    sendEnvelope, replaceRefusedTerminal, refuseOverBoundEnvelope, withReplyTransition,
    recordReplyState, awaitClaimSettlement, settleClaim,
  } = composeStartTerminals(daemonScope, { sealedRun, activeJournal, journalIdentity, opened, record });
  const { deps } = composeStartRunnerDeps(daemonScope, {
    capabilities,
    record, sendEnvelope, awaitClaimSettlement, withReplyTransition, activeJournal, journalIdentity, recordReplyState,
    blobClient, opened, activePressureEngine,
  });
  daemonState.runner = new TaskRunner(deps);
  if (config.agentHome !== undefined && config.agentEgress !== undefined) {
    await daemonState.runner.recoverAgentMessageOutboxes(path.join(config.agentHome.hostStorageRoot, 'agents'), resultReplyRecoveryTasks,
      async taskId => {
        const task = await activeJournal.readTask(taskId, journalIdentity);
        if (task === undefined) return false;
        // A cancel that is in the journal can be acknowledged, and then it does not come again.
        return task.localState === 'terminal:cancelled'
          || (!resultReplyRecoveryTasks.has(taskId) && await hasTaskCancellation(activeJournal, taskId, task.seq, journalIdentity));
      });
  }
  const {
    replayRecoveryTerminals, handleAgentHomeProjectionEnvelope, handleAgentInputPreparationEnvelope,
    handleE2eeKeyPackageEnvelope, handleAgentEgressEnvelope, handleAgentContentReadEnvelope,
  } = composeStartEnvelopes(daemonScope, {
    resultReplyRecoveryTasks, activeJournal, journalIdentity, recordRecoveryFailure,
    replaceRefusedTerminal, agentHomeProjectionCompletion, handleRemoteInputPreparation,
    record, capabilities, blobClient,
  });

  const heldOffers = composeHeldOffers(daemonScope, { activeJournal, journalIdentity, sealedRun });
  daemonState.connection = createStartConnection(daemonScope, heldOffers, {
    record, capabilities, harnesses, runtimeUnavailable, handleAgentHomeProjectionEnvelope,
    handleAgentInputPreparationEnvelope,
    handleE2eeKeyPackageEnvelope, handleAgentEgressEnvelope,
    handleAgentContentReadEnvelope, activePressureEngine, journalIdentity, activeJournal,
    refuseOverBoundEnvelope, resultReplyRecoveryTasks, sendEnvelope, opened, replayRecoveryTerminals,
    replaceRefusedTerminal, sealedRun, settleClaim,
  });
  await replayRecoveryTerminals();
  startPresenceProducer();
  // Before the connection, so a sealed offer in the first poll finds the resume under way and waits for it.
  startDeviceMember(record);
  for (const held of recoveredHeldOffers) {
    observer.handleInboundEnvelope(held.offer);
    heldOffers.hold(held);
  }
  await daemonState.connection.start();
  void refreshHarnessInventory(daemonScope, daemonState.blobLifecycleAbort!.signal);
  if (typeof config.runWithoutAsking === 'function'
    && daemonScope.adapters.some(adapter => adapter.descriptor.onlyWithoutAsking === true)) {
    void watchRunWithoutAsking(daemonScope, runWithoutAsking, daemonState.blobLifecycleAbort!.signal);
  }
  daemonState.daemonStarted = true;
  } catch (err) {
    // A failed start opens no session: its teardown settles a queued
    // terminal as a stop does.
    daemonState.startInProgress = false;
    const haltReason = startupHaltReason(err);
    // stop() cancelled this start; an operator stop is not a crash.
    const cancelledByStop = daemonState.shuttingDown && (
      (err instanceof DeviceCredentialCommandAbortedError && err.reason === 'cancelled') ||
      (err instanceof AuthRequestAbortedError && err.reason === 'stopped'));
    if (haltReason === undefined) {
      // #394: a crash, the one start failure a restart may fix. Recorded so
      // that a crash loop degrades operational health.
      if (!cancelledByStop) {
        try {
          await operationalHealth.startRun();
          await operationalHealth.recordFailure('lifecycle');
        } catch (healthError) {
          console.warn(`[byok/client] failed to persist operational health: ${healthError instanceof Error ? healthError.message : String(healthError)}`);
        }
      }
    } else if (haltReason !== 'store_owned') {
      halted({ reason: haltReason });
    }
    const thrown = haltReason === undefined || err instanceof DaemonHaltError ? err : new DaemonHaltError(haltReason, { cause: err });
    try {
      // startUnderLease already owns the process-local lifecycle slot. Run
      // teardown directly; queueing requestShutdown here would wait on this
      // operation itself and deadlock.
      await runShutdownSequence('startup failed', { drainTimeoutMs: 0 });
    } catch (cleanupError) {
      throw new AggregateError([thrown, cleanupError], 'daemon startup failed and teardown was incomplete');
    }
    throw thrown;
  }
}
