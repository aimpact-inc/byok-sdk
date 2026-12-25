// The IO host for `decideDevice` (`./device-machine.ts`): one host per
// `TaskRunner`, one strict-FIFO mailbox per taskId, and the ordered effect
// executor enforcing the Persist-first invariant.
import { randomUUID } from 'node:crypto';
import type { Envelope, TaskDeclineCode } from '@byok-sdk/protocol';
import { MAX_TRACKED_TASK_IDS } from './constants.js';
import {
  decideDevice,
  executionReport,
  type DeviceDecision,
  type DeviceEffect,
  type DeviceExecution,
  type DeviceInput,
  type DeviceOffer,
  type DeviceReport,
} from './device-machine.js';
import type { TaskRunner } from '../task-runner.js';

export type TerminalKind = 'complete' | 'failed' | 'cancelled' | 'declined';
export type TerminalCause = 'complete' | 'failed' | 'cancelled' | 'declined' | 'rejected' | 'shutdown';

export function cancelledBeforeClaimReason(reason: string | undefined): string {
  return reason === undefined || reason.length === 0 ? 'cancelled before claim' : `cancelled before claim: ${reason}`;
}

/** Mutable per-offer facts the host keeps out of pure `DeviceExecution`. */
export interface HostOfferContext {
  /** Monotonic across the runner's lifetime; events from an older offer drop. */
  generation: number;
  /** Current admission stage label for diagnostics. */
  stage: string;
  /** Agent identity for a pre-claim `task.decline` send. */
  agentRef?: unknown;
  /** #1103 typed cause for the next pre-claim `task.decline` send. */
  runtimeUnavailable?: unknown;
  /** Structured decline code for the next pre-claim `task.decline` send. */
  declineCode?: TaskDeclineCode;
  /** True for strict pre-claim declines (capabilities / sealed unopenable). */
  strict?: boolean;
  /** Wire cancel reason attached to a `cancel` input before active execution. */
  cancelReason?: string;
  /** Synchronous pre-claim decline sender (invoked on `send(settle)` when `executor === null`). */
  sendDecline?: (
    decline: { readonly reason: string; readonly retryable: boolean; readonly code?: TaskDeclineCode },
    context: HostOfferContext,
  ) => void;
  /** Synchronous `task.claim` sender (invoked inside the atomic `admitted` group). */
  sendClaim?: (executor: string, context: HostOfferContext) => void;
  /** Synchronous `task.started` sender (invoked inside the atomic `worker_started` group). */
  sendStart?: (context: HostOfferContext) => void;
  /** Optional terminal sender for claimed pre-active transitions (`claiming` cancel/fail). */
  sendClaimedTerminal?: (report: DeviceReport, context: HostOfferContext) => void;
}

/**
 * One in-flight `requestApproval` call: the side-table half `DeviceExecution`
 * does not store (summary, abort signal, promise resolver, timeout handle).
 * The authoritative pending/FIFO order lives in `DevicePhase.running.approvals`.
 */
export interface HostApprovalRequest {
  readonly taskId: string;
  readonly approvalId: string;
  readonly summary: string;
  readonly kind: 'tool-authorization' | 'task-terminal';
  readonly resolve: (outcome: { readonly approved: boolean; readonly reason?: string }) => void;
  dispatched?: boolean;
  /** True only for deliberate reject (`wire`/`in-process`/`control`) or expiry, never withdrawal or registry eviction. */
  terminatesOnDeny?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  detach?: () => void;
}

/**
 * One task's first terminal decision. `decideDevice` owns first-terminal-wins
 * (`ReportFixed`); this side table holds the IO half — interrupt, evidence and
 * envelope construction — plus the shared receipt every terminal caller awaits.
 */
export interface HostTerminalPlan {
  readonly kind: TerminalKind;
  readonly cause: TerminalCause;
  readonly reason?: string;
  readonly retryable?: boolean;
  /** Optional pre-close interrupt step (used by cancel, shutdown and teardown). */
  readonly interrupt?: () => Promise<void>;
  /** Evidence persistence and exact wire envelope construction. */
  readonly prepare: () => Promise<Envelope>;
}

export interface HostTerminalIntent {
  readonly taskId: string;
  readonly token: string;
  readonly plan: HostTerminalPlan;
  envelope?: Envelope;
  envelopeSent?: boolean;
  sendFailed?: boolean;
  closeFailed?: boolean;
  commitFailed?: boolean;
  receipt?: Promise<boolean>;
  settle?: (ok: boolean) => void;
  reject?: (error: unknown) => void;
  settled: boolean;
  finishOk?: boolean;
}

