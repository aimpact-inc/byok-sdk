import { realpathSync } from 'node:fs';
import { attachOwnedProcessGroupLedger } from '../../adapters/process-tree.js';
import { acquireDaemonOwner, DaemonOwnerActiveError } from '../../util/daemon-owner.js';
import { privateDirectory } from '../retention/scratch.js';
import { InputPreparationUnsupportedRecordVersionError } from '../input-preparation-store.js';
import type { DeviceRecord } from '../store.js';
import { DaemonHaltError } from '../daemon-lifecycle.js';
import { AgentEgressController } from '../agent-egress-controller.js';
import path from 'node:path';
import { createFleetJitter } from '../deterministic-jitter.js';
import { type JournalIdentity, journalHash, type RecoverableTask } from '../journal/journal.js';
import type { AgentRef } from '../../agent-home.js';
import { reconcileOwnedProcessesUnderLease, type SealedRunState } from './state.js';
import type { HeldOffer } from './held-offers.js';
import { decodeEnvelope, createEnvelope, encodeEnvelope, isSealedTaskPlainOutput, type Envelope, type SealedPayloadCategory } from '@byok-sdk/protocol';
import { decideDevice, DEVICE_SEALED_KEY_UNAVAILABLE, executionReport, type DeviceExecution, type DeviceReport } from '../task-runner/device-machine.js';
import {
  cancelledBeforeClaimReason,
  createDeviceOffer,
  decodePersistedDeviceExecution,
  TaskRunnerHost,
  type PersistedDeviceExecution,
} from '../task-runner/host.js';
import { DAEMON_TASK_FAILURE } from '../task-failure.js';
import { hasTaskCancellation } from '../task-settlement.js';
import { terminalIdentity } from '../terminal-identity.js';
import { assertJournalEnvelopeProtocol } from '../daemon-errors.js';
import { resultReplyFailureFromState } from '../result-reply-failure.js';
import { loginShellSnapshot, serviceEnvironmentStatus } from '../../login-shell-environment.js';
import { detectRuntimes, presentRunWithoutAsking } from './support.js';
import { agentMemoryBackendProof, initializeAgentMemoryBackend } from './services.js';
import { recordRuntimeVersionChanges } from '../runtime-versions-store.js';
import { BlobClient } from '../blob-client.js';
import type { DaemonScope } from './scope.js';

/**
 * The first stage of `runStartUnderLease` (#926), under the owner lease:
 * reaps owned process groups left by a killed daemon, opens scratch and hosted
 * storage, loads the device record, binds egress, runs startup recovery and
 * the first retention pass, starts the control server, resolves the service
 * environment and detects runtimes. It ends at its own last `await`.
 */
