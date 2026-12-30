import { ConnectionManager } from '../connection-manager.js';
import { toJournalEnvelopeRecord, terminalKindOf } from './support.js';
import { JournalRecordTooLargeError, journalHash } from '../journal/journal.js';
import { type Envelope, createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { terminalIdentity } from '../terminal-identity.js';
import { hostFor } from '../task-runner/host.js';
import type { DaemonScope } from './scope.js';
import type { StartRun } from './start-run.js';
import type { StartLanes } from './start-lanes.js';
import type { StartTerminals } from './start-terminals.js';
import type { StartEnvelopes } from './start-envelopes.js';
import type { HeldOffers } from './held-offers.js';

/**
 * The last stage of `runStartUnderLease` (#926), synchronous: builds this
 * start's connection manager — its transport, settlement and inbound routing.
 */
export function createStartConnection(daemonScope: DaemonScope, heldOffers: HeldOffers, run: Pick<StartRun & StartLanes & StartTerminals & StartEnvelopes, 'record' | 'capabilities' | 'harnesses' | 'runtimeUnavailable' | 'handleAgentHomeProjectionEnvelope' | 'handleAgentInputPreparationEnvelope' | 'handleE2eeKeyPackageEnvelope' | 'handleAgentEgressEnvelope' | 'handleAgentContentReadEnvelope' | 'activePressureEngine' | 'journalIdentity' | 'activeJournal' | 'refuseOverBoundEnvelope' | 'resultReplyRecoveryTasks' | 'sendEnvelope' | 'opened' | 'replayRecoveryTerminals' | 'replaceRefusedTerminal' | 'sealedRun' | 'settleClaim'>) {
  const {
    daemonState, config, localAgentRelease, toolsetRegistry, cursorStore, observer, terminalCommits,
    overrides, outbound, setLifecycle, applyCapabilityDeclaration, runPresenceDiscovery, notifyCapabilitySettlement,
    halted, crashed, dispatchReliableRecord, operationalHealth, taskSettlement,
  } = daemonScope;
  const {
    record, capabilities, harnesses, runtimeUnavailable, handleAgentHomeProjectionEnvelope,
    handleAgentInputPreparationEnvelope,
    handleE2eeKeyPackageEnvelope, handleAgentEgressEnvelope,
    handleAgentContentReadEnvelope, activePressureEngine, journalIdentity, activeJournal,
    refuseOverBoundEnvelope, resultReplyRecoveryTasks, sendEnvelope, opened, replayRecoveryTerminals,
    replaceRefusedTerminal, sealedRun, settleClaim,
  } = run;
  return new ConnectionManager({
    serverUrl: config.serverUrl,
    deviceId: record.deviceId,
    productId: config.productId,
    capabilities,
    getCapabilityRevision: () => daemonState.helloCapabilityRevision,
    clientVersion: localAgentRelease.version,
    harnesses,
    runtimeUnavailable,
    getConfiguredToolsets: () => toolsetRegistry.snapshot().configuredToolsets,
    auth: daemonState.auth,
    cursorStore,
    // return (not void-and-forget) so ConnectionManager can
    // await this handler and only advance/persist its redelivery cursor
    // once it actually resolves — see connection-manager.ts's `process`.
    // M3-2a: also this file's own closure, unrelated to F3's redelivery
    // semantics above — `handleInboundEnvelope` only ever looks at
    // `task.offer` (the one event with no corresponding outbound envelope
    // of its own) and never throws, so it can't affect cursor advancement.
    // S3b (L-002): where "ack after durable commit" stops being a
    // discipline and becomes the only expressible behaviour.
    //
    // `ConnectionManager.process` advances (and persists) the redelivery
    // cursor ONLY when this handler resolves, and merely records a stall
    // when it throws (`connection-manager.ts`) — that was already true, and
    // is not changed by this slice. Putting the journal transaction INSIDE
    // this handler therefore makes the ordering structural: the cursor
    // cannot move past a seq whose envelope is not yet committed, because
    // the only thing that moves the cursor is this function resolving, and
    // this function does not resolve until the commit does. There is no
    // second path to the cursor to keep in step, and the transport is
    // untouched.
    //
    // Placed after the observer (which never throws and owns no durable
    // state) and before the runner, so the bytes are on disk before any
    // work is scheduled off them. A redelivered envelope is absorbed by the
    // journal's own receipt and costs one no-op transaction.
    onEnvelope: async (envelope) => {
      if (daemonState.tenantRebinding) {
        throw new Error('tenant enrollment is being re-paired; inbound work is blocked until restart');
      }
      if (envelope.type === 'task.offer' && envelope.task_id !== undefined) taskSettlement.offerSeen(envelope.task_id);
      observer.handleInboundEnvelope(envelope);
      if (await handleAgentHomeProjectionEnvelope(envelope)) return;
      if (await handleAgentInputPreparationEnvelope(envelope)) return;
      if (await handleE2eeKeyPackageEnvelope(envelope)) return;
      if (await handleAgentEgressEnvelope(envelope)) return;
      if (await handleAgentContentReadEnvelope(envelope)) return;
      // S3b (L-003): §12.7.2.1's `emergency` row — "fail-closed，不 ack
      // 新 mailbox row；保留现有 recovery evidence". Throwing HERE, ahead
      // of the append, reuses the ordering the journal branch already
      // established: the handler rejects, so the cursor does not move,
      // so the mailbox keeps the row and redelivers it later. The task
      // is not lost; it is left in the one place that still has room
      // for it. Nothing is deleted to make space.
      try {
        activePressureEngine?.assertAckCriticalAllowed();
        const record = toJournalEnvelopeRecord(envelope, journalIdentity);
        try {
          await activeJournal.appendEnvelope(record);
        } catch (error: unknown) {
          if (!(error instanceof JournalRecordTooLargeError)) throw error;
          await refuseOverBoundEnvelope(envelope, record, error.actualBytes);
          if (envelope.type === 'task.offer' && envelope.task_id !== undefined) taskSettlement.offerJournaled(envelope.task_id);
          return;
        }
      } catch (error: unknown) {
        // An offer with no journal row never reaches a terminal in this run unless
        // the mailbox redelivers it; its waiters fail with this error instead of waiting.
        if (envelope.type === 'task.offer' && envelope.task_id !== undefined) {
          // An unreadable journal leaves no row to trust: the waiters still fail with the original error.
          const row = await activeJournal.readTask(envelope.task_id, journalIdentity).catch(() => undefined);
          if (row === undefined) taskSettlement.offerRefused(envelope.task_id, error);
          else taskSettlement.offerJournaled(envelope.task_id);
        }
        throw error;
      }
      if (envelope.type === 'task.offer' && envelope.task_id !== undefined) {
        taskSettlement.offerJournaled(envelope.task_id);
        // A selected terminal fences admission even if its transaction rolled
        // back to received. Check before reading a possibly stale task row.
        if (terminalCommits.hasPending(envelope.task_id)) {
          await terminalCommits.retry(envelope.task_id);
          return;
        }
        const task = await activeJournal.readTask(envelope.task_id, journalIdentity);
        if (!task) throw new Error('durable offer has no execution record');
        if (taskSettlement.isCancelledBeforeAdmission(envelope.task_id)) return;
        if (task.localState !== 'received') {
          await terminalCommits.retry(envelope.task_id);
          return;
        }
        if (envelope.payload.sealing !== undefined && heldOffers.undecided()) {
          // The journal row above is durable, so the mailbox row may go: every start holds the offer again.
          heldOffers.hold({ offer: envelope, receivedAtMs: Date.parse(task.updatedAt) });
          return;
        }
      }
      const runner = daemonState.runner;
      if (envelope.type === 'task.cancel' && envelope.task_id !== undefined && runner !== undefined) {
        const task = await activeJournal.readTask(envelope.task_id, journalIdentity);
        // Recovery deliberately left this unadmitted offer to cloud redelivery.
        // Recheck ownership after the read: its concurrent offer may now be admitted.
        // A pre-cancel for a later offer must retain its ordinary decline path.
        if (task?.localState === 'received' && task.seq < envelope.seq && !runner.offerHasOwner(envelope.task_id)
          && !terminalCommits.hasPending(envelope.task_id)) {
          taskSettlement.cancelledBeforeAdmission(envelope.task_id);
          heldOffers.wake(envelope.task_id);
        }
      }
      if (envelope.type === 'task.cancel' && envelope.task_id !== undefined && resultReplyRecoveryTasks.has(envelope.task_id)) {
        const taskId = envelope.task_id;
        const binding = resultReplyRecoveryTasks.get(taskId)!;
        await daemonState.runner!.cancelRecoveredAgentMessage(taskId, async () => {
          // Without its offer the cancel cannot tell a sealed task: it is never sent.
          const task = await activeJournal.readTask(taskId, journalIdentity);
          if (!task || !('envelopeBytes' in task)) throw new Error(`missing durable offer of recovered task ${taskId}`);
          const cancelled = createEnvelope('task.cancelled', { reason: envelope.payload.reason,
            ...terminalIdentity(task.claimedRuntime, binding.agentRef) }, { taskId });
          sendEnvelope(await opened.sealRecovered(decodeEnvelope(task.envelopeBytes), cancelled));
          await terminalCommits.receipt(taskId);
        });
        resultReplyRecoveryTasks.delete(taskId);
      } else if (envelope.type === 'task.cancel' && envelope.task_id !== undefined
        && runner?.hasPendingRecoveredAgentMessage(envelope.task_id)) {
        // The recorded end of the task waits for its message, and the Host takes no message of a cancelled task.
        await runner.cancelRecoveredAgentMessage(envelope.task_id, async () => {});
        await replayRecoveryTerminals(envelope.task_id);
      } else await daemonState.runner?.handleEnvelope(envelope);
      if (envelope.type === 'agent.message.disposition') {
        // handleEnvelope fsyncs only an exact disposition before this
        // gate opens. A crash before sending leaves the journal pending.
        await replayRecoveryTerminals(envelope.task_id);
      }
      // In particular, a pre-claim decline must be durable before ack.
      if (envelope.task_id !== undefined) await terminalCommits.receipt(envelope.task_id);
    },
    onOutboundQueued: (envelope) => {
      if (terminalKindOf(envelope.type) !== undefined) overrides.executionRecoveryFault?.('terminal:queued');
    },
    onOutboundDropped: () => { outbound.droppedEphemeral += 1; },
    beforeOutboundPost: (envelopes) => {
      if (envelopes.some((envelope) => terminalKindOf(envelope.type) !== undefined)) overrides.executionRecoveryFault?.('outbound:before-post');
    },
    onOutboundSettled: async (settlements) => {
      const publishLocal = (envelope: Envelope, publish: () => void): void => {
        const runner = daemonState.runner;
        // An automatic retry can replace the receipt before the transport ACK.
        // The execution record retains the fact that the first attempt settled.
        if (terminalKindOf(envelope.type) === undefined || envelope.task_id === undefined || runner === undefined
          || runner.hasPublishedExecutionRecord(envelope.task_id)) {
          publish();
          return;
        }
        const receipt = hostFor(runner).terminalReceipt(envelope.task_id);
        // Join only the existing attempt, including failure. Delivery and other
        // tasks' observations must not wait for this home's finalization.
        if (receipt === undefined) publish();
        else void receipt.then(publish, publish);
      };
      // The claim's waiter only resolves a promise; it never throws here.
      for (const settlement of settlements) settleClaim(settlement);
      // All terminal fsyncs must succeed before publishing any observation.
      // A retry after a partial local write can repeat the idempotent journal
      // operation, without double-counting an earlier part of this batch.
      for (const settlement of settlements) {
        const { envelope } = settlement;
        if (terminalKindOf(envelope.type) === undefined || envelope.task_id === undefined) continue;
        const hash = journalHash(encodeEnvelope(envelope));
        if (settlement.outcome === 'rejected') {
          await activeJournal.rejectTerminal(envelope.task_id, hash, settlement.reason);
          replaceRefusedTerminal(envelope, settlement.reason);
        } else {
          overrides.executionRecoveryFault?.('outbound:after-ack');
          await activeJournal.confirmTerminal(envelope.task_id, hash);
          const runner = daemonState.runner;
          if (runner !== undefined) {
            const host = hostFor(runner);
            if (host.current(envelope.task_id) !== undefined) {
              void host.dispatchOrReject(envelope.task_id, { kind: 'report_answered' });
            }
          }
        }
      }
      for (const settlement of settlements) {
        const { envelope } = settlement;
        outbound[settlement.outcome] += 1;
        const plain = sealedRun.sealedTasks?.plainOf(envelope) ?? envelope;
        const terminal = terminalKindOf(envelope.type);
        const settleTask = (): void => {
          if (terminal !== undefined && envelope.task_id !== undefined) {
            taskSettlement.terminalSettled(envelope.task_id, terminal, settlement.outcome === 'rejected' ? 'rejected' : 'accepted');
          }
        };
        if (settlement.outcome !== 'rejected') {
          publishLocal(envelope, () => { observer.handleOutboundEnvelope(plain); settleTask(); });
          continue;
        }
        const rejection = {
          envelopeId: envelope.id, type: envelope.type,
          ...(envelope.task_id === undefined ? {} : { taskId: envelope.task_id }),
          reason: settlement.reason, terminal: terminal !== undefined,
        };
        outbound.rejectedByReason[rejection.reason] = (outbound.rejectedByReason[rejection.reason] ?? 0) + 1;
        if (rejection.terminal) outbound.rejectedTerminals += 1;
        outbound.lastRejection = rejection;
        publishLocal(envelope, () => { observer.noteOutboundRejected(plain, rejection); settleTask(); });
      }
    },
    onHelloAccepted: (accepted) => {
      if (daemonState.lifecycle.phase !== 'running' || daemonState.lifecycle.connection !== 'open') return;
      const generation = daemonState.connectionGeneration;
      if (
        daemonState.acceptedHello !== undefined
        && daemonState.acceptedHello.generation === generation
        && accepted.revision < daemonState.acceptedHello.revision
      ) {
        return;
      }
      daemonState.acceptedHello = {
        generation,
        revision: accepted.revision,
        capabilities: [...accepted.capabilities],
      };
      notifyCapabilitySettlement();
    },
    onStateChange: (state, acceptedHello) => {
      if (state === 'open') {
        // Order invariant (#2471): increment generation, record handshake ACK,
        // and start this generation's discovery pass BEFORE publishing `open`
        // so callers waking from `whenOpen()` see a consistent generation state.
        daemonState.connectionGeneration += 1;
        const generation = daemonState.connectionGeneration;
        daemonState.acceptedHello = acceptedHello === undefined
          ? undefined
          : { generation, revision: acceptedHello.revision, capabilities: [...acceptedHello.capabilities] };
        runPresenceDiscovery(generation);
        setLifecycle({ phase: 'running', connection: 'open' });
        daemonState.runner?.retryRecoveredAgentMessages();
        // Unacknowledged reliable records go out again on every open; the
        // outbox keeps one copy of an envelope that is still queued.
        for (const record of daemonState.agentEgress.reliableRecords()) dispatchReliableRecord(record);
        notifyCapabilitySettlement();
        return;
      }
      // Disconnect cleanup (#2471): clear accepted hello, abort in-flight
      // discovery, strip prior deployment flags before the next handshake,
      // then publish `connecting` (which resolves waiters bound to the ended generation).
      daemonState.acceptedHello = undefined;
      daemonState.presenceDiscoveryPass?.controller.abort();
      daemonState.presenceDiscoveryPass = undefined;
      daemonState.presencePublisher?.stop();
      applyCapabilityDeclaration(undefined, { refresh: false });
      setLifecycle({ phase: 'running', connection: 'connecting' });
    },
    onHalted: (halt) => halted(halt),
    onCrashed: () => crashed(),
    longPollRetryDelayMs: overrides.longPoll?.retryDelayMs,
    longPollIdleDelayMs: overrides.longPoll?.idleDelayMs,
    fleetJitter: daemonState.fleetJitter,
    onOperationalOutcome: (outcome, source) => {
      const write = outcome === 'success'
        ? operationalHealth.recordSuccess(source)
        : operationalHealth.recordFailure(source);
      void write.catch((err: unknown) => {
        console.warn(`[byok/client] failed to persist operational health: ${err instanceof Error ? err.message : String(err)}`);
      });
    },
  });
}
