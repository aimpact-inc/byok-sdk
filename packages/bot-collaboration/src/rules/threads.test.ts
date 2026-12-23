import { expect, it } from 'vitest';
import type { BotTurnOutcome } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addTurn, type Turn } from './turn';
import { admitUserInput, COALESCE_DEFAULTS, type BotFacts, type InputFields } from './coalesce';
import type { AutonomyGate } from './autonomy';
import { outcomeSchema, type ContextState } from './schema';
import { applyBotForward, applyBotReact, applyMessageThread, applyOpenThread, applyResolveThread, applyRetargetThread, applyRetitleThread,
  closeThread, markThreadViewed, openOwnerThread, ownerForward, readyThreadCleanups, recordThreadSession, reopenThread, settleThreadCleanups,
  type ThreadActionState } from './thread-actions';
import { retryDeclinedResume } from './terminal-facts';
import { addMainThread, addThread, BOT_ACTIVE_THREADS_MAX, cutTitle, forwardRefs, mainThreadId, REACT_TARGETS_MAX, REACTION_MAX_PER_MESSAGE, reactRefs,
  reactionMessageKey, routineThreadId, stateThreadFacts, THREAD_OPEN_LIMIT, THREAD_OVERVIEW_MAX, ThreadError, threadMessageTurnId, threadOverview, threadStatus,
  type ThreadFacts, type ThreadStatus } from './threads';
import { watchThreadId } from './watches';
import { isAutonomous } from './priority';
import { contextTurns } from './context';

/** ADR-057 acceptance on plain rows: two Bots with their main threads, and an owner Turn of `main` in its main thread. */
const auto: AutonomyGate = { autonomy: 'auto', record: () => { throw new Error('auto records nothing'); } };
const MAIN = mainThreadId('main');
function setup() {
  const bot = (id: string) => ({ id, name: id, role: 'Member', mainBot: id === 'main', archived: false, readyRevision: '1',
    execution: { deviceId: 'device', payload: { agentRef: { agentId: id, profileRevision: '1' } } } });
  const state = {
    team: { bots: { main: bot('main'), helper: bot('helper') }, notes: [], homeOperations: [] },
    threads: {}, threadViews: {}, reactions: {}, turns: {}, budgets: {}, replies: {}, rejected: [], audit: [],
    cards: {}, questions: {}, sequence: 0, inputs: {}, inputBatches: {},
  } as unknown as ThreadActionState & ContextState;
  addMainThread(state, 'main', 0); addMainThread(state, 'helper', 0);
  const owner = addTurn(state, { id: 'owner', root: 'owner', source: 'user', request: 'Plan the week', botId: 'main', threadId: MAIN, authority: 'owner' });
  const refused: Array<[string, string]> = [];
  const accept = (action: string, work: () => void) => {
    try { work(); } catch (error) { refused.push([action, error instanceof ThreadError ? error.code : String(error)]); }
  };
  return { state, owner, refused, accept };
}
const opens = (...ids: string[]): BotTurnOutcome => ({ open_thread: ids.map((localId, n) => ({ localId, title: `Thread ${n}`, request: `Work ${n}`, provider: 'default', reason: `Reason ${n}` })) }) as never;
const allowDefault = (_botId: string, providerKey: string) => providerKey === 'default' ? {} : undefined;
/** The Host's `contentDigest`. The rules import no Node module, so the test uses Web Crypto. */
const digest = async (text: string) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex')}`;

it('assigns each Turn once and counts independently within a thread', () => {
  const { state, owner } = setup();
  const other = openOwnerThread(state, 'main', { requestId: 'other', title: 'Other' }, 1);
  const input = (id: string, threadId: string) => ({ id, root: id, source: 'user' as const, request: id,
    botId: 'main', threadId, authority: 'owner' as const });
  const next = input('next', MAIN);
  expect(owner.ordinal).toBe(1);
  expect(addTurn(state, input('other-first', other)).ordinal).toBe(1);
  expect(addTurn(state, next).ordinal).toBe(2);
  expect(addTurn(state, next).ordinal).toBe(2);
  expect(addTurn(state, input('last', MAIN)).ordinal).toBe(3);
});

it('D3 / D5: a root opens at most four threads, stores provider and reason, and refuses unavailable provider without substituting or spending budget', () => {
  const { state, owner, refused, accept } = setup();
  applyOpenThread(state, owner, 'task-bad', { open_thread: [{ localId: 'new_thread_1', title: 'Bad', request: 'Run', provider: 'missing', reason: 'try' }] }, 0, accept, auto, allowDefault);
  expect(refused).toEqual([['open_thread', 'provider_unavailable']]);
  expect(state.budgets[owner.root]!.thread).toBe(0);
  expect(Object.values(state.threads).filter(t => t.origin === 'bot')).toHaveLength(0);
  refused.length = 0;

  applyOpenThread(state, owner, 'task-1', opens('new_thread_1', 'new_thread_2', 'new_thread_3'), 1, accept, auto, allowDefault);
  // A follow-up Turn of the same root shares its budget.
  const next = addTurn(state, { id: 'next', root: owner.root, source: 'thread_report', request: 'More', botId: 'main', threadId: MAIN, authority: 'owner' });
  applyOpenThread(state, next, 'task-2', opens('new_thread_1', 'new_thread_2'), 2, accept, auto, allowDefault);
  expect(state.budgets[owner.root]!.thread).toBe(THREAD_OPEN_LIMIT);
  expect(refused).toEqual([['open_thread', 'thread_budget_exhausted']]);
  const opened = Object.values(state.threads).filter(thread => thread.origin === 'bot');
  expect(opened).toHaveLength(4);
  // Each new thread stores provider and reason, and starts with a thread_open Turn inheriting root and authority.
  for (const thread of opened) {
    expect(thread).toMatchObject({ botId: 'main', state: 'open', parentThreadId: MAIN, provider: 'default', reason: expect.stringMatching(/^Reason \d+$/) });
    expect(state.turns[hash(['thread_open', thread.id])]).toMatchObject({ source: 'thread_open', root: owner.root, authority: 'owner', threadId: thread.id });
  }
  // A replayed outcome opens nothing new and spends nothing.
  applyOpenThread(state, owner, 'task-1', opens('new_thread_1'), 3, accept, auto, allowDefault);
  expect(state.budgets[owner.root]!.thread).toBe(THREAD_OPEN_LIMIT);

  // A fallback returned by resolveProvider is stored on the opened thread and surfaced by threadStatus (open and closed).
  const fbState = setup();
  const withFallback = (_b: string, key: string) => key === 'default'
    ? { fallback: { picked: 'claude:haiku', reason: 'reauth_required' as const } } : undefined;
  applyOpenThread(fbState.state, fbState.owner, 'task-fb', opens('new_thread_1'), 5, fbState.accept, auto, withFallback);
  const fbThread = Object.values(fbState.state.threads).find(t => t.origin === 'bot')!;
  expect(fbThread.providerFallback).toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });
  expect(threadStatus(fbThread, stateThreadFacts(fbState.state, fbThread.id)).providerFallback)
    .toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });
  fbThread.state = 'closed';
  fbThread.closedAt = 10;
  expect(threadStatus(fbThread, stateThreadFacts(fbState.state, fbThread.id)).providerFallback)
    .toEqual({ picked: 'claude:haiku', reason: 'reauth_required' });
});