/** The daemon-authored required-message body awaiting Host disposition. */
export interface HostMessageCompletion {
  readonly finalOutput: string;
  readonly document?: unknown;
  readonly failureReason?: string;
}

export interface PendingCancelEntry {
  readonly taskId: string;
  readonly atMs: number;
  readonly reason?: string;
}

export interface RunnerSnapshot {
  readonly acceptingOffers: boolean;
  readonly shutdown?: { readonly phase: 'draining' | 'complete'; readonly reason?: string };
  readonly finished: readonly string[];
  readonly pendingCancelled: readonly PendingCancelEntry[];
}

export interface HostInputMeta {
  readonly generation?: number;
  readonly atMs?: number;
  readonly cancelReason?: string;
  readonly declineCode?: TaskDeclineCode;
  readonly strict?: boolean;
  /** Suppresses `task.decline` wire send on `claim_refused` (server already rejected the claim). */
  readonly suppressWireSettle?: boolean;
}

export interface HostDispatchResult {
  readonly decision: DeviceDecision;
  readonly execution: DeviceExecution | null;
  readonly stale?: boolean;
}

export interface HostEffectContext {
  readonly taskId: string;
  readonly input: DeviceInput;
  readonly meta: HostInputMeta;
  readonly execution: DeviceExecution | null;
  readonly decision: DeviceDecision;
  readonly enqueue: (input: DeviceInput, meta?: HostInputMeta) => void;
}

export interface HostEffectResult {
  /** Completion input appended at the mailbox tail after a barrier settles. */
  readonly completion?: { readonly input: DeviceInput; readonly meta?: HostInputMeta };
  /** Stops executing remaining effects in this decision (e.g. commit failed before release_workspace). */
  readonly abortRemainingEffects?: boolean;
}

/**
 * An effect handler may finish synchronously (preserving atomic groups for
 * `dispatchSync`) or return a Promise (a barrier). Barrier completions always
 * enqueue at the TAIL of the task's mailbox.
 */
export type HostEffectHandler = (
  effect: DeviceEffect,
  context: HostEffectContext,
) => void | HostEffectResult | Promise<void | HostEffectResult>;

interface QueuedInput {
  readonly taskId: string;
  readonly input: DeviceInput;
  readonly meta: HostInputMeta;
  readonly resolve: (result: HostDispatchResult) => void;
  readonly reject: (error: unknown) => void;
}

interface Mailbox {
  readonly queue: QueuedInput[];
  draining: boolean;
}

interface AppliedInput {
  readonly result: HostDispatchResult;
  readonly pending?: Promise<void>;
}

const MAX_ARCHIVED_TASKS = 128;

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof (value as { then?: unknown } | undefined)?.then === 'function';
}

function appendBounded<T>(list: T[], item: T, cap: number): void {
  list.push(item);
  if (list.length > cap) list.splice(0, list.length - cap);
}

/**
 * Per-TaskRunner `decideDevice` host. One instance per runner, held by the
 * module WeakMap; internal to `@byok-sdk/client` and never publicly exported.
 */
export class TaskRunnerHost {
  private acceptingOffers = true;
  private shutdownState: { readonly phase: 'draining' | 'complete'; readonly reason?: string } | undefined;
  private readonly finishedIds: string[] = [];
  private readonly finishedSet = new Set<string>();
  private readonly pendingCancelledEntries: PendingCancelEntry[] = [];
  private readonly executions = new Map<string, DeviceExecution>();
  private readonly archived = new Map<string, DeviceExecution>();
  private readonly mailboxes = new Map<string, Mailbox>();
  private readonly offers = new Map<string, HostOfferContext>();
  private readonly approvalRequests = new Map<string, HostApprovalRequest>();
  private readonly terminalIntents = new Map<string, HostTerminalIntent>();
  private readonly messageCompletions = new Map<string, HostMessageCompletion>();
  private readonly handlers = new Map<DeviceEffect['kind'], HostEffectHandler>();
  private generation = 0;

  constructor(_runner: TaskRunner) {}

  /* ------------------------- runner-level state -------------------------- */

  runnerSnapshot(): RunnerSnapshot {
    return Object.freeze({
      acceptingOffers: this.acceptingOffers,
      ...(this.shutdownState === undefined ? {} : { shutdown: this.shutdownState }),
      finished: [...this.finishedIds],
      pendingCancelled: [...this.pendingCancelledEntries],
    });
  }

