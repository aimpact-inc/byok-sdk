import { describe, expect, it } from 'vitest';
import {
  IDLE_HEAD_APPROVAL,
  MAX_SETTLED_APPROVAL_HISTORY,
  decideHeadApproval,
  decideHeadApprovalWithHistory,
  headApprovalWaitingId,
  isHeadApprovalClosed,
  rememberSettledApproval,
  sameApprovalVerdictDecision,
  shouldCloseHeadApproval,
  type Attempt,
  type HeadApproval,
} from '../index';

function attemptInPhase(phase: Attempt['phase']): Attempt {
  return { id: 'task-1', installation: 'dev-1', agent: 'agent-1', phase };
}

const RUNNING = attemptInPhase({ phase: 'running', executor: 'pi' });
const CLAIMED = attemptInPhase({ phase: 'claimed', executor: 'pi' });
const OFFERED = attemptInPhase({ phase: 'offered' });
const CANCELLING = attemptInPhase({ phase: 'cancelling', executor: 'pi', reason: 'stop' });
const SETTLED = attemptInPhase({
  phase: 'settled',
  settlement: { by: 'retired', cause: 'device_revoked' },
});

describe('HeadApproval kernel (ADR-0019)', () => {
  it('enforces attempt running vs closing gates', () => {
    expect(shouldCloseHeadApproval(RUNNING)).toBe(false);
    expect(shouldCloseHeadApproval(CLAIMED)).toBe(false);
    expect(shouldCloseHeadApproval(CANCELLING)).toBe(true);
    expect(shouldCloseHeadApproval(SETTLED)).toBe(true);

    expect(decideHeadApproval(OFFERED, IDLE_HEAD_APPROVAL, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotRunning',
    });
    expect(decideHeadApproval(CLAIMED, IDLE_HEAD_APPROVAL, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotRunning',
    });
    expect(decideHeadApproval(CANCELLING, IDLE_HEAD_APPROVAL, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptClosed',
    });
    expect(decideHeadApproval(RUNNING, IDLE_HEAD_APPROVAL, { type: 'close' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotClosing',
    });

    const closed = decideHeadApproval(CANCELLING, IDLE_HEAD_APPROVAL, { type: 'close' });
    expect(closed).toEqual({ decision: 'commit', next: { state: 'closed' }, sendVerdict: false });
    if (closed.decision === 'commit') {
      expect(isHeadApprovalClosed(closed.next)).toBe(true);
      expect(decideHeadApproval(SETTLED, closed.next, { type: 'close' })).toEqual({ decision: 'replay' });
    }
  });

  it('converges Host Decide vs Device ResolveLocal in both arrival orders', () => {
    const awaited = decideHeadApproval(RUNNING, IDLE_HEAD_APPROVAL, { type: 'await', approvalId: 'a1' });
    expect(awaited).toEqual({
      decision: 'commit',
      next: { state: 'waiting', approvalId: 'a1' },
      sendVerdict: false,
    });
    if (awaited.decision !== 'commit') return;
    const waiting = awaited.next;
    expect(headApprovalWaitingId(waiting)).toBe('a1');

    // Replay same await, refuse distinct concurrent await.
    expect(decideHeadApproval(RUNNING, waiting, { type: 'await', approvalId: 'a1' })).toEqual({ decision: 'replay' });
    expect(decideHeadApproval(RUNNING, waiting, { type: 'await', approvalId: 'a2' })).toEqual({
      decision: 'refuse',
      refusal: 'AlreadyWaiting',
    });

    // Order 1: Host Decide first, then ResolveLocal (same polarity -> replay; opposite -> device wins).
    const hostApproved = decideHeadApproval(RUNNING, waiting, {
      type: 'decide',
      approvalId: 'a1',
      verdict: { decision: 'approve' },
    });
    expect(hostApproved).toEqual({
      decision: 'commit',
      next: { state: 'decided', approvalId: 'a1', verdict: { decision: 'approve' } },
      sendVerdict: true,
    });
    if (hostApproved.decision !== 'commit') return;
    expect(
      decideHeadApproval(RUNNING, hostApproved.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decideHeadApproval(RUNNING, hostApproved.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'reject', reason: 'no' },
      }),
    ).toEqual({ decision: 'refuse', refusal: 'Conflict' });
    expect(
      decideHeadApproval(RUNNING, hostApproved.next, {
        type: 'resolve_local',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decideHeadApproval(RUNNING, hostApproved.next, {
        type: 'resolve_local',
        approvalId: 'a1',
        verdict: { decision: 'reject' },
      }),
    ).toEqual({
      decision: 'commit',
      next: { state: 'resolved', approvalId: 'a1', verdict: { decision: 'reject' } },
      sendVerdict: false,
    });

    // Order 2: Device ResolveLocal first, then Host Decide (same polarity ignores reason; opposite -> conflict).
    const localRejected = decideHeadApproval(RUNNING, waiting, {
      type: 'resolve_local',
      approvalId: 'a1',
      verdict: { decision: 'reject' },
    });
    expect(localRejected).toEqual({
      decision: 'commit',
      next: { state: 'resolved', approvalId: 'a1', verdict: { decision: 'reject' } },
      sendVerdict: false,
    });
    if (localRejected.decision !== 'commit') return;
    expect(
      decideHeadApproval(RUNNING, localRejected.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'reject', reason: 'host reason' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decideHeadApproval(RUNNING, localRejected.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'refuse', refusal: 'Conflict' });
    expect(sameApprovalVerdictDecision({ decision: 'reject' }, { decision: 'reject', reason: 'x' })).toBe(true);
  });

  it('tracks bounded FIFO history for late Await retries after newer approvals advance the head', () => {
    let state: HeadApproval = { state: 'decided', approvalId: 'a0', verdict: { decision: 'approve' } };
    let history: readonly string[] = [];
    for (let i = 1; i <= MAX_SETTLED_APPROVAL_HISTORY + 5; i += 1) {
      const nextId = `a${i}`;
      const awaited = decideHeadApprovalWithHistory(RUNNING, state, history, { type: 'await', approvalId: nextId });
      expect(awaited.decision).toBe('commit');
      if (awaited.decision !== 'commit') return;
      history = rememberSettledApproval(history, state, awaited.next);
      const decided = decideHeadApprovalWithHistory(RUNNING, awaited.next, history, {
        type: 'decide',
        approvalId: nextId,
        verdict: { decision: 'approve' },
      });
      expect(decided.decision).toBe('commit');
      if (decided.decision !== 'commit') return;
      state = decided.next;
    }
    expect(history).toHaveLength(MAX_SETTLED_APPROVAL_HISTORY);
    expect(history[0]).toBe('a5');
    expect(history[history.length - 1]).toBe(`a${MAX_SETTLED_APPROVAL_HISTORY + 4}`);
    // Recent settled id replays as idempotent Await even after a newer approval took the head.
    expect(
      decideHeadApprovalWithHistory(RUNNING, state, history, { type: 'await', approvalId: 'a10' }),
    ).toEqual({ decision: 'replay' });
    // Evicted older id is no longer suppressed once outside the bounded FIFO window.
    expect(
      decideHeadApprovalWithHistory(RUNNING, state, history, { type: 'await', approvalId: 'a0' }),
    ).toEqual({ decision: 'commit', next: { state: 'waiting', approvalId: 'a0' }, sendVerdict: false });
  });
});
