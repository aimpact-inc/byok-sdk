import type { Envelope } from '@byok-sdk/protocol';
import { abortableSleep, MAX_TIMER_DELAY_MS } from '../../util/timer-delay.js';
import { backoffCeilingMs } from '../deterministic-jitter.js';
import { declineExpiredSealedOffer } from '../task-runner/offer-admission.js';
import type { DaemonScope } from './scope.js';
import type { StartRun } from './start-run.js';

export type TaskOffer = Extract<Envelope, { type: 'task.offer' }>;

/** A sealed offer with the time its journal row was written, which every redelivery and restart keeps. */
export interface HeldOffer {
  readonly offer: TaskOffer;
  readonly receivedAtMs: number;
}

/** First wait before a failed declaration read or a failed admission runs again; it doubles up to 64 s. */
const RETRY_BASE_MS = 2_000;

/**
 * The sealed offers that wait until this run can say whether it opens sealed
 * content (#654). The journal row of a held offer is its durable record, so
 * the mailbox row is acknowledged and holds no other task's cursor, and the
 * next start holds the offer again. The runner first sees the offer when the
 * wait is over: until then the task has no owner, takes no slot and sends
 * nothing.
 *
 * The wait ends when the member and the deployment declaration are known, at
 * the task's own time limit, or with the run. An offer past its limit is
 * declined, also when the member came back later in the same moment, as after
 * a computer sleep. Any other offer takes the ordinary admission, which opens
 * or refuses it; nothing here lowers one of its checks.
 */
export function composeHeldOffers(daemonScope: DaemonScope, run: Pick<StartRun, 'activeJournal' | 'journalIdentity' | 'sealedRun'>) {
  const { config, daemonState, taskSettlement, terminalCommits, runPresenceDiscovery } = daemonScope;
  const { activeJournal, journalIdentity, sealedRun } = run;
  const { signal } = daemonState.blobLifecycleAbort!;
  const held = new Set<string>();

  const runEnds = (): boolean => signal.aborted || daemonState.shuttingDown
    || daemonState.lifecycle.phase === 'halted' || daemonState.lifecycle.phase === 'crashed';

  /** Nobody can say yet whether this run opens sealed content. */
  const undecided = (): boolean => {
    const unread = daemonState.deploymentDeclaration === undefined && daemonState.presenceDiscoveryPass?.answered !== true;
    // A shutdown clears the member before the last inbound envelope is handled. What this run could not say then, the next one will.
    if (daemonState.shuttingDown) return sealedRun.sealedMember === undefined || unread;
    return daemonState.memberResuming || (daemonState.deviceMember?.session !== undefined && unread);
  };

  /** Waits at most `ms`; `true` when the member, the declaration or the run changed. */
  const change = (ms: number): Promise<boolean> => new Promise((resolve) => {
    const settle = (changed: boolean): void => {
      clearTimeout(timer);
      daemonState.capabilitySettlementListeners.delete(wake);
      signal.removeEventListener('abort', wake);
      resolve(changed);
    };
    const wake = (): void => settle(true);
    const timer = setTimeout(() => settle(false), ms);
    daemonState.capabilitySettlementListeners.add(wake);
    signal.addEventListener('abort', wake, { once: true });
  });

  // A deadline that is no number counts as passed, so a malformed row cannot wait for ever.
  const expired = (deadlineMs: number): boolean => !(Date.now() < deadlineMs);

  const decided = async (deadlineMs: number): Promise<void> => {
    for (let reads = 0; !runEnds() && undecided() && !expired(deadlineMs);) {
      // Only a reconnect reads the declaration again, and an open connection can last for days.
      const pass = daemonState.presenceDiscoveryPass;
      const failed = !daemonState.memberResuming && (pass?.outcome === 'failed' || pass?.outcome === 'timeout') ? pass : undefined;
      const changed = await change(Math.min(deadlineMs - Date.now(), failed === undefined ? MAX_TIMER_DELAY_MS : backoffCeilingMs(reads++, RETRY_BASE_MS)));
      // Several held offers wait here; the first one replaces the failed pass for all.
      if (failed !== undefined && !changed && daemonState.presenceDiscoveryPass === failed) runPresenceDiscovery(failed.generation);
    }
  };

  /**
   * The checks of a delivered offer again, because a cancel, a decision or a failed try can lie between.
   * `false`: the connection dropped or the member went during the read, so the offer waits again.
   */
  const admit = async (offer: TaskOffer, deadlineMs: number): Promise<boolean> => {
    if (daemonState.tenantRebinding) throw new Error('tenant enrollment is being re-paired');
    const task = await activeJournal.readTask(offer.task_id, journalIdentity);
    // From here to the runner's own registration of the task there is no await, so a cancel meets either this check or an owner.
    if (runEnds() || taskSettlement.isCancelledBeforeAdmission(offer.task_id)) return true;
    if (task?.localState !== 'received' || terminalCommits.hasPending(offer.task_id)) return true;
    if (expired(deadlineMs)) {
      declineExpiredSealedOffer.call(daemonState.runner!, offer);
      return true;
    }
    if (undecided()) return false;
    await daemonState.runner!.handleEnvelope(offer);
    return true;
  };

  const wait = async ({ offer, receivedAtMs }: HeldOffer): Promise<void> => {
    const limitMs = offer.payload.limits?.maxDurationMs ?? config.defaultMaxDurationMs;
    const deadlineMs = limitMs === undefined ? Infinity : receivedAtMs + limitMs;
    for (let tries = 0; ;) {
      await decided(deadlineMs);
      if (runEnds()) return;
      try {
        if (await admit(offer, deadlineMs)) return;
      } catch (error) {
        if (runEnds()) return;
        // The mailbox would deliver an unacknowledged offer again; this one is acknowledged.
        console.error(`[byok/client] the held offer of task ${offer.task_id} failed its admission; trying again`, error);
        await abortableSleep(backoffCeilingMs(tries++, RETRY_BASE_MS), signal);
      }
    }
  };

  return {
    undecided,
    hold(offer: HeldOffer): void {
      const taskId = offer.offer.task_id;
      if (held.has(taskId)) return;
      held.add(taskId);
      void wait(offer).finally(() => held.delete(taskId));
    },
  };
}

export type HeldOffers = ReturnType<typeof composeHeldOffers>;
