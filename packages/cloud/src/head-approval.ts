/**
 * Store-layer contract for per-attempt head tool approval (ADR-0019).
 *
 * Lives under `cloud.store` with zero `@byok-sdk/protocol` imports so both
 * SQLite (`server.store`) and Postgres (`cloud-dataplane.store`) execute the
 * exact same `HeadApproval` kernel transitions over `extension_rows`
 * (`area = 'approvals'`, `key = taskId`).
 *
 * Atomic closure invariant: every attempt transition into `cancelling` or
 * `settled` writes a `{ head: { state: 'closed' }, history: [], verdicts: [] }`
 * tombstone into `extension_rows` inside the SAME transaction, eliminating any
 * race window where a late `task.await_approval` could survive cancellation or
 * settlement.
 */
import {
  IDLE_HEAD_APPROVAL,
  decideHeadApprovalWithHistory,
  rememberSettledApproval,
  type ApprovalRefusal,
  type ApprovalVerdict,
  type HeadApproval,
  type MailboxBody,
  type MailboxMessage,
  type TenantId,
} from '@byok-sdk/core';
import type { TerminalReceiptParser } from './attempt-report.js';
import { reconstructStoredAttempt } from './attempt-transition.js';
import { ByokCloudError } from './errors.js';
import type { TaskAttempt } from './stores/ports.js';

/** Extension-row namespace that holds per-attempt head approval records. */
export const APPROVAL_EXTENSION_AREA = 'approvals';

/** Maximum UTF-8 byte length of a plaintext approval summary. */
export const APPROVAL_SUMMARY_MAX_BYTES = 16 * 1024;

/** Maximum retained host verdicts per attempt (bounded FIFO). */
export const MAX_APPROVAL_VERDICTS = 128;

export type StoredApprovalRequest =
  | {
      readonly approvalId: string;
      readonly sourceEnvelopeId: string;
      readonly askedAt: string;
      readonly summary: string;
    }
  | {
      readonly approvalId: string;
      readonly sourceEnvelopeId: string;
      readonly askedAt: string;
      readonly sealed: Readonly<Record<string, unknown>>;
    };

export interface StoredApprovalVerdict {
  readonly approvalId: string;
  readonly verdict: ApprovalVerdict;
  readonly sourceEnvelopeId: string;
  readonly decidedAt: string;
  /** Plaintext request summary copied on Host decision so embedders can project resolved approvals; never set for sealed requests. */
  readonly summary?: string;
}

export interface StoredHeadApprovalBody {
  readonly head: HeadApproval;
  readonly history: readonly string[];
  readonly request?: StoredApprovalRequest;
  readonly verdicts: readonly StoredApprovalVerdict[];
}

export interface TaskApprovalRecord {
  readonly tenantId: TenantId;
  readonly taskId: string;
  readonly revision: number;
  readonly head: HeadApproval;
  readonly request?: StoredApprovalRequest;
  readonly verdicts: readonly StoredApprovalVerdict[];
}

/** The one approval a task currently has waiting for a Host decision. */
export interface PendingApproval {
  readonly approvalId: string;
  readonly sourceEnvelopeId: string;
  readonly revision: number;
  readonly askedAt: string;
  readonly summary?: string;
  readonly sealed?: Readonly<Record<string, unknown>>;
}

/**
 * Thrown by `ByokCloud.approveTask`/`rejectTask` when the caller supplied an
 * `approvalId` that does not match the approval currently waiting at the head.
 * Carries both ids so the caller can re-target without guessing.
 */
export class StaleApprovalError extends Error {
  constructor(
    public readonly taskId: string,
    public readonly requestedApprovalId: string,
    public readonly currentApprovalId: string | undefined,
  ) {
    super(
      `cannot resolve approval ${requestedApprovalId} for task ${taskId}: the currently pending approval is ${
        currentApprovalId ?? '(none recorded)'
      }`,
    );
    this.name = 'StaleApprovalError';
  }
}

/** Projects the currently waiting head approval, or `undefined` when none is waiting. */
export function pendingApproval(
  record: TaskApprovalRecord | undefined,
): PendingApproval | undefined {
  if (record === undefined || record.head.state !== 'waiting') return undefined;
  const request = record.request;
  if (request === undefined || request.approvalId !== record.head.approvalId) return undefined;
  return {
    approvalId: request.approvalId,
    sourceEnvelopeId: request.sourceEnvelopeId,
    revision: record.revision,
    askedAt: request.askedAt,
    ...('summary' in request ? { summary: request.summary } : { sealed: request.sealed }),
  };
}