  stopAcceptingOffers(): boolean {
    if (!this.acceptingOffers) return false;
    this.acceptingOffers = false;
    return true;
  }

  beginShutdownDrain(reason?: string): void {
    this.acceptingOffers = false;
    this.shutdownState = Object.freeze({ phase: 'draining', ...(reason === undefined ? {} : { reason }) });
  }

  completeShutdown(): void {
    this.acceptingOffers = false;
    this.shutdownState = Object.freeze({
      phase: 'complete',
      ...(this.shutdownState?.reason === undefined ? {} : { reason: this.shutdownState.reason }),
    });
  }

  offerSettled(taskId: string): boolean {
    return this.finishedSet.has(taskId);
  }

  markFinished(taskId: string): void {
    if (this.finishedSet.has(taskId)) return;
    this.finishedIds.push(taskId);
    this.finishedSet.add(taskId);
    while (this.finishedIds.length > MAX_TRACKED_TASK_IDS) {
      const evicted = this.finishedIds.shift();
      if (evicted !== undefined) this.finishedSet.delete(evicted);
    }
  }

  recordPendingCancel(taskId: string, reason: string | undefined, atMs = Date.now()): void {
    const existingIndex = this.pendingCancelledEntries.findIndex(entry => entry.taskId === taskId);
    if (existingIndex !== -1) this.pendingCancelledEntries.splice(existingIndex, 1);
    appendBounded(
      this.pendingCancelledEntries,
      Object.freeze({ taskId, atMs, ...(reason === undefined ? {} : { reason }) }),
      MAX_TRACKED_TASK_IDS,
    );
  }

  consumePendingCancel(taskId: string): PendingCancelEntry | undefined {
    const index = this.pendingCancelledEntries.findIndex(entry => entry.taskId === taskId);
    if (index === -1) return undefined;
    return this.pendingCancelledEntries.splice(index, 1)[0];
  }

  peekPendingCancel(taskId: string): PendingCancelEntry | undefined {
    return this.pendingCancelledEntries.find(entry => entry.taskId === taskId);
  }

  /* ----------------------- per-execution inspection ---------------------- */

  current(taskId: string): DeviceExecution | undefined {
    return this.executions.get(taskId);
  }

  archivedTask(taskId: string): DeviceExecution | undefined {
    return this.archived.get(taskId);
  }

  offerContext(taskId: string): HostOfferContext | undefined {
    return this.offers.get(taskId);
  }

  /** Registers an effect handler for one `DeviceEffect` kind; returns unregister fn. */
  registerHandler(kind: DeviceEffect['kind'], handler: HostEffectHandler): () => void {
    this.handlers.set(kind, handler);
    return () => {
      if (this.handlers.get(kind) === handler) this.handlers.delete(kind);
    };
  }

  /**
   * Starts a new offer for `taskId` with a fresh generation. Any retained
   * execution from an earlier ordinary decline is archived first so
   * `decideDevice(null, { kind: 'offer', offer })` sees a fresh execution.
   */
  beginOffer(
    taskId: string,
    options: {
      readonly stage?: string;
      readonly strict?: boolean;
      readonly sendDecline?: HostOfferContext['sendDecline'];
    } = {},
  ): HostOfferContext {
    const previous = this.executions.get(taskId);
    if (previous !== undefined) this.archive(taskId, previous);
    this.executions.delete(taskId);
    this.generation += 1;
    const context: HostOfferContext = {
      generation: this.generation,
      stage: options.stage ?? 'receive',
      ...(options.strict === undefined ? {} : { strict: options.strict }),
      ...(options.sendDecline === undefined ? {} : { sendDecline: options.sendDecline }),
    };
    this.offers.set(taskId, context);
    return context;
  }

