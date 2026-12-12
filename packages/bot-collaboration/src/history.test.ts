import { expect, it } from 'vitest';
import { template } from './k4-fixtures.test-support';
import type { LedgerState } from '@byok-sdk/server/execution-core';
import { stateOf, type Turn } from './model';
import { DEFAULT_HANDOFF_BUDGETS, turnContext } from './schema';
import { HISTORY_MAX_BYTES } from './rules/history';
import { addMainThread } from './rules/threads';
import { mainThreadId } from './rules/threads';
function setup() {
  const ledger = { application: {}, intents: {}, executions: {} } as LedgerState;
  const state = stateOf(ledger.application);
  for (const id of ['b0', 'b1', 'b2']) { state.team.bots[id] = { id, name: id, role: 'Member', persona: '', model: 'default',
    mainBot: id === 'b0', archived: false, revision: '1', readyRevision: '1', execution: template('device', id) }; addMainThread(state, id, 0); }
  return { state };
}
it('windows only this Bot private history and leaves the current request for the frozen Request section', () => {
  const { state } = setup();
  for (let i = 0; i < 150; i++) state.turns[`old-${i}`] = { id: `old-${i}`, root: `old-${i}`, botId: 'b1', threadId: mainThreadId('b1'), ordinal: ++state.threads[mainThreadId('b1')]!.lastTurnOrdinal,
    source: 'user', request: 'History-'.repeat(400), status: 'succeeded' };
  const turn: Turn = { id: 'current', root: 'current', botId: 'b1', threadId: mainThreadId('b1'), ordinal: ++state.threads[mainThreadId('b1')]!.lastTurnOrdinal, source: 'user', request: 'CURRENT-' + '😀'.repeat(4096), status: 'queued' };
  state.turns[turn.id] = turn;
  state.turns.private = { ...turn, id: 'other', botId: 'b0', threadId: mainThreadId('b0'), ordinal: ++state.threads[mainThreadId('b0')]!.lastTurnOrdinal, request: 'Other Bot secret' };
  const context = turnContext(state, turn);
  if (!('history' in context)) throw new Error('Expected private context');
  const { history, ...rest } = context, ids = history.recent.map(row => (row.meta as { id: string }).id);
  expect(ids.length).toBeGreaterThan(0);
  expect(ids.at(-1)).toBe('old-149');
  expect(ids).not.toContain(turn.id);
  expect(history.omittedTurns).toBe(150 - ids.length - history.earlier.length);
  expect(context.historyWindow.notice).toContain('Earlier history was omitted');
  expect(context.historyWindow.currentRequestBytes).toBe(Buffer.byteLength(turn.request, 'utf8'));
  expect(Buffer.byteLength(JSON.stringify(rest), 'utf8') + context.historyWindow.currentRequestBytes).toBeLessThanOrEqual(HISTORY_MAX_BYTES);
  expect(Buffer.byteLength(JSON.stringify(history), 'utf8')).toBeLessThanOrEqual(DEFAULT_HANDOFF_BUDGETS.totalBytes);
  expect(JSON.stringify(context)).not.toContain('Other Bot secret');
  expect(state.turns[turn.id]!.request).toBe('CURRENT-' + '😀'.repeat(4096));
  expect(Object.keys(state.turns)).toHaveLength(152);
});

it('takes small private turns by bytes, past the turn limit', () => {
  const { state } = setup();
  for (let i = 0; i < 150; i++) state.turns[`old-${i}`] = { id: `old-${i}`, root: `old-${i}`, botId: 'b1', threadId: mainThreadId('b1'), ordinal: ++state.threads[mainThreadId('b1')]!.lastTurnOrdinal,
    source: 'user', request: 'Small', status: 'succeeded' };
  const turn: Turn = { id: 'current', root: 'current', botId: 'b1', threadId: mainThreadId('b1'), ordinal: ++state.threads[mainThreadId('b1')]!.lastTurnOrdinal, source: 'user', request: 'Current', status: 'queued' };
  const context = turnContext(state, turn);
  if (!('history' in context)) throw new Error('Expected private context');
  expect(context.history.recent).toHaveLength(150);
  expect(context.history.recent[0]!.meta).toMatchObject({ id: 'old-0' });
  expect(context.history.recent.at(-1)!.meta).toMatchObject({ id: 'old-149' });
  expect(context.history.omittedTurns).toBe(0);
});

it('admits a current Request at the UTF-8 limit and refuses one extra emoji without changing history', () => {
  const { state } = setup();
  const turn: Turn = { id: 'boundary', root: 'boundary', botId: 'b1', threadId: mainThreadId('b1'), ordinal: ++state.threads[mainThreadId('b1')]!.lastTurnOrdinal, source: 'user',
    request: '😀'.repeat(HISTORY_MAX_BYTES / 4), status: 'queued' };
  state.turns[turn.id] = turn;
  const saved = structuredClone(state);
  const context = turnContext(state, turn);
  expect(context.historyWindow.currentRequestBytes).toBe(HISTORY_MAX_BYTES);
  expect(context.historyWindow.metadataOverBudget).toBe(true);
  expect(context.historyWindow.notice).toContain('Required non-history context exceeds');
  expect(state).toEqual(saved);
  expect(() => turnContext(state, { ...turn, request: turn.request + '😀' }))
    .toThrow(`Current Request is ${HISTORY_MAX_BYTES + 4} UTF-8 bytes; budget is ${HISTORY_MAX_BYTES} bytes`);
  expect(state).toEqual(saved);
});