it('D9: a Bot has at most 16 active threads with open work; idle threads do not count, and the 17th active is refused with bot_active_thread_limit', () => {
  const { state, owner, refused, accept } = setup();
  // Open idle threads (no open work) do not count toward BOT_ACTIVE_THREADS_MAX.
  for (let n = 0; n < 5; n++) addThread(state, { id: `idle-${n}`, botId: 'main', title: `Idle ${n}`, origin: 'bot', createdAt: 0 });
  // 16 open non-main threads with open work (queued Turn -> waiting) fill the cap.
  for (let n = 0; n < BOT_ACTIVE_THREADS_MAX; n++) {
    const id = `active-${n}`;
    addThread(state, { id, botId: 'main', title: `T${n}`, origin: 'bot', createdAt: 0 });
    addTurn(state, { id: `turn-${n}`, root: `turn-${n}`, source: 'thread_open', request: 'run', botId: 'main', threadId: id, authority: 'owner' });
  }
  // Another Bot's active threads do not count.
  addThread(state, { id: 'helper-bot', botId: 'helper', title: 'H', origin: 'bot', createdAt: 0 });
  addTurn(state, { id: 'helper-turn', root: 'helper-turn', source: 'thread_open', request: 'run', botId: 'helper', threadId: 'helper-bot', authority: 'owner' });
  applyOpenThread(state, owner, 'task', opens('new_thread_1'), 1, accept, auto, allowDefault);
  expect(refused).toEqual([['open_thread', 'bot_active_thread_limit']]);
  expect(state.budgets[owner.root]!.thread).toBe(0);
  // Concluding one active thread so it leaves open work frees a slot.
  state.turns['turn-0']!.status = 'succeeded';
  state.turns['turn-0']!.conclusion = 'succeeded';
  state.turns['turn-0']!.endSeq = ++state.sequence;
  state.turns['turn-0']!.endedAt = 1;
  applyOpenThread(state, owner, 'task', opens('new_thread_1'), 2, accept, auto, allowDefault);
  expect(refused).toHaveLength(1);
});

it('D10: in observe, autonomous open_thread records as would-do while owner-input open_thread creates directly', () => {
  const { state, owner, refused, accept } = setup();
  const recorded: unknown[] = [];
  const observeGate: AutonomyGate = { autonomy: 'observe', record: (action, index, detail) => { recorded.push([action, index, detail]); } };
  const autonomous = addTurn(state, { id: 'rep', root: 'rep', source: 'thread_report', request: 'Report', botId: 'main', threadId: MAIN, authority: 'owner' });
  applyOpenThread(state, autonomous, 'task-auto', opens('new_thread_1'), 1, accept, observeGate, allowDefault);
  expect(recorded).toEqual([['open_thread', 0, { localId: 'new_thread_1', title: 'Thread 0', request: 'Work 0', provider: 'default', reason: 'Reason 0' }]]);
  expect(refused).toEqual([]);
  expect(Object.values(state.threads).some(thread => thread.origin === 'bot')).toBe(false);

  // Owner-input-triggered open_thread creates directly even in observe.
  applyOpenThread(state, owner, 'task-owner', opens('new_thread_1'), 2, accept, observeGate, allowDefault);
  expect(recorded).toHaveLength(1);
  expect(Object.values(state.threads).filter(thread => thread.origin === 'bot')).toHaveLength(1);
});

