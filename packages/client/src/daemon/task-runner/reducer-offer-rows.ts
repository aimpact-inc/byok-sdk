import {
  createOfferFacts,
  createTaskState,
  offerSettled,
  type TaskStateV1,
  type TransitionRow,
} from './state.js';
import {
  CLAIMED,
  CLEANUP,
  NEVER,
  addUniqueBounded,
  atom,
  barrier,
  claimedCleanupEffects,
  declineCleanupEffects,
  declinedTask,
  nextAdmissionEffect,
  removeValue,
  runnerWith,
  selectTerminal,
  taskIdOf,
  taskOf,
  taskWith,
  terminalReasonForCancel,
  upsertPendingCancel,
} from './reducer-helpers.js';

/** Offer / admission / claim / startup / runtime rows (§7.2–7.3). */
export const OFFER_CLAIM_ROWS: readonly TransitionRow[] = [
  {
    id: 'O1',
    events: ['offer.received'],
    phase: 'none',
    when: (snapshot, event) => {
      const taskId = event.taskId;
      if (taskId === undefined) return false;
      if (offerSettled(snapshot.runner, taskId)) return false;
      return event.offer !== undefined && event.offer.digest.length > 0;
    },
    apply: (snapshot, event) => {
      const taskId = taskIdOf(event);
      const created = createTaskState({
        taskId,
        generation: event.generation ?? 1,
        offer: event.offer ?? createOfferFacts({ strict: event.strict ?? false, sealed: event.sealed ?? false }),
      });
      const pending = snapshot.runner.pendingCancelled.find(value => value.taskId === taskId);
      const task: TaskStateV1 = {
        ...created,
        admission: { ...created.admission, stage: 'dedup' },
        ...(pending === undefined ? {} : { cancel: { requested: true, source: 'wire' as const, atMs: pending.atMs, ...(pending.reason === undefined ? {} : { reason: pending.reason }) } }),
      };
      return {
        runner: pending === undefined ? snapshot.runner : runnerWith(snapshot.runner, {
          pendingCancelled: removeValue(snapshot.runner.pendingCancelled, value => value.taskId === taskId),
        }),
        task,
        effects: [
          atom('track.inflight'),
          ...(task.offer.preparation === undefined
            ? []
            : [barrier('open.preparation', { stage: 'preparation' }, { requires: NEVER })]),
        ],
      };
    },
    rejection:
      'Duplicate / finished / strict-declined → drop with no effects. An ordinary decline is not a dedup entry, so a redelivery is processed again (current behavior).',
  },
  {
    id: 'O3',
    events: ['admission.begin'],
    phase: ['received'],
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      if (task.cancel.requested) {
        const declined = declinedTask(snapshot, event, 'checkpoint1', {
          reason: terminalReasonForCancel(task.cancel.reason),
          retryable: false,
        });
        return {
          runner: snapshot.runner,
          task: declined.task,
          effects: [
            atom('send.decline', { reason: declined.reason, retryable: false }),
            ...declineCleanupEffects(),
          ],
          reason: declined.reason,
        };
      }
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'admitting',
          admission: { ...task.admission, stage: 'checkpoint1' },
        }),
        effects: [barrier('reserve.home', { stage: 'home' }, { requires: NEVER })],
      };
    },
    rejection:
      'Checkpoint 1 declines a recorded cancel before home/limits; otherwise admission proceeds to the home reservation.',
  },
  {
    id: 'O4',
    events: ['admission.stage'],
    phase: ['admitting'],
    when: (snapshot, event) => snapshot.task?.terminal === undefined && event.stage !== undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const stage = event.stage ?? 'unknown';
      const next = nextAdmissionEffect(stage);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          admission: {
            ...task.admission,
            stage,
            ...(stage === 'limits' ? { deviceSlot: true } : {}),
            ...(stage === 'runtime' ? { scratch: true } : {}),
            ...(stage === 'workspace' ? { lease: true } : {}),
            ...(stage === 'manifest' ? { pin: 'preparation' } : {}),
          },
        }),
        effects: next === undefined ? [] : [next],
      };
    },
    rejection:
      'A stage result that arrives after cancel/terminalizing is stale and drops on the fallback row; failures use O5, never this row.',
  },
  {
    id: 'O5',
    events: ['admission.declined'],
    phase: ['received', 'admitting', 'claiming'],
    when: (snapshot, event) =>
      snapshot.task !== undefined && !snapshot.task.claim.sent && !snapshot.task.claim.journaled
      && event.taskId !== undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const declined = declinedTask(snapshot, event, event.stage ?? task.admission.stage);
      const strict = event.strict ?? task.offer.strict;
      return {
        runner: runnerWith(snapshot.runner, {
          ...(strict ? { strictDeclined: addUniqueBounded(snapshot.runner.strictDeclined, task.taskId) } : {}),
          ...(task.cancel.requested ? { pendingCancelled: upsertPendingCancel(snapshot.runner.pendingCancelled, {
            taskId: task.taskId, atMs: task.cancel.atMs ?? event.atMs,
            ...(task.cancel.reason === undefined ? {} : { reason: task.cancel.reason }),
          }) } : {}),
        }),
        task: declined.task,
        effects: [
          atom('send.decline', {
            reason: declined.reason,
            retryable: declined.task.terminal?.retryable ?? event.retryable ?? false,
            ...(declined.task.admission.decline?.code === undefined
              ? {}
              : { detail: { code: declined.task.admission.decline.code } }),
          }),
          ...declineCleanupEffects(),
        ],
        reason: declined.reason,
      };
    },
    rejection:
      'First decline wins; later declines are dropped. A recorded cancel is retained for redelivery; shutdown can select daemon is shutting down (true).',
  },
  {
    id: 'C1',
    events: ['admission.claimable'],
    phase: ['admitting'],
    when: (snapshot) =>
      snapshot.task !== undefined && snapshot.task.terminal === undefined
      && snapshot.runner.shutdown === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'claiming',
          admission: { ...task.admission, stage: 'claimable' },
          claim: { journaled: false, sent: false },
        }),
        effects: [barrier('journal.admission', { stage: 'claim' }, { requires: CLAIMED })],
      };
    },
    rejection:
      'Shutdown before the journal is admitted falls to O5 (decline). A journal failure is C9: retryable decline per #1217/#1221.',
  },
  {
    id: 'C2',
    events: ['claim.journaled'],
    phase: ['claiming'],
    when: (snapshot) =>
      snapshot.task !== undefined && !snapshot.task.claim.journaled && !snapshot.task.claim.sent
      && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, { claim: { journaled: true, sent: false } }),
        effects: [
          atom('send.claim', { stage: 'claim' }, {
            // The claim is not sent yet: it requires journaled, not CLAIMED.
            requires: NEVER,
            completion: { type: 'claim.sent' },
          }),
        ],
      };
    },
    rejection:
      'After this row a cancel no longer declines (X2b). A terminal selected by a racing event makes this row stale: no claim is sent.',
  },
  {
    id: 'C9',
    events: ['claim.journal_failed'],
    phase: ['claiming'],
    when: (snapshot) =>
      snapshot.task !== undefined && !snapshot.task.claim.sent && !snapshot.task.claim.journaled
      && snapshot.task.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const declined = declinedTask(snapshot, event, 'claiming');
      return {
        runner: runnerWith(snapshot.runner, {
          pendingCancelled: removeValue(
            snapshot.runner.pendingCancelled,
            value => value.taskId === task.taskId,
          ),
        }),
        task: declined.task,
        effects: [
          atom('send.decline', {
            reason: declined.reason,
            retryable: declined.task.terminal?.retryable ?? true,
          }),
          atom('consume.pendingCancelled'),
          ...declineCleanupEffects(),
        ],
        reason: declined.reason,
      };
    },
    rejection:
      '#1217/#1221: a beforeClaim failure is a retryable decline; claim never sends and task.started can never follow. A cancel/shutdown during the await keeps its own decline reason.',
  },
  {
    id: 'C3',
    events: ['claim.sent'],
    phase: ['claiming'],
    when: (snapshot) =>
      snapshot.task !== undefined && snapshot.task.claim.journaled && !snapshot.task.claim.sent
      && snapshot.task.terminal === undefined,
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'claimed',
          claim: { journaled: true, sent: true },
          admission: { ...task.admission, deviceSlot: false },
        }),
        effects: [barrier('start.runtime', { stage: 'start' }, { requires: CLAIMED })],
      };
    },
    rejection:
      'Duplicate claim.sent drops. With a claim settlement source the start waits for an accepted claim (#2294). A cancel during start selects X3/X3b and is settled by the start result (C6/C7), never by a second claim.',
  },
  {
    id: 'C10',
    events: ['claim.refused'],
    phase: ['claimed'],
    when: (snapshot) => snapshot.task !== undefined && snapshot.task.terminal === undefined,
    apply: (snapshot, event) => {
      const declined = declinedTask(snapshot, event, 'claimed', {
        reason: event.reason ?? 'claim refused',
        retryable: false,
      });
      return {
        runner: snapshot.runner,
        task: declined.task,
        effects: [
          atom('send.decline', { reason: declined.reason, retryable: false }),
          ...declineCleanupEffects(),
        ],
        reason: declined.reason,
      };
    },
    rejection:
      '#2294: the cloud refused the claim, so the runtime never starts and task.started never sends: one non-retryable decline without a code. A settlement after another terminal drops (F-CLAIM).',
  },
  {
    id: 'C0',
    events: ['startup.registered'],
    phase: ['claimed', 'terminalizing'],
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          startup: { ...task.startup, registered: true, owner: 'startup' },
        }),
        effects: [],
      };
    },
    rejection: 'Startup ownership is retained on start failure / cancel until disposal settles.',
  },
  {
    id: 'C0b',
    events: ['startup.transferred'],
    phase: '*',
    when: (snapshot) => snapshot.task?.startup.owner === 'startup',
    apply: (snapshot) => {
      const task = taskOf(snapshot);
      return {
        runner: snapshot.runner,
        task: taskWith(task, { startup: { ...task.startup, owner: 'active' } }),
        effects: [],
      };
    },
    rejection: 'Transfer happens only after registration; finish releases lease/pin afterwards.',
  },
  {
    id: 'C4',
    events: ['runtime.session_bound'],
    phase: ['claimed'],
    when: (snapshot) => snapshot.task?.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const execution = event.execution ?? task.execution;
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          ...(execution === undefined ? {} : { execution }),
          admission: { ...task.admission, lease: true, scratch: true },
        }),
        effects: [
          barrier('bind.session', { stage: 'bind' }, { requires: CLAIMED }),
          barrier('persist.handoff', { stage: 'handoff' }, { requires: CLAIMED }),
          barrier('activate.message', { stage: 'message' }, { requires: CLAIMED }),
        ],
      };
    },
    rejection:
      'Any bind/handoff/message failure becomes C8 activation_failed. A cancel in flight is recorded and handled at checkpoint 2 (C6), not here.',
  },
  {
    id: 'C5',
    events: ['runtime.started'],
    phase: ['claimed'],
    when: (snapshot) =>
      snapshot.task !== undefined && !snapshot.task.cancel.requested && snapshot.task.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const execution = event.execution ?? task.execution;
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'running',
          ...(execution === undefined ? {} : { execution }),
          admission: { ...task.admission, deviceSlot: false },
          startup: { ...task.startup, owner: 'active', registered: true },
          teardown: { ...task.teardown, batcher: 'running' },
        }),
        effects: [
          atom('send.started', {}, { requires: CLAIMED }),
          atom('register.active', {}, { requires: CLAIMED }),
          atom('arm.max_duration', {
            ...(task.offer.maxDurationMs === undefined
              ? {}
              : { detail: { maxDurationMs: task.offer.maxDurationMs } }),
          }, { requires: CLAIMED }),
          atom('start.pump', {}, { requires: CLAIMED }),
        ],
      };
    },
    rejection:
      'The whole group is atomic: no cancel/steer/approve may be reduced between send.started and register.active/arm/pump.',
  },
  {
    id: 'C6',
    events: ['runtime.started'],
    phase: ['claimed'],
    when: (snapshot) =>
      snapshot.task !== undefined && snapshot.task.cancel.requested && snapshot.task.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'cancelled',
        cause: 'cancelled',
        reason: task.cancel.reason ?? event.reason,
        retryable: false,
      });
      return {
        runner: snapshot.runner,
        task: taskWith(task, {
          phase: 'terminalizing',
          terminal,
          startup: { ...task.startup, owner: 'active', registered: true },
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked', blob: 'aborted' },
        }),
        effects: [
          atom('revoke.host_contexts', { token: terminal.token }, { requires: CLEANUP }),
          atom('transfer.startup', { token: terminal.token }, { requires: CLAIMED }),
          atom('register.active', { token: terminal.token }, { requires: CLAIMED }),
          atom('stop.batcher', { token: terminal.token }),
          atom('abort.blob', { token: terminal.token }),
          atom('start.pump', { token: terminal.token }, { requires: CLAIMED }),
          barrier('interrupt.session', { token: terminal.token }, { requires: CLAIMED }),
          barrier('persist.evidence', { token: terminal.token }, { requires: CLAIMED }),
          barrier('prepare.envelope', { token: terminal.token }, { requires: CLAIMED }),
        ],
      };
    },
    rejection:
      'Checkpoint 2: a cancel already reduced before this event always sends task.cancelled and never task.started (#1218).',
  },
  {
    id: 'C7',
    events: ['runtime.start_failed'],
    phase: ['claiming', 'claimed'],
    when: (snapshot) => snapshot.task?.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      if (task.cancel.requested) {
        const terminal = selectTerminal(task, {
          kind: 'cancelled',
          cause: 'cancelled',
          reason: task.cancel.reason ?? event.reason,
          retryable: false,
        });
        return {
          runner: runnerWith(snapshot.runner, {
            finished: addUniqueBounded(snapshot.runner.finished, task.taskId),
          }),
          task: taskWith(task, {
            phase: 'terminalizing',
            terminal,
            startup: { ...task.startup, registered: true, owner: 'startup' },
            teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked', blob: 'aborted' },
          }),
          effects: [
            atom('revoke.host_contexts', { token: terminal.token }, { requires: CLEANUP }),
            barrier('register.startup_owner', { token: terminal.token }, { requires: CLAIMED }),
            barrier('dispose.startup', { token: terminal.token }, { requires: CLEANUP }),
            atom('send.cancelled', {
              token: terminal.token,
              ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
            }, { requires: CLAIMED }),
            ...claimedCleanupEffects(),
          ],
        };
      }
      const terminal = selectTerminal(task, {
        kind: 'failed',
        cause: 'failed',
        reason: event.reason ?? 'runtime start failed',
        retryable: event.retryable ?? false,
      });
      return {
        runner: runnerWith(snapshot.runner, {
          finished: addUniqueBounded(snapshot.runner.finished, task.taskId),
        }),
        task: taskWith(task, {
          phase: 'terminalizing',
          terminal,
          startup: { ...task.startup, registered: true, owner: 'startup' },
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked', blob: 'aborted' },
        }),
        effects: [
          atom('revoke.host_contexts', { token: terminal.token }, { requires: CLEANUP }),
          barrier('register.startup_owner', { token: terminal.token }, { requires: CLAIMED }),
          barrier('dispose.startup', { token: terminal.token }, { requires: CLEANUP }),
          barrier('failClaimedAgent', {
            token: terminal.token,
            ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
            retryable: terminal.retryable ?? false,
          }, { requires: CLAIMED }),
          ...claimedCleanupEffects(),
        ],
      };
    },
    rejection:
      'With a cancel: send task.cancelled, never task.fail. Without one: failClaimedAgent with retryable from the failure/stoppingOffers state.',
  },
  {
    id: 'C7b',
    events: ['runtime.prestart_failed'],
    phase: ['claimed'],
    when: (snapshot) => snapshot.task?.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'failed',
        cause: 'failed',
        reason: event.reason ?? 'claimed task failed before runtime start',
        retryable: event.retryable ?? false,
      });
      return {
        runner: runnerWith(snapshot.runner, {
          finished: addUniqueBounded(snapshot.runner.finished, task.taskId),
        }),
        task: taskWith(task, {
          phase: 'terminalizing',
          terminal,
          teardown: { ...task.teardown, hostContexts: 'revoked', blob: 'aborted' },
        }),
        effects: [
          atom('revoke.host_contexts', { token: terminal.token }, { requires: CLEANUP }),
          barrier('failClaimedAgent', {
            token: terminal.token,
            ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
            retryable: terminal.retryable ?? false,
          }, { requires: CLAIMED }),
          ...claimedCleanupEffects(),
        ],
      };
    },
    rejection:
      'A claimed task refused after claim and before runtime start: always the failed terminal (pre-start failures send task.fail); no startup owner exists yet.',
  },
  {
    id: 'C8',
    events: ['runtime.activation_failed'],
    phase: ['claimed'],
    when: (snapshot) => snapshot.task?.terminal === undefined,
    apply: (snapshot, event) => {
      const task = taskOf(snapshot);
      const terminal = selectTerminal(task, {
        kind: 'failed',
        cause: 'failed',
        reason: event.reason ?? 'runtime activation failed',
        retryable: false,
      });
      return {
        runner: runnerWith(snapshot.runner, {
          finished: addUniqueBounded(snapshot.runner.finished, task.taskId),
        }),
        task: taskWith(task, {
          phase: 'terminalizing',
          terminal,
          teardown: { ...task.teardown, batcher: 'stopped', hostContexts: 'revoked' },
        }),
        effects: [
          atom('revoke.host_contexts', { token: terminal.token }, { requires: CLEANUP }),
          barrier('persist.evidence', { token: terminal.token }, { requires: CLAIMED }),
          barrier('failClaimedAgent', {
            token: terminal.token,
            ...(terminal.reason === undefined ? {} : { reason: terminal.reason }),
            retryable: false,
          }, { requires: CLAIMED }),
          ...claimedCleanupEffects(),
        ],
      };
    },
    rejection:
      'bind/handoff/message failures are always retryable:false; startup ownership is retained until cleanup.',
  },
];
