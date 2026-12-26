import type { ByokServer } from '../index.js';
import { isInputImageRefError } from '../input-image-ref-error.js';
import type { ByokServerEvent, CreateByokServerOptions } from '../types.js';
import type { DueWake } from '../wakes/types.js';
import { HostLedger, OutboxFullError, type ApplicationRows, type HostRowTransaction } from './ledger.js';
import { canonical, frozenInput, hash, isSealed, project, taskId, time, validateJson, type FrozenExecutionInput, type HostJobHandler, type HostOccurrenceRun, type Attempt,
  type Intent, type IntentInput, type Json, type LedgerState, type Occurrence, type Routine, type RoutineDefinition, type SealedAgentExecutionInput, type Terminal } from './model.js';
import { nextIntervalOccurrence, type NextOccurrence } from './schedule.js';
import { applyPlan, auditCalendarError, auditIgnoredWake, deferSchedule, nextWake, occurrenceRun, promote, recordOccurrence, routineCommands, scheduleNext,
  switchVersion, versionSwitchDue, WAKE_HORIZON_MS, type RoutineCommands } from './routines.js';
import { cancelWake, enqueue, fifoHeads, queuedExpiry, settle } from './transitions.js';
import { frozenDelivered, SealedDispatchUnavailableError, submitFrozen, type FrozenSubmitPort } from './submit.js';
import { reportRun, submitRun, type RunAttemptReport, type RunSubmission } from './run-decide.js';

export type ExecutionServer = {
  /** `submitSealed` is the sealed lane (#654). Without it, the core fails a sealed intent before any submit. */
  executions: Pick<ByokServer['executions'], 'submit'> & Pick<FrozenSubmitPort, 'submitSealed'>;
  tasks: Pick<ByokServer['tasks'], 'offer' | 'deviceTerminal' | 'attempt' | 'cancel'>;
  wakes: ByokServer['wakes'];
  /** Embedded process-local hints; reads from tasks remain authoritative. */
  events?: ByokServer['events'];
};
// The server emits no event when the device terminal of a Host-cancelled task arrives.
// Each task gets this many read-only terminal probes, about 15.6 s in all, then only the `reconcileMs` scans.
const CANCEL_PROBE_TICKS = 20;
const CANCEL_PROBE_FIRST_MS = 25;
const CANCEL_PROBE_MAX_MS = 1000;
// A failed wake call gets this many timed drains, about 5 min in all. Later, only other drains retry it.
const WAKE_RETRY_LIMIT = 10;
const WAKE_RETRY_FIRST_MS = 1000;
const WAKE_RETRY_MAX_MS = 60_000;
/**
 * A drain or wake hook failed only on wake dispatch; failed calls remain in the durable outbox for retry.
 * A drain that also fails on a Host job or outbox capacity throws a plain AggregateError instead.
 */
export class WakeDispatchError extends AggregateError {
  constructor(failures: unknown[]) { super(failures, 'Wake dispatch failed; durable outbox retained'); }
}

export interface OutcomeTransaction {
  readonly intent: Readonly<Intent>;
  readonly terminal: Terminal;
  /** The open transaction's ledger state; read from this instead of calling `ledger.snapshot()` inside the callback. */
  readonly ledgerState?: Readonly<LedgerState>;
  /** Open O(1) row transaction handle when `finish` executes inside `k4OpenTransaction` (`GK4B2-015`). */
  readonly rowTx?: HostRowTransaction;
  /** Business state participates in the same SQLite commit. Do not do external I/O here. */
  application: Record<string, Json>;
  /** The application rows of the same commit. The port closes when the transaction ends. */
  rows: ApplicationRows;
  publish(id: string, value: Json): void;
  routines: RoutineCommands;
}
export interface OccurrenceTransaction {
  /** Business state participates in the occurrence commit. No external I/O and no core or ledger calls. */
  application: Record<string, Json>;
  /** The application rows of the same commit. The port closes when the transaction ends. */
  rows: ApplicationRows;
  publish(id: string, value: Json): void;
}
/** Runs synchronously in the commit of a new `hostOccurrence` occurrence. A throw or a thenable rolls the occurrence back. */
export type OccurrenceHook = (run: HostOccurrenceRun, transaction: OccurrenceTransaction) => void;
export type AgentMessageInput = Parameters<NonNullable<CreateByokServerOptions['agentMessage']>['consume']>[0];
export type MessageDecision = { outcome: 'accepted' | 'refused'; reasonCode?: string };
export interface MessageTransaction {
  readonly intent: Readonly<Intent>;
  /** The open transaction's ledger state; read from this instead of calling `ledger.snapshot()` inside the callback. */
  readonly ledgerState?: Readonly<LedgerState>;
  /** Open O(1) row transaction handle when `consumeMessage` executes inside `k4OpenTransaction` (`GK4B3-008`). */
  readonly rowTx?: HostRowTransaction;
  /** Synchronous business updates share the receipt/projection commit. No external I/O. */
  application: Record<string, Json>;
  /** The application rows of the same commit. The port closes when the hook returns. */
  rows: ApplicationRows;
  publish(id: string, value: Json): void;
}
export interface HostOptions {
  hostJobs?: Readonly<Record<string, HostJobHandler>>;
  /**
   * What a Host job result with `execution` does. `promote` (default) adds its intent to the FIFO. `fail` stores the summary,
   * concludes the occurrence `failed` with no promotion and no retry, and the drain reports `host_job_execution_unsupported`,
   * for a Host that has no owner for such an intent (K8 L).
   */
  hostJobExecution?: 'promote' | 'fail';
  /**
   * Whether this Host runs `execution` routines. `allow` (default) runs them. `refuse`, for a Host that has no owner for an
   * occurrence intent (K8 L), refuses an `execution` definition in `addRoutine`, `updateRoutine` and `OutcomeTransaction.routines`,
   * and the constructor refuses a ledger that holds a routine not completed whose current or pending version is `execution`.
   */
  executionRoutines?: 'allow' | 'refuse';
  occurrenceHooks?: Readonly<Record<string, OccurrenceHook>>;
  now?: () => number;
  reconcileMs?: number;
  nextOccurrence?: NextOccurrence;
  /** Coalesced post-commit hint. May enqueue/flush reentrantly; failures retain projections. */
  onOutbox?: (signal: AbortSignal) => void | Promise<void>;
  /**
   * Coalesced post-commit hint that one or more intents settled. Called synchronously, at most once per drain cycle,
   * outside any transaction, and never after `close()` begins. The return value is ignored and a
   * throw is swallowed; the ledger stays the authority. Only schedule work here: awaiting a core call from it can deadlock.
   */
  onSettled?: () => void;
  applyMessage?: (input: AgentMessageInput, transaction: MessageTransaction) => MessageDecision;
  applyOutcome?: (document: unknown, transaction: OutcomeTransaction) => void;
  /**
   * When true, `finish()` runs plaintext `task.complete` inside `k4OpenTransaction` (passing `transaction.rowTx`)
   * instead of scanning the full tenant ledger (`GK4B2-015`).
   */
  applyOutcomeUsesRowTx?: boolean;
  /**
   * When true, `consumeMessage()` runs inside `k4OpenTransaction` (passing `transaction.rowTx`) instead of
   * scanning and persisting the full `transaction.application` map (`GK4B4-001`). Only enable when `applyMessage`
   * persists its own rows through `transaction.rowTx`.
   */
  applyMessageUsesRowTx?: boolean;
  /**
   * Submit admission (#957): asked in the transaction that begins a submit, and again in the readback right before the SDK
   * call, with the intent and the ledger state. `false` holds the intent: a queued or backoff intent keeps its phase and
   * generation, and a begun intent is not sent. A held queued or backoff intent arms the scan only for its expiry, so the
   * Host drains after it admits again. A cancel still settles a held intent. Covers every
   * submit of this core, the timer drain and direct `enqueue` calls included. Must be synchronous. Absent: every submit is admitted.
   */
  admitSubmit?: (intent: Readonly<Intent>, state: Readonly<LedgerState>, tx?: HostRowTransaction) => boolean;
  /**
   * Yield of unclaimed work (#2334): asked in the reconcile of a delivered intent that has no terminal, no cancel reason and no
   * observed claim, with the ledger state and the intent. A reason cancels the task only if no device has claimed it, in one
   * step against the claim. If the cancel won, the intent concludes `cancelled`; if a claim won, nothing changed and the work
   * runs on. The intent gets no `cancelReason`, so a claim is never interrupted. Must be synchronous. Absent: nothing yields.
   */
  yieldUnclaimed?: (state: Readonly<LedgerState>, intent: Readonly<Intent>) => string | undefined;
}