it('D5: message_thread creates non-forwardable thread_message Turn inheriting root with bot authority, and refuses invalid targets', () => {
  const { state, owner, refused, accept } = setup();
  const target = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Topic' }, 1);
  const helperThread = openOwnerThread(state, 'helper', { requestId: 'h1', title: 'Helper' }, 1);
  const msgOutcome: BotTurnOutcome = { message_thread: [{ threadId: target, text: 'Focus on section 2' }] };
  applyMessageThread(state, owner, 'task-m1', msgOutcome, accept);
  applyMessageThread(state, owner, 'task-m1', msgOutcome, accept); // idempotent
  const msgTurn = state.turns[threadMessageTurnId('task-m1', 0)]!;
  expect(msgTurn).toMatchObject({ root: owner.root, source: 'thread_message', authority: 'bot', botId: 'main', threadId: target, request: 'Focus on section 2' });
  expect(isAutonomous(msgTurn)).toBe(true);
  expect(forwardRefs(msgTurn)).toEqual([]);
  // Cannot be forwarded again, and executor threads cannot call message_thread.
  applyBotForward(state, msgTurn, { forward_to_thread: [{ messageRef: msgTurn.id, threadId: MAIN }] }, accept);
  applyMessageThread(state, msgTurn, 'task-m2', { message_thread: [{ threadId: target, text: 'Loop' }] }, accept);
  // Cannot message main, other Bot, closed thread, or blank text.
  applyMessageThread(state, owner, 'task-m3', { message_thread: [{ threadId: MAIN, text: 'Hi' }] }, accept);
  applyMessageThread(state, owner, 'task-m4', { message_thread: [{ threadId: helperThread, text: 'Hi' }] }, accept);
  state.threads[target]!.state = 'closed';
  applyMessageThread(state, owner, 'task-m5', { message_thread: [{ threadId: target, text: 'Hi' }] }, accept);
  expect(refused).toEqual([
    ['forward_to_thread', 'not_main_thread'],
    ['message_thread', 'not_main_thread'],
    ['message_thread', 'main_thread'],
    ['message_thread', 'thread_bot_mismatch'],
    ['message_thread', 'thread_closed'],
  ]);
  // thread_message and thread_report are valid external history sources too.
  expect(contextTurns([
    { id: 'tm', root: 'r', threadId: target, source: 'thread_message', request: 'x', status: 'succeeded', outcomeSummary: [] },
    { id: 'tr', root: 'r', threadId: target, source: 'thread_report', request: 'y', status: 'succeeded', outcomeSummary: [] },
  ], target)).toHaveLength(2);
  expect(isAutonomous({ source: 'thread_report' })).toBe(false);
});

it('D5: retitle_thread and retarget_thread accept on main, keep the previous session for the next offer, and refuse unavailable provider or invalid targets', () => {
  const { state, owner, refused, accept } = setup();
  const target = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Initial' }, 1);
  state.threads[target]!.provider = 'fast';
  state.threads[target]!.session = { provider: 'fast', runtimeId: 'claude', profileRevision: '1', sessionRef: 'sess-1' };
  const execTurn = addTurn(state, { id: 'e1', root: 'e1', source: 'user', request: 'Work', botId: 'main', threadId: target, authority: 'owner' });

  // Retitle accepts on main, refuses on executor / main target / blank / closed
  applyRetitleThread(state, owner, { retitle_thread: [{ threadId: target, title: 'Renamed' }] }, accept);
  expect(state.threads[target]!.title).toBe('Renamed');
  applyRetitleThread(state, execTurn, { retitle_thread: [{ threadId: target, title: 'Nope' }] }, accept);
  applyRetitleThread(state, owner, { retitle_thread: [{ threadId: MAIN, title: 'Nope' }] }, accept);
  applyRetitleThread(state, owner, { retitle_thread: [{ threadId: target, title: '   ' }] }, accept);

  // Retarget refuses unavailable provider without mutating provider or session
  const available = (_b: string, key: string) => key === 'deep' ? {} : undefined;
  state.threads[target]!.providerFallback = { picked: 'picked-old', reason: 'reauth_required' };
  applyRetargetThread(state, owner, { retarget_thread: [{ threadId: target, provider: 'offline', reason: 'switch' }] }, accept, available);
  expect(state.threads[target]).toMatchObject({
    provider: 'fast',
    providerFallback: { picked: 'picked-old', reason: 'reauth_required' },
    session: { provider: 'fast', runtimeId: 'claude', profileRevision: '1', sessionRef: 'sess-1' },
  });
  // Retarget accepts available provider, updates provider + reason, clears creation-time fallback and retains session identity
  applyRetargetThread(state, owner, { retarget_thread: [{ threadId: target, provider: 'deep', reason: 'needs deep reasoning' }] }, accept, available);
  expect(state.threads[target]).toMatchObject({ provider: 'deep', reason: 'needs deep reasoning' });
  expect(state.threads[target]!.providerFallback).toBeUndefined();
  expect(state.threads[target]!.session?.provider).toBe('fast');
  // Executor cannot retarget, main thread cannot be retargeted
  applyRetargetThread(state, execTurn, { retarget_thread: [{ threadId: target, provider: 'deep', reason: 'nope' }] }, accept, available);
  applyRetargetThread(state, owner, { retarget_thread: [{ threadId: MAIN, provider: 'deep', reason: 'nope' }] }, accept, available);

  expect(refused).toEqual([
    ['retitle_thread', 'not_main_thread'],
    ['retitle_thread', 'main_thread'],
    ['retitle_thread', 'invalid_title'],
    ['retarget_thread', 'provider_unavailable'],
    ['retarget_thread', 'not_main_thread'],
    ['retarget_thread', 'main_thread'],
  ]);
});

it('D7 / #3144: a resolve_thread item from a model Turn is refused, and a reopen clears the session and marks the next offer', () => {
  const { state, owner, refused, accept } = setup();
  const tA = openOwnerThread(state, 'main', { requestId: 'a', title: 'A' }, 1);
  const turnA = addTurn(state, { id: 'ta', root: 'ta', source: 'user', request: 'Do A', botId: 'main', threadId: tA, authority: 'owner' });
  // Evidence does not change the refusal (ADR-0082 §2 as revised by #3144).
  const evidence = [{ kind: 'test' as const, ref: 'vitest: 12 passed' }];
  applyResolveThread({ resolve_thread: [{ threadId: tA, evidence }] }, accept);
  applyResolveThread({ resolve_thread: [{ threadId: tA, evidence }] }, accept);
  expect(state.threads[tA]!.state).toBe('open');
  expect(turnA.conclusion).toBeUndefined();
  expect(owner.conclusion).toBeUndefined();
  expect(refused).toEqual([['resolve_thread', 'not_own_thread'], ['resolve_thread', 'not_own_thread']]);

  state.threads[tA]!.session = { provider: 'fast', runtimeId: 'claude', profileRevision: '1', sessionRef: 's1' };
  reopenThread(state, tA, 5);
  expect(state.threads[tA]).not.toHaveProperty('reopened');
  closeThread(state, tA, 10, { intent: () => undefined, submitted: () => false }, () => {}, false);
  expect(state.threads[tA]).not.toHaveProperty('session');
  reopenThread(state, tA, 20);
  expect(state.threads[tA]).toMatchObject({ state: 'open', idleFrom: 20, reopened: true });
  reopenThread(state, tA, 30);
  expect(state.threads[tA]!.idleFrom).toBe(20);
  // A second close at the time of the first gets a cleanup of its own and drops the reopen mark.
  closeThread(state, tA, 10, { intent: () => undefined, submitted: () => false }, () => {}, false);
  expect(state.threads[tA]).not.toHaveProperty('reopened');
  expect(Object.keys(state.threadCleanups!)).toHaveLength(2);
});

