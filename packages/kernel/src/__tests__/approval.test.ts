import { describe, expect, it } from 'vitest';
import {
  type HeadApproval,
  Idle,
  MAX_SETTLED_HISTORY,
  decide,
  decide_with_history,
  is_closed,
  remember_settled,
  same_decision,
  should_close,
  waiting_id,
} from '../approval';
import type { Attempt } from '../attempt';
import { agentId, attemptId, executor, installationId } from '../ids';

function attemptInPhase(phase: Attempt['phase']): Attempt {
  return { id: attemptId('task-1'), installation: installationId('dev-1'), agent: agentId('agent-1'), phase };
}

const RUNNING = attemptInPhase({ phase: 'running', executor: executor('pi') });
const CLAIMED = attemptInPhase({ phase: 'claimed', executor: executor('pi') });
const OFFERED = attemptInPhase({ phase: 'offered' });
const CANCELLING = attemptInPhase({ phase: 'cancelling', executor: executor('pi'), reason: 'stop' });
const SETTLED = attemptInPhase({
  phase: 'settled',
  settlement: { by: 'retired', cause: 'device_revoked' },
});

describe('HeadApproval kernel (ADR-0019)', () => {
  it('enforces attempt running vs closing gates', () => {
    expect(should_close(RUNNING)).toBe(false);
    expect(should_close(CLAIMED)).toBe(false);
    expect(should_close(CANCELLING)).toBe(true);
    expect(should_close(SETTLED)).toBe(true);

    expect(decide(OFFERED, Idle, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotRunning',
    });
    expect(decide(CLAIMED, Idle, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotRunning',
    });
    expect(decide(CANCELLING, Idle, { type: 'await', approvalId: 'a1' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptClosed',
    });
    expect(decide(RUNNING, Idle, { type: 'close' })).toEqual({
      decision: 'refuse',
      refusal: 'AttemptNotClosing',
    });

    const closed = decide(CANCELLING, Idle, { type: 'close' });
    expect(closed).toEqual({ decision: 'commit', next: { state: 'closed' }, sendVerdict: false });
    if (closed.decision === 'commit') {
      expect(is_closed(closed.next)).toBe(true);
      expect(decide(SETTLED, closed.next, { type: 'close' })).toEqual({ decision: 'replay' });
    }
  });

  it('converges Host Decide vs Device ResolveLocal in both arrival orders', () => {
    const awaited = decide(RUNNING, Idle, { type: 'await', approvalId: 'a1' });
    expect(awaited).toEqual({
      decision: 'commit',
      next: { state: 'waiting', approvalId: 'a1' },
      sendVerdict: false,
    });
    if (awaited.decision !== 'commit') return;
    const waiting = awaited.next;
    expect(waiting_id(waiting)).toBe('a1');

    // Replay same await, refuse distinct concurrent await.
    expect(decide(RUNNING, waiting, { type: 'await', approvalId: 'a1' })).toEqual({ decision: 'replay' });
    expect(decide(RUNNING, waiting, { type: 'await', approvalId: 'a2' })).toEqual({
      decision: 'refuse',
      refusal: 'AlreadyWaiting',
    });

    // Order 1: Host Decide first, then ResolveLocal (same polarity -> replay; opposite -> device wins).
    const hostApproved = decide(RUNNING, waiting, {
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
      decide(RUNNING, hostApproved.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decide(RUNNING, hostApproved.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'reject', reason: 'no' },
      }),
    ).toEqual({ decision: 'refuse', refusal: 'Conflict' });
    expect(
      decide(RUNNING, hostApproved.next, {
        type: 'resolve_local',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decide(RUNNING, hostApproved.next, {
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
    const localRejected = decide(RUNNING, waiting, {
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
      decide(RUNNING, localRejected.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'reject', reason: 'host reason' },
      }),
    ).toEqual({ decision: 'replay' });
    expect(
      decide(RUNNING, localRejected.next, {
        type: 'decide',
        approvalId: 'a1',
        verdict: { decision: 'approve' },
      }),
    ).toEqual({ decision: 'refuse', refusal: 'Conflict' });
    expect(same_decision({ decision: 'reject' }, { decision: 'reject', reason: 'x' })).toBe(true);
  });

  it('tracks bounded FIFO history for late Await retries after newer approvals advance the head', () => {
    let state: HeadApproval = { state: 'decided', approvalId: 'a0', verdict: { decision: 'approve' } };
    let history: readonly string[] = [];
    for (let i = 1; i <= MAX_SETTLED_HISTORY + 5; i += 1) {
      const nextId = `a${i}`;
      const awaited = decide_with_history(RUNNING, state, history, { type: 'await', approvalId: nextId });
      expect(awaited.decision).toBe('commit');
      if (awaited.decision !== 'commit') return;
      history = remember_settled(history, state, awaited.next);
      const decided = decide_with_history(RUNNING, awaited.next, history, {
        type: 'decide',
        approvalId: nextId,
        verdict: { decision: 'approve' },
      });
      expect(decided.decision).toBe('commit');
      if (decided.decision !== 'commit') return;
      state = decided.next;
    }
    expect(history).toHaveLength(MAX_SETTLED_HISTORY);
    expect(history[0]).toBe('a5');
    expect(history[history.length - 1]).toBe(`a${MAX_SETTLED_HISTORY + 4}`);
    // Recent settled id replays as idempotent Await even after a newer approval took the head.
    expect(
      decide_with_history(RUNNING, state, history, { type: 'await', approvalId: 'a10' }),
    ).toEqual({ decision: 'replay' });
    // Evicted older id is no longer suppressed once outside the bounded FIFO window.
    expect(
      decide_with_history(RUNNING, state, history, { type: 'await', approvalId: 'a0' }),
    ).toEqual({ decision: 'commit', next: { state: 'waiting', approvalId: 'a0' }, sendVerdict: false });
  });
});
