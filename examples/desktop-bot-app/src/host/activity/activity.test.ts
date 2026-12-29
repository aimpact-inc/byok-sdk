import { BotError, botId, threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { ApprovalRefusedError, type LiveOutput, type Seen } from '@byok-sdk/host';
import { type AttemptId, attemptId, runId, tenantId } from '@byok-sdk/kernel';
import { type AgentEventOrUnknown, createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import type { DecidedApproval, RunningTurn } from '../bots/contract.ts';
import { createActivityDomain } from './domain.ts';
import { AttemptWatch, type AttemptWatchDeps } from './live.ts';

const NOW = 1_800_000_000_000;
const [ONE, TWO] = [attemptId('one.1'), attemptId('two.1')];
const CALENDAR = { server: 'calendar', tool: 'create_event' };

const turnOf = (attempt: AttemptId): RunningTurn => {
  const run = attempt.split('.')[0]!;
  return { bot: botId('writer'), thread: threadId('main/writer'), turn: turnId(`turn-${run}`), run: runId(run) };
};
const running = (...attempts: readonly AttemptId[]) => new Map(attempts.map(attempt => [attempt, turnOf(attempt)]));
const did = (attempt: AttemptId, ...events: readonly AgentEventOrUnknown[]): Seen => ({
  kind: 'output', output: createEnvelope('task.progress', { seq: 1, events: [...events] }, { taskId: attempt }) as LiveOutput,
});
const use = (tool: string, toolCallId: string, input: unknown = {}): AgentEventOrUnknown => ({ type: 'tool_use', tool, toolCallId, input });
const result = (tool: string, toolCallId: string, isError = false): AgentEventOrUnknown => ({ type: 'tool_result', tool, toolCallId, output: 'x', isError });

/** A Host that shows what a test says about each run. It knows the turns of `writer` and nothing else. */
class FakeHost {
  readonly #runs = new Map<string, { readonly seen: Seen[]; wake: () => void }>();
  readonly watched: string[] = [];
  readonly waiting = new Map<AttemptId, { approvalId: string; summary: string }>();
  readonly decideApproval = vi.fn(async (_tenant: unknown, attempt: AttemptId, approvalId: string) => {
    if (this.waiting.get(attempt)?.approvalId !== approvalId) throw new ApprovalRefusedError('NotWaiting');
    this.waiting.delete(attempt);
    this.say(attempt, { kind: 'approval', approval: null });
    return 'committed' as const;
  });

  say(attempt: AttemptId, seen: Seen): void {
    const run = this.#run(attempt.split('.')[0]!);
    run.seen.push(seen);
    run.wake();
  }

  ask(attempt: AttemptId, approvalId: string, summary: string): void {
    this.waiting.set(attempt, { approvalId, summary });
    this.say(attempt, { kind: 'approval', approval: { attempt, request: { approvalId, summary }, askedAt: new Date(NOW).toISOString() } });
  }

  get deps(): AttemptWatchDeps {
    const locate = async (_tenant: unknown, _person: unknown, { attempt }: { attempt: AttemptId }) => {
      if (attempt !== ONE && attempt !== TWO) throw new BotError('not_found');
      return turnOf(attempt);
    };
    const host = {
      tenant: tenantId('desk'),
      now: () => BigInt(NOW),
      app: { watch: async (_tenant: unknown, run: string, options: { signal: AbortSignal }) => this.#watch(run, options.signal) },
      runs: {
        approval: async (_tenant: unknown, attempt: AttemptId) => {
          const request = this.waiting.get(attempt);
          return request ? { attempt, request, askedAt: new Date(NOW).toISOString() } : null;
        },
        decideApproval: this.decideApproval,
        facts: async (_tenant: unknown, attempt: AttemptId) => attempt === ONE
          ? { offeredAt: '2026-11-12T00:00:00.000Z', terminalAt: '2026-11-12T00:02:30.000Z' }
          : { offeredAt: '2026-11-12T00:00:00.000Z' },
      },
      views: {
        locate,
        turns: async () => ({ items: [{ turn: { id: 'turn-one', ordinal: 21 } }, { turn: { id: 'turn-two', ordinal: 22 } }], next: null }),
      },
    };
    return {
      host: host as unknown as AttemptWatchDeps['host'],
      toolOf: summary => summary === 'Use calendar' ? CALENDAR : undefined,
    };
  }

  #run(id: string) {
    const run = this.#runs.get(id) ?? { seen: [], wake: () => {} };
    this.#runs.set(id, run);
    return run;
  }

  async* #watch(id: string, signal: AbortSignal): AsyncGenerator<Seen> {
    this.watched.push(id);
    const run = this.#run(id);
    for (let next = 0; !signal.aborted; next += 1) {
      if (next >= run.seen.length) {
        await new Promise<void>(resolve => {
          run.wake = resolve;
          signal.addEventListener('abort', () => resolve());
        });
      }
      const seen = run.seen[next];
      if (seen && !signal.aborted) yield seen;
    }
  }
}

function opened() {
  const host = new FakeHost();
  const live = new AttemptWatch(host.deps);
  const allowTool = vi.fn(async () => ({ ok: true as const, view: { revision: 1, productToolsets: [], tools: [] } }));
  const changed = vi.fn();
  const decided: DecidedApproval[] = [];
  live.onChanged(changed);
  live.onDecided(one => decided.push(one));
  return { host, live, changed, decided, allowTool, handlers: createActivityDomain({ live, permissions: { allowTool } }).handlers };
}

describe('the cards of the running tasks', () => {
  it('show the steps, the turn and the times, the newest task first', async () => {
    const { host, live, handlers } = opened();
    live.follow(running(ONE, TWO));
    host.say(ONE, did(ONE, use('read', 'a'), result('read', 'a', true), use('write', 'b')));
    // Another attempt of the same run.
    host.say(ONE, did(attemptId('one.2'), use('bash', 'c')));
    host.say(TWO, { kind: 'missed', count: 3 });
    await vi.waitFor(async () => {
      const [two, one] = await handlers['activity.cards'](undefined);
      expect(one).toMatchObject({
        taskId: ONE, botId: 'writer', turnId: 'turn-one', turnOrdinal: 21,
        startedAt: Date.parse('2026-11-12T00:00:00.000Z'), endedAt: Date.parse('2026-11-12T00:02:30.000Z'),
        approvals: null, summary: { tools: 2, activeTool: 'write', failures: 1, pendingApprovals: 0 },
      });
      expect(two).toMatchObject({ taskId: TWO, turnOrdinal: 22, timeline: { items: [], dropped: 3 } });
      expect(two).not.toHaveProperty('endedAt');
    });
    await live.close();
  });

  it('stay after the board let go of the task, which then has nothing to ask and no list', async () => {
    const { host, live, handlers } = opened();
    live.follow(running(ONE));
    const todos = [{ status: 'completed' }, { status: 'in_progress' }, { status: 'pending' }];
    host.say(ONE, did(ONE, use('TodoWrite', 'a', { todos }), result('TodoWrite', 'a')));
    host.ask(ONE, 'ap-1', 'Run git push?');
    await vi.waitFor(() => expect(live.of(ONE)).toEqual({
      approvals: [{ approvalId: 'ap-1', undoability: 'unknown', summary: 'Run git push?' }], todo: { done: 1, total: 3 },
    }));
    live.follow(running(ONE, TWO));
    live.follow(running(TWO));
    expect(live.of(ONE)).toEqual({ approvals: [], todo: null });
    await vi.waitFor(() => expect(host.watched).toEqual(['one', 'two']));
    await vi.waitFor(async () => expect((await handlers['activity.card']({ taskId: ONE })).summary).toEqual({ tools: 1, failures: 0, pendingApprovals: 0 }));
    await live.close();
  });

  it('tell of a new step and of a question, and not of a text that grows', async () => {
    const { host, live, changed } = opened();
    live.follow(running(ONE));
    host.say(ONE, did(ONE, { type: 'progress', text: 'Hello' }));
    host.say(ONE, did(ONE, use('read', 'a')));
    host.ask(ONE, 'ap-1', 'Run git push?');
    await vi.waitFor(() => expect(live.of(ONE).approvals).toHaveLength(1));
    expect(changed).toHaveBeenCalledTimes(2);
    await live.close();
  });
});

describe('an answer to a tool that asks', () => {
  it.each(['approve', 'reject'] as const)('reaches the task and whoever writes it down: %s', async decision => {
    const { host, live, decided, handlers } = opened();
    live.follow(running(ONE));
    host.ask(ONE, 'ap-1', 'Run git push?');
    await vi.waitFor(() => expect(live.of(ONE).approvals).toHaveLength(1));
    const answer = { taskId: ONE, approvalId: 'ap-1' };
    if (decision === 'approve') await handlers['activity.approve'](answer);
    else await handlers['activity.reject']({ ...answer, reason: 'Too early' });
    expect(host.decideApproval).toHaveBeenCalledWith('desk', ONE, 'ap-1', decision === 'approve' ? { decision } : { decision, reason: 'Too early' }, BigInt(NOW));
    expect(decided).toEqual([{
      bot: 'writer', thread: 'main/writer', turn: 'turn-one', approvalId: 'ap-1',
      kind: decision === 'approve' ? 'approve' : 'decline', question: 'Run git push?', at: NOW,
    }]);
    expect(live.of(ONE).approvals).toEqual([]);
    const card = await handlers['activity.card']({ taskId: ONE });
    expect(card.approvals?.items).toMatchObject([{ approvalId: 'ap-1', status: decision === 'approve' ? 'approved' : 'rejected', summary: 'Run git push?' }]);
    await live.close();
  });

  it('counts also when it could not be written down', async () => {
    const { host, live, handlers } = opened();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    live.onDecided(() => { throw new Error('busy'); });
    host.ask(ONE, 'ap-1', 'Run git push?');
    await expect(handlers['activity.approve']({ taskId: ONE, approvalId: 'ap-1' })).resolves.toBeNull();
    expect(warning).toHaveBeenCalled();
    warning.mockRestore();
  });

  it('is refused when nothing waits for it', async () => {
    const { host, decided, handlers } = opened();
    host.ask(ONE, 'ap-2', 'Run git push?');
    await expect(handlers['activity.approve']({ taskId: ONE, approvalId: 'ap-1' })).rejects.toThrow(ApprovalRefusedError);
    expect(decided).toEqual([]);
  });

  it('allows a tool for good only when the settings know it', async () => {
    const { host, live, allowTool, handlers } = opened();
    live.follow(running(ONE, TWO));
    host.ask(ONE, 'ap-1', 'Use calendar');
    host.ask(TWO, 'ap-2', 'Run rm -rf?');
    await vi.waitFor(() => expect(live.of(ONE).approvals).toEqual([{ approvalId: 'ap-1', undoability: 'unknown', summary: 'Use calendar', tool: CALENDAR }]));
    await vi.waitFor(() => expect(live.of(TWO).approvals).toHaveLength(1));
    await expect(handlers['activity.approve']({ taskId: TWO, approvalId: 'ap-2', always: true })).rejects.toMatchObject({ code: 'invalid_params' });
    expect(host.decideApproval).not.toHaveBeenCalled();
    await handlers['activity.approve']({ taskId: ONE, approvalId: 'ap-1', always: true });
    expect(allowTool).toHaveBeenCalledWith('calendar', 'create_event');
    await live.close();
  });
});

it('answers only for tasks of the owner and for complete calls', async () => {
  const { handlers } = opened();
  const calls: readonly (() => Promise<unknown> | unknown)[] = [
    () => handlers['activity.card']({ taskId: 'elsewhere.1' }),
    () => handlers['activity.approve']({ taskId: 'elsewhere.1', approvalId: 'ap-1' }),
    () => handlers['activity.reject']({ taskId: 'elsewhere.1', approvalId: 'ap-1' }),
    () => handlers['activity.card']({}),
    () => handlers['activity.approve']({ taskId: ONE }),
    () => handlers['activity.approve']({ taskId: ONE, approvalId: 'ap-1', all: true }),
    () => handlers['activity.reject']({ taskId: ONE, approvalId: 'ap-1', reason: 1 }),
  ];
  for (const call of calls) await expect(call()).rejects.toMatchObject({ code: 'invalid_params' });
});
