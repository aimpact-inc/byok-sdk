import { expect, it } from 'vitest';
import type { HandoffPack } from '@byok-sdk/protocol';
import { hash, canonical } from '@byok-sdk/server/execution-core/canonical';
import { botTurnInstruction, contextPack, contextTurns, handoffTurn, historyRowFromTurn, turnContext, turnInstruction, type BotHistoryState, type ContextHistory } from './context';
import { forwardRequest } from './thread-actions';
import type { CrossBotResourcePolicy } from './context-scope';
import { reactionMessageKey } from './threads';
import type { ContextState } from './schema';
import type { Turn } from './turn';

const STORED_HISTORY = ['cards', 'questions', 'rejected', 'schemas', 'inputs', 'inputBatches'];
/** Team rows from an external authority. Turn rows are read only for thread ids; a read of a stored history row throws. */
function authority(): ContextState {
  const state: ContextState = {
    team: { bots: { main: { id: 'main', name: 'Main', role: 'Team owner', mainBot: true, archived: false, readyRevision: '1' } },
      notes: [{ id: 'n1', text: 'Note' }], homeOperations: [] },
    turns: {},
    threads: { thread: { id: 'thread', botId: 'main', title: 'Main', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 0 } },
  };
  return new Proxy(state, { get(target, key, receiver) {
    if (STORED_HISTORY.includes(String(key))) throw new Error(`Read stored ${String(key)}`);
    return Reflect.get(target, key, receiver);
  } });
}
function turn(id: string, request: string, status: Turn['status'] = 'succeeded'): Turn {
  return { id, root: id, botId: 'main', threadId: 'thread', ordinal: 1, source: 'user', request, status, authority: 'owner', ...(status === 'succeeded' ? { conclusion: 'succeeded' } : {}) };
}
const limits = { turnLimit: 100, contextMaxBytes: 32_768, instructionMaxBytes: 65_536 };

it('#606 acceptance 4: freezes the ContextPack from injected history, and reads no stored history', () => {
  const current = turn('t3', 'And now?', 'queued');
  const history: ContextHistory = {
    turns: [turn('t1', 'First'), turn('t2', 'Second'), current],
    cards: [{ id: 'c1', turnId: 't1', action: { action: 'send_message', summary: 'Send', draft: { text: 'hi' } }, state: 'pending', expiresAt: 10 }],
    questions: [{ id: 'q1', turnId: 't2', value: { question: 'Which?', answerKind: 'text' }, answer: 'This' }],
    rejected: [{ threadId: 'thread', botId: 'main', taskId: 'task', action: 'continue_thread', reason: 'budget_exhausted' }],
  };
  const injected = structuredClone(history);
  const { context, instruction } = turnInstruction(authority(), history, current, limits);
  if (!('history' in context)) throw new Error('Expected a Bot Turn context');
  expect(context.history.recent).toEqual(injected.turns.slice(0, 2).map(row => ({ lines: [{ speaker: row.source, text: row.request }],
    meta: { id: row.id, root: row.root, status: row.status, conclusion: row.conclusion, outcomeSummary: [] } })));
  expect(context.cards).toEqual(injected.cards);
  expect(context.questions).toEqual(injected.questions);
  expect(context.rejectedActions).toEqual(injected.rejected);
  expect(context.teamNotes).toEqual([{ id: 'n1', text: 'Note' }]);
  expect(instruction.endsWith(`\n\nRequest:\nAnd now?\n\nContextPack:\n${JSON.stringify(context)}`)).toBe(true);
  expect(history).toEqual(injected);
});

