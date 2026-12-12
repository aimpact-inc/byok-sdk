import { expect, it } from 'vitest';
import { compactVeto, type CompactFacts } from './compaction';
import type { AcceptedReply, Turn } from './turn';
import { addMainThread, type ThreadsState } from './threads';

// #793 S8: the one compact veto of L and H, on plain rows and store facts.
function rows() {
  const state = { threads: {} as ThreadsState['threads'], turns: {} as Record<string, Turn>,
    replies: {} as Record<string, AcceptedReply> };
  const thread = addMainThread(state, 'main', 0);
  const intents = new Set<string>(), receipts = new Map<string, { messageId: string; contentHash: string }>();
  const facts: CompactFacts = { hasIntent: turnId => intents.has(turnId), receipt: taskId => receipts.get(taskId) };
  const turn = (id: string, fields: Partial<Turn> = {}) => {
    state.turns[id] = { id, root: id, botId: 'main', threadId: thread.id, ordinal: ++thread.lastTurnOrdinal, source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', reported: true, ...fields };
  };
  return { state, intents, receipts, turn, veto: (key: string) => compactVeto(state, key, facts) };
}

it('refuses a Turn that is not concluded, and a concluded Turn with an intent that is not reported', () => {
  const r = rows();
  r.turn('open', { status: 'processing', conclusion: undefined }); r.intents.add('open');
  r.turn('queued', { status: 'queued', conclusion: undefined });
  r.turn('unreported', { reported: undefined }); r.intents.add('unreported');
  // A Turn that ended without an intent has nothing to report, for example an unpromoted routine Turn of an archived owner.
  r.turn('ended', { status: 'failed', conclusion: 'cancelled', reported: undefined });
  r.turn('settled'); r.intents.add('settled');
  expect(['open', 'queued', 'unreported'].map(r.veto)).toEqual(Array(3).fill('The Turn is not concluded and reported'));
  expect(r.veto('ended')).toBeUndefined();
  expect(r.veto('settled')).toBeUndefined();
});

it('refuses a reply whose receipt the store does not hold', () => {
  const r = rows();
  const reply = (turnId: string): AcceptedReply =>
    ({ turnId, messageId: 'm', contentHash: 'h', contentType: 'text/markdown', acceptedAt: 0 });
  r.turn('receipt'); r.state.replies.task = reply('receipt');
  expect(r.veto('receipt')).toBe('The reply receipt of the Turn is not settled');
  r.receipts.set('task', { messageId: 'm', contentHash: 'other' });
  expect(r.veto('receipt')).toBe('The reply receipt of the Turn is not settled');
  r.receipts.set('task', { messageId: 'm', contentHash: 'h' });
  expect(r.veto('receipt')).toBeUndefined();
});

it('allows a key without a Turn, an inherited property name included', () => {
  const r = rows();
  expect(r.veto('host-job')).toBeUndefined();
  expect(r.veto('constructor')).toBeUndefined();
});