it('D7 / #3144: a close waits on a Turn whose intent concluded before K8 synced it, so its session goes to the cleanup', () => {
  const { state } = setup();
  const tA = openOwnerThread(state, 'main', { requestId: 'a', title: 'A' }, 1);
  const turn = addTurn(state, { id: 'ta', root: 'ta', source: 'user', request: 'Do A', botId: 'main', threadId: tA, authority: 'owner' });
  // K4 concluded the intent (from a server event or its own timer) and K8 has not synced the Turn.
  closeThread(state, tA, 10, { intent: id => id === turn.id ? { taskId: 'task-a', conclusion: 'succeeded' } : undefined, submitted: () => true }, () => {}, false);
  const session = { provider: 'fast', runtimeId: 'claude', profileRevision: '1', sessionRef: 's-late' };
  recordThreadSession(state, turn, session);
  turn.status = 'succeeded'; turn.conclusion = 'succeeded';
  settleThreadCleanups(state, 20, () => {});
  expect(readyThreadCleanups(state)).toEqual([expect.objectContaining({ threadId: tA, session })]);
  expect(state.threads[tA]).not.toHaveProperty('session');
});

it('D7 / #3144: a declined resume that a close waits on does not retry after a reopen', () => {
  const { state } = setup();
  const tA = openOwnerThread(state, 'main', { requestId: 'a', title: 'A' }, 1);
  const turn = addTurn(state, { id: 'ta', root: 'ta', source: 'user', request: 'Do A', botId: 'main', threadId: tA, authority: 'owner' });
  closeThread(state, tA, 10, { intent: () => ({ taskId: 'task-a' }), submitted: () => true }, () => {}, false);
  reopenThread(state, tA, 20);
  const decline = { type: 'task.decline', task_id: 'task-a', payload: { code: 'reader_session_unavailable', retryable: false } } as const;
  expect(retryDeclinedResume(state as never, turn, 'declined', 'resume', decline as never)).toBe(false);
  expect(turn.sessionReset).toBeUndefined();
  expect(state.threads[tA]!.reopened).toBe(true);
});

it('ADR-0082: stateThreadFacts exposes questionFacts (with answeredAt) and cardFacts (with decidedAt)', () => {
  const { state, owner } = setup();
  state.questions.q1 = {
    id: 'q1',
    turnId: owner.id,
    value: {
      question: 'Ship now?',
      answerKind: 'single_choice',
      options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      recommended: 'yes',
      undoable: false,
      expires: { minutes: 10, default: 'no' },
    },
    expiresAt: 600_000,
  };
  state.questions.q2 = {
    id: 'q2',
    turnId: owner.id,
    value: {
      question: 'Style?',
      answerKind: 'single_choice',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
      recommended: 'a',
      undoable: true,
      expires: { minutes: 5, default: 'a' },
    },
    expiresAt: 300_000,
    answer: 'a',
    answeredBy: 'expiry',
    answeredAt: 300_000,
  };
  state.cards.c1 = {
    id: 'c1',
    turnId: owner.id,
    action: { action: 'send_message', summary: 'Send note', draft: { text: 'hi' } },
    state: 'pending',
    expiresAt: 900_000,
  };
  state.cards.c2 = {
    id: 'c2',
    turnId: owner.id,
    action: { action: 'send_message', summary: 'Send alert', draft: { text: 'go' } },
    state: 'confirmed',
    expiresAt: 900_000,
    decidedAt: 420_000,
    conclusion: 'succeeded',
  };
  const facts = stateThreadFacts(state, MAIN);
  expect(facts.questions).toEqual(['q1']);
  expect(facts.questionFacts).toEqual([
    { id: 'q1', turnId: owner.id, answerKind: 'single_choice', undoable: false, expiresAt: 600_000, default: 'no' },
    { id: 'q2', turnId: owner.id, answerKind: 'single_choice', undoable: true, expiresAt: 300_000, default: 'a', answer: 'a', answeredBy: 'expiry', answeredAt: 300_000 },
  ]);
  expect(facts.cards).toEqual(['c1']);
  expect(facts.cardFacts).toEqual([
    { id: 'c1', turnId: owner.id, action: 'send_message', summary: 'Send note', state: 'pending', expiresAt: 900_000 },
    { id: 'c2', turnId: owner.id, action: 'send_message', summary: 'Send alert', state: 'confirmed', expiresAt: 900_000, decidedAt: 420_000, conclusion: 'succeeded' },
  ]);
});

