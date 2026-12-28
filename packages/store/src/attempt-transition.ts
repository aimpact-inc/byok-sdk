/**
 * Single store-layer bridge between persisted task-attempt rows (+ terminal
 * receipts) and the pure `@byok-sdk/core` attempt kernel (`decideAttempt`).
 *
 * Lives under `cloud.store` and imports only `@byok-sdk/core` and store-layer
 * modules (zero `@byok-sdk/protocol` or `cloud.host` imports) so both SQLite
 * (`server.store`) and Postgres (`cloud-dataplane.store`) execute the exact
 * same read-decide-write mapping inside one database transaction.
 */
import {
  type AgentId,
  type Attempt,
  type AttemptId,
  type Executor,
  type InstallationId,
  type Report,
} from '@byok-sdk/kernel';
import { type Command, type Phase, type Refusal, decide } from '@byok-sdk/kernel/attempt';
import {
  canonicalReportJson,
  terminalReceiptKey,
  type ParsedTerminalReceipt,
  type TerminalReceiptParser,
} from './attempt-report.js';
import { isTaskRedactionTombstone } from './task-redaction.js';
import type { TaskAttempt, TaskAttemptStatus } from './stores/ports.js';

export {
  canonicalReportJson,
  terminalReceiptKey,
  type ParsedTerminalReceipt,
  type TerminalReceiptParser,
};

export interface DecideStoredAttemptOptions {
  readonly installationTerminalCause?: string;
  /**
   * Authoritative wire-layer validator for terminal receipt bodies (supplied by
   * `cloud.host` so `store` never imports `@byok-sdk/protocol`). Required
   * whenever a non-tombstone stored receipt or a proposed `settle` body is
   * validated; omitting it fails closed.
   */
  readonly parseTerminalReceipt?: TerminalReceiptParser;
  /**
   * Proposed canonical terminal envelope body for a `settle` command. Verified
   * through `parseTerminalReceipt` against `command.report`, `command.executor`,
   * and `installationTerminalCause` before deciding or writing.
   */
  readonly proposedTerminalReceiptBody?: string;
  /** SHA-256 digest of the proposed canonical terminal envelope JSON body. */
  readonly terminalBodySha256?: string;
  /** SHA-256 digest of `canonicalReportJson(command.report)`. */
  readonly reportSha256?: string;
}

/** A command as the task rows name its parties: a device ID and a harness ID. */
export type StoredAttemptCommand =
  | { readonly type: 'claim'; readonly by: string; readonly executor: string }
  | { readonly type: 'start'; readonly by: string }
  | { readonly type: 'settle'; readonly by: string; readonly executor: string | null; readonly report: Report }
  | Extract<Command, { readonly type: 'cancel' | 'retire' }>;

function kernelCommand(command: StoredAttemptCommand): Command {
  switch (command.type) {
    case 'claim':
      return { type: 'claim', by: command.by as InstallationId, executor: command.executor as Executor };
    case 'start':
      return { type: 'start', by: command.by as InstallationId };
    case 'settle':
      return {
        type: 'settle',
        by: command.by as InstallationId,
        executor: command.executor === null ? null : command.executor as Executor,
        report: command.report,
      };
    case 'cancel':
    case 'retire':
      return command;
  }
}

export type StoredRecordStatusDecision =
  | {
      readonly decision: 'commit';
      readonly status: TaskAttemptStatus;
      readonly terminalCause: string | null;
      readonly settlementKind: 'installation' | 'host' | 'retired' | null;
    }
  | { readonly decision: 'noop' };

export type StoredAttemptDecision =
  | {
      readonly decision: 'commit';
      readonly next: Attempt;
      readonly status: TaskAttemptStatus;
      readonly terminalCause: string | null;
      readonly settlementKind: 'installation' | 'host' | 'retired' | null;
    }
  | { readonly decision: 'replay'; readonly redacted?: true }
  | { readonly decision: 'refuse'; readonly refusal: Refusal }
  | { readonly decision: 'corrupt_receipt' };