  setStage(taskId: string, stage: string): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.stage = stage;
  }

  setAgentRef(taskId: string, agentRef: unknown): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.agentRef = agentRef;
  }

  setRuntimeUnavailable(taskId: string, runtimeUnavailable: unknown): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.runtimeUnavailable = runtimeUnavailable;
  }

  setDeclineCode(taskId: string, code: TaskDeclineCode | undefined): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.declineCode = code;
  }

  setSendClaim(taskId: string, sendClaim: HostOfferContext['sendClaim']): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.sendClaim = sendClaim;
  }

  setSendStart(taskId: string, sendStart: HostOfferContext['sendStart']): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.sendStart = sendStart;
  }

  setSendClaimedTerminal(taskId: string, sendClaimedTerminal: HostOfferContext['sendClaimedTerminal']): void {
    const context = this.offers.get(taskId);
    if (context !== undefined) context.sendClaimedTerminal = sendClaimedTerminal;
  }

  /* ------------------------- approval side table ------------------------- */

  beginApprovalRequest(request: HostApprovalRequest): void {
    this.approvalRequests.set(request.approvalId, request);
  }

  approvalRequest(approvalId: string): HostApprovalRequest | undefined {
    return this.approvalRequests.get(approvalId);
  }

  approvalRequestsForTask(taskId: string): HostApprovalRequest[] {
    const matches: HostApprovalRequest[] = [];
    for (const request of this.approvalRequests.values()) {
      if (request.taskId === taskId) matches.push(request);
    }
    return matches;
  }

  setApprovalTimer(approvalId: string, timer: ReturnType<typeof setTimeout>): void {
    const request = this.approvalRequests.get(approvalId);
    if (request !== undefined) request.timer = timer;
  }

  clearApprovalTimer(approvalId: string | undefined): void {
    if (approvalId === undefined) return;
    const request = this.approvalRequests.get(approvalId);
    if (request?.timer === undefined) return;
    clearTimeout(request.timer);
    request.timer = undefined;
  }

  /** Settles one request exactly once; removes timer and abort listener first. */
  settleApprovalRequest(approvalId: string, outcome: { readonly approved: boolean; readonly reason?: string }): boolean {
    const request = this.approvalRequests.get(approvalId);
    if (request === undefined) return false;
    request.detach?.();
    if (request.timer !== undefined) clearTimeout(request.timer);
    this.approvalRequests.delete(approvalId);
    request.resolve(outcome);
    return true;
  }

  /**
   * Drains all waiting approval requests for `taskId` fail-closed: queued
   * requests first (so no queued approval is ever sent to the Host), then
   * `approvals[0]`.
   */
  drainTaskApprovals(
    taskId: string,
    onPendingResolve?: (approvalId: string, reason: string) => void,
  ): void {
    const requests = this.approvalRequestsForTask(taskId);
    const queued = requests.filter(request => request.dispatched !== true);
    const dispatched = requests.filter(request => request.dispatched === true);
    for (const request of queued) {
      this.settleApprovalRequest(request.approvalId, {
        approved: false,
        reason: `task ${taskId} finished before this queued approval request could be dispatched`,
      });
    }
    for (const request of dispatched) {
      const reason = `task ${taskId} finished`;
      this.settleApprovalRequest(request.approvalId, { approved: false, reason });
      onPendingResolve?.(request.approvalId, reason);
    }
  }

  /* ------------------------- terminal side table ------------------------- */

  beginTerminalIntent(
    taskId: string,
    plan: HostTerminalPlan,
  ): { readonly intent: HostTerminalIntent; readonly receipt: Promise<boolean>; readonly winner: boolean } {
    const existing = this.terminalIntents.get(taskId);
    if (existing !== undefined) {
      if (!existing.settled && existing.receipt !== undefined) {
        return { intent: existing, receipt: existing.receipt, winner: false };
      }
      existing.receipt = this.newTerminalReceipt(existing);
      return { intent: existing, receipt: existing.receipt, winner: false };
    }
    const intent: HostTerminalIntent = { taskId, token: randomUUID(), plan, settled: false };
    this.terminalIntents.set(taskId, intent);
    intent.receipt = this.newTerminalReceipt(intent);
    return { intent, receipt: intent.receipt, winner: true };
  }

  terminalIntent(taskId: string): HostTerminalIntent | undefined {
    return this.terminalIntents.get(taskId);
  }

  terminalReceipt(taskId: string): Promise<boolean> | undefined {
    return this.terminalIntents.get(taskId)?.receipt;
  }

  terminalSettled(taskId: string): boolean | undefined {
    return this.terminalIntents.get(taskId)?.settled;
  }

  retryTerminal(taskId: string): Promise<boolean> | undefined {
    const intent = this.terminalIntents.get(taskId);
    if (intent === undefined) return undefined;
    if (!intent.settled && intent.receipt !== undefined) return intent.receipt;
    intent.receipt = this.newTerminalReceipt(intent);
    return intent.receipt;
  }

  settleTerminal(taskId: string, ok: boolean): void {
    const intent = this.terminalIntents.get(taskId);
    if (intent === undefined || intent.settled) return;
    intent.settled = true;
    const settle = intent.settle;
    intent.settle = undefined;
    intent.reject = undefined;
    settle?.(ok);
  }

  rejectTerminal(taskId: string, error: unknown): boolean {
    const intent = this.terminalIntents.get(taskId);
    if (intent === undefined || intent.settled) return false;
    intent.settled = true;
    const reject = intent.reject;
    intent.settle = undefined;
    intent.reject = undefined;
    reject?.(error);
    return true;
  }

  private newTerminalReceipt(intent: HostTerminalIntent): Promise<boolean> {
    intent.settled = false;
    intent.finishOk = undefined;
    return new Promise<boolean>((resolve, reject) => {
      intent.settle = resolve;
      intent.reject = reject;
    });
  }

  /* ----------------------- message completion gate ----------------------- */

  setMessageCompletion(taskId: string, completion: HostMessageCompletion): void {
    this.messageCompletions.set(taskId, completion);
  }

  peekMessageCompletion(taskId: string): HostMessageCompletion | undefined {
    return this.messageCompletions.get(taskId);
  }

  clearMessageCompletion(taskId: string): HostMessageCompletion | undefined {
    const completion = this.messageCompletions.get(taskId);
    this.messageCompletions.delete(taskId);
    return completion;
  }

  /* ----------------------- task/offer cleanup ---------------------------- */

  /**
   * Ends an offer that never became an active task. Ordinary pre-claim declines
   * stay out of `finished` so redeliveries can retry; claimed failures/cancels
   * are marked finished so redeliveries are idempotently dropped.
   */
  endOffer(taskId: string): void {
    const execution = this.executions.get(taskId);
    const offer = this.offers.get(taskId);
    if (execution !== undefined) {
      this.archive(taskId, execution);
      const report = executionReport(execution);
      const wasClaimed = (execution.phase.phase === 'ending' && execution.phase.executor !== null)
        || execution.phase.phase === 'claiming'
        || execution.phase.phase === 'starting'
        || execution.phase.phase === 'running'
        || (execution.phase.phase === 'ended' && report?.kind !== 'declined');
      if (wasClaimed || offer?.strict === true) this.markFinished(taskId);
    }
    this.executions.delete(taskId);
    this.offers.delete(taskId);
    this.mailboxes.delete(taskId);
    this.dropApprovals(taskId, 'task is not currently active on this device');
    this.terminalIntents.delete(taskId);
    this.messageCompletions.delete(taskId);
  }

  /** Terminal cleanup after a claimed task finishes. */
  endTask(taskId: string, markSettled = true): void {
    const execution = this.executions.get(taskId);
    if (execution !== undefined) this.archive(taskId, execution);
    if (markSettled) this.markFinished(taskId);
    this.executions.delete(taskId);
    this.offers.delete(taskId);
    this.mailboxes.delete(taskId);
    this.dropApprovals(taskId, 'task is not currently active on this device');
    this.terminalIntents.delete(taskId);
    this.messageCompletions.delete(taskId);
  }

  /** Whether a barrier or atomic group currently owns this task's mailbox. */
  isDraining(taskId: string): boolean {
    return this.mailboxes.get(taskId)?.draining === true;
  }

  /* ----------------------- decideDevice dispatch ------------------------- */

  /**
   * Dispatches one `DeviceInput` through `taskId`'s strict-FIFO mailbox.
   * Same-task inputs reduce in enqueue order; barrier completions land at the
   * mailbox tail.
   */
  dispatch(taskId: string, input: DeviceInput, meta: HostInputMeta = {}): Promise<HostDispatchResult> {
    const mailbox = this.mailboxFor(taskId);
    const normalized = this.normalizeMeta(taskId, meta);
    return new Promise<HostDispatchResult>((resolve, reject) => {
      mailbox.queue.push({ taskId, input, meta: normalized, resolve, reject });
      this.drain(mailbox);
    });
  }

  /**
   * Dispatches an input whose rejection fails that task's open terminal receipt
   * instead of being dropped.
   */
  dispatchOrReject(
    taskId: string,
    input: DeviceInput,
    meta: HostInputMeta = {},
  ): Promise<HostDispatchResult | undefined> {
    return this.dispatch(taskId, input, meta).catch((error: unknown) => {
      if (!this.rejectTerminal(taskId, error)) {
        console.error('[byok/client] TaskRunnerHost dispatch failed with no open terminal receipt', error);
      }
      return undefined;
    });
  }

  /**
   * Synchronous dispatch for atomic-only transitions (offer/admission/claim).
   * Throws if the task mailbox is behind an in-flight barrier or produces one.
   */
  dispatchSync(taskId: string, input: DeviceInput, meta: HostInputMeta = {}): HostDispatchResult {
    const mailbox = this.mailboxFor(taskId);
    if (mailbox.draining) {
      throw new Error('TaskRunnerHost: synchronous dispatch cannot queue behind an in-flight barrier');
    }
    mailbox.draining = true;
    let result: HostDispatchResult | undefined;
    try {
      const applied = this.applyInput(taskId, input, this.normalizeMeta(taskId, meta), mailbox);
      if (applied.pending !== undefined) {
        throw new Error('TaskRunnerHost: synchronous dispatch produced a barrier effect');
      }
      result = applied.result;
    } finally {
      mailbox.draining = false;
      if (mailbox.queue.length > 0) {
        try {
          this.drain(mailbox);
        } catch (drainError) {
          console.error('[byok/client] TaskRunnerHost drain failed on unwind', drainError);
        }
      }
    }
    if (result === undefined) throw new Error('TaskRunnerHost: synchronous dispatch produced no result');
    return result;
  }

  /**
   * Enqueues an arbitrary async step inside the task's strict-FIFO mailbox
   * (used for commit-only retries when the terminal was already sent and the
   * worker already closed).
   */
  runInMailbox<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    const mailbox = this.mailboxFor(taskId);
    return new Promise<T>((resolve, reject) => {
      const run = (): void => {
        mailbox.draining = true;
        void fn().then(
          (value) => {
            resolve(value);
            mailbox.draining = false;
            this.drain(mailbox);
          },
          (error) => {
            reject(error);
            mailbox.draining = false;
            this.drain(mailbox);
          },
        );
      };
      if (!mailbox.draining && mailbox.queue.length === 0) {
        run();
        return;
      }
      // Queue a sentinel waiter behind existing mailbox items.
      const dummy: DeviceInput = { kind: 'report_answered' };
      mailbox.queue.push({
        taskId,
        input: dummy,
        meta: { __custom: run } as HostInputMeta,
        resolve: () => undefined,
        reject: () => undefined,
      });
      this.drain(mailbox);
    });
  }

  /** Runs pure `decideDevice(reconstructed, { kind: 'recover' })` for startup recovery. */
  static decideRecovery(execution: DeviceExecution): DeviceDecision {
    return decideDevice(execution, { kind: 'recover' });
  }

  private mailboxFor(taskId: string): Mailbox {
    let mailbox = this.mailboxes.get(taskId);
    if (mailbox === undefined) {
      mailbox = { queue: [], draining: false };
      this.mailboxes.set(taskId, mailbox);
    }
    return mailbox;
  }

  private normalizeMeta(taskId: string, meta: HostInputMeta): HostInputMeta {
    const context = this.offers.get(taskId);
    const generation = meta.generation ?? context?.generation;
    return Object.freeze({
      ...meta,
      atMs: meta.atMs ?? Date.now(),
      ...(generation === undefined ? {} : { generation }),
    });
  }

  private drain(mailbox: Mailbox): void {
    if (mailbox.draining) return;
    mailbox.draining = true;
    while (mailbox.queue.length > 0) {
      const queued = mailbox.queue[0]!;
      const custom = (queued.meta as HostInputMeta & { readonly __custom?: () => void }).__custom;
      if (custom !== undefined) {
        mailbox.queue.shift();
        mailbox.draining = false;
        custom();
        return;
      }
      let applied: AppliedInput;
      try {
        applied = this.applyInput(queued.taskId, queued.input, queued.meta, mailbox);
      } catch (error) {
        mailbox.queue.shift();
        queued.reject(error);
        continue;
      }
      if (applied.pending === undefined) {
        mailbox.queue.shift();
        queued.resolve(applied.result);
        continue;
      }
      mailbox.queue.shift();
      void applied.pending.then(
        () => {
          queued.resolve({
            ...applied.result,
            execution: this.executions.get(queued.taskId) ?? null,
          });
          mailbox.draining = false;
          this.drain(mailbox);
        },
        (error) => {
          queued.reject(error);
          mailbox.draining = false;
          this.drain(mailbox);
        },
      );
      return;
    }
    mailbox.draining = false;
  }

  private enqueueCompletion(mailbox: Mailbox, taskId: string, input: DeviceInput, meta: HostInputMeta = {}): void {
    const normalized = this.normalizeMeta(taskId, meta);
    mailbox.queue.push({
      taskId,
      input,
      meta: normalized,
      resolve: () => undefined,
      reject: (error) => {
        if (!this.rejectTerminal(taskId, error)) {
          console.error('[byok/client] TaskRunnerHost completion input failed', error);
        }
      },
    });
  }

  private applyInput(taskId: string, input: DeviceInput, meta: HostInputMeta, mailbox: Mailbox): AppliedInput {
    const offer = this.offers.get(taskId);
    if (meta.generation !== undefined && offer !== undefined && offer.generation !== meta.generation) {
      return {
        result: {
          decision: { decision: 'keep', effects: [] },
          execution: this.executions.get(taskId) ?? null,
          stale: true,
        },
      };
    }
    if (offer !== undefined) {
      if (meta.cancelReason !== undefined) offer.cancelReason = meta.cancelReason;
      if (meta.declineCode !== undefined) offer.declineCode = meta.declineCode;
      if (meta.strict !== undefined) offer.strict = meta.strict;
    }

    const current = this.executions.get(taskId) ?? null;
    const decision = decideDevice(current, input);

    if (decision.decision === 'commit') {
      if (decision.effects[0]?.kind !== 'persist') {
        throw new Error(`decideDevice commit for ${taskId} did not emit persist first`);
      }
      const commitNext = (): void => {
        this.executions.set(taskId, decision.next);
        if (decision.next.phase.phase === 'ended') {
          this.archive(taskId, decision.next);
          const report = executionReport(decision.next);
          if (report?.kind !== 'declined') this.markFinished(taskId);
        }
      };
      // Enforce Persist-first: run effects[0] (`persist`) before committing in-memory
      // execution state so a throwing or rejecting persist leaves `current` intact.
      const persistOutcome = this.runSingleEffect(
        decision.effects[0],
        taskId,
        input,
        meta,
        decision.next,
        decision,
        mailbox,
      );
      if (persistOutcome !== undefined && isPromise(persistOutcome)) {
        const result: HostDispatchResult = { decision, execution: current };
        const pending = persistOutcome.then((resolved) => {
          commitNext();
          if (resolved?.completion !== undefined) {
            this.enqueueCompletion(mailbox, taskId, resolved.completion.input, resolved.completion.meta);
          }
          if (resolved?.abortRemainingEffects === true) return undefined;
          return this.executeEffects(decision.effects, 1, taskId, input, meta, decision.next, decision, mailbox);
        });
        return { result, pending };
      }
      commitNext();
      if (persistOutcome?.completion !== undefined) {
        this.enqueueCompletion(mailbox, taskId, persistOutcome.completion.input, persistOutcome.completion.meta);
      }
      const result: HostDispatchResult = { decision, execution: decision.next };
      if (persistOutcome?.abortRemainingEffects === true) return { result };
      const pending = this.executeEffects(decision.effects, 1, taskId, input, meta, decision.next, decision, mailbox);
      return { result, ...(pending === undefined ? {} : { pending }) };
    }

    if (input.kind === 'cancel' && current === null && decision.decision === 'refuse' && decision.cause === 'Unknown') {
      // Pre-offer wire cancel: remember in bounded pendingCancelled for checkpoint 1.
      this.recordPendingCancel(taskId, meta.cancelReason, meta.atMs);
    }

    const execution = this.executions.get(taskId) ?? null;
    const result: HostDispatchResult = { decision, execution };
    const pending = this.executeEffects(decision.effects, 0, taskId, input, meta, execution, decision, mailbox);
    return { result, ...(pending === undefined ? {} : { pending }) };
  }

  private executeEffects(
    effects: readonly DeviceEffect[],
    startIndex: number,
    taskId: string,
    input: DeviceInput,
    meta: HostInputMeta,
    execution: DeviceExecution | null,
    decision: DeviceDecision,
    mailbox: Mailbox,
  ): Promise<void> | undefined {
    for (let index = startIndex; index < effects.length; index += 1) {
      const effect = effects[index]!;
      const outcome = this.runSingleEffect(effect, taskId, input, meta, execution, decision, mailbox);
      if (outcome === undefined) continue;
      if (isPromise(outcome)) {
        return outcome.then((resolved) => {
          if (resolved?.completion !== undefined) {
            this.enqueueCompletion(mailbox, taskId, resolved.completion.input, resolved.completion.meta);
          }
          if (resolved?.abortRemainingEffects === true) return undefined;
          const rest = this.executeEffects(effects, index + 1, taskId, input, meta, execution, decision, mailbox);
          return rest;
        });
      }
      if (outcome.completion !== undefined) {
        this.enqueueCompletion(mailbox, taskId, outcome.completion.input, outcome.completion.meta);
      }
      if (outcome.abortRemainingEffects === true) return undefined;
    }
    return undefined;
  }

  private runSingleEffect(
    effect: DeviceEffect,
    taskId: string,
    input: DeviceInput,
    meta: HostInputMeta,
    execution: DeviceExecution | null,
    decision: DeviceDecision,
    mailbox: Mailbox,
  ): void | HostEffectResult | Promise<void | HostEffectResult> {
    const context: HostEffectContext = {
      taskId,
      input,
      meta,
      execution,
      decision,
      enqueue: (nextInput, nextMeta) => {
        this.enqueueCompletion(mailbox, taskId, nextInput, nextMeta);
        if (!mailbox.draining) this.drain(mailbox);
      },
    };

    if (effect.kind === 'send') {
      const offer = this.offers.get(taskId);
      if (effect.message.kind === 'claim' && offer?.sendClaim !== undefined) {
        offer.sendClaim(effect.message.executor, offer);
        return undefined;
      }
      if (effect.message.kind === 'start' && offer?.sendStart !== undefined) {
        offer.sendStart(offer);
        return undefined;
      }
      if (effect.message.kind === 'settle') {
        if (meta.suppressWireSettle === true) return undefined;
        const report = effect.message.report;
        if (report.kind === 'declined' && offer?.sendDecline !== undefined) {
          offer.sendDecline({
            reason: report.reason,
            retryable: report.retryable,
            ...(offer.declineCode === undefined ? {} : { code: offer.declineCode }),
          }, offer);
          return undefined;
        }
        if (effect.message.executor === null && report.kind === 'cancelled' && offer?.sendDecline !== undefined) {
          offer.sendDecline({
            reason: cancelledBeforeClaimReason(offer.cancelReason),
            retryable: false,
          }, offer);
          return undefined;
        }
        if (effect.message.executor !== null && this.terminalIntents.get(taskId) === undefined && offer?.sendClaimedTerminal !== undefined) {
          offer.sendClaimedTerminal(report, offer);
          return undefined;
        }
      }
    }

    const handler = this.handlers.get(effect.kind);
    if (handler === undefined) return undefined;
    return handler(effect, context);
  }

  private dropApprovals(taskId: string, reason: string): void {
    for (const [approvalId, request] of this.approvalRequests) {
      if (request.taskId !== taskId) continue;
      request.detach?.();
      if (request.timer !== undefined) clearTimeout(request.timer);
      this.approvalRequests.delete(approvalId);
      request.resolve({ approved: false, reason });
    }
  }

  private archive(taskId: string, execution: DeviceExecution): void {
    this.archived.delete(taskId);
    this.archived.set(taskId, execution);
    if (this.archived.size > MAX_ARCHIVED_TASKS) {
      const oldest = this.archived.keys().next().value;
      if (oldest !== undefined) this.archived.delete(oldest);
    }
  }
}

/** Helper to construct a pure `DeviceOffer` from task metadata. */
export function createDeviceOffer(
  attempt: string,
  options: { readonly agent?: string; readonly sealsInput?: boolean; readonly sealsOutput?: boolean } = {},
): DeviceOffer {
  return Object.freeze({
    attempt,
    agent: options.agent ?? 'agent',
    sealsInput: options.sealsInput === true,
    sealsOutput: options.sealsOutput === true,
  });
}

const hosts = new WeakMap<TaskRunner, TaskRunnerHost>();

/** The one `TaskRunnerHost` for a runner. */
export function hostFor(runner: TaskRunner): TaskRunnerHost {
  let host = hosts.get(runner);
  if (host === undefined) {
    host = new TaskRunnerHost(runner);
    hosts.set(runner, host);
  }
  return host;
}

/** Test seam: drops the host so a WeakMap entry cannot outlive a fixture. */
export function forgetHost(runner: TaskRunner): void {
  hosts.delete(runner);
}
