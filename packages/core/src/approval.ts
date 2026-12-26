/**
 * Rules for the Host's `0..=1` head tool approval of one attempt.
 *
 * Mirrors `aimpact-inc/byok-rust@051168eb:crates/byok-kernel/src/approval.rs` 1:1
 * (ADR-0019): only an active running attempt produces tool approvals, only the
 * head approval is visible to the Host, and closing the head approval happens
 * in the same commit that moves the attempt into `cancelling` or `settled`.
 */
import type { Attempt } from './attempt.js';

/** Extension-row namespace that holds per-attempt head approval records. */
export const APPROVAL_EXTENSION_AREA = 'approvals';

/**
 * How many previously settled approval ids stay remembered to recognize late
 * `task.await_approval` retries after a later approval took the head slot.
 */
export const MAX_SETTLED_APPROVAL_HISTORY = 128;

const CLOSED_HEAD_APPROVAL_BODY_JSON = JSON.stringify({
  head: { state: 'closed' },
  history: [],
  verdicts: [],
});

/** Canonical JSON body written atomically when an attempt enters `cancelling` or `settled`. */
export function closedHeadApprovalBody(): string {
  return CLOSED_HEAD_APPROVAL_BODY_JSON;
}

/** The decision taken for one approval request. */
export type ApprovalVerdict =
  | { readonly decision: 'approve' }
  | { readonly decision: 'reject'; readonly reason?: string };

/** The Host's view of the head approval slot for one attempt. */
export type HeadApproval =
  | { readonly state: 'idle' }
  | { readonly state: 'waiting'; readonly approvalId: string }
  | { readonly state: 'decided'; readonly approvalId: string; readonly verdict: ApprovalVerdict }
  | { readonly state: 'resolved'; readonly approvalId: string; readonly verdict: ApprovalVerdict }
  | { readonly state: 'closed' };

export const IDLE_HEAD_APPROVAL: HeadApproval = Object.freeze({ state: 'idle' });

export type ApprovalCommand =
  | { readonly type: 'await'; readonly approvalId: string }
  | { readonly type: 'decide'; readonly approvalId: string; readonly verdict: ApprovalVerdict }
  | { readonly type: 'resolve_local'; readonly approvalId: string; readonly verdict: ApprovalVerdict }
  | { readonly type: 'close' };

export type ApprovalRefusal =
  | 'AttemptNotRunning'
  | 'AttemptClosed'
  | 'AttemptNotClosing'
  | 'AlreadyWaiting'
  | 'NotWaiting'
  | 'Conflict'
  | 'Closed';

export type ApprovalDecision =
  | { readonly decision: 'commit'; readonly next: HeadApproval; readonly sendVerdict: boolean }
  | { readonly decision: 'replay' }
  | { readonly decision: 'refuse'; readonly refusal: ApprovalRefusal };

/** Returns the waiting approval id when the head slot awaits a decision. */
export function headApprovalWaitingId(state: HeadApproval): string | undefined {
  return state.state === 'waiting' ? state.approvalId : undefined;
}

/** Returns whether this attempt's approval window is permanently closed. */
export function isHeadApprovalClosed(state: HeadApproval): boolean {
  return state.state === 'closed';
}

/**
 * Wire v9 `task.approval_resolved` carries no rejection reason, so
 * cross-authority comparison checks only approve vs reject.
 */
export function sameApprovalVerdictDecision(left: ApprovalVerdict, right: ApprovalVerdict): boolean {
  return left.decision === right.decision;
}

function sameExactVerdict(left: ApprovalVerdict, right: ApprovalVerdict): boolean {
  if (left.decision !== right.decision) return false;
  if (left.decision === 'approve' && right.decision === 'approve') return true;
  if (left.decision === 'reject' && right.decision === 'reject') {
    return (left.reason ?? undefined) === (right.reason ?? undefined);
  }
  return false;
}

/** Whether the attempt has entered a phase that must close any head approval and refuse future ones. */
export function shouldCloseHeadApproval(attempt: Attempt): boolean {
  return attempt.phase.phase === 'cancelling' || attempt.phase.phase === 'settled';
}

function requireRunning(attempt: Attempt): ApprovalRefusal | undefined {
  switch (attempt.phase.phase) {
    case 'running':
      return undefined;
    case 'offered':
    case 'claimed':
      return 'AttemptNotRunning';
    case 'cancelling':
    case 'settled':
      return 'AttemptClosed';
  }
}

function closeHeadApproval(attempt: Attempt, state: HeadApproval): ApprovalDecision {
  if (!shouldCloseHeadApproval(attempt)) return { decision: 'refuse', refusal: 'AttemptNotClosing' };
  if (state.state === 'closed') return { decision: 'replay' };
  return { decision: 'commit', next: { state: 'closed' }, sendVerdict: false };
}