it('D7 R5: threadOverview caps at 16, orders needs_you first then most recently active, and excludes main and closed threads', () => {
  const { state } = setup();
  const ids: string[] = [];
  for (let i = 0; i < 18; i++) {
    const id = openOwnerThread(state, 'main', { requestId: `r-${i}`, title: `T${i}` }, i);
    state.threads[id]!.provider = 'fast';
    addTurn(state, { id: `turn-${i}`, root: `turn-${i}`, source: 'user', request: `Opening ${i}`, botId: 'main', threadId: id, authority: 'owner' });
    ids.push(id);
  }
  state.threads[ids[17]!]!.state = 'closed';
  const overview = threadOverview(state, 'main', { [ids[0]!]: { status: 'needs_you', reason: { kind: 'question', questionId: 'q0' }, latestReportSummary: 'Waiting on choice' } });
  expect(overview).toHaveLength(THREAD_OVERVIEW_MAX);
  expect(overview[0]).toEqual({ id: ids[0], title: 'T0', origin: 'owner', status: 'needs_you', reason: { kind: 'question', questionId: 'q0' },
    provider: 'fast', openingRequest: 'Opening 0', latestReportSummary: 'Waiting on choice' });
  expect(overview.map(e => e.id)).not.toContain(MAIN);
  expect(overview.map(e => e.id)).not.toContain(ids[17]);
});

it('D7: main sees the owner\'s latest message written directly in a thread, but not the opening request or a forward', () => {
  const { state } = setup();
  const id = openOwnerThread(state, 'main', { requestId: 'r-direct', title: 'Markets' }, 0);
  addTurn(state, { id: 'open', root: 'open', source: 'user', request: 'Check markets', botId: 'main', threadId: id, authority: 'owner' });
  expect(threadOverview(state, 'main')[0]!.latestOwnerInput).toBeUndefined();
  addTurn(state, { id: 'direct', root: 'direct', source: 'user', request: 'Only US and HK', botId: 'main', threadId: id, authority: 'owner' });
  addTurn(state, { id: 'fwd', root: 'fwd', source: 'user', request: 'quoted', botId: 'main', threadId: id, authority: 'owner',
    forwardedFrom: { turnId: 'direct' } } as never);
  expect(threadOverview(state, 'main')[0]).toMatchObject({ openingRequest: 'Check markets', latestOwnerInput: 'Only US and HK' });
});

it('D4b: a forwarded Bot reply has bot authority, so its Turn gets no management, and a body that does not match is refused', async () => {
  const { state, owner } = setup();
  owner.status = 'succeeded'; owner.conclusion = 'succeeded';
  const body = 'The draft is ready.';
  state.replies.task = { turnId: owner.id, messageId: 'm1', contentHash: await digest(body), contentType: 'text/markdown', acceptedAt: 0 };
  const target = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Review' }, 1);
  const other = await digest('Another text');
  expect(() => ownerForward(state, { turnId: owner.id }, { botId: 'main', threadId: target, body: { text: 'Another text', digest: other } }))
    .toThrow(expect.objectContaining({ code: 'content_mismatch' }));
  expect(() => ownerForward(state, { turnId: owner.id }, { botId: 'main', threadId: target })).toThrow(expect.objectContaining({ code: 'content_mismatch' }));
  const id = ownerForward(state, { turnId: owner.id }, { botId: 'main', threadId: target, note: 'Check this', body: { text: body, digest: await digest(body) } });
  const forwarded = state.turns[id]!;
  expect(forwarded).toMatchObject({ source: 'user', root: id, threadId: target, authority: 'bot', forwardedFrom: { turnId: owner.id } });
  expect(forwarded.request).toContain(body);
  // The Main Bot's management actions need owner authority (§6.1), so a forwarded Bot reply cannot reach them.
  const schema = outcomeSchema('main', state, forwarded);
  for (const action of ['create_bot', 'update_bot', 'delete_bot', 'team_note']) expect(schema.properties).not.toHaveProperty(action);
  // An owner input keeps owner authority.
  const input = ownerForward(state, { turnId: owner.id, inputId: owner.id }, { botId: 'main', threadId: target });
  expect(state.turns[input]).toMatchObject({ authority: 'owner', forwardedFrom: { turnId: owner.id, inputId: owner.id } });
});

it('D4b: a repeat forward of the same message to the same thread is the same Turn and spends nothing', () => {
  const { state, owner, refused, accept } = setup();
  const target = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Errands' }, 1);
  const first = ownerForward(state, { turnId: owner.id, inputId: owner.id }, { botId: 'main', threadId: target });
  expect(ownerForward(state, { turnId: owner.id, inputId: owner.id }, { botId: 'main', threadId: target })).toBe(first);
  // ADR-057 D5: a Bot forward is capped only by its per-outcome limit and does not spend `open_thread` budget.
  const forward = { forward_to_thread: [{ messageRef: owner.id, threadId: target }] } as unknown as BotTurnOutcome;
  const other = openOwnerThread(state, 'main', { requestId: 'r2', title: 'Other' }, 1);
  const toOther = { forward_to_thread: [{ messageRef: owner.id, threadId: other, note: 'For you' }] } as unknown as BotTurnOutcome;
  applyBotForward(state, owner, toOther, accept);
  applyBotForward(state, owner, toOther, accept);
  expect(state.budgets[owner.root]!.thread).toBe(0);
  const botForward = Object.values(state.turns).find(turn => turn.source === 'forward')!;
  expect(botForward).toMatchObject({ root: owner.root, threadId: other, authority: 'owner' });
  // The owner already forwarded it to `target`: the Bot's forward there is that same Turn.
  applyBotForward(state, owner, forward, accept);
  expect(state.budgets[owner.root]!.thread).toBe(0);
  expect(refused).toEqual([]);
  // A forward Turn (on an executor thread) cannot forward again.
  applyBotForward(state, botForward, forward, accept);
  expect(refused).toEqual([['forward_to_thread', 'not_main_thread']]);
  // Even a forward Turn placed on main cannot be forwarded again.
  const mainForward = addTurn(state, { id: 'mf', root: owner.root, source: 'forward', request: 'quoted', botId: 'main', threadId: MAIN, authority: 'owner', forwardedFrom: { turnId: owner.id, inputId: owner.id } });
  applyBotForward(state, mainForward, forward, accept);
  expect(refused).toEqual([['forward_to_thread', 'not_main_thread'], ['forward_to_thread', 'not_forwardable']]);
});

