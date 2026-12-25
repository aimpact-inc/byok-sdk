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
  decideAttempt,
  type Attempt,
  type AttemptCommand,
  type AttemptPhase,
  type AttemptRefusal,
  type AttemptReport,
} from '@byok-sdk/core';
import { isTaskRedactionTombstone } from './task-redaction.js';
import type { TaskAttempt, TaskAttemptStatus } from './stores/ports.js';

/** Receipt key a task's terminal is recorded under. */
export function terminalReceiptKey(taskId: string): string {
  return `task:${taskId}:terminal`;
}

/**
 * Extracts the kernel `AttemptReport` from the canonical JSON string of a
 * stored terminal envelope (`task.complete`, `task.fail`, `task.decline`,
 * `task.cancelled`). Pure JSON inspection — no wire-schema import.
 */
export function attemptReportFromEnvelopeJson(body: string): AttemptReport | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const envelope = parsed as { readonly type?: unknown; readonly payload?: unknown };
  if (typeof envelope.type !== 'string') return undefined;
  if (envelope.payload === null || typeof envelope.payload !== 'object' || Array.isArray(envelope.payload)) {
    return undefined;
  }
  const payload = envelope.payload as Record<string, unknown>;
  const sealedMac = sealedContentMac(payload.sealed);

  switch (envelope.type) {
    case 'task.complete':
      if (typeof payload.summary === 'string') return { kind: 'completed', result: payload.summary };
      if (sealedMac !== undefined) return { kind: 'completed', result: sealedMac };
      return undefined;
    case 'task.fail':
      if (payload.recovery !== undefined) return { kind: 'interrupted' };
      if (typeof payload.reason === 'string') {
        return {
          kind: 'failed',
          reason: payload.reason,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : true,
        };
      }
      if (sealedMac !== undefined) {
        return {
          kind: 'failed',
          reason: sealedMac,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : true,
        };
      }
      return undefined;
    case 'task.decline':
      if (typeof payload.reason === 'string') {
        return {
          kind: 'declined',
          reason: payload.reason,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : false,
        };
      }
      if (sealedMac !== undefined) {
        return {
          kind: 'declined',
          reason: typeof payload.code === 'string' ? payload.code : sealedMac,
          retryable: typeof payload.retryable === 'boolean' ? payload.retryable : false,
        };
      }
      return undefined;
    case 'task.cancelled':
      return { kind: 'cancelled' };
    default:
      return undefined;
  }
}

function sealedContentMac(sealed: unknown): string | undefined {
  if (sealed === null || typeof sealed !== 'object' || Array.isArray(sealed)) return undefined;
  const mac = (sealed as { readonly contentMac?: unknown }).contentMac;
  return typeof mac === 'string' ? mac : undefined;
}

export type StoredAttemptDecision =
  | {
      readonly decision: 'commit';
      readonly next: Attempt;
      readonly status: TaskAttemptStatus;
      readonly terminalCause: string | null;
    }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: AttemptRefusal }
  | { readonly decision: 'corrupt_receipt' };