it('informs only observing Bots about observe mode; default autonomy is auto', () => {
  const current = turn('t1', 'Run this', 'queued');
  const history: ContextHistory = { turns: [current], cards: [], questions: [], rejected: [] };
  const state = authority();
  const instruction = (autonomy?: 'observe' | 'auto') => turnInstruction({ ...state, team: { ...state.team,
    bots: { ...state.team.bots, main: { ...state.team.bots.main!, ...(autonomy === undefined ? {} : { autonomy }) } } } },
  history, current, limits).instruction;
  const notice = 'You are in observe mode.';
  expect(instruction('observe')).toContain(notice);
  expect(instruction('observe')).toContain('owner-input open_thread runs directly');
  expect(instruction()).not.toContain(notice);
  expect(instruction('auto')).not.toContain(notice);
});

it('ADR-057 D2 / D7: adds threads overview and provider summaries to main ContextPack, omits on executor, and trims summaries first under budget', () => {
  const state: ContextState = {
    team: { bots: { main: { id: 'main', name: 'Main', role: 'Coordinator', mainBot: true, archived: false, readyRevision: '1' } },
      notes: [], homeOperations: [] },
    threads: {
      mainT: { id: 'mainT', botId: 'main', title: 'Main', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 1 },
      urgent: { id: 'urgent', botId: 'main', title: 'Urgent', origin: 'bot', state: 'open', provider: 'deep', createdAt: 1, lastTurnOrdinal: 1 },
      recent: { id: 'recent', botId: 'main', title: 'Recent', origin: 'bot', state: 'open', provider: 'fast', createdAt: 2, lastTurnOrdinal: 2 },
    },
    turns: {
      u1: { id: 'u1', botId: 'main', threadId: 'urgent', request: 'Urgent opening ' + 'U'.repeat(250) },
      r1: { id: 'r1', botId: 'main', threadId: 'recent', request: 'Recent opening ' + 'R'.repeat(250) },
    },
  };
  const mainTurn: Turn = { id: 'm1', root: 'm1', botId: 'main', threadId: 'mainT', ordinal: 1, source: 'user', request: 'Status?', status: 'queued', authority: 'owner' };
  const history: ContextHistory = { turns: [mainTurn], cards: [], questions: [], rejected: [] };
  const coordinator = {
    providers: [{ key: 'fast', tier: 'fast', bestFor: 'quick tasks' }, { key: 'deep', tier: 'deep', bestFor: 'complex work' }],
    threadMeta: {
      urgent: { status: 'needs_you' as const, reason: { kind: 'question' as const, questionId: 'q1' }, latestReportSummary: 'Needs input ' + 'A'.repeat(250) },
      recent: { status: 'working' as const, latestReportSummary: 'Working ' + 'B'.repeat(250) },
    },
  };
  const full = turnInstruction(state, history, mainTurn, limits, [], undefined, undefined, undefined, coordinator);
  expect(full.instruction).toContain("You are the owner's coordinator (main thread)");
  const fullCtx = full.context as { threads?: Array<Record<string, unknown>>; providers?: unknown[]; forwardTargets?: unknown };
  expect(fullCtx.forwardTargets).toBeUndefined();
  expect(fullCtx.providers).toEqual(coordinator.providers);
  expect(fullCtx.threads).toEqual([
    expect.objectContaining({ id: 'urgent', title: 'Urgent', status: 'needs_you', provider: 'deep', openingRequest: expect.any(String), latestReportSummary: expect.any(String) }),
    expect.objectContaining({ id: 'recent', title: 'Recent', status: 'working', provider: 'fast', openingRequest: expect.any(String), latestReportSummary: expect.any(String) }),
  ]);

  // Executor Turn uses executor prompt and does not receive coordinator threads overview or providers
  const execTurn: Turn = { id: 'e1', root: 'e1', botId: 'main', threadId: 'recent', ordinal: 2, source: 'user', request: 'Continue', status: 'queued', authority: 'owner' };
  const exec = turnInstruction(state, { turns: [execTurn], cards: [], questions: [], rejected: [] }, execTurn, limits, [], undefined, undefined, undefined, coordinator);
  expect(exec.instruction).toContain('You are an executor thread working on one task');
  expect(exec.context).not.toHaveProperty('threads');
  expect(exec.context).not.toHaveProperty('providers');

  // Tight budget trims summaries first (least-urgent latestReportSummary before urgent / before dropping cards/questions)
  const fullBytes = Buffer.byteLength(JSON.stringify(full.context), 'utf8');
  const tightHistory: ContextHistory = {
    turns: [mainTurn],
    cards: [],
    questions: [{ id: 'q-keep', turnId: 'm1', value: { question: 'Keep me?', answerKind: 'text' } }],
    rejected: [],
  };
  const tight = turnInstruction(state, tightHistory, mainTurn, { ...limits, contextMaxBytes: fullBytes - 300 }, [], undefined, undefined, undefined, coordinator);
  const tightCtx = tight.context as unknown as { threads: Array<{ id: string; title: string; status: string; provider?: string; openingRequest?: string; latestReportSummary?: string }>; questions: unknown[] };
  // Question was preserved while recent thread's latestReportSummary was trimmed first
  expect(tightCtx.questions).toHaveLength(1);
  expect(tightCtx.threads.map(t => ({ id: t.id, title: t.title, status: t.status, provider: t.provider }))).toEqual([
    { id: 'urgent', title: 'Urgent', status: 'needs_you', provider: 'deep' },
    { id: 'recent', title: 'Recent', status: 'working', provider: 'fast' },
  ]);
  expect(tightCtx.threads[1]!.latestReportSummary).toBeUndefined();
});