it('D1, D4: inputs that alternate between two threads of a busy Bot coalesce per thread', () => {
  const { state } = setup();
  const a = openOwnerThread(state, 'main', { requestId: 'a', title: 'A' }, 0), b = openOwnerThread(state, 'main', { requestId: 'b', title: 'B' }, 0);
  const busy: BotFacts = { busy: true, configKey: ['1', 'default'], archived: false };
  const input = (key: string, threadId: string): InputFields => ({ id: hash(['user', threadId, key]), key, botId: 'main', threadId, request: key, sender: 'owner', authority: 'owner' });
  const order = [['a1', a], ['b1', b], ['a2', a], ['b2', b]] as const;
  order.forEach(([key, thread], n) => admitUserInput(state, input(key, thread), { bot: busy }, COALESCE_DEFAULTS, 1000 + n));
  const batches = Object.values(state.inputBatches!);
  expect(batches.map(batch => [batch.threadId, batch.inputIds.length, batch.state])).toEqual([[a, 2, 'open'], [b, 2, 'open']]);
  // ADR-057 D3/D7: a new Turn on `main` does not disturb open batches on executor threads `a` and `b`.
  addTurn(state, { id: 'answer-main', root: 'owner', source: 'answer', request: 'x', botId: 'main', threadId: MAIN, authority: 'owner' });
  expect(batches.map(batch => batch.state)).toEqual(['open', 'open']);
  // A new Turn on thread `a` seals only `a`'s batch; `b` stays open until its own boundary.
  const nextA = addTurn(state, { id: 'answer-a', root: 'owner', source: 'answer', request: 'x', botId: 'main', threadId: a, authority: 'owner' });
  const sealed = Object.values(state.turns).filter(turn => turn.inputIds);
  expect(sealed.map(turn => turn.threadId)).toEqual([a]);
  expect(batches[1]!.state).toBe('open');
  expect(Object.keys(state.turns).indexOf(nextA.id)).toBeGreaterThan(Object.keys(state.turns).indexOf(sealed[0]!.id));
});

it('D4a: closing a thread disposes of its open work, refuses new Turns there, and reopening revives nothing', () => {
  const { state } = setup();
  const thread = openOwnerThread(state, 'main', { requestId: 'r', title: 'Trip' }, 0);
  const turn = (id: string): Turn => addTurn(state, { id, root: id, source: 'user', request: id, botId: 'main', threadId: thread, authority: 'owner' });
  const queued = turn('queued'), frozen = turn('frozen'), running = turn('running'), done = turn('done');
  done.status = 'succeeded'; done.conclusion = 'succeeded';
  state.cards.c = { id: 'c', turnId: done.id, action: { action: 'send_message', summary: 'Send', draft: { text: 'x' } }, state: 'pending', expiresAt: 10 };
  state.questions.q = { id: 'q', turnId: done.id, value: { question: 'Which?', answerKind: 'text' } };
  admitUserInput(state, { id: 'later', key: 'later', botId: 'main', threadId: thread, request: 'later', sender: 'owner', authority: 'owner' },
    { bot: { busy: true, configKey: ['1', 'default'], archived: false } }, COALESCE_DEFAULTS, 1);
  const published: string[] = [];
  const facts = { intent: (id: string) => id === 'frozen' || id === 'running' ? { taskId: `task-${id}` } : undefined, submitted: (id: string) => id === 'running' };
  expect(closeThread(state, thread, 5, facts, key => { published.push(key); }, false)).toEqual({ cancel: ['frozen'] });
  expect(state.threads[thread]).toMatchObject({ state: 'closed', closedAt: 5 });
  expect(queued).toMatchObject({ status: 'failed', conclusion: 'cancelled' });
  expect(published).toEqual([`bot-turn:${queued.id}`]);
  expect(running.conclusion).toBeUndefined();
  expect(state.cards.c!.state).toBe('expired');
  expect(state.questions.q!.closed).toBe(true);
  expect(Object.values(state.inputBatches!)).toEqual([expect.objectContaining({ state: 'sealed', sealReason: 'thread_closed' })]);
  expect(() => turn('new')).toThrow(expect.objectContaining({ code: 'thread_closed' }));
  // A repeat close changes nothing. The main thread never closes; an open routine's thread waits for the routine to end.
  expect(closeThread(state, thread, 6, facts, () => {}, false)).toEqual({ cancel: [] });
  expect(() => closeThread(state, MAIN, 6, facts, () => {}, false)).toThrow(expect.objectContaining({ code: 'main_thread' }));
  addThread(state, { id: routineThreadId('main', 'r1'), botId: 'main', title: 'Daily', origin: 'routine', createdAt: 0 });
  expect(() => closeThread(state, routineThreadId('main', 'r1'), 6, facts, () => {}, true)).toThrow(expect.objectContaining({ code: 'routine_open' }));
  reopenThread(state, thread, 7);
  expect(state.threads[thread]).not.toHaveProperty('closedAt');
  expect([queued.conclusion, state.cards.c!.state, state.questions.q!.closed]).toEqual(['cancelled', 'expired', true]);
});

