import type { TransitionRow } from './state.js';
import {
  CLEANUP,
  atom,
  barrier,
  clearCompletion,
  declineCleanupEffects,
  declinedTask,
  removeValue,
  runnerWith,
  selectTerminal,
  taskIdOf,
  taskOf,
  taskWith,
  terminalCompleteEffects,
  terminalReasonForCancel,
  terminalizeEffects,
  upsertPendingCancel,
} from './reducer-helpers.js';

/** Cancel / steer / shutdown / message rows (§7.5–7.9). */
export const LIFECYCLE_ROWS: readonly TransitionRow[] = [
  {
    id: 'X1',
    events: ['cancel.received'],
    phase: 'none',
    when: (_snapshot, event) => event.taskId !== undefined,
    apply: (snapshot, event) => {
      const taskId = taskIdOf(event);
      return {
        runner: runnerWith(snapshot.runner, {
          pendingCancelled: upsertPendingCancel(snapshot.runner.pendingCancelled, {
            taskId,
            atMs: event.atMs,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
          }),
        }),
        effects: [
          atom('revoke.host_contexts', { taskId }, { requires: CLEANUP }),
          atom('abort.inflightBlob', { taskId }),
          barrier('dispose.startup', { taskId }, { requires: CLEANUP }),
        ],
      };
    },
    rejection:
      'Unknown/not-yet-offered id: record a bounded pendingCancelled marker and dispose a startup owner if one exists. No terminal.',
  },
  {
    id: 'X7',
    events: ['cancel.received'],
    phase: '*',
    when: (snapshot) => snapshot.task?.cancel.requested === true && snapshot.task.phase !== 'declined',
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      if (task.phase === 'received' || task.phase === 'admitting') {
        return { runner: snapshot.runner, task: taskWith(task, { cancel: {
          requested: true, atMs: event.atMs,
          ...(event.reason === undefined ? {} : { reason: event.reason }),
          ...(event.source === undefined ? {} : { source: event.source }),
        } }), effects: [] };
      }
      return { runner: snapshot.runner, task, effects: [], disposition: 'dropped' };
    },
    rejection: 'Before claim the latest cancel replaces the reason; later duplicates keep the first reason.',
  },
  {
    id: 'X2',
    events: ['cancel.received'],
    phase: ['received', 'admitting'],
    when: (snapshot) =>
      snapshot.task !== undefined && !snapshot.task.claim.sent && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, { cancel: {
          requested: true, atMs: event.atMs,
          ...(event.reason === undefined ? {} : { reason: event.reason }),
          ...(event.source === undefined ? {} : { source: event.source }),
        } }),
        effects: [],
      };
    },
    rejection:
      'Pre-claim cancel records the reason; the admission stage decides the decline.',
  },
  {
    id: 'X2a',
    events: ['cancel.received'],
    phase: ['claiming'],
    when: (snapshot) =>
      snapshot.task !== undefined
      && !snapshot.task.claim.journaled
      && !snapshot.task.claim.sent
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const reason = terminalReasonForCancel(event.reason);
      const declined = declinedTask(snapshot, event, 'claiming', { reason, retryable: false });
      return {
        runner: runnerWith(snapshot.runner, {
          pendingCancelled: removeValue(
            snapshot.runner.pendingCancelled,
            value => value.taskId === task.taskId,
          ),
        }),
        task: {
          ...declined.task,
          cancel: {
            requested: true,
            reason,
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
        },
        effects: [
          atom('revoke.host_contexts', { reason }, { requires: CLEANUP }),
          atom('send.decline', { reason, retryable: false }),
          atom('consume.pendingCancelled'),
          ...declineCleanupEffects(),
        ],
        reason,
      };
    },
    rejection:
      '#1218: a cancel reduced while claim.journaled is still in flight declines with the current claimOffer/beforeClaim behavior and never sends task.claim; the later journal completion drops as stale.',
  },
  {
    id: 'X2b',
    events: ['cancel.received'],
    phase: ['claiming'],
    when: (snapshot) =>
      snapshot.task !== undefined
      && snapshot.task.claim.journaled
      && !snapshot.task.claim.sent
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
        }),
        effects: [],
      };
    },
    rejection:
      'After claim.journaled a cancel can no longer decline: the atomic journaled -> send.claim group commits the claim and C6/C7 picks the outcome.',
  },
  {
    id: 'X3',
    events: ['cancel.received'],
    phase: ['claimed'],
    when: (snapshot) =>
      snapshot.task !== undefined
      && snapshot.task.startup.owner === 'startup'
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
        }),
        effects: [
          atom('revoke.host_contexts', {}, { requires: CLEANUP }),
          barrier('dispose.startup', { stage: 'cancel' }, { requires: CLEANUP }),
        ],
      };
    },
    rejection:
      'Startup-owned task: dispose and let the start path (C6/C7) send exactly one cancelled/fail; never send task.cancelled directly here.',
  },
  {
    id: 'X3b',
    events: ['cancel.received'],
    phase: ['claimed'],
    when: (snapshot) =>
      snapshot.task !== undefined
      && snapshot.task.startup.owner !== 'startup'
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
        }),
        effects: [
          atom('revoke.host_contexts', {}, { requires: CLEANUP }),
          atom('abort.inflightBlob'),
        ],
      };
    },
    rejection:
      'Claimed but no startup owner registered yet: record only cancel; the start path observes it at checkpoint 2 (the bounded offer-window marker stays on the runner).',
  },
  {
    id: 'X4',
    events: ['cancel.received'],
    phase: ['running', 'awaiting_approval'],
    when: (snapshot, event) =>
      snapshot.task !== undefined
      && snapshot.task.terminal === undefined
      && event.source !== 'shutdown'
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'cancelled',
        cause: 'cancelled',
        reason: event.reason,
        retryable: false,
      });
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'terminalizing',
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
          terminal,
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked' },
        }),
        effects: terminalizeEffects({ token: terminal.token, aborted: true }),
      };
    },
    rejection:
      'First terminal wins; cancel before/after complete is decided by arrival order. revoke.host_contexts precedes abort/interrupt.',
  },
  {
    id: 'X8',
    events: ['cancel.received'],
    phase: ['running', 'awaiting_approval'],
    when: (snapshot, event) =>
      snapshot.task !== undefined
      && snapshot.task.terminal === undefined
      && event.source === 'shutdown'
      && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'failed',
        cause: 'shutdown',
        reason: 'daemon shutting down: ' + (event.reason ?? 'shutdown'),
        retryable: true,
      });
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'terminalizing',
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            source: 'shutdown',
            atMs: event.atMs,
          },
          terminal,
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked' },
        }),
        effects: terminalizeEffects({ token: terminal.token, aborted: true }),
      };
    },
    rejection:
      'Shutdown terminal semantics are task.fail (retryable true), never task.cancelled (lifecycle.ts shutdownTask).',
  },
  {
    id: 'X5',
    events: ['cancel.received'],
    phase: ['running', 'awaiting_approval', 'terminalizing', 'retiring'],
    when: (snapshot) => snapshot.task !== undefined && !snapshot.task.cancel.requested,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          cancel: {
            requested: true,
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.source === undefined ? {} : { source: event.source }),
            atMs: event.atMs,
          },
        }),
        effects: [
          atom('revoke.host_contexts', {}, { requires: CLEANUP }),
        ],
      };
    },
    rejection:
      'Shares the selected attempt; if the terminal is already sent nothing is re-sent. Never a second terminal.',
  },
  {
    id: 'X6',
    events: ['cancel.received'],
    phase: ['finished', 'declined'],
    apply: (snapshot, event) => ({
      runner: snapshot.task?.phase === 'declined' ? runnerWith(snapshot.runner, {
        pendingCancelled: upsertPendingCancel(snapshot.runner.pendingCancelled, {
          taskId: taskIdOf(event), atMs: event.atMs,
          ...(event.reason === undefined ? {} : { reason: event.reason }),
        }),
      }) : snapshot.runner,
      task: snapshot.task,
      effects: [],
      ...(snapshot.task?.phase === 'declined' ? {} : { disposition: 'dropped' as const }),
    }),
    rejection: 'A declined task records a pending cancel for redelivery; a finished task stays settled.',
  },
  {
    id: 'ST1',
    events: ['steer.received'],
    phase: ['running', 'awaiting_approval'],
    when: (_snapshot, event) => event.sealed !== true,
    apply: (snapshot) => ({
      runner: snapshot.runner,
      task: snapshot.task,
      effects: [barrier('steer.session')],
    }),
    rejection: 'Forwards the text; never changes task state. Sealed input uses ST4.',
  },
  {
    id: 'ST4',
    events: ['steer.received'],
    phase: ['running', 'awaiting_approval'],
    when: (_snapshot, event) => event.sealed === true,
    apply: (snapshot) => ({
      runner: snapshot.runner,
      task: snapshot.task,
      effects: [barrier('steer.session', { detail: { sealed: true } })],
    }),
    rejection:
      'The sealed adapter applies its own steer first; sealed tasks reject plaintext steering (drop).',
  },
  {
    id: 'ST2',
    events: ['steer.received'],
    phase: '*',
    apply: (snapshot) => ({
      runner: snapshot.runner,
      task: snapshot.task,
      effects: [],
      disposition: 'dropped',
    }),
    rejection: 'No active task / terminalizing / finished: ack and drop (current handleSteer returns).',
  },
  {
    id: 'ST3',
    events: ['steer.failed'],
    phase: '*',
    apply: (snapshot) => ({
      runner: snapshot.runner,
      task: snapshot.task,
      effects: [],
    }),
    rejection:
      'SteerUnsupported: drop. Any other error is rethrown by the host to keep the cursor stalled.',
  },
  {
    id: 'SH1',
    events: ['shutdown.stop_accepting'],
    phase: '*',
    when: (snapshot) => snapshot.runner.acceptingOffers,
    apply: (snapshot, event) => ({
      runner: runnerWith(snapshot.runner, {
        acceptingOffers: false,
        shutdown: {
          reason: event.reason ?? 'shutdown',
          atMs: event.atMs,
          phase: 'stopping',
        },
      }),
      effects: [
        atom('revoke.allHostContexts', {}, { requires: CLEANUP }),
        atom('startup.stopRetry'),
        atom('abort.inflightBlobs'),
      ],
    }),
    rejection:
      'Idempotent (SH2 drops repeats). Already-claimed tasks keep running; new offers are declined at the limits stage.',
  },
  {
    id: 'SH2',
    events: ['shutdown.stop_accepting'],
    phase: '*',
    when: (snapshot) => !snapshot.runner.acceptingOffers,
    apply: (snapshot) => ({
      runner: snapshot.runner,
      effects: [],
      disposition: 'dropped',
    }),
    rejection: 'Repeated stop_accepting is dropped.',
  },
  {
    id: 'SH3',
    events: ['shutdown.drain'],
    phase: '*',
    when: (snapshot) =>
      snapshot.runner.shutdown === undefined || snapshot.runner.shutdown.phase === 'stopping',
    apply: (snapshot, event) => ({
      runner: runnerWith(snapshot.runner, {
        shutdown: {
          reason: snapshot.runner.shutdown?.reason ?? event.reason ?? 'shutdown',
          atMs: snapshot.runner.shutdown?.atMs ?? event.atMs,
          phase: 'draining',
        },
      }),
      effects: [
        barrier('await.offerSettlements'),
        atom('shutdown.fail_active_tasks', {
          detail: {
            reason: 'daemon shutting down: ' + (snapshot.runner.shutdown?.reason ?? event.reason ?? 'shutdown'),
            retryable: true,
          },
        }),
        barrier('dispose.startup_all'),
      ],
    }),
    rejection:
      'Wait for in-flight offer settlements, then fail every active task (never cancel), then dispose startup. A repeat is SH4.',
  },
  {
    id: 'SH4',
    events: ['shutdown.drain'],
    phase: '*',
    when: (snapshot) => snapshot.runner.shutdown?.phase === 'draining',
    apply: (snapshot) => ({
      runner: snapshot.runner,
      effects: [atom('shutdown.fail_active_tasks', { detail: { retry: true } })],
    }),
    rejection: 'Only tasks without a terminal get a retried fail; the same token/terminal is never replaced.',
  },
  {
    id: 'SH5',
    events: ['startup.disposed'],
    phase: '*',
    when: (snapshot) => snapshot.task === undefined || snapshot.task.startup.owner === 'startup',
    apply: (snapshot, event) => {
      if (snapshot.task === undefined) {
        return { runner: snapshot.runner, effects: [] };
      }
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          startup: { ...task.startup, dispose: event.ok === false ? 'pending' : 'settled' },
        }),
        effects: [],
      };
    },
    rejection:
      'A failed disposal keeps startup ownership so shutdown can retry (shutdown-startup oracle).',
  },
  {
    id: 'SH6',
    events: ['shutdown.completed'],
    phase: '*',
    when: (snapshot) => snapshot.runner.shutdown?.phase === 'draining',
    apply: (snapshot) => ({
      runner: runnerWith(snapshot.runner, {
        shutdown: {
          ...(snapshot.runner.shutdown ?? { reason: 'shutdown', atMs: 0 }),
          phase: 'complete',
        },
      }),
      effects: [],
    }),
    rejection: 'After completion, new events are dropped; no wire messages are sent.',
  },
  {
    id: 'M0',
    events: ['message.accepted'],
    phase: ['running', 'awaiting_approval'],
    when: (snapshot) =>
      snapshot.task !== undefined
      && snapshot.task.completion === undefined
      && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          message: { ...task.message, accepted: true },
        }),
        effects: [atom('revoke.message_context', {}, { requires: CLEANUP })],
      };
    },
    rejection:
      'Accepted before turn_end only sets the flag; the turn keeps running and T1 will not wait.',
  },
  {
    id: 'M1',
    events: ['message.accepted'],
    phase: ['running', 'awaiting_approval'],
    when: (snapshot, event) =>
      snapshot.task?.completion !== undefined
      && event.completionToken === snapshot.task.completion.token
      && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'complete',
        cause: 'complete',
        retryable: false,
      });
      return {
        runner: snapshot.runner,
        task: taskWith(clearCompletion(task), {
          phase: 'terminalizing',
          message: { ...task.message, accepted: true },
          terminal,
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked' },
        }),
        effects: terminalCompleteEffects(terminal.token, false),
      };
    },
    rejection:
      'Accepted first selects complete; if cancel already selected a terminal this row is stale and drops the event.',
  },
  {
    id: 'M2',
    events: ['message.refused'],
    phase: ['running', 'awaiting_approval'],
    when: (snapshot, event) =>
      snapshot.task?.completion !== undefined
      && event.completionToken === snapshot.task.completion.token
      && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'failed',
        cause: 'failed',
        reason: 'required Agent message was refused',
        retryable: false,
      });
      return {
        runner: snapshot.runner,
        task: taskWith(clearCompletion(task), {
          phase: 'terminalizing',
          terminal,
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked' },
        }),
        effects: terminalizeEffects({ token: terminal.token, aborted: true }),
      };
    },
    rejection:
      'Refused never completes; an already accepted message is never re-judged failed (first event wins).',
  },
  {
    id: 'M3',
    events: ['message.send_attempted'],
    phase: '*',
    when: (snapshot) => snapshot.task !== undefined && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          message: { ...task.message, sendAttempted: true },
        }),
        effects: [],
      };
    },
    rejection: 'Only influences outbox revoke for a failed terminal; never selects a terminal.',
  },
  {
    id: 'M4',
    events: ['message.accepted', 'message.refused'],
    phase: '*',
    apply: (snapshot) => ({
      runner: snapshot.runner,
      task: snapshot.task,
      effects: [],
      disposition: 'dropped',
    }),
    rejection:
      'Terminalizing/retiring/finished/declined (or no task) drops the event; no revival.',
  },
];