export async function openStartRun(daemonScope: DaemonScope, requestEpoch: number) {
  const {
    ownedProcessLedger, scratchRoot, storeDir, daemonState, initializeInputPreparation, config,
    retentionSweeper, replaceControlServer, setLifecycle, initializeOwnedHostedStorage,
    storagePressure, egressPolicy, agentHomeManager, cursorStore, terminalCommits, operationalHealth,
    observer, adapters, taskSettlement,
  } = daemonScope;
  // #384 item 3 / #393: on POSIX a SIGKILLed or OOM-killed daemon leaves its
  // owned runtime groups running, and a tool process in one could still be
  // writing the Agent home or Git workspace a recovered task is handed back
  // for. With the owner lease held, every ledger record is such a residue:
  // end it before anything else here — before `daemon_interrupted` is
  // recorded, before admission, and so before any Agent home lease marker is
  // reclaimed as crash residue — and refuse to start while one survives.
  // Only then does this run's own ledger begin. win32 records none: its job
  // object already ended them.
  if (daemonState.daemonOwnerLease === undefined) {
    throw new Error('openStartRun requires an active daemon owner lease');
  }
  const { reconciliation, reconciledLease } = await reconcileOwnedProcessesUnderLease(
    daemonState.daemonOwnerLease,
    ownedProcessLedger,
  );
  daemonState.reconciledOwnerLease = reconciledLease;
  if (reconciliation.recorded > 0) {
    console.warn(
      `[byok/client] previous daemon run left owned runtime process groups: recorded=${reconciliation.recorded} found=${reconciliation.found} terminated=${reconciliation.terminated} survived=${reconciliation.survived} liveWriter=${reconciliation.liveWriter}`,
    );
  }
  // Validate the scratch root before acquiring any external lease or sweeping.
  // Default `<storeDir>/tmp` (and any root inside `storeDir`) is already
  // exclusive under `daemonOwnerLease`; an explicit external `scratchRoot`
  // acquires its own cross-process lease so two stores cannot wipe each
  // other's live executions.
  await privateDirectory(scratchRoot.root, { ownedLeaf: true });
  const canonicalStoreDir = realpathSync.native(storeDir);
  const canonicalScratchRoot = realpathSync.native(scratchRoot.root);
  const relScratch = path.relative(canonicalStoreDir, canonicalScratchRoot);
  const scratchInsideStore = relScratch === '' || (!relScratch.startsWith('..') && !path.isAbsolute(relScratch));
  if (!scratchInsideStore && daemonState.scratchOwnerLease === undefined) {
    try {
      daemonState.scratchOwnerLease = await acquireDaemonOwner(canonicalScratchRoot, 'daemon');
    } catch (err) {
      if (err instanceof DaemonOwnerActiveError) throw new DaemonHaltError('store_owned', { cause: err });
      throw err;
    }
  }
  await scratchRoot.open();
  daemonState.detachOwnedProcessGroupLedger?.();
  daemonState.detachOwnedProcessGroupLedger = attachOwnedProcessGroupLedger(ownedProcessLedger);
  // Initialization is one instance promise, including refusal. Even the
  // enrollment-only control endpoint must not expose a half-initialized service.
  await initializeInputPreparation();
  // Retention is owned by daemon lifecycle, including idle restarts. Open
  // only under the store lease and before exposing any control endpoint.
  //
  // A record log written in an older record schema version turns THIS LANE
  // off, not the daemon: the refusal stays fail-closed (no record is read
  // forward, migrated or deleted) but it is scoped to input preparation, so
  // ordinary tasks keep running while the operator archives the log. Every
  // other open failure still fails startup, exactly as before.
  try {
    await daemonState.inputPreparationService?.open();
  } catch (error) {
    if (!(error instanceof InputPreparationUnsupportedRecordVersionError)) throw error;
    daemonState.inputPreparationLaneOff = { code: 'input_preparation_record_log_unsupported', message: error.message };
    daemonState.inputPreparationService = undefined;
    console.error(`[byok/client] input preparation is disabled on this daemon: ${error.message}`);
  }
  // Only the explicitly enabled service-enrollment path resolves credential
  // custody before hosted storage. A WinSW service has a different Windows
  // logon token from the operator CLI, so an unpaired service must be able to
  // bind the authenticated local control endpoint without first opening any
  // hosted writer. Default daemon startup preserves the established ordering
  // below: acquire the lease, initialize hosted storage, then load identity.
  let record: DeviceRecord | undefined;
  if (config.serviceEnrollment?.enabled === true) {
    record = await daemonState.auth.loadExisting();
    if (!record) {
      daemonState.startedAt = Date.now();
      // The start request's epoch, not the current one: a stop requested
      // while this start runs must also refuse a pair made after it.
      daemonState.serviceEnrollmentEpoch = requestEpoch;
      daemonState.serviceEnrollmentTransitioning = false;
      await retentionSweeper.runPass('startup');
      retentionSweeper.start();
      await replaceControlServer(true, true);
      setLifecycle({ phase: 'awaiting-enrollment' });
      return;
    }
  }
  daemonState.serviceEnrollmentEpoch = undefined;
  daemonState.serviceEnrollmentTransitioning = false;
  // This is the first point at which daemon-owned hosted storage may touch
  // the filesystem. The lease was acquired above, so SQLite open/schema/
  // quarantine and every pressure-engine writer are inside the same
  // authority boundary as auth renewal and the rest of daemon lifecycle.
  const activeJournal = initializeOwnedHostedStorage();
  record ??= await daemonState.auth.loadExisting();
  if (!record) {
    throw new DaemonHaltError('unpaired');
  }
  const activePressureEngine = storagePressure;
  daemonState.retentionIdentity = { tenantId: record.tenantId, productId: config.productId, deviceId: record.deviceId };
  // Loading an existing record arms proactive token renewal, whose final
  // step writes device.json. Acquire the store mutation lease first so a
  // rejected second daemon can never leave that timer behind as a writer.
  if (config.agentEgress !== undefined) {
    daemonState.agentEgress = new AgentEgressController({
      policy: egressPolicy,
      tenantId: record.tenantId,
    });
  }
  // Capability publication happens only after this SDK-owned preflight has
  // proved the canonical root/agents namespace can be materialized and
  // mutated. A configured-but-unusable root must never admit cloud work.
  await agentHomeManager?.preflight();
  if (config.agentEgress !== undefined && config.agentHome !== undefined) {
    await daemonState.agentEgress.recover(path.join(config.agentHome.hostStorageRoot, 'agents'));
  }
  daemonState.fleetJitter = createFleetJitter(config.productId, record.deviceId);

  const journalIdentity: JournalIdentity = { tenantId: record.tenantId, productId: config.productId, deviceId: record.deviceId };
  // Rebind before recovery so run-local results expire before durable
  // cancellation evidence restores this run's redelivery fence.
  taskSettlement.bindJournal({
    readTask: (taskId) => activeJournal.readTask(taskId, journalIdentity),
    hasTaskCancellation: async (taskId, offerSeq) => {
      const cancelled = await hasTaskCancellation(activeJournal, taskId, offerSeq, journalIdentity);
      // Admission can acquire an owner while the journal read is in flight.
      return cancelled && !terminalCommits.hasPending(taskId)
        && (daemonState.runner === undefined || !daemonState.runner.offerHasOwner(taskId));
    },
    unconfirmedTerminal: async (taskId) => (await activeJournal.listPendingTerminals(journalIdentity))
      .find((row) => row.taskId === taskId)?.truthState,
  });
  const resultReplyRecoveryTasks = new Map<string, { agentRef: AgentRef; contract: string }>();
  const sealedRun: SealedRunState = { sealedTasks: undefined, sealedMember: undefined, ownSealIdentity: undefined };
  const recordRecoveryFailure = async (task: import('../journal/journal.js').RecoverableTask, reason: string, interrupted = false) => {
    const offer = decodeEnvelope(task.envelopeBytes);
    const { agentRef } = offer.payload as { agentRef?: AgentRef };
    const failure = createEnvelope('task.fail', { reason, retryable: false,
      failure: DAEMON_TASK_FAILURE,
      ...terminalIdentity(task.claimedRuntime, agentRef),
      ...(interrupted ? { recovery: { kind: 'daemon_interrupted' as const, offerId: offer.id } } : {}),
    }, { taskId: task.taskId });
    const envelope = sealedRun.sealedTasks === undefined ? failure : await sealedRun.sealedTasks.sealRecovered(offer, failure);
    const bytes = encodeEnvelope(envelope);
    await activeJournal.recordTerminal({ taskId: task.taskId, terminalType: 'failed', bytes, payloadHash: journalHash(bytes),
      truthState: 'pending', attempt: 1, recordedAt: new Date().toISOString(),
      recovery: { disposition: interrupted ? 'interrupted' : 'abandoned', reason } });
  };
  const recordPersistedEndingTerminal = async (
    task: RecoverableTask,
    offer: Extract<Envelope, { type: 'task.offer' }>,
    execution: DeviceExecution,
    report: DeviceReport,
    persisted: PersistedDeviceExecution | undefined,
  ): Promise<void> => {
    const { agentRef } = offer.payload as { agentRef?: AgentRef };
    const executor = execution.phase.phase === 'ending' ? execution.phase.executor : (task.claimedRuntime ?? null);
    let plain: Envelope;
    let recoveryReason: string;
    if (report.kind === 'cancelled') {
      if (executor === null) {
        const reason = cancelledBeforeClaimReason(persisted?.cancelReason);
        plain = createEnvelope('task.decline', {
          reason,
          retryable: false,
          ...(agentRef === undefined ? {} : { agentRef }),
        }, { taskId: task.taskId });
        recoveryReason = reason;
      } else {
        plain = createEnvelope('task.cancelled', {
          ...(persisted?.cancelReason === undefined ? {} : { reason: persisted.cancelReason }),
          ...terminalIdentity(task.claimedRuntime ?? executor, agentRef),
        }, { taskId: task.taskId });
        recoveryReason = persisted?.cancelReason ?? 'cancelled';
      }
    } else if (report.kind === 'declined') {
      plain = createEnvelope('task.decline', {
        reason: report.reason,
        retryable: report.retryable,
        ...(persisted?.declineCode === undefined ? {} : { code: persisted.declineCode }),
        ...(agentRef === undefined ? {} : { agentRef }),
      }, { taskId: task.taskId });
      recoveryReason = report.reason;
    } else if (report.kind === 'failed') {
      plain = createEnvelope('task.fail', {
        reason: report.reason,
        retryable: report.retryable,
        failure: DAEMON_TASK_FAILURE,
        ...terminalIdentity(task.claimedRuntime ?? executor ?? undefined, agentRef),
      }, { taskId: task.taskId });
      recoveryReason = report.reason;
    } else {
      await recordRecoveryFailure(task, 'daemon_interrupted', true);
      return;
    }
    const sealsOutput = offer.payload.sealing?.categories.includes('task-output') === true;
    if (sealsOutput && sealedRun.sealedTasks === undefined) {
      throw new Error('sealed task recovery requires an initialized SealedTasks authority');
    }
    const envelope = sealedRun.sealedTasks === undefined ? plain : await sealedRun.sealedTasks.sealRecovered(offer, plain);
    const bytes = encodeEnvelope(envelope);
    const recordedTerminalType = envelope.type === 'task.cancelled'
      ? 'cancelled'
      : envelope.type === 'task.decline'
        ? 'declined'
        : 'failed';
    const recordedRecoveryReason = !sealsOutput
      ? recoveryReason
      : sealedRecoveryReason(report.kind, envelope, offer.payload.sealing!.categories);
    await activeJournal.recordTerminal({
      taskId: task.taskId,
      terminalType: recordedTerminalType,
      bytes,
      payloadHash: journalHash(bytes),
      truthState: 'pending',
      attempt: 1,
      recordedAt: new Date().toISOString(),
      recovery: { disposition: 'abandoned', reason: recordedRecoveryReason },
    });
  };
  const recoveredHeldOffers: HeldOffer[] = [];
  const recoveredSealedEndings: Array<{
    readonly task: RecoverableTask;
    readonly offer: Extract<Envelope, { type: 'task.offer' }>;
    readonly execution: DeviceExecution;
    readonly report: DeviceReport;
    readonly persisted: PersistedDeviceExecution | undefined;
  }> = [];
  const durableCursor = await cursorStore.load(config.serverUrl, record.deviceId) ?? 0;
  const recoveryTasks = await activeJournal.listRecoveryTasks(journalIdentity);
  // Scan every stored envelope before acting on any: a row of another
  // wire major stops startup with no journal row written, rewritten or
  // deleted (no daemon_interrupted terminal for a v2 offer, no replay).
  for (const task of recoveryTasks) assertJournalEnvelopeProtocol(task.envelopeBytes, task.taskId, 'recovery-offer');
  for (const terminal of await activeJournal.listPendingTerminals(journalIdentity)) {
    assertJournalEnvelopeProtocol(terminal.bytes, terminal.taskId, 'pending-terminal');
  }
  for (const task of recoveryTasks) {
    // A failed stop may still hold the real terminal in this process's commit
    // queue. Preserve that decision even if its journal row is still received.
    if (terminalCommits.hasPending(task.taskId)) continue;
    const persisted = decodePersistedDeviceExecution(task.deviceExecution);
    const hasPersistedEnding = persisted !== undefined
      && (persisted.execution.phase.phase === 'ending' || persisted.execution.phase.phase === 'ended');
    if (task.localState === 'received' && !hasPersistedEnding && await hasTaskCancellation(activeJournal, task.taskId, task.seq, journalIdentity)) {
      taskSettlement.cancelledBeforeAdmission(task.taskId);
      continue;
    }
    // No execution commitment and no local ack: let the authoritative cloud
    // mailbox redeliver (or suppress a cancelled offer). Never replay a cached
    // offer independently of cancellation/placement authority. An offer whose
    // acknowledged cancellation preceded it depends on that server suppression
    // contract; a non-conforming custom server is outside the restart guarantee.
    if (task.localState === 'received' && !hasPersistedEnding && task.seq > durableCursor) continue;
    const offer = decodeEnvelope(task.envelopeBytes);
    if (offer.type !== 'task.offer' || offer.task_id !== task.taskId) throw new Error('invalid durable recovery offer binding');
    const payload = offer.payload as { agentRef?: AgentRef; messageEgress?: { mode: string; contract?: string }; terminalProjection?: { mode: string; contract?: string } };
    const resultFailure = resultReplyFailureFromState(task.localState);
    if (resultFailure && (payload.agentRef === undefined || payload.messageEgress?.mode !== 'required' || typeof payload.messageEgress.contract !== 'string'
      || payload.terminalProjection?.mode !== 'result-document' || typeof payload.terminalProjection.contract !== 'string')) {
      throw new Error('durable result-reply failure does not match its original offer');
    }
    const persistedCancelled = hasPersistedEnding && executionReport(persisted.execution)?.kind === 'cancelled';
    if (resultFailure && !persistedCancelled) {
      resultReplyRecoveryTasks.set(task.taskId, { agentRef: payload.agentRef!, contract: payload.messageEgress!.contract! });
      continue;
    }
    // Drive startup recovery through pure `decideDevice(..., { kind: 'recover' })`
    // using the durably persisted `DeviceExecution` snapshot when available.
    // A `claiming` snapshot with `localState === 'received'` means admission
    // failed before `recordAdmission` / `task.claim`, so recover as unadmitted.
    const effectivePersisted = task.localState === 'received' && persisted?.execution.phase.phase === 'claiming'
      ? undefined
      : persisted;
    const execution = effectivePersisted?.execution ?? reconstructRecoveryExecution(task, offer);
    const decision = TaskRunnerHost.decideRecovery(execution);
    if (decision.effects.some((effect) => effect.kind === 'admit') && offer.payload.sealing !== undefined) {
      recoveredHeldOffers.push({ offer, receivedAtMs: Date.parse(task.updatedAt) });
      continue;
    }
    if (execution.phase.phase === 'ending' || execution.phase.phase === 'ended') {
      const settled = execution.phase.phase === 'ending' && execution.phase.open !== 'answer'
        ? decideDevice(execution, { kind: 'worker_stopped' })
        : undefined;
      const finalExec = settled?.decision === 'commit' ? settled.next : execution;
      const report = executionReport(finalExec);
      if (report !== null) {
        if (offer.payload.sealing?.categories.includes('task-output') === true) {
          // Defer until `composeStartLanes` initializes `sealedRun.sealedTasks` so
          // sealed-output endings always pass through `SealedTasks.sealRecovered`.
          recoveredSealedEndings.push({ task, offer, execution: finalExec, report, persisted });
        } else {
          await recordPersistedEndingTerminal(task, offer, finalExec, report, persisted);
        }
        continue;
      }
    }
    await recordRecoveryFailure(task, 'daemon_interrupted', true);
  }

  // S3b (L-003): one measurement before this daemon can accept anything, so
  // the admission guard's first answer comes from a real reading rather than
  // the optimistic `normal` a fresh engine starts in — a device that booted
  // already over its hard watermark must decline the first offer, not the
  // second. Awaited, and deliberately not caught: hosted mode plus a storage
  // policy is an explicit request to gate on local storage, and a daemon that
  // cannot measure it cannot honour that (§12.7.2's fail-closed posture).
  // An INJECTED engine is left alone — its owner drives its cadence.
  await retentionSweeper.runPass('startup');
  retentionSweeper.start();

  daemonState.startedAt = Date.now();
  // M4 Phase 2: a second start() on THIS SAME Daemon instance (e.g. the
  // revoke -> re-pair -> start() again recovery flow) restarts its own
  // control socket rather than colliding with itself — `stop()` was not
  // necessarily called in between (mirrors `connection`/`runner` above,
  // which are also silently replaced on a second start()). Only a
  // DIFFERENT process/instance still holding this storeDir's control
  // socket open is the "another daemon is running" fatal case below.
  // The control socket must never brick the rest of the daemon: "another
  // daemon's control server is already running against this exact
  // storeDir" is the one bind failure that stays fatal (a second daemon
  // writing to the same store concurrently is a real hazard); any other
  // bind failure (e.g. an unsupported filesystem) is logged and the
  // daemon proceeds without a control socket at all.
  await replaceControlServer(false);
  // The run marker begins only after this process has passed the daemon's
  // existing single-owner bind check. Writing it before that check would let
  // a rejected second process overwrite the live daemon's marker and create
  // a false crash record on the next restart.
  await operationalHealth.startRun();
  // The owner alone publishes this host-process observation into the event
  // stream. CLI audit persistence uses that same event, with no second writer.
  // The login-shell snapshot every default runtime environment is built from
  // is taken here (#1095), before runtimes are detected.
  await loginShellSnapshot();
  daemonState.resolvedEnvironment = { ...serviceEnvironmentStatus() };
  daemonState.environmentResolvedAt = new Date().toISOString();
  // A later start() (re-pair) detects again: until it does, report nothing
  // rather than the previous start's outcomes.
  daemonState.runtimeObservations = [];
  observer.noteEnvironmentResolved({ ...daemonState.resolvedEnvironment }, daemonState.environmentResolvedAt);

  daemonState.blobLifecycleAbort = new AbortController();
  // Configuration errors stay synchronous to start; only the volume barrier is background work.
  await initializeAgentMemoryBackend(daemonScope);
  const runWithoutAsking = presentRunWithoutAsking(config.runWithoutAsking);
  const [{ harnesses, observations, runtimeUnavailable, scanned }, blobClient] = await Promise.all([
    detectRuntimes(adapters, config.runtimeAllowlist, undefined, runWithoutAsking),
    Promise.resolve(new BlobClient(config.serverUrl, daemonState.auth, { signal: daemonState.blobLifecycleAbort.signal })),
  ]);
  // #1103 §2.6: compare this run with the stored baseline before replacing
  // it. The comparison is local-only; the file and the tokens never reach
  // hello, presence, audit or a record. A write/read failure is a warning, not
  // a start failure.
  const versionChanges = await recordRuntimeVersionChanges({ storeDir, observations });
  for (const [id, change] of versionChanges) {
    const direction = change.direction === 'downgrade' ? 'DOWNGRADED' : change.direction;
    console.warn(`[byok/client] runtime ${id} version ${direction}: ${change.fromVersion} -> ${change.toVersion}${change.direction === 'downgrade' ? ' (the installed CLI may have been replaced)' : ''}`);
  }
  // Startup owns detection: local status keeps every outcome, while
  // conn.hello advertises only available runtimes. Neither re-probes.
  daemonState.runtimeObservations = observations.map(observation => Object.freeze({
    ...observation,
    ...(versionChanges.get(observation.id) === undefined ? {} : { versionChange: versionChanges.get(observation.id)! }),
  }));
  observer.noteRuntimesDetected(daemonState.runtimeObservations.map(observation => ({ ...observation })));
  daemonState.detectedRuntimeScan = scanned;
  daemonState.detectedHarnessFacts = harnesses;
  daemonState.detectedRuntimeUnavailable = runtimeUnavailable;
  // Startup reads readiness; only the run-owned background scheduler may probe.
  const agentMemoryBackend = agentMemoryBackendProof(daemonScope).backend;
  return {
    record, activeJournal, activePressureEngine, journalIdentity, resultReplyRecoveryTasks,
    sealedRun, recoveredHeldOffers, recoveredSealedEndings, recordRecoveryFailure, recordPersistedEndingTerminal,
    harnesses, runtimeUnavailable, runWithoutAsking, blobClient, agentMemoryBackend,
  };
}