it('D7: openThread only creates the thread, idempotently by requestId; the first message comes through input', () => {
  const { state } = setup();
  const turns = Object.keys(state.turns).length;
  const id = openOwnerThread(state, 'main', { requestId: 'r1', title: 'Trip' }, 1);
  expect(openOwnerThread(state, 'main', { requestId: 'r1', title: 'Trip' }, 2)).toBe(id);
  expect(state.threads[id]).toEqual({ id, botId: 'main', title: 'Trip', origin: 'owner', state: 'open', createdAt: 1, lastTurnOrdinal: 0 });
  expect(Object.keys(state.turns)).toHaveLength(turns);
  expect(() => openOwnerThread(state, 'main', { requestId: 'r2', title: ' ' }, 1)).toThrow(expect.objectContaining({ code: 'invalid_title' }));
  expect(() => openOwnerThread(state, 'main', { requestId: 'r3', title: 'x'.repeat(81) }, 1)).toThrow(expect.objectContaining({ code: 'invalid_title' }));
  state.sequence = 7;
  expect(markThreadViewed(state, id, 'owner', 8)).toBe(7);
  expect(state.threadViews[id]).toEqual({ owner: 7 });
});

const OPEN = { id: 't', botId: 'main', title: 'T', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 0 } as const;
const facts = (fields: Partial<ThreadFacts> = {}): ThreadFacts => ({ turns: [], questions: [], cards: [], actions: [], ahead: [], ...fields });
const queuedTurn = { id: 'q', status: 'queued' }, endedTurn = { id: 'e', status: 'succeeded', conclusion: 'succeeded', endSeq: 4, statusNote: 'Waiting on quotes' };
/** D6 vectors: one row per status and reason, and the priority between them. */
const STATUS_VECTORS: Array<[string, typeof OPEN | { state: 'closed'; closedAt: number }, ThreadFacts, Omit<ThreadStatus, 'threadId'>]> = [
  ['a closed thread is resolved', { state: 'closed', closedAt: 9 }, facts({ questions: ['q1'] }), { status: 'resolved', reason: { kind: 'closed', closedAt: 9 } }],
  ['a question needs the owner before a card', OPEN, facts({ questions: ['q1'], cards: ['c1'], running: 'r' }), { status: 'needs_you', reason: { kind: 'question', questionId: 'q1' } }],
  ['a pending card needs the owner', OPEN, facts({ cards: ['c1'], running: 'r' }), { status: 'needs_you', reason: { kind: 'card', cardId: 'c1' } }],
  ['a blocked Turn needs the owner', OPEN, facts({ turns: [{ id: 'b', status: 'blocked', blockedReason: 'device_offline' }] }),
    { status: 'needs_you', reason: { kind: 'blocked', turnId: 'b', reason: 'device_offline' } }],
  ['a running Turn is working', OPEN, facts({ turns: [queuedTurn], running: 'r' }), { status: 'working', reason: { kind: 'running', turnId: 'r' } }],
  ['a running card is working (ADR-058 D4)', OPEN, facts({ turns: [endedTurn], actions: ['c2'] }), { status: 'working', reason: { kind: 'action', cardId: 'c2' } }],
  ['a pending card needs the owner before a running card', OPEN, facts({ cards: ['c1'], actions: ['c2'] }), { status: 'needs_you', reason: { kind: 'card', cardId: 'c1' } }],
  ['a queued Turn waits behind the nearest queue item', OPEN, facts({ turns: [queuedTurn], ahead: [{ kind: 'turn', id: 'x', threadId: 'other' }, { kind: 'dream', id: 'd' }] }),
    { status: 'waiting', reason: { kind: 'queued', turnId: 'q', behind: { kind: 'turn', id: 'x', threadId: 'other' }, ahead: 2 } }],
  ['a queued Turn first in the queue waits behind nothing', OPEN, facts({ turns: [queuedTurn] }),
    { status: 'waiting', reason: { kind: 'queued', turnId: 'q', behind: null, ahead: 0 } }],
  ['an open batch waits for its seal', OPEN, facts({ batch: { id: 'b', sealAt: 50 } }), { status: 'waiting', reason: { kind: 'batch', batchId: 'b', sealAt: 50 } }],
  ['an unseen ended Turn is ready for review', OPEN, facts({ turns: [endedTurn], lastViewedSeq: 3 }), { status: 'ready_for_review', reason: { kind: 'reply', turnId: 'e', seq: 4 } }],
  ['the latest completion by ledger sequence decides, not insertion order', OPEN,
    facts({ turns: [{ ...endedTurn, id: 'late', endSeq: 9, statusNote: 'Latest' }, endedTurn], lastViewedSeq: 4 }),
    { status: 'ready_for_review', reason: { kind: 'reply', turnId: 'late', seq: 9 } }],
  ['a seen thread shows the note of its latest completion', OPEN,
    facts({ turns: [{ ...endedTurn, id: 'late', endSeq: 9, statusNote: 'Latest' }, endedTurn], lastViewedSeq: 9 }), { status: 'idle', note: 'Latest' }],
  ['a seen routine thread shows its next run', OPEN, facts({ turns: [endedTurn], lastViewedSeq: 4, nextRunAt: 99 }), { status: 'idle', reason: { kind: 'scheduled', nextRunAt: 99 } }],
  ['a seen thread is idle with the last status note', OPEN, facts({ turns: [endedTurn], lastViewedSeq: 4 }), { status: 'idle', note: 'Waiting on quotes' }],
  ['a new thread is idle', OPEN, facts(), { status: 'idle' }],
];

it('D6: threadStatus gives each fixture vector its status and reason, in priority order', () => {
  for (const [name, thread, input, expected] of STATUS_VECTORS) {
    expect(threadStatus({ ...OPEN, ...thread } as never, input), name).toEqual({ threadId: 't', ...expected });
  }
});

it('derives a single-line thread title from the first line of a routine prompt (#2713)', () => {
  expect(cutTitle('  Summarise the news\nKeep it short')).toBe('Summarise the news');
  expect(cutTitle('x'.repeat(100))).toHaveLength(80);
  expect(cutTitle('\n  \n')).toBe('Untitled');
});