it('selects the current Turn by id and keeps it out of the history rows', () => {
  const rows = [turn('t1', 'First'), turn('t2', 'Now', 'queued'), turn('t3', 'Later', 'queued')];
  const history: ContextHistory = { turns: rows, cards: [], questions: [], rejected: [] };
  const { context } = turnInstruction(authority(), history, rows[1]!, limits);
  if (!('history' in context)) throw new Error('Expected a Bot Turn context');
  const ids = (pack: HandoffPack) => pack.recent.map(row => (row.meta as { id: string }).id);
  expect(ids(context.history)).toEqual(['t1', 't3']);
  // The turn limit selects no history, and the candidate of a snapshot view is the newest turn of `recent`.
  expect(ids(contextPack(history, 2).history)).toEqual(['t1', 't2', 't3']);
  expect(ids(contextPack(history, 2, 't2').history)).toEqual(['t1', 't3', 't2']);
  // A candidate that does not fit leaves `recent` empty: it never reads as the last turn of `earlier`.
  const budgets = { recentBytes: 10, earlyBytes: 4096, totalBytes: 8192 };
  expect(contextPack(history, 2, undefined, undefined, undefined, undefined, undefined, undefined, budgets).history).toMatchObject({ recent: [], omittedTurns: 1 });
  expect(() => contextPack(history, 2, 'missing')).toThrow('Missing ContextPack candidate');
});

it('takes injected rows in the ContextPack row shape, and refuses any other shape', () => {
  const injected = contextTurns([{ id: 'c1', root: 'c1', threadId: 'thread', source: 'user', request: 'Cloud', status: 'succeeded', outcomeSummary: ['ask_user'], reply: 'Seen' }], 'thread');
  const current = turn('t1', 'Now', 'queued');
  const history: ContextHistory = { turns: [...injected, current], cards: [], questions: [], rejected: [] };
  const { context } = turnInstruction(authority(), history, current, limits);
  if (!('history' in context)) throw new Error('Expected a Bot Turn context');
  expect(context.history.recent).toEqual([{ lines: [{ speaker: 'user', text: 'Cloud' }, { speaker: 'bot', text: 'Seen' }],
    meta: { id: 'c1', root: 'c1', status: 'succeeded', outcomeSummary: ['ask_user'] } }]);
  for (const bad of [null, {}, [null], [{ ...injected[0], source: 'other' }], [{ ...injected[0], outcomeSummary: [1] }],
    [{ ...injected[0], conclusion: 3 }], [{ ...injected[0], reply: 3 }], [{ ...injected[0], threadId: 'other' }],
    [{ ...injected[0], endedAt: '2026-12-01' }], [{ ...injected[0], endedAt: -1 }], [{ ...injected[0], endedAt: 1.5 }]]) expect(() => contextTurns(bad, 'thread')).toThrow('Invalid injected history');
});

