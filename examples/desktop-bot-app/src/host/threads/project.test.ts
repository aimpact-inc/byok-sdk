import { stateOf } from '@byok-sdk/bot-collaboration/host-kit';
import { addTurn, mainThreadId, ownerThreadId } from '@byok-sdk/bot-collaboration/rules';
import type { LedgerState } from '@byok-sdk/server/execution-core';
import { expect, it } from 'vitest';
import { conversationItems } from '../conversation/view.ts';
import type { BotRow } from '../store/types.ts';
import { ThreadIndex } from './project.ts';

function emptyLedger(): LedgerState {
  return {
    sequence: 0,
    scanSequence: 0,
    intents: {},
    executions: {},
    routines: {},
    occurrences: {},
    slots: {},
    outbox: {},
    applied: {},
    application: {},
    scanWake: null,
  };
}

const BOT: BotRow = {
  id: 'writer',
  name: 'Writer',
  role: 'Writes',
  persona: 'Short.',
  model: 'codex',
  archived: false,
};

it('ADR-0082: projects QuestionChoice undoable/expiresAt/default, ConversationItem answeredBy/expiresAt, and ThreadSummary evidence', () => {
  const ledger = emptyLedger();
  const state = stateOf(ledger.application);
  const mainId = mainThreadId(BOT.id);
  const doneId = ownerThreadId(BOT.id, 'done');
  const evidence = [
    { kind: 'link' as const, ref: 'https://example.com/pr/1', note: 'merged PR' },
    { kind: 'test' as const, ref: 'vitest: 12 passed' },
  ];
  state.threads[mainId] = { id: mainId, botId: BOT.id, title: 'Main', origin: 'main', state: 'open', createdAt: 100, lastTurnOrdinal: 1 };
  state.threads[doneId] = { id: doneId, botId: BOT.id, title: 'Shipped', origin: 'owner', state: 'closed', createdAt: 100, closedAt: 500, lastTurnOrdinal: 1, evidence };
  addTurn(state, { id: 't-main', root: 't-main', source: 'user', request: 'Ask', botId: BOT.id, threadId: mainId, authority: 'owner' });
  state.turns['t-main']!.status = 'succeeded';
  state.turns['t-main']!.conclusion = 'succeeded';
  state.turns['t-main']!.endSeq = 1;

  state.questions['q-open'] = {
    id: 'q-open',
    turnId: 't-main',
    value: {
      question: 'Deploy now?',
      answerKind: 'single_choice',
      options: [{ id: 'yes', label: 'Yes', consequence: 'Pushes live' }, { id: 'no', label: 'No' }],
      recommended: 'no',
      undoable: false,
      expires: { minutes: 15, default: 'no' },
    },
    expiresAt: 901_000,
  };
  state.questions['q-expired'] = {
    id: 'q-expired',
    turnId: 't-main',
    value: {
      question: 'Notify channel?',
      answerKind: 'single_choice',
      options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      recommended: 'yes',
      undoable: true,
      expires: { minutes: 5, default: 'yes' },
    },
    expiresAt: 301_000,
    answer: 'yes',
    answeredBy: 'expiry',
    answeredAt: 301_000,
  };

  const index = new ThreadIndex({
    bots: [BOT],
    ledger,
    state,
    viewer: 'owner',
    records: new Map(),
    times: new Map([[mainId, 200], [doneId, 500]]),
    approvals: new Map(),
    cardActivity: () => undefined,
    cardAsk: () => undefined,
    progress: new Map(),
  });

  const mainSummary = index.thread(mainId)!;
  expect(mainSummary).toMatchObject({
    status: 'needs_you',
    reason: {
      kind: 'question',
      questionId: 'q-open',
      question: 'Deploy now?',
      choice: {
        options: [{ id: 'yes', label: 'Yes', consequence: 'Pushes live' }, { id: 'no', label: 'No' }],
        recommended: 'no',
        undoable: false,
        expiresAt: 901_000,
        default: 'no',
      },
    },
  });
  expect(mainSummary.evidence).toBeUndefined();

  const doneSummary = index.thread(doneId)!;
  expect(doneSummary).toMatchObject({
    status: 'resolved',
    state: 'closed',
    evidence,
  });

  const view = conversationItems(mainSummary, {
    entries: [],
    ended: [],
    open: [],
    questions: [state.questions['q-open']!, state.questions['q-expired']!],
    widgets: [],
    reports: [],
    drafts: new Map(),
    taskReasons: new Map(),
    tasks: new Map(),
    cards: [],
    confirmations: [],
    prompts: new Map(),
    forwardTargets: [],
    liveTurns: new Set(['t-main']),
  });
  expect(view.items).toEqual([
    {
      kind: 'question',
      key: 'qq-open',
      id: 'q-open',
      question: state.questions['q-open']!.value,
      expiresAt: 901_000,
    },
    {
      kind: 'question',
      key: 'qq-expired',
      id: 'q-expired',
      question: state.questions['q-expired']!.value,
      expiresAt: 301_000,
      answer: 'yes',
      answeredBy: 'expiry',
      answeredAt: 301_000,
    },
  ]);
});
