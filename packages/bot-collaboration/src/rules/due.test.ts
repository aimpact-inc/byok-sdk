import { expect, it } from 'vitest';
import { collaborationDue } from './due';

type DueState = Parameters<typeof collaborationDue>[0];
const card = (id: string, state: 'pending' | 'confirmed' | 'rejected' | 'expired', expiresAt: number) =>
  ({ id, turnId: 't1', action: { action: 'send_message', summary: 'Send', draft: { text: 'hi' } }, state, expiresAt });

it('lists the open batches\' seals and the pending cards\' expiries (#793 S4)', () => {
  const state = {
    inputBatches: { open: { state: 'open', sealAt: 10 }, sealed: { state: 'sealed', sealAt: 1 } },
    cards: { c1: card('c1', 'pending', 20), c2: card('c2', 'confirmed', 2), c3: card('c3', 'expired', 3) },
  } as unknown as DueState;
  expect(collaborationDue(state)).toEqual([10, 20]);
  expect(collaborationDue({ cards: {} } as unknown as DueState)).toEqual([]);
});

it('lists unanswered expiring single_choice questions and omits answered, closed, and non-expiring ones (ADR-0082)', () => {
  const expiring = {
    question: 'Proceed?',
    answerKind: 'single_choice' as const,
    options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
    recommended: 'yes',
    undoable: false,
    expires: { minutes: 5, default: 'no' },
  };
  const state = {
    cards: {},
    budgets: {},
    team: { bots: { main: { archived: false }, archived: { archived: true } } },
    threads: {
      thOpen: { id: 'thOpen', botId: 'main', title: 'Open', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 1 },
      thClosed: { id: 'thClosed', botId: 'main', title: 'Closed', origin: 'owner', state: 'closed', createdAt: 0, closedAt: 1, lastTurnOrdinal: 1 },
      thArch: { id: 'thArch', botId: 'archived', title: 'Arch', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 1 },
    },
    turns: {
      t1: { id: 't1', root: 't1', botId: 'main', threadId: 'thOpen', ordinal: 1, source: 'user', request: 'hi', status: 'succeeded', authority: 'owner' },
      tClosed: { id: 'tClosed', root: 'tClosed', botId: 'main', threadId: 'thClosed', ordinal: 1, source: 'user', request: 'hi', status: 'succeeded', authority: 'owner' },
      tArch: { id: 'tArch', root: 'tArch', botId: 'archived', threadId: 'thArch', ordinal: 1, source: 'user', request: 'hi', status: 'succeeded', authority: 'owner' },
    },
    questions: {
      open: { id: 'open', turnId: 't1', value: expiring, expiresAt: 30 },
      answered: { id: 'answered', turnId: 't1', value: expiring, expiresAt: 15, answer: 'yes', answeredBy: 'owner', answeredAt: 10 },
      closed: { id: 'closed', turnId: 't1', value: expiring, expiresAt: 25, closed: true },
      closedThread: { id: 'closedThread', turnId: 'tClosed', value: expiring, expiresAt: 26 },
      archivedBot: { id: 'archivedBot', turnId: 'tArch', value: expiring, expiresAt: 27 },
      noExpiry: { id: 'noExpiry', turnId: 't1', value: { ...expiring, expires: undefined } },
    },
  } as unknown as DueState;
  expect(collaborationDue(state)).toEqual([30]);
});