function awaitApproval(state: HeadApproval, approvalId: string): ApprovalDecision {
  switch (state.state) {
    case 'idle':
      return { decision: 'commit', next: { state: 'waiting', approvalId }, sendVerdict: false };
    case 'waiting':
      return state.approvalId === approvalId
        ? { decision: 'replay' }
        : { decision: 'refuse', refusal: 'AlreadyWaiting' };
    case 'decided':
    case 'resolved':
      return state.approvalId === approvalId
        ? { decision: 'replay' }
        : { decision: 'commit', next: { state: 'waiting', approvalId }, sendVerdict: false };
    case 'closed':
      return { decision: 'refuse', refusal: 'Closed' };
  }
}

function hostDecide(
  state: HeadApproval,
  approvalId: string,
  verdict: ApprovalVerdict,
): ApprovalDecision {
  switch (state.state) {
    case 'idle':
      return { decision: 'refuse', refusal: 'NotWaiting' };
    case 'waiting':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      return {
        decision: 'commit',
        next: { state: 'decided', approvalId, verdict },
        sendVerdict: true,
      };
    case 'decided':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      return sameExactVerdict(state.verdict, verdict)
        ? { decision: 'replay' }
        : { decision: 'refuse', refusal: 'Conflict' };
    case 'resolved':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      return sameApprovalVerdictDecision(state.verdict, verdict)
        ? { decision: 'replay' }
        : { decision: 'refuse', refusal: 'Conflict' };
    case 'closed':
      return { decision: 'refuse', refusal: 'Closed' };
  }
}

function resolveLocal(
  state: HeadApproval,
  approvalId: string,
  verdict: ApprovalVerdict,
): ApprovalDecision {
  switch (state.state) {
    case 'idle':
      return { decision: 'refuse', refusal: 'NotWaiting' };
    case 'waiting':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      return {
        decision: 'commit',
        next: { state: 'resolved', approvalId, verdict },
        sendVerdict: false,
      };
    case 'decided':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      // The device already acted on its local decision, so a conflicting Host
      // decision yields to what actually executed on the device.
      if (sameApprovalVerdictDecision(state.verdict, verdict)) return { decision: 'replay' };
      return {
        decision: 'commit',
        next: { state: 'resolved', approvalId, verdict },
        sendVerdict: false,
      };
    case 'resolved':
      if (state.approvalId !== approvalId) return { decision: 'refuse', refusal: 'NotWaiting' };
      return sameExactVerdict(state.verdict, verdict)
        ? { decision: 'replay' }
        : { decision: 'refuse', refusal: 'Conflict' };
    case 'closed':
      return { decision: 'refuse', refusal: 'Closed' };
  }
}

/** Decides one command against the attempt's current phase and the head approval state. */
export function decideHeadApproval(
  attempt: Attempt,
  state: HeadApproval,
  command: ApprovalCommand,
): ApprovalDecision {
  if (command.type === 'close') return closeHeadApproval(attempt, state);
  const notRunning = requireRunning(attempt);
  if (notRunning !== undefined) return { decision: 'refuse', refusal: notRunning };
  switch (command.type) {
    case 'await':
      return awaitApproval(state, command.approvalId);
    case 'decide':
      return hostDecide(state, command.approvalId, command.verdict);
    case 'resolve_local':
      return resolveLocal(state, command.approvalId, command.verdict);
  }
}

/**
 * Like {@link decideHeadApproval}, but also treats a repeated `await` for a
 * recently settled approval id as a `replay` even after a newer approval took
 * the head slot.
 */
export function decideHeadApprovalWithHistory(
  attempt: Attempt,
  state: HeadApproval,
  settled: readonly string[],
  command: ApprovalCommand,
): ApprovalDecision {
  if (
    command.type === 'await' &&
    attempt.phase.phase === 'running' &&
    !isHeadApprovalClosed(state) &&
    settled.includes(command.approvalId)
  ) {
    return { decision: 'replay' };
  }
  return decideHeadApproval(attempt, state, command);
}

/** Returns a new bounded FIFO history recording an approval id that just left the head slot. */
export function rememberSettledApproval(
  history: readonly string[],
  previous: HeadApproval,
  next: HeadApproval,
): readonly string[] {
  const finished =
    (previous.state === 'decided' || previous.state === 'resolved') &&
    next.state === 'waiting' &&
    previous.approvalId !== next.approvalId
      ? previous.approvalId
      : undefined;
  if (finished === undefined || history.includes(finished)) return history;
  const updated = [...history, finished];
  return updated.length > MAX_SETTLED_APPROVAL_HISTORY
    ? updated.slice(updated.length - MAX_SETTLED_APPROVAL_HISTORY)
    : updated;
}