it('keeps a row\'s endedAt, and only a dated handoff turn shows it', () => {
  const [row] = contextTurns([{ id: 'c1', root: 'c1', threadId: 'thread', source: 'user', request: 'Cloud', status: 'succeeded', outcomeSummary: [], endedAt: Date.UTC(2026, 11, 1, 9) }], 'thread');
  expect(row!.endedAt).toBe(Date.UTC(2026, 11, 1, 9));
  expect(handoffTurn(row!).meta).not.toHaveProperty('endedAt');
  expect(handoffTurn(row!, undefined, true).meta).toMatchObject({ endedAt: '2026-12-01T09:00:00.000Z' });
  expect(handoffTurn({ ...row!, endedAt: undefined }, undefined, true).meta).not.toHaveProperty('endedAt');
  expect(historyRowFromTurn({ ...turn('t1', 'Done'), owner: 'main', endedAt: 5 })).toMatchObject({ endedAt: 5 });
});

it('#1318: builds a history row from a bot-turn projection and its reply, which contextTurns takes as it is', () => {
  const projection = JSON.parse(JSON.stringify({ owner: 'main', ...turn('t1', 'Compare A and B'), outcome: { ask_user: {} }, reported: true, reply: 'A wins' }));
  const row = historyRowFromTurn(projection);
  expect(row).toEqual({ id: 't1', root: 't1', threadId: 'thread', source: 'user', request: 'Compare A and B', status: 'succeeded', conclusion: 'succeeded',
    outcomeSummary: ['ask_user'], reply: 'A wins' });
  expect(hash(canonical(contextTurns([row], 'thread')))).toBe(hash(canonical([row])));
  const { reply: _reply, ...plain } = projection;
  expect(historyRowFromTurn(plain)).not.toHaveProperty('reply');
});

it('#2751: shows the Bot\'s own past reactions briefly on the history message line and current messageRefs, with no owner reactions section', () => {
  const other = { id: 'other', botId: 'main', title: 'Other', origin: 'owner' as const, state: 'open' as const, createdAt: 0, lastTurnOrdinal: 1 };
  const t1: Turn = { ...turn('t1', 'First message'), ordinal: 1, endSeq: 5 };
  const t2: Turn = { ...turn('t2', 'Second message'), ordinal: 2, endSeq: 10 };
  const tOther: Turn = { ...turn('to', 'Other thread message'), threadId: 'other', ordinal: 1, endSeq: 1 };
  const current = { ...turn('t3', 'Next question', 'queued'), ordinal: 3 };
  const reactions: NonNullable<BotHistoryState['reactions']> = {
    [reactionMessageKey({ turnId: 't1', inputId: 't1' })]: ['👍', '🎉'],
    // Another thread's reaction must not leak.
    [reactionMessageKey({ turnId: 'to', inputId: 'to' })]: ['🔥'],
  };
  const state: ContextState & BotHistoryState = {
    team: authority().team,
    threads: { thread: { ...authority().threads.thread!, lastTurnOrdinal: 3 }, other },
    turns: { t1, t2, to: tOther, t3: current },
    cards: {}, questions: {}, rejected: [], reactions,
  };
  const injected = contextTurns([
    { id: 't1', root: 't1', threadId: 'thread', source: 'user', request: t1.request, status: 'succeeded', conclusion: 'succeeded', outcomeSummary: ['react'], reply: 'Noted' },
    { id: 't2', root: 't2', threadId: 'thread', source: 'user', request: t2.request, status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [], reply: 'Here is the plan' },
  ], 'thread');
  const { context } = botTurnInstruction(state, current, limits, [], injected);
  if (!('history' in context)) throw new Error('Expected a Bot Turn context');
  expect(context).not.toHaveProperty('reactions');
  expect((context as { messageRefs?: string[] }).messageRefs).toEqual(['t3']);
  expect(context.history.recent[0]!.lines[0]).toEqual({ speaker: 'user', text: 'First message [reacted: 👍 🎉]' });
  expect(context.history.recent[1]!.lines[0]).toEqual({ speaker: 'user', text: 'Second message' });
});