function settledRowStatus(phase: Extract<Phase, { readonly phase: 'settled' }>): TaskAttemptStatus {
  const { settlement } = phase;
  switch (settlement.by) {
    case 'host':
    case 'retired':
      return 'cancelled';
    case 'installation':
      switch (settlement.report.kind) {
        case 'completed':
          return 'complete';
        case 'failed':
        case 'declined':
        case 'interrupted':
          return 'failed';
        case 'cancelled':
          return 'cancelled';
      }
  }
}

function rowStatusForPhase(phase: Phase): TaskAttemptStatus {
  switch (phase.phase) {
    case 'offered':
      return 'offered';
    case 'claimed':
      return 'claimed';
    case 'running':
      return 'running';
    case 'cancelling':
      return 'cancel_requested';
    case 'settled':
      return settledRowStatus(phase);
  }
}

function isReceiptlessInstallationTerminal(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
): boolean {
  if (attempt.cancellation !== undefined || terminalReceiptBody !== undefined) return false;
  return (
    attempt.status === 'complete' ||
    attempt.status === 'failed' ||
    (attempt.status === 'cancelled' && attempt.terminalCause === undefined)
  );
}

function decideReceiptlessInstallationTerminal(
  attempt: TaskAttempt,
  command: StoredAttemptCommand,
): StoredAttemptDecision {
  switch (command.type) {
    case 'retire':
      return { decision: 'replay' };
    case 'cancel':
      return { decision: 'refuse', refusal: 'AlreadySettled' };
    case 'claim':
    case 'start':
      if (command.by !== attempt.deviceId) return { decision: 'refuse', refusal: 'WrongInstallation' };
      return { decision: 'refuse', refusal: 'AlreadySettled' };
    case 'settle':
      if (command.by !== attempt.deviceId) return { decision: 'refuse', refusal: 'WrongInstallation' };
      // A terminal installation row with no persisted terminal receipt has no
      // verifiable winning report: fail closed rather than fabricating one or
      // acknowledging `accepted` without durable receipt evidence.
      return { decision: 'corrupt_receipt' };
  }
}

/**
 * A task row keeps the IDs that it was stored with, and this does not check them again. A check here
 * could refuse the end of a stored task, and with it the revocation of its device.
 */
function storedIds(attempt: TaskAttempt): Pick<Attempt, 'id' | 'installation' | 'agent'> {
  return {
    id: attempt.taskId as AttemptId,
    installation: attempt.deviceId as InstallationId,
    agent: attempt.agentRef.agentId as AgentId,
  };
}

function claimedBy(attempt: TaskAttempt): Executor | null {
  return attempt.claimedExecutor === undefined ? null : attempt.claimedExecutor.id as Executor;
}

function reconstructPhase(
  attempt: TaskAttempt,
  report: Report | undefined,
): Phase {
  const executor = claimedBy(attempt);
  if (attempt.cancellation !== undefined) {
    const reason = attempt.cancellation.reason ?? '';
    if (report !== undefined) {
      return {
        phase: 'settled',
        settlement: { by: 'host', executor, reason, closed_by: { report } },
      };
    }
    if (attempt.terminalCause !== undefined) {
      return {
        phase: 'settled',
        settlement: { by: 'host', executor, reason, closed_by: { retirement: { cause: attempt.terminalCause } } },
      };
    }
    // Both current `cancel_requested` rows and pre-D1 unclaimed Host-cancelled
    // rows (`status: 'cancelled'`, `terminalCause: undefined`, no receipt) have
    // no device closing yet: reconstructing `cancelling` preserves the Host
    // outcome and `terminalAt` while admitting the first valid device terminal
    // receipt atomically.
    return { phase: 'cancelling', executor, reason };
  }

  if (report !== undefined) {
    return {
      phase: 'settled',
      settlement: { by: 'installation', executor, report },
    };
  }

  switch (attempt.status) {
    case 'offered':
      // An inconsistent `offered` row that already carries ownership + executor
      // must never be treated as unclaimed or have its owner/executor overwritten.
      if (attempt.ownerDeviceId !== undefined && executor !== null) {
        return { phase: 'claimed', executor };
      }
      return { phase: 'offered' };
    case 'claimed':
      return executor === null ? { phase: 'offered' } : { phase: 'claimed', executor };
    case 'running':
      return executor === null ? { phase: 'offered' } : { phase: 'running', executor };
    case 'cancel_requested':
      // Only a durable cancellation marker (`attempt.cancellation !== undefined`,
      // handled above) authorizes `cancelling`. A markerless `cancel_requested`
      // row falls back to its real claim state so the first `cancelTask` commits
      // the marker and `task.cancel` mailbox delivery atomically.
      return executor === null ? { phase: 'offered' } : { phase: 'claimed', executor };
    case 'cancelled':
      return {
        phase: 'settled',
        settlement: { by: 'retired', cause: attempt.terminalCause ?? '' },
      };
    case 'complete':
    case 'failed':
      throw new Error(`Receipt-less ${attempt.status} attempt must be handled before phase reconstruction.`);
  }
}