it('#2751: Bot react applies at Turn end with idempotent add, per-Turn cap, per-message cap, and refusals', () => {
  const { state, owner, refused, accept } = setup();
  const inputRef = { turnId: owner.id, inputId: owner.id };
  const inputKey = reactionMessageKey(inputRef);
  const react = (...items: Array<{ messageRef: string; emoji: string }>): BotTurnOutcome => ({ react: items });

  // Valid react on current human input applied idempotently in K8 insertion order.
  applyBotReact(state, owner, react({ messageRef: owner.id, emoji: '👍' }), accept);
  expect(state.reactions[inputKey]).toEqual(['👍']);
  applyBotReact(state, owner, react({ messageRef: owner.id, emoji: '👍' }), accept);
  expect(state.reactions[inputKey]).toEqual(['👍']);
  expect(refused).toEqual([]);

  // Per-Turn cap (3): a 4th item in one outcome is refused with reaction_limit.
  applyBotReact(state, owner, react(
    { messageRef: owner.id, emoji: '❤️' },
    { messageRef: owner.id, emoji: '⚠️' },
    { messageRef: owner.id, emoji: '🎉' },
    { messageRef: owner.id, emoji: '👀' },
  ), accept);
  expect(state.reactions[inputKey]).toEqual(['👍', '❤️', '⚠️', '🎉']);
  expect(refused).toEqual([['react', 'reaction_limit']]);
  refused.length = 0;

  // Per-message cap (8) across later Turns in the same thread (including continuation Turns), with idempotent re-add allowed at cap.
  const cont = addTurn(state, { id: 'cont', root: owner.id, source: 'continuation', request: 'more', botId: 'main', threadId: MAIN, authority: 'owner' });
  applyBotReact(state, cont, react(
    { messageRef: owner.id, emoji: '👀' },
    { messageRef: owner.id, emoji: '👍🏽' },
    { messageRef: owner.id, emoji: '🇺🇸' },
  ), accept);
  applyBotReact(state, cont, react({ messageRef: owner.id, emoji: '1️⃣' }), accept);
  expect(state.reactions[inputKey]).toHaveLength(REACTION_MAX_PER_MESSAGE);
  expect(refused).toEqual([]);
  // 9th distinct emoji refuses with reaction_limit; re-adding an existing emoji stays an idempotent no-op.
  applyBotReact(state, cont, react({ messageRef: owner.id, emoji: '🔥' }, { messageRef: owner.id, emoji: '👍' }), accept);
  expect(state.reactions[inputKey]).toHaveLength(REACTION_MAX_PER_MESSAGE);
  expect(refused).toEqual([['react', 'reaction_limit']]);
  refused.length = 0;

  // Coalesced batch Turn inputs react by individual inputId; the batch Turn id itself is not an inputId.
  const batchTurn = addTurn(state, { id: 'b1', root: 'b1', source: 'user', request: 'm1\nm2', botId: 'main', threadId: MAIN, authority: 'owner', inputIds: ['i1', 'i2'] });
  applyBotReact(state, batchTurn, react({ messageRef: 'i2', emoji: '👨‍👩‍👧‍👦' }, { messageRef: 'b1', emoji: '👍' }), accept);
  expect(state.reactions[reactionMessageKey({ turnId: 'b1', inputId: 'i2' })]).toEqual(['👨‍👩‍👧‍👦']);
  expect(refused).toEqual([['react', 'not_reactable']]);
  refused.length = 0;

  // Refs that are not live human inputs of this thread refuse with not_reactable:
  // another thread, another Bot, non-user Turn, forwarded Turn, unknown id.
  const topic = openOwnerThread(state, 'main', { requestId: 'r-other', title: 'Other' }, 1);
  const topicTurn = addTurn(state, { id: 'tt', root: 'tt', source: 'user', request: 'Hi', botId: 'main', threadId: topic, authority: 'owner' });
  const helperTurn = addTurn(state, { id: 'ht', root: 'ht', source: 'user', request: 'Hi', botId: 'helper', threadId: mainThreadId('helper'), authority: 'owner' });
  const fwdId = ownerForward(state, inputRef, { botId: 'main', threadId: topic });
  for (const badRef of [topicTurn.id, helperTurn.id, cont.id, fwdId, 'missing']) {
    applyBotReact(state, owner, react({ messageRef: badRef, emoji: '👍' }), accept);
  }
  expect(refused).toEqual(Array(5).fill(['react', 'not_reactable']));
  refused.length = 0;

  // Invalid emoji refuse with invalid_emoji via the shared protocol rule.
  for (const bad of ['', ' ', 'a', '1', '#', '©', '👍👎', '👍 ', '❤', '⚠', '👨‍👩‍👧‍👦‍👧', '👩🏻‍❤️‍💋‍👨🏽', 'x'.repeat(33)]) {
    applyBotReact(state, owner, react({ messageRef: owner.id, emoji: bad }), accept);
  }
  expect(refused).toEqual(Array(13).fill(['react', 'invalid_emoji']));
  refused.length = 0;

  // Closed thread refuses with thread_closed.
  state.threads[topic]!.state = 'closed';
  applyBotReact(state, topicTurn, react({ messageRef: topicTurn.id, emoji: '👍' }), accept);
  expect(refused).toEqual([['react', 'thread_closed']]);

  // reactRefs enumerates at most REACT_TARGETS_MAX newest human inputs of the Turn's thread, honoring external history filter.
  const many = setup();
  const ids: string[] = [];
  for (let i = 0; i < REACT_TARGETS_MAX + 4; i++) {
    const id = `u${i}`;
    ids.push(id);
    addTurn(many.state, { id, root: id, source: 'user', request: `m${i}`, botId: 'main', threadId: MAIN, authority: 'owner' });
  }
  const latest = many.state.turns[ids.at(-1)!]!;
  expect(reactRefs(many.state, latest)).toEqual(ids.slice(-REACT_TARGETS_MAX));
  expect(reactRefs(many.state, latest, new Set([ids[0]!, ids[1]!]))).toEqual([ids[0], ids[1], latest.id]);
});