export interface TaskApprovalAwaitInput {
  readonly taskId: string;
  readonly sourceEnvelopeId: string;
  readonly approvalId: string;
  readonly summary?: string;
  readonly sealed?: Readonly<Record<string, unknown>>;
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

export interface TaskApprovalResolveLocalInput {
  readonly taskId: string;
  readonly approvalId: string;
  readonly verdict: ApprovalVerdict;
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

export interface TaskApprovalDecideInput {
  readonly taskId: string;
  readonly approvalId?: string;
  readonly verdict: ApprovalVerdict;
  readonly deriveMessageId: (pending: PendingApproval, attempt: TaskAttempt) => Promise<string>;
  readonly materialize: (
    seq: number,
    messageId: string,
    approvalId: string,
    verdict: ApprovalVerdict,
  ) => MailboxBody | Promise<MailboxBody>;
  readonly parseTerminalReceipt?: TerminalReceiptParser;
}

export type TaskApprovalInboundResult =
  | { readonly outcome: 'committed' | 'replayed'; readonly record: TaskApprovalRecord }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'refused'; readonly refusal: ApprovalRefusal };

export type TaskApprovalDecideResult =
  | {
      readonly outcome: 'committed';
      readonly record: TaskApprovalRecord;
      readonly message: MailboxMessage;
    }
  | {
      readonly outcome: 'replayed';
      readonly record: TaskApprovalRecord;
      readonly message?: MailboxMessage;
    }
  | { readonly outcome: 'replayed_local'; readonly record: TaskApprovalRecord }
  | { readonly outcome: 'not_found' }
  | {
      readonly outcome: 'stale';
      readonly requestedApprovalId: string;
      readonly currentApprovalId: string | undefined;
    }
  | { readonly outcome: 'refused'; readonly refusal: ApprovalRefusal };

/**
 * Durable per-attempt head approval port backed by `extension_rows`
 * (`area = 'approvals'`, `key = taskId`).
 */
export interface TaskApprovalStore {
  awaitApproval(tenant: TenantId, input: TaskApprovalAwaitInput): Promise<TaskApprovalInboundResult>;
  resolveLocal(tenant: TenantId, input: TaskApprovalResolveLocalInput): Promise<TaskApprovalInboundResult>;
  decide(tenant: TenantId, input: TaskApprovalDecideInput): Promise<TaskApprovalDecideResult>;
  read(tenant: TenantId, taskId: string): Promise<TaskApprovalRecord | undefined>;
}

const EMPTY_BODY: StoredHeadApprovalBody = Object.freeze({
  head: IDLE_HEAD_APPROVAL,
  history: Object.freeze([]),
  verdicts: Object.freeze([]),
});

const CLOSED_BODY_JSON = JSON.stringify({
  head: { state: 'closed' },
  history: [],
  verdicts: [],
});

/** Canonical JSON body written atomically when an attempt enters `cancelling` or `settled`. */
export function closedHeadApprovalBody(): string {
  return CLOSED_BODY_JSON;
}

/** Parses one `extension_rows.body` JSON payload for `area = 'approvals'`. */
export function parseStoredHeadApprovalBody(raw: string | undefined): StoredHeadApprovalBody {
  if (raw === undefined) return EMPTY_BODY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ByokCloudError('coordination_input_invalid', 'Stored head approval row is not valid JSON.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ByokCloudError('coordination_input_invalid', 'Stored head approval row has an invalid shape.');
  }
  const obj = parsed as Record<string, unknown>;
  const head = obj.head as HeadApproval | undefined;
  if (head === null || typeof head !== 'object' || typeof head.state !== 'string') {
    throw new ByokCloudError('coordination_input_invalid', 'Stored head approval state is invalid.');
  }
  const history = Array.isArray(obj.history) ? (obj.history as readonly string[]) : [];
  const verdicts = Array.isArray(obj.verdicts) ? (obj.verdicts as readonly StoredApprovalVerdict[]) : [];
  const request = obj.request as StoredApprovalRequest | undefined;
  return {
    head,
    history,
    ...(request === undefined ? {} : { request }),
    verdicts,
  };
}

export function toTaskApprovalRecord(
  tenantId: TenantId,
  taskId: string,
  revision: number,
  body: StoredHeadApprovalBody,
): TaskApprovalRecord {
  return {
    tenantId,
    taskId,
    revision,
    head: body.head,
    ...(body.request === undefined ? {} : { request: body.request }),
    verdicts: body.verdicts,
  };
}

function pushVerdict(
  verdicts: readonly StoredApprovalVerdict[],
  entry: StoredApprovalVerdict,
): readonly StoredApprovalVerdict[] {
  const filtered = verdicts.filter((candidate) => candidate.approvalId !== entry.approvalId);
  filtered.push(entry);
  return filtered.length > MAX_APPROVAL_VERDICTS
    ? filtered.slice(filtered.length - MAX_APPROVAL_VERDICTS)
    : filtered;
}

const utf8Encoder = new TextEncoder();

export function validateApprovalAwaitInput(input: TaskApprovalAwaitInput): void {
  if (input.approvalId.trim().length === 0 || input.approvalId.length > 200) {
    throw new ByokCloudError('coordination_input_invalid', 'Approval id must be non-blank and at most 200 characters.');
  }
  if (input.sourceEnvelopeId.trim().length === 0 || input.sourceEnvelopeId.length > 200) {
    throw new ByokCloudError('coordination_input_invalid', 'Approval source envelope id is invalid.');
  }
  const hasSummary = input.summary !== undefined;
  const hasSealed = input.sealed !== undefined;
  if (hasSummary === hasSealed) {
    throw new ByokCloudError('coordination_input_invalid', 'Approval request must carry either summary or sealed.');
  }
  if (hasSummary && utf8Encoder.encode(input.summary).byteLength > APPROVAL_SUMMARY_MAX_BYTES) {
    throw new ByokCloudError(
      'coordination_input_invalid',
      `Approval summary exceeds ${APPROVAL_SUMMARY_MAX_BYTES} UTF-8 bytes.`,
    );
  }
}

export type HeadApprovalTransition =
  | { readonly action: 'commit'; readonly nextBody: StoredHeadApprovalBody; readonly nextRevision: number; readonly sendVerdict: boolean }
  | { readonly action: 'replay' }
  | { readonly action: 'refuse'; readonly refusal: ApprovalRefusal };

/** Pure store-layer transition for inbound `task.await_approval`. */
export function decideStoredApprovalAwait(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  currentBody: StoredHeadApprovalBody,
  currentRevision: number,
  input: TaskApprovalAwaitInput,
  now: string,
): HeadApprovalTransition {
  const reconstructed = reconstructStoredAttempt(attempt, terminalReceiptBody, input.parseTerminalReceipt);
  if (reconstructed === undefined) return { action: 'refuse', refusal: 'AttemptClosed' };
  const decided = decideHeadApprovalWithHistory(reconstructed, currentBody.head, currentBody.history, {
    type: 'await',
    approvalId: input.approvalId,
  });
  if (decided.decision === 'refuse') return { action: 'refuse', refusal: decided.refusal };
  if (decided.decision === 'replay') return { action: 'replay' };
  const history = rememberSettledApproval(currentBody.history, currentBody.head, decided.next);
  const request: StoredApprovalRequest =
    input.summary !== undefined
      ? {
          approvalId: input.approvalId,
          sourceEnvelopeId: input.sourceEnvelopeId,
          askedAt: now,
          summary: input.summary,
        }
      : {
          approvalId: input.approvalId,
          sourceEnvelopeId: input.sourceEnvelopeId,
          askedAt: now,
          sealed: input.sealed!,
        };
  return {
    action: 'commit',
    nextRevision: currentRevision + 1,
    sendVerdict: false,
    nextBody: {
      head: decided.next,
      history,
      request,
      verdicts: currentBody.verdicts,
    },
  };
}

/** Pure store-layer transition for inbound `task.approval_resolved` (`resolvedBy: 'local'`). */
export function decideStoredApprovalResolveLocal(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  currentBody: StoredHeadApprovalBody,
  currentRevision: number,
  input: TaskApprovalResolveLocalInput,
): HeadApprovalTransition {
  const reconstructed = reconstructStoredAttempt(attempt, terminalReceiptBody, input.parseTerminalReceipt);
  if (reconstructed === undefined) return { action: 'refuse', refusal: 'AttemptClosed' };
  const decided = decideHeadApprovalWithHistory(reconstructed, currentBody.head, currentBody.history, {
    type: 'resolve_local',
    approvalId: input.approvalId,
    verdict: input.verdict,
  });
  if (decided.decision === 'refuse') return { action: 'refuse', refusal: decided.refusal };
  if (decided.decision === 'replay') return { action: 'replay' };
  return {
    action: 'commit',
    nextRevision: currentRevision + 1,
    sendVerdict: false,
    nextBody: {
      head: decided.next,
      history: currentBody.history,
      verdicts: currentBody.verdicts.filter((entry) => entry.approvalId !== input.approvalId),
    },
  };
}

export type HeadApprovalHostDecidePlan =
  | {
      readonly action: 'commit';
      readonly nextBody: StoredHeadApprovalBody;
      readonly nextRevision: number;
      readonly approvalId: string;
      readonly messageId: string;
      readonly verdict: ApprovalVerdict;
    }
  | {
      readonly action: 'replay_host';
      readonly approvalId: string;
      readonly messageId: string;
      readonly verdict: ApprovalVerdict;
    }
  | { readonly action: 'replay_local' }
  | { readonly action: 'stale'; readonly requestedApprovalId: string; readonly currentApprovalId: string | undefined }
  | { readonly action: 'refuse'; readonly refusal: ApprovalRefusal };

/** Pure store-layer planner for Host `approveTask`/`rejectTask` inside the locked transaction. */
export async function planStoredApprovalDecide(
  attempt: TaskAttempt,
  terminalReceiptBody: string | undefined,
  currentBody: StoredHeadApprovalBody,
  currentRevision: number,
  input: TaskApprovalDecideInput,
  now: string,
): Promise<HeadApprovalHostDecidePlan> {
  const reconstructed = reconstructStoredAttempt(attempt, terminalReceiptBody, input.parseTerminalReceipt);
  if (reconstructed === undefined) return { action: 'refuse', refusal: 'AttemptClosed' };
  const head = currentBody.head;
  if (head.state === 'waiting') {
    if (input.approvalId !== undefined && input.approvalId !== head.approvalId) {
      return {
        action: 'stale',
        requestedApprovalId: input.approvalId,
        currentApprovalId: head.approvalId,
      };
    }
    const pending = pendingApproval(toTaskApprovalRecord(attempt.tenantId, attempt.taskId, currentRevision, currentBody));
    if (pending === undefined) return { action: 'refuse', refusal: 'NotWaiting' };
    const decided = decideHeadApprovalWithHistory(reconstructed, head, currentBody.history, {
      type: 'decide',
      approvalId: head.approvalId,
      verdict: input.verdict,
    });
    if (decided.decision === 'refuse') return { action: 'refuse', refusal: decided.refusal };
    if (decided.decision !== 'commit') return { action: 'refuse', refusal: 'NotWaiting' };
    const messageId = await input.deriveMessageId(pending, attempt);
    const plaintextSummary =
      currentBody.request !== undefined && 'summary' in currentBody.request
        ? currentBody.request.summary
        : undefined;
    return {
      action: 'commit',
      nextRevision: currentRevision + 1,
      approvalId: head.approvalId,
      messageId,
      verdict: input.verdict,
      nextBody: {
        head: decided.next,
        history: currentBody.history,
        verdicts: pushVerdict(currentBody.verdicts, {
          approvalId: head.approvalId,
          verdict: input.verdict,
          sourceEnvelopeId: messageId,
          decidedAt: now,
          ...(plaintextSummary === undefined ? {} : { summary: plaintextSummary }),
        }),
      },
    };
  }
  const targetApprovalId =
    input.approvalId ?? (head.state === 'decided' || head.state === 'resolved' ? head.approvalId : '');
  if (targetApprovalId.length === 0) {
    const decided = decideHeadApprovalWithHistory(reconstructed, head, currentBody.history, {
      type: 'decide',
      approvalId: '',
      verdict: input.verdict,
    });
    return { action: 'refuse', refusal: decided.decision === 'refuse' ? decided.refusal : 'NotWaiting' };
  }
  const decided = decideHeadApprovalWithHistory(reconstructed, head, currentBody.history, {
    type: 'decide',
    approvalId: targetApprovalId,
    verdict: input.verdict,
  });
  if (decided.decision === 'refuse') return { action: 'refuse', refusal: decided.refusal };
  if (decided.decision === 'replay') {
    if (head.state === 'decided') {
      const recorded = currentBody.verdicts.find((entry) => entry.approvalId === targetApprovalId);
      if (recorded !== undefined) {
        return {
          action: 'replay_host',
          approvalId: targetApprovalId,
          messageId: recorded.sourceEnvelopeId,
          verdict: recorded.verdict,
        };
      }
    }
    return { action: 'replay_local' };
  }
  return { action: 'refuse', refusal: 'NotWaiting' };
}