function matchesRedactedReportType(tombstoneType: unknown, report: Report): boolean {
  switch (report.kind) {
    case 'completed':
      return tombstoneType === 'task.complete';
    case 'failed':
    case 'interrupted':
      return tombstoneType === 'task.fail';
    case 'declined':
      return tombstoneType === 'task.decline';
    case 'cancelled':
      return tombstoneType === 'task.cancelled';
  }
}

function decideRedactedAttempt(
  attempt: TaskAttempt,
  tombstoneBody: string,
  command: StoredAttemptCommand,
  options?: DecideStoredAttemptOptions,
): StoredAttemptDecision {
  let tombstone: {
    readonly absent?: unknown;
    readonly type?: unknown;
    readonly sha256?: unknown;
    readonly reportSha256?: unknown;
  } | undefined;
  try {
    const parsed = JSON.parse(tombstoneBody);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      tombstone = parsed as typeof tombstone;
    }
  } catch {
    tombstone = undefined;
  }

  switch (command.type) {
    case 'retire':
      return { decision: 'replay' };
    case 'cancel':
      return attempt.cancellation !== undefined
        ? { decision: 'replay' }
        : { decision: 'refuse', refusal: 'AlreadySettled' };
    case 'claim':
    case 'start':
      if (command.by !== attempt.deviceId) return { decision: 'refuse', refusal: 'WrongInstallation' };
      return { decision: 'refuse', refusal: 'AlreadySettled' };
    case 'settle': {
      if (command.by !== attempt.deviceId) return { decision: 'refuse', refusal: 'WrongInstallation' };
      if (tombstone === undefined || tombstone.absent === true) {
        return { decision: 'refuse', refusal: 'AlreadySettled' };
      }
      if (!matchesRedactedReportType(tombstone.type, command.report)) {
        return { decision: 'refuse', refusal: 'AlreadySettled' };
      }
      if (typeof tombstone.reportSha256 === 'string' && tombstone.reportSha256.length > 0) {
        if (options?.reportSha256 !== tombstone.reportSha256) {
          return { decision: 'refuse', refusal: 'AlreadySettled' };
        }
      } else if (typeof tombstone.sha256 === 'string' && tombstone.sha256.length > 0) {
        if (options?.terminalBodySha256 !== tombstone.sha256) {
          return { decision: 'refuse', refusal: 'AlreadySettled' };
        }
      } else {
        return { decision: 'refuse', refusal: 'AlreadySettled' };
      }
      const holder = claimedBy(attempt);
      if (holder !== null && holder !== command.executor && command.report.kind !== 'declined') {
        return { decision: 'refuse', refusal: 'ExecutorMismatch' };
      }
      return { decision: 'replay', redacted: true };
    }
  }
}