it('#2707: prunes cross-Bot workspace resources/secrets across Bots and fails closed on unknown policy', () => {
  const mainSecretPath = '/Users/owner/private/main-scope';
  const peerSecretPath = '/Users/owner/private/peer-scope';
  const baseState: ContextState & BotHistoryState = {
    team: {
      bots: {
        main: {
          id: 'main', name: 'Main', role: 'Coordinator', mainBot: true, archived: false, readyRevision: '1',
          workspace: {
            resources: [{ id: 'r-main', name: 'Portfolio', kind: 'folder', path: mainSecretPath, access: 'write', available: true }],
            confirmableActions: ['watch_create'],
            watchSecrets: { MAIN_SECRET_KEY: 'in_worker' },
          },
        },
        peer: {
          id: 'peer', name: 'Peer', role: 'Analyst', mainBot: false, archived: false, readyRevision: '1',
          workspace: {
            resources: [{ id: 'r-peer', name: 'Filings', kind: 'folder', path: peerSecretPath, access: 'read', available: true }],
            confirmableActions: ['send_message'],
            watchSecrets: { PEER_SECRET_KEY: 'in_custody' },
          },
        },
        plain: { id: 'plain', name: 'Plain', role: 'Helper', mainBot: false, archived: false, readyRevision: '1' },
      },
      notes: [],
      homeOperations: [],
    },
    threads: {
      thread: { id: 'thread', botId: 'main', title: 'Main', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 0 },
      peerThread: { id: 'peerThread', botId: 'peer', title: 'Check filings', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 0 },
    },
    turns: {},
    cards: {},
    questions: {},
    rejected: [],
  };

  // Ordinary Turn: default policy ('omit') omits peer resources/actions, keeps plain bot exact shape, strips paths & watchSecrets.
  const userTurn = turn('t-user', 'Summarize', 'queued');
  const ordinaryDefault = botTurnInstruction(baseState, userTurn, limits);
  expect(ordinaryDefault.context.roster).toEqual([
    {
      id: 'main', name: 'Main', role: 'Coordinator', mainBot: true,
      resources: [{ id: 'r-main', name: 'Portfolio', kind: 'folder', access: 'write', available: true }],
      confirmableActions: ['watch_create'],
    },
    { id: 'peer', name: 'Peer', role: 'Analyst', mainBot: false },
    { id: 'plain', name: 'Plain', role: 'Helper', mainBot: false },
  ]);
  for (const leaked of [mainSecretPath, peerSecretPath, 'watchSecrets', 'MAIN_SECRET_KEY', 'PEER_SECRET_KEY']) {
    expect(ordinaryDefault.instruction).not.toContain(leaked);
  }

  // Peer Turn: default 'omit' hides main's workspace from peer; 'name-only' exposes only { name, kind } and action names.
  const peerTurn: Turn = {
    id: 'p1', root: 'p1', botId: 'peer', threadId: 'peerThread', ordinal: 1, source: 'user', request: 'Check filings',
    status: 'queued', authority: 'owner',
  };
  const peerOmit = botTurnInstruction(baseState, peerTurn, limits);
  expect(peerOmit.context.roster.find(entry => entry.id === 'main')).toEqual({ id: 'main', name: 'Main', role: 'Coordinator', mainBot: true });
  expect(peerOmit.context.roster.find(entry => entry.id === 'peer')).toEqual({
    id: 'peer', name: 'Peer', role: 'Analyst', mainBot: false,
    resources: [{ id: 'r-peer', name: 'Filings', kind: 'folder', access: 'read', available: true }],
    confirmableActions: ['send_message'],
  });

  const peerNameOnly = botTurnInstruction(baseState, peerTurn, limits, [], undefined, undefined, undefined, undefined, 'name-only');
  expect(peerNameOnly.context.roster.find(entry => entry.id === 'main')).toEqual({
    id: 'main', name: 'Main', role: 'Coordinator', mainBot: true,
    resources: [{ name: 'Portfolio', kind: 'folder' }],
    confirmableActions: ['watch_create'],
  });
  for (const leaked of [mainSecretPath, peerSecretPath, 'r-main', 'watchSecrets', 'MAIN_SECRET_KEY', 'PEER_SECRET_KEY']) {
    expect(peerNameOnly.instruction).not.toContain(leaked);
  }

  // Fail closed on invalid policy even when team.bots is empty.
  const emptyState: ContextState = { ...authority(), team: { ...authority().team, bots: {} } };
  const history: ContextHistory = { turns: [userTurn], cards: [], questions: [], rejected: [] };
  for (const bad of ['include', 'full', '', null]) {
    expect(() => turnContext(emptyState, history, userTurn, undefined, undefined, [], undefined, undefined, bad as unknown as CrossBotResourcePolicy))
      .toThrow('Invalid cross-Bot resource policy');
    expect(() => turnInstruction(baseState, history, userTurn, limits, [], undefined, undefined, bad as unknown as CrossBotResourcePolicy))
      .toThrow('Invalid cross-Bot resource policy');
  }
});