const isClaimed = (attempt: Attempt | undefined): boolean => !!(attempt?.claimedExecutor || attempt?.ownerDeviceId);
const isTaskAlreadySettledError = (error: unknown): boolean =>
  error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'task_already_settled';

/**
 * Evaluates retry/backoff vs terminal conclusion through the pure `decideRun` / `reportRun`
 * kernel so `HostExecutionCore` shares ONE transition authority with `run.json`.
 */
function decideIntentTerminalWithKernel(
  row: Intent,
  attempt: Attempt,
  terminal: Terminal,
  now: number,
): { readonly kind: 'backoff'; readonly notBefore: number } | { readonly kind: 'settle'; readonly conclusion: 'declined' | 'failed' } {
  const envelope = terminal.envelope;
  const effectiveWaitUntil = Math.min(row.waitUntil, row.retryUntil ?? Number.MAX_SAFE_INTEGER);
  const waitMs = BigInt(Math.max(0, effectiveWaitUntil - now));
  const submission: RunSubmission = {
    id: row.id,
    installation: row.execution.deviceId,
    agent: row.execution.payload.agentRef.agentId,
    home: row.execution.payload.homeAccess === 'memory-reader'
      ? { access: 'reader', lane: row.id }
      : { access: 'writer' },
    wait: waitMs,
    retry: {
      delays: row.retry.delaysMs.slice(0, Math.max(0, row.retry.maxAttempts - 1)).map((ms) => BigInt(ms)),
      failures: row.retry.retryFailures,
    },
  };
  const nowBig = BigInt(now);
  const submitted = submitRun(submission, { holder: null, last: 0n }, nowBig);
  if (submitted.decision !== 'commit' || submitted.change.started === null) {
    return { kind: 'settle', conclusion: envelope.type === 'task.decline' ? 'declined' : 'failed' };
  }
  const claimed = isClaimed(attempt);
  const baseRun = { ...submitted.change.runs[0]!, attempts: row.attempts };
  const attemptId = `${row.id}.${row.attempts}`;
  const runAttempt = {
    ...submitted.change.started,
    id: attemptId,
    phase: claimed
      ? { phase: 'claimed' as const, executor: attempt.claimedExecutor?.id ?? attempt.ownerDeviceId ?? 'device' }
      : { phase: 'offered' as const },
  };
  let report: RunAttemptReport;
  if (envelope.type === 'task.decline') {
    report = {
      kind: 'declined',
      reason: envelope.payload.code ?? 'declined',
      retryable: envelope.payload.retryable === true && !claimed,
    };
  } else if (envelope.type === 'task.fail') {
    const failReason = 'reason' in envelope.payload && typeof envelope.payload.reason === 'string'
      ? envelope.payload.reason
      : 'failed';
    report = {
      kind: 'failed',
      reason: failReason,
      retryable: envelope.payload.retryable !== false,
    };
  } else {
    return { kind: 'settle', conclusion: 'failed' };
  }
  const decision = reportRun(
    {
      queue: submitted.change.queue!,
      run: baseRun,
      attempt: runAttempt,
      next: null,
    },
    {
      type: 'settle',
      by: row.execution.deviceId,
      executor: claimed ? (attempt.claimedExecutor?.id ?? attempt.ownerDeviceId ?? 'device') : null,
      report,
    },
    nowBig,
  );
  if (decision.decision === 'commit') {
    const nextRun = decision.change.runs[0];
    if (nextRun?.phase.phase === 'waiting' && !row.cancelReason) {
      return { kind: 'backoff', notBefore: Number(nextRun.phase.until) };
    }
    if (nextRun?.phase.phase === 'offered' && !row.cancelReason) {
      return { kind: 'backoff', notBefore: now };
    }
    if (nextRun?.phase.phase === 'ended') {
      return {
        kind: 'settle',
        conclusion: nextRun.phase.conclusion.kind === 'declined' ? 'declined' : 'failed',
      };
    }
  }
  return { kind: 'settle', conclusion: envelope.type === 'task.decline' ? 'declined' : 'failed' };
}

function scanDue(
  state: LedgerState,
  readyAt: number,
  notBefore: number,
  now: number,
  reconcileMs: number,
  eventsActive: boolean,
  liveTasks: ReadonlySet<string>,
  admits: (intent: Intent, state: LedgerState) => boolean,
): number | undefined {
  const open = Object.values(state.intents).filter(intent => !intent.conclusion);
  if (!open.length) return undefined;
  const heads = new Set(fifoHeads(open));
  // A held intent (#957) is not ready, so it arms the scan only for its expiry. A ready time would make every scan re-arm
  // at `now + 1` while it stays held. An admission that throws counts as held: the begin records its error.
  const held = (intent: Intent) => { try { return !admits(intent, state); } catch { return true; } };
  const due = Math.max(now + 1, notBefore, Math.min(...open.map(intent => {
    if (intent.phase === 'queued' || intent.phase === 'backoff') {
      const expiresAt = Math.min(intent.waitUntil, intent.retryUntil ?? Infinity);
      if (!heads.has(intent) || held(intent)) return expiresAt;
      return Math.min(expiresAt, intent.phase === 'backoff' ? intent.notBefore : readyAt);
    }
    if (eventsActive && liveTasks.has(intent.taskId)) return Infinity;
    return Math.min(now + reconcileMs, state.executions[intent.taskId]!.started ? Infinity : intent.waitUntil);
  })));
  return Number.isFinite(due) ? due : undefined;
}
function scanWakeSatisfied(state: LedgerState, due: number | undefined, notBefore: number, now: number): boolean {
  if (due === undefined) return state.scanWake === null;
  return !!state.scanWake && state.scanWake.availableAt > now && state.scanWake.availableAt >= notBefore && state.scanWake.availableAt <= due;
}