function settledTerminalCause(
  phase: Phase,
  installationTerminalCause: string | undefined,
): string | null {
  if (phase.phase !== 'settled') return null;
  const { settlement } = phase;
  if (settlement.by === 'retired') return settlement.cause;
  if (settlement.by === 'host') {
    return 'retirement' in settlement.closed_by ? settlement.closed_by.retirement.cause : null;
  }
  return installationTerminalCause ?? null;
}

function settlementKindOfPhase(
  phase: Phase,
): 'installation' | 'host' | 'retired' | null {
  return phase.phase === 'settled' ? phase.settlement.by : null;
}

/**
 * Reconstructs the kernel `Attempt` sum type from a persisted row and optional
 * terminal receipt. Returns `undefined` when the row is a redacted tombstone
 * or corrupt/receiptless terminal so callers can fail closed.
 */
export function reconstructStoredAttempt(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  parseTerminalReceipt?: TerminalReceiptParser,
): Attempt | undefined {
  if (terminalReceiptBody !== undefined && isTaskRedactionTombstone(terminalReceiptBody)) {
    return undefined;
  }
  if (isReceiptlessInstallationTerminal(attempt, terminalReceiptBody)) {
    return undefined;
  }
  const parsed =
    terminalReceiptBody === undefined
      ? undefined
      : parseTerminalReceipt?.(attempt.taskId, terminalReceiptBody);
  if (terminalReceiptBody !== undefined && parsed === undefined) return undefined;
  return {
    ...storedIds(attempt),
    phase: reconstructPhase(attempt, parsed?.report),
  };
}

/**
 * Reconstructs the sum-type `Attempt` from the stored row and terminal receipt
 * and runs `@byok-sdk/core`'s `decideAttempt`. Both SQLite and Postgres call
 * this inside their row-locked transaction before applying any write.
 */
export function decideStoredAttempt(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  command: StoredAttemptCommand,
  options?: DecideStoredAttemptOptions,
): StoredAttemptDecision {
  if (command.type === 'settle' && options?.proposedTerminalReceiptBody !== undefined) {
    const parsedProposed = options.parseTerminalReceipt?.(
      attempt.taskId,
      options.proposedTerminalReceiptBody,
    );
    if (
      parsedProposed === undefined ||
      canonicalReportJson(parsedProposed.report) !== canonicalReportJson(command.report) ||
      parsedProposed.executor !== command.executor ||
      parsedProposed.terminalCause !== options.installationTerminalCause
    ) {
      return { decision: 'corrupt_receipt' };
    }
  }
  if (terminalReceiptBody !== undefined && isTaskRedactionTombstone(terminalReceiptBody)) {
    return decideRedactedAttempt(attempt, terminalReceiptBody, command, options);
  }
  if (isReceiptlessInstallationTerminal(attempt, terminalReceiptBody)) {
    return decideReceiptlessInstallationTerminal(attempt, command);
  }
  const parsedReceipt =
    terminalReceiptBody === undefined
      ? undefined
      : options?.parseTerminalReceipt?.(attempt.taskId, terminalReceiptBody);
  if (terminalReceiptBody !== undefined && parsedReceipt === undefined) {
    return { decision: 'corrupt_receipt' };
  }
  const report = parsedReceipt?.report;
  if (
    attempt.ownerDeviceId !== undefined &&
    attempt.ownerDeviceId !== attempt.deviceId &&
    (command.type === 'claim' || command.type === 'start' || command.type === 'settle')
  ) {
    return { decision: 'refuse', refusal: 'WrongInstallation' };
  }
  // Fail closed on an inconsistent `offered` row that already recorded an owner
  // without an executor: never overwrite ownership.
  if (
    command.type === 'claim' &&
    attempt.status === 'offered' &&
    attempt.ownerDeviceId !== undefined &&
    attempt.claimedExecutor === undefined
  ) {
    return {
      decision: 'refuse',
      refusal: command.by === attempt.deviceId ? 'AlreadyClaimed' : 'WrongInstallation',
    };
  }
  const current: Attempt = {
    ...storedIds(attempt),
    phase: reconstructPhase(attempt, report),
  };
  const decided = decide(current, kernelCommand(command));
  if (decided.decision === 'replay') {
    // Pre-upgrade crash between writing the terminal receipt and updating the
    // attempt row leaves a non-terminal status or null `terminalAt` beside a
    // valid receipt; retrying that winning settlement OR retiring/abandoning
    // the attempt repairs the row to its receipt-backed terminal state while
    // preserving the winning receipt's exact cause (never an incoming retry's).
    if ((command.type === 'settle' || command.type === 'retire') && current.phase.phase === 'settled') {
      const status = rowStatusForPhase(current.phase);
      if (attempt.status !== status || attempt.terminalAt === undefined) {
        const cause =
          terminalReceiptBody !== undefined ? parsedReceipt?.terminalCause : attempt.terminalCause;
        return {
          decision: 'commit',
          next: current,
          status,
          terminalCause: settledTerminalCause(current.phase, cause),
          settlementKind: settlementKindOfPhase(current.phase),
        };
      }
    }
    return { decision: 'replay' };
  }
  if (decided.decision === 'refuse') return { decision: 'refuse', refusal: decided.refusal };

  const status = rowStatusForPhase(decided.next.phase);
  const terminalCause = settledTerminalCause(decided.next.phase, options?.installationTerminalCause);
  return {
    decision: 'commit',
    next: decided.next,
    status,
    terminalCause,
    settlementKind: settlementKindOfPhase(decided.next.phase),
  };
}