it('#3049: preserves attributed forwarded external results across session reset and handoff compaction within context budget', () => {
  const forwardedReq = forwardRequest(
    { text: 'Revenue reached $42M in Q3 with 18% margin.', author: 'bot', from: 'Analyst', fromBotId: 'analyst' },
    'Analyst called you by name.',
    'bot',
  );
  const state: ContextState & BotHistoryState = {
    team: {
      bots: {
        main: { id: 'main', name: 'Lead', role: 'Lead', mainBot: true, archived: false, readyRevision: '1' },
        analyst: { id: 'analyst', name: 'Analyst', role: 'Analyst', mainBot: false, archived: false, readyRevision: '1' },
      },
      notes: [],
      homeOperations: [],
    },
    threads: {
      thread: { id: 'thread', botId: 'main', title: 'Main', origin: 'main', state: 'open', createdAt: 0, lastTurnOrdinal: 3 },
    },
    turns: {
      f1: { id: 'f1', root: 'f1', botId: 'main', threadId: 'thread', ordinal: 1, source: 'user', request: forwardedReq, status: 'succeeded', authority: 'bot', forwardedFrom: { turnId: 'src-1' }, conclusion: 'succeeded', endSeq: 1 },
      t2: { id: 't2', root: 't2', botId: 'main', threadId: 'thread', ordinal: 2, source: 'user', request: 'Follow-up', status: 'succeeded', authority: 'owner', conclusion: 'succeeded', endSeq: 2 },
      t3: { id: 't3', root: 't3', botId: 'main', threadId: 'thread', ordinal: 3, source: 'user', request: 'Synthesize now', status: 'queued', authority: 'owner' },
    },
    cards: {},
    questions: {},
    rejected: [],
  };

  // Session reset (`fresh`) keeps forwarded external results in `threadDigest.forwards` with their attributed request frame.
  const reset = botTurnInstruction(state, state.turns.t3!, limits, [], undefined, undefined, undefined, undefined, undefined, undefined, 'fresh');
  const digest = (reset.context as { threadDigest?: { forwards?: Array<{ turnId: string; request: string }> } }).threadDigest;
  expect(digest?.forwards).toEqual([{ turnId: 'f1', request: forwardedReq }]);
  expect(digest?.forwards?.[0]?.request).toContain('"from":"Analyst"');
  expect(digest?.forwards?.[0]?.request).toContain('"fromBotId":"analyst"');

  // External injected history built via historyRowFromTurn retains forwardedFrom across ledger retention and session reset.
  const injectedRow = historyRowFromTurn({ ...state.turns.f1!, owner: 'main', reply: 'Noted' });
  const injected = contextTurns([injectedRow], 'thread');
  expect(injected[0]?.forwardedFrom).toEqual({ turnId: 'src-1' });
  expect(() => contextTurns([{ ...injectedRow, forwardedFrom: { turnId: 42 } }], 'thread')).toThrow('Invalid injected history');
  const retainedState: ContextState & BotHistoryState = { ...state, turns: { t3: state.turns.t3! } };
  const resetInjected = botTurnInstruction(retainedState, state.turns.t3!, limits, [], injected, undefined, undefined, undefined, undefined, undefined, 'fresh');
  const injectedDigest = (resetInjected.context as { threadDigest?: { forwards?: Array<{ turnId: string; request: string }> } }).threadDigest;
  expect(injectedDigest?.forwards).toEqual([{ turnId: 'f1', request: forwardedReq }]);

  // Under a tight context budget, `threadDigest.forwards` trims oldest-first and stays inside `contextMaxBytes`.
  const olderReq = forwardRequest({ text: 'Older finding: ' + 'A'.repeat(900), author: 'bot', from: 'Analyst', fromBotId: 'analyst' }, undefined, 'bot');
  const newerReq = forwardRequest({ text: 'Newer finding: ' + 'B'.repeat(900), author: 'bot', from: 'Analyst', fromBotId: 'analyst' }, undefined, 'bot');
  const twoInjected = contextTurns([
    { id: 'old-fwd', root: 'old-fwd', threadId: 'thread', source: 'user', request: olderReq, status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [], forwardedFrom: { turnId: 'src-old' } },
    { id: 'new-fwd', root: 'new-fwd', threadId: 'thread', source: 'user', request: newerReq, status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [], forwardedFrom: { turnId: 'src-new' } },
  ], 'thread');
  const fullTwo = botTurnInstruction(retainedState, state.turns.t3!, limits, [], twoInjected, undefined, undefined, undefined, undefined, undefined, 'fresh');
  const fullBytes = Buffer.byteLength(JSON.stringify(fullTwo.context), 'utf8');
  const tight = botTurnInstruction(retainedState, state.turns.t3!, { ...limits, contextMaxBytes: fullBytes - 500 }, [], twoInjected, undefined, undefined, undefined, undefined, undefined, 'fresh');
  const tightDigest = (tight.context as { threadDigest?: { forwards?: Array<{ turnId: string; request: string }> } }).threadDigest;
  expect(tightDigest?.forwards?.map(row => row.turnId)).toEqual(['new-fwd']);
  expect(tightDigest?.forwards?.[0]?.request).toContain('"from":"Analyst"');

  // Handoff compaction into `earlier` excerpts preserves `from` attribution at the front of the framed forward.
  const longFwd = forwardRequest({ text: 'Long external result: ' + 'X'.repeat(1200), author: 'bot', from: 'Analyst', fromBotId: 'analyst' }, 'Tail note', 'bot');
  const compacted = botTurnInstruction(retainedState, state.turns.t3!, {
    ...limits,
    handoff: { recentBytes: 200, earlyBytes: 2048, totalBytes: 4096 },
  }, [], contextTurns([
    { id: 'long-fwd', root: 'long-fwd', threadId: 'thread', source: 'user', request: longFwd, status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [], forwardedFrom: { turnId: 'src-long' } },
    { id: 'recent-1', root: 'recent-1', threadId: 'thread', source: 'user', request: 'Short turn', status: 'succeeded', conclusion: 'succeeded', outcomeSummary: [] },
  ], 'thread'));
  if (!('history' in compacted.context)) throw new Error('Expected a Bot Turn context');
  expect(compacted.context.history.earlier).toHaveLength(1);
  expect(compacted.context.history.earlier[0]!.lines[0]!.text).toContain('"from":"Analyst"');
});