function settledRowStatus(phase: Extract<AttemptPhase, { readonly phase: 'settled' }>): TaskAttemptStatus {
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

function rowStatusForPhase(phase: AttemptPhase): TaskAttemptStatus {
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

function reconstructPhase(
  attempt: TaskAttempt,
  report: AttemptReport | undefined,
): AttemptPhase {
  const executor = attempt.claimedExecutor?.id ?? null;
  if (attempt.cancellation !== undefined) {
    const reason = attempt.cancellation.reason ?? '';
    if (report !== undefined) {
      return {
        phase: 'settled',
        settlement: { by: 'host', executor, reason, closed_by: { report } },
      };
    }
    if (attempt.status === 'cancel_requested') {
      return { phase: 'cancelling', executor, reason };
    }
    if (attempt.terminalCause !== undefined) {
      return {
        phase: 'settled',
        settlement: { by: 'host', executor, reason, closed_by: { retirement: { cause: attempt.terminalCause } } },
      };
    }
    return {
      phase: 'settled',
      settlement: { by: 'host', executor, reason, closed_by: { report: { kind: 'cancelled' } } },
    };
  }

  if (report !== undefined) {
    return {
      phase: 'settled',
      settlement: { by: 'installation', executor, report },
    };
  }

  switch (attempt.status) {
    case 'offered':
      return { phase: 'offered' };
    case 'claimed':
      return executor === null ? { phase: 'offered' } : { phase: 'claimed', executor };
    case 'running':
      return executor === null ? { phase: 'offered' } : { phase: 'running', executor };
    case 'cancel_requested':
      return { phase: 'cancelling', executor, reason: '' };
    case 'complete':
      return {
        phase: 'settled',
        settlement: {
          by: 'installation',
          executor,
          report: report ?? { kind: 'completed', result: '' },
        },
      };
    case 'failed':
      return {
        phase: 'settled',
        settlement: {
          by: 'installation',
          executor,
          report: report ?? { kind: 'failed', reason: attempt.terminalCause ?? '', retryable: false },
        },
      };
    case 'cancelled':
      if (report !== undefined) {
        return {
          phase: 'settled',
          settlement: { by: 'installation', executor, report },
        };
      }
      if (attempt.terminalCause !== undefined) {
        return {
          phase: 'settled',
          settlement: { by: 'retired', cause: attempt.terminalCause },
        };
      }
      return {
        phase: 'settled',
        settlement: { by: 'installation', executor, report: { kind: 'cancelled' } },
      };
  }
}

function matchesRedactedReportType(tombstoneType: unknown, report: AttemptReport): boolean {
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
  command: AttemptCommand,
): StoredAttemptDecision {
  let tombstone: { readonly absent?: unknown; readonly type?: unknown } | undefined;
  try {
    const parsed = JSON.parse(tombstoneBody);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      tombstone = parsed as { readonly absent?: unknown; readonly type?: unknown };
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
      const holder = attempt.claimedExecutor?.id ?? null;
      if (holder !== null && holder !== command.executor && command.report.kind !== 'declined') {
        return { decision: 'refuse', refusal: 'ExecutorMismatch' };
      }
      return { decision: 'replay' };
    }
  }
}

/**
 * Reconstructs the sum-type `Attempt` from the stored row and terminal receipt
 * and runs `@byok-sdk/core`'s `decideAttempt`. Both SQLite and Postgres call
 * this inside their row-locked transaction before applying any write.
 */
export function decideStoredAttempt(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  command: AttemptCommand,
  installationTerminalCause?: string,
): StoredAttemptDecision {
  if (terminalReceiptBody !== undefined && isTaskRedactionTombstone(terminalReceiptBody)) {
    return decideRedactedAttempt(attempt, terminalReceiptBody, command);
  }
  const report = terminalReceiptBody === undefined ? undefined : attemptReportFromEnvelopeJson(terminalReceiptBody);
  if (terminalReceiptBody !== undefined && report === undefined) {
    return { decision: 'corrupt_receipt' };
  }
  const current: Attempt = {
    id: attempt.taskId,
    installation: attempt.deviceId,
    agent: attempt.agentRef.agentId,
    phase: reconstructPhase(attempt, report),
  };
  const decided = decideAttempt(current, command);
  if (decided.decision === 'replay') return { decision: 'replay' };
  if (decided.decision === 'refuse') return { decision: 'refuse', refusal: decided.refusal };

  const status = rowStatusForPhase(decided.next.phase);
  let terminalCause: string | null = null;
  if (decided.next.phase.phase === 'settled') {
    const { settlement } = decided.next.phase;
    if (settlement.by === 'retired') {
      terminalCause = settlement.cause;
    } else if (settlement.by === 'host') {
      terminalCause = 'retirement' in settlement.closed_by ? settlement.closed_by.retirement.cause : null;
    } else {
      terminalCause = installationTerminalCause ?? null;
    }
  }
  return { decision: 'commit', next: decided.next, status, terminalCause };
}