/**
 * Single store-layer guard for `TaskAttemptStore.recordStatus`: checks any
 * persisted terminal receipt inside the caller's row-locked transaction so
 * `recordStatus` can never overwrite a receipt-backed or tombstoned task with
 * a conflicting status or terminal cause.
 */
export function decideStoredRecordStatus(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  input: {
    readonly status: TaskAttemptStatus;
    readonly agentRef: TaskAttempt['agentRef'];
    readonly terminalCause?: string;
    readonly parseTerminalReceipt?: TerminalReceiptParser;
  },
): StoredRecordStatusDecision {
  if (
    attempt.agentRef.agentId !== input.agentRef.agentId ||
    attempt.agentRef.profileRevision !== input.agentRef.profileRevision
  ) {
    return { decision: 'noop' };
  }
  if (terminalReceiptBody !== undefined) {
    if (isTaskRedactionTombstone(terminalReceiptBody)) return { decision: 'noop' };
    const parsed = input.parseTerminalReceipt?.(attempt.taskId, terminalReceiptBody);
    if (parsed === undefined) return { decision: 'noop' };
    const phase = reconstructPhase(attempt, parsed.report);
    const expectedStatus = rowStatusForPhase(phase);
    if (input.status !== expectedStatus) return { decision: 'noop' };
    if (attempt.status === expectedStatus && attempt.terminalAt !== undefined) {
      return { decision: 'noop' };
    }
    return {
      decision: 'commit',
      status: expectedStatus,
      terminalCause: settledTerminalCause(phase, parsed.terminalCause),
      settlementKind: settlementKindOfPhase(phase),
    };
  }
  if (attempt.cancellation !== undefined) {
    if (input.status !== 'cancelled' || attempt.status === 'cancelled') return { decision: 'noop' };
  } else if (input.status === 'cancel_requested') {
    return { decision: 'noop' };
  } else if (['complete', 'failed', 'cancelled'].includes(attempt.status)) {
    return { decision: 'noop' };
  } else if (input.status === 'offered' && (attempt.status !== 'offered' || attempt.ownerDeviceId !== undefined)) {
    return { decision: 'noop' };
  }
  const settlementKind: 'installation' | 'host' | 'retired' | null =
    input.status === 'cancelled'
      ? attempt.cancellation !== undefined
        ? 'host'
        : 'retired'
      : input.status === 'complete' || input.status === 'failed'
        ? 'installation'
        : null;
  return {
    decision: 'commit',
    status: input.status,
    terminalCause: input.terminalCause ?? attempt.terminalCause ?? null,
    settlementKind,
  };
}