/** The values of a start that got past enrollment; `openStartRun` returns `undefined` when it waits for enrollment. */
export type StartRun = NonNullable<Awaited<ReturnType<typeof openStartRun>>>;

function sealedRecoveryReason(
  reportKind: DeviceReport['kind'],
  envelope: Envelope,
  categories: readonly SealedPayloadCategory[],
): string {
  if (reportKind === 'cancelled' || envelope.type === 'task.cancelled') return 'cancelled';
  const reason = (envelope.payload as { reason?: unknown }).reason;
  if (typeof reason === 'string' && isSealedTaskPlainOutput(envelope.type, envelope.payload, categories)) {
    return reason;
  }
  return DEVICE_SEALED_KEY_UNAVAILABLE;
}

function reconstructRecoveryExecution(
  task: RecoverableTask,
  offer: Extract<Envelope, { type: 'task.offer' }>,
): DeviceExecution {
  const deviceOffer = createDeviceOffer(task.taskId, {
    agent: offer.payload.agentRef?.agentId ?? 'agent',
    sealsInput: offer.payload.sealing?.categories.includes('task-input') === true,
    sealsOutput: offer.payload.sealing?.categories.includes('task-output') === true,
  });
  // A sealed offer acknowledged before admission waits for the member and re-admits.
  if (task.localState === 'received' && offer.payload.sealing !== undefined) {
    return { offer: deviceOffer, phase: { phase: 'received' }, said: null };
  }
  const runner = { executor: task.claimedRuntime ?? 'unknown', steer: false };
  const phase = task.localState === 'started'
    ? ({ phase: 'running', runner, approvals: [] } as const)
    : ({ phase: 'claiming', runner } as const);
  return { offer: deviceOffer, phase, said: null };
}