/** One instance per embedded tenant. Only horizon retries use a process-local timer. */
export class HostExecutionCore {
  private readonly now: () => number;
  private readonly nextTime: NextOccurrence;
  private readonly reconcileMs: number;
  private draining?: Promise<void>;
  private again = false;
  private stopped = false;
  private eventIterator?: AsyncIterator<ByokServerEvent>;
  private eventPump?: Promise<void>;
  private eventsActive = false;
  private readonly liveTasks = new Set<string>();
  private liveScanTimer?: ReturnType<typeof setTimeout>;
  /** Task ID to used probe ticks and the next probe time (`performance.now()`). Rearming keeps both, so the bound is real. */
  private readonly cancelProbes = new Map<string, { used: number; at: number }>();
  private cancelProbeTimer?: ReturnType<typeof setTimeout>;
  private cancelProbing?: Promise<void>;
  private stopOutboxUpdates?: () => void;
  private outboxQueued = false;
  private outboxNotifying?: Promise<void>;
  private readonly outboxAbort = new AbortController();
  // Portable re-entrancy depth so a synchronous `close()` invoked directly by
  // `onOutbox` avoids deadlocking on `outboxNotifying` without `node:async_hooks`.
  private inOutboxCallback = 0;
  private scheduleRetryTimer?: ReturnType<typeof setTimeout>;
  /** Outbox key of a failed wake call to its used timed retries and its pending timer. Rearming keeps the count. */
  private readonly wakeRetries = new Map<string, { used: number; timer?: ReturnType<typeof setTimeout> }>();
  private readonly hostJobs: Map<string, HostJobHandler>;
  private readonly occurrenceHooks: Map<string, OccurrenceHook>;
  private readonly jobAbort = new AbortController();
  constructor(readonly server: ExecutionServer, readonly ledger: HostLedger, private readonly options: HostOptions = {}) {
    this.hostJobs = new Map(Object.entries(options.hostJobs ?? {}));
    if (![undefined, 'promote', 'fail'].includes(options.hostJobExecution)) throw new Error('Invalid hostJobExecution');
    if (![undefined, 'allow', 'refuse'].includes(options.executionRoutines)) throw new Error('Invalid executionRoutines');
    if (options.executionRoutines === 'refuse') {
      const held = ledger.routines()
        .find(routine => routine.lifecycle !== 'completed' && (routine.definition.execution || routine.pending?.execution));
      if (held) throw new Error(`Execution routine ${held.definition.id} is refused by this Host`);
    }
    this.occurrenceHooks = new Map(Object.entries(options.occurrenceHooks ?? {}));
    this.now = () => time((options.now ?? Date.now)());
    this.nextTime = options.nextOccurrence ?? nextIntervalOccurrence;
    this.reconcileMs = time(options.reconcileMs ?? 1000);
    if (this.reconcileMs < 1) throw new Error('Reconciliation interval must be positive');
    this.resumeMemoryBlocked();
    this.stopOutboxUpdates = ledger.onOutbox(() => this.notifyOutbox());
    if (server.events) {
      this.eventIterator = server.events.subscribe()[Symbol.asyncIterator]();
      if (!this.eventIterator.return) { this.stopOutboxUpdates(); throw new Error('Host event subscription must support return()'); }
      this.eventsActive = true;
      this.eventPump = this.watchEvents();
    }
  }
  intent(key: string): Intent | undefined { return this.ledger.getIntent(hash(key)); }
  /** Install directly as agentMessage.consume; SDK owns payload/schema admission. */
  readonly consumeMessage = async (input: AgentMessageInput): Promise<MessageDecision> => {
    this.assertOpen();
    const run = (state: LedgerState, rows: ApplicationRows, rowTx?: HostRowTransaction): MessageDecision => {
      const refuse = (reasonCode: string): MessageDecision => ({ outcome: 'refused', reasonCode });
      const execution = state.executions[input.taskId];
      if (!execution) return refuse('unknown_task');
      const frozen = execution.input;
      if (input.tenant !== this.ledger.tenant || input.deviceId !== frozen.deviceId
        || canonical(input.payload.agentRef) !== canonical(frozen.payload.agentRef)
        || canonical(input.context) !== canonical(frozen.agentMessageContext)) return refuse('binding_mismatch');
      const receipt = execution.messageReceipt;
      if (receipt) return receipt.messageId === input.payload.messageId && receipt.contentHash === input.payload.contentHash
        ? { outcome: 'accepted' } : refuse('message_conflict');
      const intent = Object.values(state.intents).find(row => row.taskId === input.taskId);
      if (!intent) return refuse('stale_generation');
      if (!this.options.applyMessage) return refuse('message_handler_unconfigured');
      let open = true;
      let decision: MessageDecision;
      try {
        decision = this.options.applyMessage(structuredClone(input), {
          intent: structuredClone(intent),
          ledgerState: state,
          ...(rowTx === undefined ? {} : { rowTx }),
          application: state.application,
          rows,
          publish: (id, value) => {
            if (!open) throw new Error('Message transaction is closed');
            project(state, id, value);
          },
        });
        if (decision && typeof (decision as unknown as { then?: unknown }).then === 'function') {
          void Promise.resolve(decision).catch(() => {});
          throw new Error('Message hook must return a synchronous decision');
        }
        if (!decision || !['accepted', 'refused'].includes(decision.outcome)) throw new Error('Message hook must return a synchronous decision');
      } finally { open = false; }
      if (decision.outcome === 'accepted') execution.messageReceipt = {
        messageId: input.payload.messageId, contentHash: input.payload.contentHash,
      };
      return decision;
    };
    if (this.options.applyMessageUsesRowTx === true) {
      return this.ledger.k4OpenTransaction(
        (state, rowTx) => run(state, rowTx.rows, rowTx),
        { extraExecutionTaskIds: [input.taskId] },
      );
    }
    return this.ledger.transaction((state, rows) => run(state, rows));
  };
  async enqueue(input: IntentInput): Promise<Intent> {
    this.assertOpen();
    this.ledger.transaction(state => enqueue(state, this.ledger.tenant, input));
    await this.drain();
    return this.intent(input.key)!;
  }
  async addRoutine(definition: RoutineDefinition): Promise<void> {
    this.assertOpen();
    this.ledger.transaction(state => this.routineCommands(state).create(definition));
    await this.drain();
  }
  /**
   * Stages version `max(current, pending) + 1` with the same destination. An exact replay does nothing.
   * The new version replaces the current one when no occurrence of the routine is unsettled and no old slot is due.
   */
  async updateRoutine(definition: RoutineDefinition): Promise<void> {
    this.assertOpen();
    this.ledger.transaction(state => this.routineCommands(state).update(definition));
    await this.drain();
  }
  /** The one path for routine commands. */
  private routineCommands(state: LedgerState): RoutineCommands {
    return routineCommands(state, { now: this.now, nextTime: this.nextTime, hostJobs: this.hostJobs, occurrenceHooks: this.occurrenceHooks,
      executionRoutines: this.options.executionRoutines });
  }
  async lifecycle(id: string, lifecycle: Routine['lifecycle']): Promise<void> {
    this.assertOpen();
    this.ledger.transaction(state => this.routineCommands(state).lifecycle(id, lifecycle));
    await this.drain();
  }
  /**
   * Commits the cancellation, then drains. A wake-only failure returns `wakePending: true`; failed wakes stay queued.
   * Other post-commit failures return `drainError`, the unchanged drain rejection (the whole AggregateError for mixed
   * failures). Its presence means cancellation committed, not that reconciliation finished. Inspect/report it and retry
   * pending work with `drain()` or recovery, rather than repeating the cancellation. Job/outbox retry state is unchanged;
   * explicit drains and wake hooks still reject. A failure may concern other work or already be retried before return.
   * Failures before the cancellation commits still reject.
   */
  async cancel(key: string): Promise<{ wakePending?: true; drainError?: unknown }> {
    this.assertOpen();
    const id = hash(key);
    this.ledger.k4OpenTransaction(state => {
      const intent = state.intents[id];
      if (!intent) throw new Error('Intent not found');
      if (!intent.conclusion) intent.cancelReason = 'cancelled';
    }, { extraIntentIds: [id] });
    try { await this.drain(); }
    catch (error) { return error instanceof WakeDispatchError ? { wakePending: true } : { drainError: error }; }
    return {};
  }
  readonly consume = async (wake: DueWake, signal: AbortSignal): Promise<void> => {
    this.assertOpen(); signal.throwIfAborted();
    const replay = this.ledger.transaction((state, rows) => {
      if (this.ledger.hasTombstone('slot', wake.dedupKey, this.now())) return true;
      if (state.scanWake?.dedupKey === wake.dedupKey) state.scanWake = null;
      else if (wake.dedupKey.startsWith('host-scan:')) auditIgnoredWake(state, wake, this.now(), 'stale_scan');
      else {
        const occurrence = recordOccurrence(state, this.ledger.tenant, wake, this.now(), this.nextTime);
        if (occurrence?.hook) this.runOccurrenceHook(state, rows, occurrence);
      }
      return false;
    });
    if (replay) return;
    signal.throwIfAborted();
    // Does not wait for execution completion. All unsettled work stays in the outbox.
    await this.drain();
  };
  /** The hook shares the occurrence commit: both persist, or neither does. */
  private runOccurrenceHook(state: LedgerState, rows: ApplicationRows, occurrence: Occurrence): void {
    const run = occurrenceRun(state.routines[hash(occurrence.routineId)]!, occurrence);
    const hook = this.occurrenceHooks.get(run.type);
    if (typeof hook !== 'function') throw new Error('Occurrence hook not registered');
    let open = true;
    try {
      const result: unknown = hook(run, {
        application: state.application, rows,
        publish: (id, value) => {
          if (!open) throw new Error('Occurrence transaction is closed');
          project(state, id, value);
        },
      });
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('Occurrence hook must be synchronous');
      }
    } finally { open = false; }
  }
  async recover(): Promise<void> {
    this.assertOpen();
    const pending = new Set((await this.server.wakes.pending()).map(wake => wake.dedupKey));
    this.ledger.transaction(state => {
      if (state.scanWake) cancelWake(state, state.scanWake.dedupKey);
      state.scanWake = null;
      for (const routine of Object.values(state.routines)) {
        if (routine.lifecycle === 'active' && routine.status === 'no_occurrence_within_horizon' && !routine.pending) {
          try { applyPlan(state, routine, nextWake(routine.definition, this.now(), this.nextTime, this.now()), this.now()); }
          catch (error) { auditCalendarError(routine, this.now(), error); }
        } else if (routine.next && !pending.has(routine.next.dedupKey)) scheduleNext(state, routine, this.now());
      }
    });
    this.notifyOutbox();
    await this.drain();
  }
  drain(): Promise<void> {
    this.assertOpen();
    this.again = true;
    if (this.draining) return this.draining;
    const initialState = this.ledger.k4OpenSnapshot();
    const openBefore = this.options.onSettled ? new Set(Object.keys(initialState.intents)) : undefined;
    this.draining = (async () => {
      let nextState: LedgerState | undefined = initialState;
      do { this.again = false; await this.scan(nextState); nextState = undefined; } while (this.again && !this.stopped);
    })().finally(() => {
      this.draining = undefined;
      const finalState = this.stopped ? undefined : this.ledger.k4OpenSnapshot();
      this.armScheduleRetry(finalState);
      this.armWakeRetry(finalState);
      this.armLiveScan(finalState);
      this.armCancelProbe(finalState);
      this.noticeSettled(openBefore, finalState);
      if (this.again && !this.stopped) return this.drain();
    });
    return this.draining;
  }
  async close(): Promise<void> {
    const selfClose = this.inOutboxCallback > 0;
    this.stopped = true; this.stopOutboxUpdates?.();
    clearTimeout(this.scheduleRetryTimer); clearTimeout(this.liveScanTimer); clearTimeout(this.cancelProbeTimer);
    for (const retry of this.wakeRetries.values()) clearTimeout(retry.timer);
    this.outboxAbort.abort(); this.jobAbort.abort();
    await this.eventIterator?.return?.();
    await Promise.all([this.draining, this.eventPump, this.cancelProbing,
      ...(selfClose ? [] : [this.outboxNotifying])]);
  }
  /** Fires `onSettled` when any previously open intent concluded during this drain cycle. */
  private noticeSettled(openBefore: Set<string> | undefined, state?: LedgerState): void {
    if (!openBefore || openBefore.size === 0 || this.stopped) return;
    try {
      const openAfter = new Set(Object.keys((state ?? this.ledger.k4OpenSnapshot()).intents));
      if ([...openBefore].some(id => !openAfter.has(id))) this.options.onSettled?.();
    } catch { /* A hint cannot change the drain result or roll back committed state. */ }
  }
  private notifyOutbox(): void {
    if (this.stopped || !this.options.onOutbox || this.ledger.outboxRows('projection').length === 0) return;
    this.outboxQueued = true;
    if (this.outboxNotifying) return;
    this.outboxNotifying = Promise.resolve().then(async () => {
      while (this.outboxQueued && !this.stopped) {
        this.outboxQueued = false;
        let pending: void | Promise<void>;
        this.inOutboxCallback += 1;
        try {
          pending = this.options.onOutbox!(this.outboxAbort.signal);
        } finally {
          this.inOutboxCallback -= 1;
        }
        await pending;
      }
    }).catch(error => {
      if (this.stopped) return;
      for (const [key] of this.ledger.outboxRows('projection')) this.error(key, error);
    }).finally(() => {
      this.outboxNotifying = undefined;
      if (this.outboxQueued && !this.stopped) this.notifyOutbox();
    });
  }
  private async watchEvents(): Promise<void> {
    try {
      while (!this.stopped) {
        const next = await this.eventIterator!.next();
        if (next.done || this.stopped) break;
        if (next.value.kind !== 'task.state' || !['Complete', 'Failed', 'Cancelled'].includes(next.value.state)) continue;
        const taskId = next.value.taskId;
        if (this.ledger.openIntents().some(intent => intent.taskId === taskId)) {
          void this.drain().catch(() => {});
        }
      }
    } catch { /* A failed hint stream falls back to durable scans below. */ }
    finally {
      this.eventsActive = false;
      this.liveTasks.clear();
      if (!this.stopped) void this.drain().catch(() => {});
    }
  }
  private armLiveScan(state?: LedgerState): void {
    clearTimeout(this.liveScanTimer);
    if (this.stopped || !this.eventsActive) return;
    const currentState = state ?? this.ledger.k4OpenSnapshot();
    const current = new Map(Object.values(currentState.intents).filter(intent => !intent.conclusion && intent.phase === 'inflight').map(intent => [intent.taskId, intent]));
    for (const taskId of this.liveTasks) if (!current.has(taskId)) this.liveTasks.delete(taskId);
    if (!this.liveTasks.size) return;
    const due = Math.min(...[...this.liveTasks].map(taskId => currentState.executions[taskId]!.started ? Infinity : current.get(taskId)!.waitUntil));
    // The notification feed is bounded, not lossless. Reconcile locally as a safety net;
    // recovered/uncertain tasks keep durable scans instead of trusting old relay state.
    this.liveScanTimer = setTimeout(() => { if (!this.stopped) void this.drain().catch(() => {}); }, Math.max(1, Math.min(this.reconcileMs, due - this.now(), 2_147_483_647)));
    this.liveScanTimer.unref?.();
  }
  /**
   * A cancelled inflight intent has had `tasks.cancel` and waits for its device terminal.
   * Probe that terminal with a backoff per task. A probe never writes the ledger; only a found terminal drains.
   */
  private armCancelProbe(state?: LedgerState): void {
    clearTimeout(this.cancelProbeTimer);
    if (this.stopped || this.cancelProbing) return;
    const currentState = state ?? this.ledger.k4OpenSnapshot();
    const waiting = new Set(Object.values(currentState.intents)
      .filter(intent => !intent.conclusion && intent.cancelReason && intent.phase === 'inflight').map(intent => intent.taskId));
    for (const taskId of this.cancelProbes.keys()) if (!waiting.has(taskId)) this.cancelProbes.delete(taskId);
    for (const taskId of waiting) if (!this.cancelProbes.has(taskId)) this.cancelProbes.set(taskId, { used: 0, at: performance.now() + this.cancelProbeDelay(0) });
    const open = [...this.cancelProbes.values()].filter(probe => probe.used < CANCEL_PROBE_TICKS);
    if (!open.length) return;
    this.cancelProbeTimer = setTimeout(() => {
      // A failed ledger read stops probing until the next drain; the reconcileMs scans remain.
      this.cancelProbing = this.probeCancelled().finally(() => { this.cancelProbing = undefined; this.armCancelProbe(); }).catch(() => {});
    }, Math.max(0, Math.min(...open.map(probe => probe.at)) - performance.now()));
    this.cancelProbeTimer.unref?.();
  }
  private cancelProbeDelay(used: number): number {
    return Math.min(CANCEL_PROBE_FIRST_MS * 2 ** used, CANCEL_PROBE_MAX_MS, this.reconcileMs);
  }
  private async probeCancelled(): Promise<void> {
    let found = false;
    for (const [taskId, probe] of this.cancelProbes) {
      if (this.stopped) return;
      if (probe.used >= CANCEL_PROBE_TICKS || probe.at > performance.now()) continue;
      probe.used++;
      probe.at = performance.now() + this.cancelProbeDelay(probe.used);
      try {
        // One found terminal ends this task's probes. If that drain fails, the normal scans retry it.
        if (await this.server.tasks.deviceTerminal(taskId)) { probe.used = CANCEL_PROBE_TICKS; found = true; }
      } catch { /* A failed read uses its tick. */ }
    }
    if (found && !this.stopped) void this.drain().catch(() => {});
  }
  private assertOpen(): void { if (this.stopped) throw new Error('Host core is closed'); }

  private async scan(initialState?: LedgerState): Promise<void> {
    let state = initialState ?? this.ledger.k4OpenSnapshot();
    const retryNow = this.now();
    if (Object.values(state.routines).some(routine => routine.status === 'schedule_retrying' && (routine.scheduleRetryAt ?? 0) <= retryNow)) {
      this.ledger.k4OpenTransaction(draft => {
        for (const routine of Object.values(draft.routines)) {
          if (routine.status === 'schedule_retrying' && (routine.scheduleRetryAt ?? 0) <= this.now()) scheduleNext(draft, routine, this.now());
        }
      });
      state = this.ledger.k4OpenSnapshot();
    }
    const first = await this.flushWakes(undefined, state);
    if (first.mutated) state = this.ledger.k4OpenSnapshot();
    const jobs = await this.runHostJobs(state);
    if (jobs.mutated) state = this.ledger.k4OpenSnapshot();
    let capacityFailure: OutboxFullError | undefined;
    let stateStale = false;
    try {
      for (let pass = 0; pass < 100 && !this.stopped; pass++) {
        if (pass > 0 || stateStale) { state = this.ledger.k4OpenSnapshot(); stateStale = false; }
        const expiryNow = this.now();
        if (Object.values(state.intents).some(intent =>
          (intent.phase === 'queued' || intent.phase === 'backoff')
          && queuedExpiry(intent, expiryNow) !== undefined)) {
          this.ledger.k4OpenTransaction(draft => {
            for (const intent of Object.values(draft.intents)) {
              if (intent.phase !== 'queued' && intent.phase !== 'backoff') continue;
              const conclusion = queuedExpiry(intent, this.now());
              if (conclusion) settle(draft, intent, conclusion);
            }
          });
          state = this.ledger.k4OpenSnapshot();
        }
        const open: Intent[] = [];
        for (const row of Object.values(state.outbox)) {
          if (row.kind === 'intent') open.push(state.intents[row.intentId]!);
        }
        let changed = false;
        for (const intent of fifoHeads(open)) {
          if (stateStale) { state = this.ledger.k4OpenSnapshot(); stateStale = false; }
          try {
            const reconciled = await this.reconcile(intent, state);
            changed = reconciled || changed;
            stateStale = reconciled || intent.phase !== 'backoff' || this.now() >= intent.notBefore;
          } catch (error) {
            stateStale = true;
            if (error instanceof OutboxFullError) throw error;
            this.error(`intent:${intent.id}`, error);
          }
        }
        if (!changed) break;
      }
    } catch (error) {
      if (!(error instanceof OutboxFullError)) throw error;
      capacityFailure = error;
    }
    if (stateStale) state = this.ledger.k4OpenSnapshot();
    if (this.switchVersions(state)) state = this.ledger.k4OpenSnapshot();
    // A rejected settlement must still restore the durable scan consumed by this hook.
    if (this.armScan(undefined, capacityFailure ? this.now() + this.reconcileMs : 0, state)) state = this.ledger.k4OpenSnapshot();
    const last = await this.flushWakes(first.failedKeys, state);
    const failures = [...first.failures, ...jobs.failures, ...last.failures];
    if (capacityFailure) {
      if (!failures.length) throw capacityFailure;
      failures.unshift(capacityFailure);
    }
    // Reject after scheduling cleanup, so the SDK retains the hook retry.
    if (failures.length) {
      if (!capacityFailure && !jobs.failures.length) throw new WakeDispatchError(failures);
      throw new AggregateError(failures, 'Wake dispatch failed; durable outbox retained');
    }
  }
  private async runHostJobs(snapshot?: LedgerState): Promise<{ failures: unknown[]; mutated: boolean }> {
    const failures: unknown[] = [];
    let mutated = false;
    for (const [key, row] of Object.entries((snapshot ?? this.ledger.k4OpenSnapshot()).outbox)) {
      if (this.stopped) break;
      if (row.kind !== 'host-job') continue;
      mutated = true;
      try {
        const run = this.ledger.k4OpenTransaction(state => {
          const occurrence = state.occurrences[row.occurrenceKey]!;
          const definition = state.routines[hash(occurrence.routineId)]!.definition;
          if (!definition.hostJob || !occurrence.job || occurrence.intentId || occurrence.conclusion) throw new Error('Invalid pending Host job');
          return { ...definition.hostJob, occurrenceKey: occurrence.key, routineId: occurrence.routineId,
            definitionVersion: occurrence.definitionVersion, trigger: occurrence.trigger, attempt: ++occurrence.job.attempts };
        });
        const handler = this.hostJobs.get(run.type);
        if (typeof handler !== 'function') throw new Error('Host job handler not registered');
        const result = await handler({ ...run, signal: this.jobAbort.signal });
        this.jobAbort.signal.throwIfAborted();
        if (!result || !Object.hasOwn(result, 'summary')) throw new Error('Host job result requires a summary');
        validateJson(result.summary);
        const unsupported = result.execution !== undefined && this.options.hostJobExecution === 'fail';
        this.ledger.k4OpenTransaction(state => {
          const occurrence = state.occurrences[row.occurrenceKey]!;
          occurrence.job!.summary = structuredClone(result.summary);
          if (result.execution !== undefined && !unsupported) promote(state, this.ledger.tenant, occurrence, result.execution);
          else occurrence.conclusion = unsupported ? 'failed' : 'succeeded';
          delete state.outbox[key];
        });
        // The occurrence is concluded, so this run's error is reported only by the drain.
        if (unsupported) failures.push(new Error('host_job_execution_unsupported'));
      } catch (error) {
        // Shutdown leaves the occurrence pending for recovery, without turning
        // cooperative cancellation into a dispatch failure. Preserve other errors.
        const signal = this.jobAbort.signal;
        if (signal.aborted && (error === signal.reason
          || error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason)) continue;
        this.error(key, error); failures.push(error);
      }
    }
    return { failures, mutated };
  }
  /**
   * A settlement can make a staged version due. Check after each settlement path: no wake
   * may follow the last settlement, because the old chain gets no refill while a version waits.
   */
  private switchVersions(snapshot?: LedgerState): boolean {
    const due = (state: LedgerState) => Object.values(state.routines)
      .filter(routine => versionSwitchDue(routine, Object.values(state.occurrences), this.now()));
    if (!due(snapshot ?? this.ledger.k4OpenSnapshot()).length) return false;
    this.ledger.k4OpenTransaction(state => { for (const routine of due(state)) switchVersion(state, routine, this.now(), this.nextTime); });
    return true;
  }
  /**
   * The outbox keeps a failed wake call with `lastError`. Each such row gets its own timer with backoff;
   * a timer runs one drain, which retries every failed row. A row at the limit waits for other drains.
   */
  private armWakeRetry(state?: LedgerState): void {
    if (this.stopped) return;
    const failed = new Set(Object.entries((state ?? this.ledger.k4OpenSnapshot()).outbox)
      .filter(([, row]) => (row.kind === 'schedule' || row.kind === 'cancel-wake') && row.lastError !== undefined).map(([key]) => key));
    for (const [key, retry] of this.wakeRetries) if (!failed.has(key)) { clearTimeout(retry.timer); this.wakeRetries.delete(key); }
    for (const key of failed) {
      const retry = this.wakeRetries.get(key) ?? { used: 0 };
      this.wakeRetries.set(key, retry);
      if (retry.timer || retry.used >= WAKE_RETRY_LIMIT) continue;
      retry.timer = setTimeout(() => {
        retry.timer = undefined; retry.used++;
        if (!this.stopped) void this.drain().catch(() => {});
      }, Math.min(WAKE_RETRY_FIRST_MS * 2 ** retry.used, WAKE_RETRY_MAX_MS));
      retry.timer.unref?.();
    }
  }
  private armScheduleRetry(state?: LedgerState): void {
    clearTimeout(this.scheduleRetryTimer);
    if (this.stopped) return;
    const retries = Object.values((state ?? this.ledger.k4OpenSnapshot()).routines)
      .filter(routine => routine.lifecycle === 'active' && routine.status === 'schedule_retrying' && routine.scheduleRetryAt !== undefined);
    if (!retries.length) return;
    const at = Math.min(...retries.map(routine => routine.scheduleRetryAt!));
    // Cap each wait to recheck wall clock after sleep. Attempts use the persisted backoff.
    this.scheduleRetryTimer = setTimeout(() => { if (!this.stopped) void this.drain().catch(() => {}); }, Math.max(1, Math.min(60_000, at - this.now())));
    this.scheduleRetryTimer.unref?.();
  }
  private error(key: string, error: unknown): void {
    this.ledger.k4OpenTransaction(state => {
      const row = state.outbox[key];
      if (row) row.lastError = String(error instanceof Error ? error.message : error).slice(0, 1024);
    });
  }
  private async flushWakes(skip = new Set<string>(), snapshot?: LedgerState): Promise<{ failures: unknown[]; failedKeys: Set<string>; mutated: boolean }> {
    const failures: unknown[] = [];
    const failedKeys = new Set<string>();
    let mutated = false;
    for (const [key, row] of Object.entries((snapshot ?? this.ledger.k4OpenSnapshot()).outbox)) {
      if (skip.has(key) || row.kind !== 'schedule' && row.kind !== 'cancel-wake') continue;
      mutated = true;
      try {
        if (row.kind === 'schedule' && row.input.availableAt - this.now() > WAKE_HORIZON_MS) {
          const deferred = this.ledger.k4OpenTransaction(state => {
            const routine = Object.values(state.routines).find(routine => routine.next?.dedupKey === row.input.dedupKey);
            if (!routine) return false;
            scheduleNext(state, routine, this.now());
            return true;
          });
          if (deferred) continue;
        }
        if (row.kind === 'schedule') await this.server.wakes.schedule(row.input);
        else await this.server.wakes.cancel(row.key);
        this.ledger.k4OpenTransaction(state => { if (canonical(state.outbox[key]) === canonical(row)) delete state.outbox[key]; });
      } catch (error) {
        if (row.kind === 'schedule' && error && typeof error === 'object' && 'code' in error && error.code === 'WAKE_AVAILABLE_AT_INVALID') {
          const lastError = { code: error.code, message: error instanceof Error ? error.message : String(error) };
          const deferred = this.ledger.k4OpenTransaction(state => {
            const routine = Object.values(state.routines).find(routine => routine.lifecycle === 'active' && routine.next?.dedupKey === row.input.dedupKey);
            if (!routine) return false;
            routine.lastError = lastError;
            deferSchedule(state, routine, this.now()); return true;
          });
          if (deferred) continue;
        }
        this.error(key, error); failures.push(error); failedKeys.add(key);
      }
    }
    return { failures, failedKeys, mutated };
  }
  private armScan(readyAt?: number, notBefore = 0, snapshot?: LedgerState): boolean {
    const previewAdmits = (intent: Intent, state: LedgerState) => this.admits(intent, state);
    const preview = snapshot ?? this.ledger.k4OpenSnapshot();
    const previewNow = this.now();
    const previewDue = scanDue(preview, readyAt ?? previewNow + 1, notBefore, previewNow, this.reconcileMs, this.eventsActive, this.liveTasks, previewAdmits);
    if (scanWakeSatisfied(preview, previewDue, notBefore, previewNow)) return false;
    this.ledger.k4OpenTransaction((state, tx) => {
      const now = this.now();
      const txAdmits = (intent: Intent, cur: LedgerState) => this.admits(intent, cur, tx);
      const due = scanDue(state, readyAt ?? now + 1, notBefore, now, this.reconcileMs, this.eventsActive, this.liveTasks, txAdmits);
      if (due === undefined) {
        if (state.scanWake) cancelWake(state, state.scanWake.dedupKey);
        state.scanWake = null; return;
      }
      if (scanWakeSatisfied(state, due, notBefore, now)) return;
      if (state.scanWake) cancelWake(state, state.scanWake.dedupKey);
      const input = { dedupKey: `host-scan:${hash(this.ledger.tenant)}:${++state.scanSequence}`, availableAt: due };
      state.scanWake = input;
      state.outbox[`schedule:${input.dedupKey}`] = { kind: 'schedule', input };
    });
    return true;
  }
  private verifyAttempt(intent: Intent, attempt: Attempt | undefined): void {
    if (attempt && (attempt.taskId !== intent.taskId || attempt.deviceId !== intent.execution.deviceId
      || canonical(attempt.agentRef) !== canonical(intent.execution.payload.agentRef))) throw new Error('Attempt identity conflict');
  }
  /**
   * The SDK calls of one frozen submit. It has `submitSealed` only while the server has one, so `submitFrozen` refuses a
   * sealed input before its readback on every path, the reconcile resubmit included, not only in `begin`.
   */
  private frozenPort(): FrozenSubmitPort {
    const live = <T>(enqueued: T, taskId: string): T => {
      if (this.eventsActive) this.liveTasks.add(taskId);
      return enqueued;
    };
    return {
      submit: async input => live(await this.server.executions.submit(input), input.taskId),
      ...this.server.executions.submitSealed && {
        submitSealed: async (input: SealedAgentExecutionInput) => live(await this.server.executions.submitSealed!(input), input.taskId),
      },
      offer: taskId => this.server.tasks.offer(taskId),
    };
  }
  private delivered(input: FrozenExecutionInput): Promise<boolean> {
    return frozenDelivered({ offer: taskId => this.server.tasks.offer(taskId) }, input);
  }
  private admits(intent: Intent, state: LedgerState, tx?: HostRowTransaction): boolean {
    if (!this.options.admitSubmit) return true;
    const admitted: unknown = tx !== undefined && this.options.admitSubmit.length >= 3
      ? this.options.admitSubmit(intent, state, tx)
      : this.options.admitSubmit(intent, state);
    if (typeof admitted !== 'boolean') throw new Error('Submit admission must return a boolean synchronously');
    return admitted;
  }
  private async submit(intent: Intent): Promise<boolean> {
    const input = this.ledger.getExecution(intent.taskId)!.input;
    try {
      const outcome = await submitFrozen(this.frozenPort(), input, () => {
        const snapshot = this.ledger.k4OpenSnapshot(), latest = snapshot.intents[intent.id] ?? this.ledger.getIntent(intent.id)!;
        if (latest.conclusion || latest.cancelReason) return false;
        if (this.now() >= latest.waitUntil) {
          this.ledger.k4OpenTransaction(state => { state.intents[intent.id]!.cancelReason = 'expired'; }, { extraIntentIds: [intent.id] });
          return false;
        }
        // The admission can change between the begin and the SDK call, so it is read again here.
        if (!this.admits(latest, snapshot)) return false;
        return true;
      });
      if (outcome === 'delivered') {
        this.ledger.k4OpenTransaction(state => { state.executions[intent.taskId]!.submission = 'delivered'; }, { extraIntentIds: [intent.id] });
      }
      return false;
    } catch (error) {
      if (!isInputImageRefError(error)) throw error;
      // Persist the refusal before reconciling any attempt left by an earlier submit. Recovery must never resubmit it.
      this.ledger.k4OpenTransaction(state => { state.intents[intent.id]!.preparationError = error.code; }, { extraIntentIds: [intent.id] });
      return true;
    }
  }
  /** An earlier release could hold an intent for its Agent's memory. Nothing releases such a hold now, so it ends here. */
  private resumeMemoryBlocked(): void {
    if (!this.ledger.openIntents().some(intent => intent.phase === 'memory_blocked')) return;
    this.ledger.k4OpenTransaction(state => {
      for (const intent of Object.values(state.intents)) {
        if (intent.phase !== 'memory_blocked') continue;
        intent.phase = intent.memoryBlocked!.resume;
        delete intent.memoryBlocked;
        const outbox = state.outbox[`intent:${intent.id}`];
        if (outbox) delete outbox.lastError;
      }
    });
  }
  private begin(intent: Intent): Intent | undefined {
    return this.ledger.k4OpenTransaction((state, tx) => {
      const row = state.intents[intent.id]!;
      if (row.conclusion || row.cancelReason || this.now() >= row.waitUntil
        || this.now() >= (row.retryUntil ?? Infinity) || row.phase === 'inflight') return undefined;
      // A held intent keeps its phase and generation, so a backoff intent gets no new task id.
      if (!this.admits(row, state, tx)) return undefined;
      if (isSealed(row.execution) && !this.server.executions.submitSealed) {
        // Fail before any submit, as a refused preparation does, so the drain never retries a submit that cannot exist.
        row.preparationError = new SealedDispatchUnavailableError().code;
        settle(state, row, 'failed');
        return undefined;
      }
      if (row.phase === 'backoff') {
        row.generation++;
        row.taskId = taskId(row.key, row.generation);
        state.executions[row.taskId] = { input: frozenInput(row.execution, row.taskId), submission: 'reserved', started: false };
      }
      row.phase = 'inflight'; row.attempts++;
      state.executions[row.taskId]!.submission = 'uncertain';
      if (row.occurrence) state.occurrences[row.occurrence]!.attempts = row.attempts;
      return row;
    }, { extraIntentIds: [intent.id] });
  }
  private async reconcile(intent: Intent, snapshot?: LedgerState): Promise<boolean> {
    if (intent.phase === 'backoff' && this.now() < intent.notBefore) return false;
    if (intent.phase === 'queued' || intent.phase === 'backoff') {
      const begun = this.begin(intent);
      if (!begun) return !!this.intent(intent.key)?.conclusion;
      intent = begun;
      await this.submit(intent);
      return true;
    }
    const execution = (snapshot ?? this.ledger.k4OpenSnapshot()).executions[intent.taskId] ?? this.ledger.getExecution(intent.taskId)!;
    await this.delivered(execution.input); // Verify the immutable input before accepting any later evidence.
    let terminal = await this.server.tasks.deviceTerminal(intent.taskId);
    const imageRefused = intent.preparationError === 'coordination_input_invalid';
    // Only an earlier observed claim removes the waiting deadline. A claim racing
    // this cancellation can be interrupted. This boundary was accepted by the owner.
    if (!terminal && !imageRefused && !intent.cancelReason && !execution.started && this.now() >= intent.waitUntil) {
      this.ledger.k4OpenTransaction(state => { state.intents[intent.id]!.cancelReason = 'expired'; }, { extraIntentIds: [intent.id] });
      intent.cancelReason = 'expired';
    }
    if (!terminal && !imageRefused && !intent.cancelReason && !execution.started && execution.submission === 'delivered') {
      const reason = this.options.yieldUnclaimed?.(
        this.options.applyOutcomeUsesRowTx === true ? (snapshot ?? this.ledger.k4OpenSnapshot()) : this.ledger.snapshot(),
        intent,
      );
      if (reason !== undefined) {
        await this.server.tasks.cancel(intent.taskId, reason, { ifUnclaimed: true }).catch(error => {
          if (!isTaskAlreadySettledError(error)) throw error;
        });
      }
    }
    let attempt = await this.server.tasks.attempt(intent.taskId);
    this.verifyAttempt(intent, attempt);
    const cancellation = imageRefused ? intent.preparationError : intent.cancelReason;
    const stopped = imageRefused ? 'failed' : intent.cancelReason === 'expired' ? 'expired' : 'cancelled';
    if (cancellation && !terminal) {
      if (attempt) {
        await this.server.tasks.cancel(intent.taskId, cancellation).catch(error => {
          if (!isTaskAlreadySettledError(error)) throw error;
        });
        attempt = await this.server.tasks.attempt(intent.taskId);
        this.verifyAttempt(intent, attempt);
        if (!attempt) throw new Error('Attempt disappeared after cancellation');
      } else {
        // No SDK attempt exists. The uncertain submit has finished, and this scan
        // is serialized with every Host submit. Never submit after this decision.
        this.ledger.k4OpenTransaction(state => settle(state, state.intents[intent.id]!, stopped), { extraIntentIds: [intent.id] });
        return true;
      }
      terminal = await this.server.tasks.deviceTerminal(intent.taskId);
    }
    const nextStarted = execution.started || isClaimed(attempt);
    const attemptChanged = !!attempt && canonical(execution.attempt) !== canonical(attempt);
    if (attemptChanged || nextStarted !== execution.started) {
      this.ledger.k4OpenTransaction(state => {
        const row = state.executions[intent.taskId]!;
        if (attempt) row.attempt = attempt;
        if (isClaimed(attempt)) row.started = true;
      }, { extraIntentIds: [intent.id] });
    }
    // An attempt that cloud settled itself (device revoked or superseded, task abandoned) carries its `terminalCause` and gets
    // no device terminal, claimed or not (#2335). An unclaimed Host cancellation stays in `cancel_requested` with `cancellation`
    // and no claim; its outcome is already final, so settle it without waiting for a device terminal.
    const unclaimedCancel = attempt?.status === 'cancel_requested' && attempt.cancellation !== undefined && !isClaimed(attempt);
    if ((attempt?.status === 'cancelled' || unclaimedCancel) && !terminal) terminal = await this.server.tasks.deviceTerminal(intent.taskId);
    if (
      (attempt?.status === 'cancelled' && !terminal && (attempt.terminalCause !== undefined || !isClaimed(attempt))) ||
      (unclaimedCancel && !terminal)
    ) {
      this.ledger.k4OpenTransaction(state => settle(state, state.intents[intent.id]!, stopped), { extraIntentIds: [intent.id] });
      return true;
    }
    if (terminal) {
      if (terminal.envelope.task_id !== intent.taskId) throw new Error('Terminal identity conflict');
      // Reread cancellation authority after terminal. Late success must not apply an outcome.
      attempt = await this.server.tasks.attempt(intent.taskId);
      this.verifyAttempt(intent, attempt);
      if (!attempt) throw new Error('Device terminal has no attempt');
      this.finish(intent, terminal, attempt);
      return true;
    }
    if (!attempt?.cancellation && !cancellation && execution.submission !== 'delivered') return this.submit(intent);
    return false;
  }
  private finish(intent: Intent, terminal: Terminal, attempt: Attempt): void {
    const runFinish = (state: LedgerState, rows: ApplicationRows, rowTx?: HostRowTransaction) => {
      const row = state.intents[intent.id]!;
      if (row.conclusion) return;
      const execution = state.executions[row.taskId]!;
      execution.terminal = terminal; execution.attempt = attempt;
      const envelope = terminal.envelope;
      const imageRefused = row.preparationError === 'coordination_input_invalid';
      if (attempt.cancellation || envelope.type === 'task.cancelled') { settle(state, row, imageRefused ? 'failed' : 'cancelled'); return; }
      // A device terminal from an earlier submit is authoritative. A definitive submit refusal still prevents retries.
      if (envelope.type === 'task.complete' && envelope.payload.sealed === undefined) {
        if (imageRefused) delete row.preparationError;
        if (!state.applied[row.taskId]) {
          const result = this.options.applyOutcome?.(envelope.payload.document, {
            intent: structuredClone(row), terminal: structuredClone(terminal), ledgerState: state, application: state.application, rows,
            ...(rowTx === undefined ? {} : { rowTx }),
            publish: (id, value) => project(state, id, value), routines: this.routineCommands(state),
          });
          if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Outcome handler must be synchronous');
          state.applied[row.taskId] = true;
        }
        settle(state, row, 'succeeded'); return;
      }
      if (imageRefused) { settle(state, row, 'failed'); return; }
      const decision = decideIntentTerminalWithKernel(row, attempt, terminal, this.now());
      if (decision.kind === 'backoff') {
        row.phase = 'backoff';
        row.notBefore = decision.notBefore;
      } else {
        settle(state, row, decision.conclusion);
      }
    };
    const isPlaintextComplete = !attempt.cancellation
      && terminal.envelope.type === 'task.complete'
      && terminal.envelope.payload.sealed === undefined;
    if (!isPlaintextComplete || this.options.applyOutcome === undefined || this.options.applyOutcomeUsesRowTx === true) {
      this.ledger.k4OpenTransaction((state, rowTx) => runFinish(state, rowTx.rows, rowTx), { extraIntentIds: [intent.id] });
      return;
    }
    this.ledger.transaction((state, rows) => runFinish(state, rows));
  }
  /** Host uploader: at-least-once delivery. The receiver must deduplicate by id. */
  async flushProjections(deliver: (id: string, value: Json) => Promise<void>): Promise<void> {
    this.assertOpen();
    for (const [key, row] of this.ledger.outboxRows('projection')) {
      if (row.kind !== 'projection') continue;
      try {
        await deliver(row.id, structuredClone(row.value));
        this.ledger.rowTransaction(tx => {
          const current = tx.loadRow('k4.outbox', key);
          if (current !== null && canonical(JSON.parse(current.value) as Json) === canonical(row)) {
            tx.deleteRow('k4.outbox', key);
          }
        });
      } catch (error) { this.error(key, error); }
    }
  }
}
