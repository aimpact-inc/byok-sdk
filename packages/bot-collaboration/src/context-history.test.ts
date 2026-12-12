import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildHandoffPack, type HandoffPackBudgets, type HandoffTurn } from '@byok-sdk/protocol';
import { stateOf } from './model';
import * as rules from './rules/context';
import { botTurnInstruction, outcomeOffer } from './host-kit';
import { seedCollaboration, SYNC_OPTIONS } from './commit-vectors.test-support';
import { syncTurn } from './rules/sync';
import { addMainThread } from './rules/threads';
import { mainThreadId } from './rules/threads';

const limits = { turnLimit: 100, contextMaxBytes: 32_768, instructionMaxBytes: 65_536 };

it('freezes the same instruction from the device ledger as from the same Bot history given by another authority', () => {
  const state = stateOf({});
  for (const id of ['main', 'other']) { state.team.bots[id] = { id, name: id, role: 'Member', persona: '', model: 'default', mainBot: id === 'main',
    archived: false, revision: '1', readyRevision: '1', execution: { deviceId: 'device', payload: { agentRef: { agentId: id, profileRevision: '1' } } } as never }; addMainThread(state, id, 0); }
  const add = (id: string, botId: string, request: string) => { state.turns[id] = { id, root: id, botId, threadId: mainThreadId(botId), ordinal: ++state.threads[mainThreadId(botId)]!.lastTurnOrdinal, source: 'user', request, status: 'succeeded', authority: 'owner', conclusion: 'succeeded' }; };
  add('m1', 'main', 'Mine'); add('o1', 'other', 'Not mine'); add('m2', 'main', 'Mine too');
  state.turns.m3 = { id: 'm3', root: 'm3', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Now', status: 'queued', authority: 'owner' };
  state.cards.c1 = { id: 'c1', turnId: 'o1', action: { action: 'send_message', summary: 'Other', draft: { text: 'x' } }, state: 'pending', expiresAt: 1 };
  state.rejected.push({ botId: 'main', threadId: mainThreadId('main'), taskId: 'a', action: 'continue_thread', reason: 'budget_exhausted' },
    { botId: 'other', threadId: mainThreadId('other'), taskId: 'b', action: 'continue_thread', reason: 'budget_exhausted' }, { botId: 'main', threadId: mainThreadId('main'), taskId: 'c', action: 'continue_thread', reason: 'x', consumedBy: 'm2' });
  const { cards: _cards, questions: _questions, rejected: _rejected, ...authority } = state;
  const injected: rules.ContextHistory = { turns: [state.turns.m1!, state.turns.m2!, state.turns.m3!], cards: [], questions: [], rejected: [state.rejected[0]!] };
  expect(rules.botTurnInstruction(state, state.turns.m3!, limits)).toEqual(rules.turnInstruction(authority, injected, state.turns.m3!, limits));
});

it('host-kit computes the instruction frozen by sync', () => {
  const state = stateOf({}); seedCollaboration(state);
  const turn = state.turns.t = { id: 't', root: 't', botId: 'main', threadId: mainThreadId('main'), ordinal: ++state.threads[mainThreadId('main')]!.lastTurnOrdinal, source: 'user', request: 'Hello', status: 'queued', authority: 'owner' };
  const routines = [{ id: 'routine-marker', owner: 'main', lifecycle: 'active' }];
  const injected: rules.ContextTurn[] = [{ id: 'earlier', root: 'earlier', threadId: mainThreadId('main'), source: 'user', request: 'injected-marker', status: 'succeeded', outcomeSummary: [] }];
  const options = { ...SYNC_OPTIONS, routines, historyMode: true, history: { rows: injected, digest: 'digest' }, offer: outcomeOffer({ actions: { turn: ['ask_user'], main: [] } }) };
  const expected = botTurnInstruction({ state, turn, limits: options.limits, models: options.models, routines, injected, offer: options.offer,
    hostInstruction: state.team.bots.main!.execution.payload.instruction as string }).instruction;
  const step = syncTurn(state, turn, { intent: () => undefined, executionStarted: () => false, retired: () => undefined }, options, () => {});
  expect(step?.kind).toBe('freeze');
  if (step?.kind !== 'freeze') throw new Error('Expected frozen intent');
  expect(step.input.execution.payload.instruction).toBe(expected);
  expect(expected).toContain('injected-marker');
  expect(expected).toContain('routine-marker');
  expect(expected).not.toContain('The Host connector performs confirmed actions');
});

it('#1446: the history of a frozen Turn is byte for byte the handoff pack of its rows', () => {
  const vectors = JSON.parse(readFileSync(new URL('../../../packages/protocol/src/__tests__/golden/handoff-pack.vectors.json', import.meta.url), 'utf8')) as
    Array<{ turns: HandoffTurn[]; budgets: HandoffPackBudgets }>;
  for (const { turns, budgets } of vectors) {
    const rows = turns.map((row, n): rules.ContextTurn => ({ id: `t${n}`, root: `t${n}`, threadId: 'thread', source: 'user', request: row.lines[0]!.text, status: 'succeeded',
      outcomeSummary: [], ...(row.lines[1] ? { reply: row.lines[1].text } : {}) }));
    const packed = rows.map(({ id, root, request, reply }) => ({ lines: [{ speaker: 'user', text: request }, ...(reply === undefined ? [] : [{ speaker: 'bot', text: reply }])],
      meta: { id, root, status: 'succeeded', outcomeSummary: [] } }));
    const now: rules.ContextTurn = { id: 'now', root: 'now', threadId: 'thread', source: 'user', request: 'Now', status: 'queued', outcomeSummary: [] };
    const { history } = rules.contextPack({ turns: [...rows, now], cards: [], questions: [], rejected: [] }, 12, 'now', undefined, true, {}, {}, [], budgets);
    expect(JSON.stringify(history)).toBe(JSON.stringify(buildHandoffPack(packed, budgets)));
  }
});
