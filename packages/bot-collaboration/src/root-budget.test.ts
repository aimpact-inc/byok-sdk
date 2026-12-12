import { afterEach, expect, it, vi } from 'vitest';
import { hash } from '@byok-sdk/server/execution-core';
import { openTeam, teamHelper, type TestTeam } from './__tests__/team.test-support.js';
import { retainInLedger } from './commit.js';
import { botThreadId } from './rules/threads.js';

let fixture: TestTeam | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; vi.restoreAllMocks(); });
const t = teamHelper(() => fixture!);

async function finishWithTokens(id: string, inputTokens: number, outputTokens: number, document: unknown = {}) {
  const session = await t.running(id);
  session.emit({ type: 'usage', inputTokens, outputTokens });
  await session.finish(document);
  await vi.waitFor(async () => {
    await t.host().drain();
    expect(t.host().snapshot().turns[id]?.status).toBe('succeeded');
  }, { timeout: 5000 });
}

it('enforces per-root maxTokens via target.rootBudget and setRootLimit(root, policy) to stop open_thread and continue_thread without affecting other roots', async () => {
  fixture = await openTeam({ routeMessages: true });
  const [a] = await t.createBots(1) as [string];
  const host = t.host();

  // Root 1 has a per-root token cap of 500; its main Turn spends 200 and opens an executor thread.
  const root1 = await host.input('budget-r1', 'Start work', { threadId: host.mainThreadId(a), rootBudget: { maxTokens: 500 } });
  await finishWithTokens(root1, 150, 50, {
    open_thread: [{ localId: 'new_thread_1', title: 'Research', request: 'Dig in', provider: 'default', reason: 'worker' }],
  });
  expect(host.rootBudgetSpent(root1).tokens).toBe(200);

  const threadId = botThreadId(t.taskOf(root1), 'new_thread_1');
  const openTurn = hash(['thread_open', threadId]);
  // Executor spends 350 more tokens (total 550 >= 500) and tries to self-continue: K8 settles usage first and refuses continuation.
  await finishWithTokens(openTurn, 300, 50, {
    continue_thread: { request: 'Keep going' },
  });
  expect(host.rootBudgetSpent(root1).tokens).toBe(550);
  expect(Object.values(host.snapshot().turns).filter(turn => turn.root === root1 && turn.source === 'continuation')).toEqual([]);
  expect(host.snapshot().rejected).toContainEqual(expect.objectContaining({ action: 'continue_thread', reason: 'budget_exhausted' }));

  // Root 2 on the same Bot has no per-root cap and still opens a thread freely.
  const root2 = await host.input('budget-r2', 'Unbounded work', { threadId: host.mainThreadId(a) });
  await finishWithTokens(root2, 900, 100, {
    open_thread: [{ localId: 'new_thread_1', title: 'Peer task', request: 'Help out', provider: 'default', reason: 'worker' }],
  });
  const opened = hash(['thread_open', botThreadId(t.taskOf(root2), 'new_thread_1')]);
  expect(host.snapshot().turns[opened]).toMatchObject({ root: root2 });
  await t.finish(opened);
}, 60_000);

it('blocks a queued sibling Turn once its root hits maxTokens, persists the cap across reopen, and resumes when raised or cleared', async () => {
  fixture = await openTeam({ routeMessages: true });
  const [a] = await t.createBots(1) as [string];
  const host = t.host();

  const root = await host.input('sibling-r', 'Split two tasks', { threadId: host.mainThreadId(a), rootBudget: { maxTokens: 400 } });
  const session = await t.running(root);
  session.emit({ type: 'usage', inputTokens: 50, outputTokens: 50 });
  await session.finish({
    open_thread: [
      { localId: 'new_thread_1', title: 'Part A', request: 'Run A', provider: 'default', reason: 'first' },
      { localId: 'new_thread_2', title: 'Part B', request: 'Run B', provider: 'default', reason: 'second' },
    ],
  });
  await vi.waitFor(async () => {
    await host.drain();
    expect(host.snapshot().turns[root]?.status).toBe('succeeded');
  }, { timeout: 5000 });

  const taskId = t.taskOf(root);
  const threadA = botThreadId(taskId, 'new_thread_1');
  const threadB = botThreadId(taskId, 'new_thread_2');
  const turnA = hash(['thread_open', threadA]);
  const turnB = hash(['thread_open', threadB]);

  // Wait for Part A to run, then finish it with 350 tokens (total 450 >= 400); verify per-root cap persists across reopen and blocks queued Turns.
  await finishWithTokens(turnA, 300, 50);
  expect(host.rootBudgetSpent(root).tokens).toBe(450);

  // Add a follow-up Turn with an initial 0-token cap: persists across reopen and blocks queued Turns until setRootLimit clears it.
  const queued = await host.input('sibling-follow', 'Wait on budget', { threadId: threadA, rootBudget: { maxTokens: 0 } });
  await vi.waitFor(async () => {
    await host.drain();
    expect(host.snapshot().turns[queued]).toMatchObject({ status: 'blocked', blockedReason: 'Root budget exhausted' });
  }, { timeout: 5000 });
  expect(host.core.intent(queued)).toBeUndefined();

  // Reopen ledger: per-root budget override stays durable and keeps the Turn blocked.
  await fixture.reopen();
  await t.host().drain();
  expect(t.host().snapshot().turns[queued]).toMatchObject({ status: 'blocked', blockedReason: 'Root budget exhausted' });
  expect(t.host().core.intent(queued)).toBeUndefined();

  // Clearing the per-root limit unblocks and runs the queued Turn immediately.
  await t.host().setRootLimit(queued, null);
  await finishWithTokens(queued, 20, 10);
  expect(t.host().rootBudgetSpent(queued).tokens).toBe(30);

  // Cleanly finish turnB if it already started before turnA settled.
  if (t.host().snapshot().turns[turnB]?.conclusion === undefined) {
    await t.host().setRootLimit(root, null);
    await t.finish(turnB);
  }
}, 60_000);

it('reads settled token spend from archived rows after root retention', async () => {
  fixture = await openTeam({ routeMessages: true });
  const [a] = await t.createBots(1) as [string];
  const host = t.host();

  const root1 = await host.input('ret-1', 'First', { threadId: host.mainThreadId(a) });
  await finishWithTokens(root1, 240, 60);
  expect(host.rootBudgetSpent(root1).tokens).toBe(300);

  const root2 = await host.input('ret-2', 'Second', { threadId: host.mainThreadId(a) });
  await finishWithTokens(root2, 10, 5);

  const retained = retainInLedger(fixture.ledger, {
    acknowledgedRoots: [root1],
    now: Date.now(),
    retentionMs: 7 * 86_400_000,
  }, { contextTurnLimit: 1, handoff: { recentBytes: 0, earlyBytes: 0, totalBytes: 1024 } });
  expect(retained.archivedRoots).toBe(1);
  expect(host.snapshot().budgets[root1]).toBeUndefined();
  expect(host.rootBudgetSpent(root1).tokens).toBe(300);
}, 60_000);
