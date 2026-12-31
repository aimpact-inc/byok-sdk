import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type TurnView, botId, cardId, questionId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { type Card, type CardEnding, DIRECT_OWNER, type Question, type QuestionEnding } from '@byok-sdk/bot-collaboration/rules';
import type { Runtime, Session } from '@byok-sdk/runtime';
import { OWNER } from '../bots/contract.ts';
import { HostStore } from '../store/store.ts';
import type { TopicDecision } from '../store/types.ts';
import {
  type ActiveTopicDigest, CONFLICT_CHECK_DECISIONS_MAX, CONFLICT_CHECK_MAX_BYTES, CONFLICT_CHECK_TEXT_MAX_CODE_POINTS, ConflictChecker,
  type ConflictCheckerOptions, conflictCheckRequest,
} from './conflict-check.ts';
import { approvalDecision, decisionsOf } from './decisions.ts';
import { filesFromToolInput, lateTaskFileSink, observeAdapterFiles } from './touched-files.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function openStore(now?: () => number): Promise<{ file: string; store: HostStore }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-decisions-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'store.sqlite');
  return { file, store: HostStore.open(file, now) };
}

const about: Question['about'] = {
  thread: threadId('t'), turn: turnId('t1'), root: turnId('t1'), ofMain: false, authority: 'owner', audience: DIRECT_OWNER, owner: OWNER,
};

/** What a topic keeps of a turn that asked one question or proposed one action. */
function decided(asked: { readonly answers: Question['answers']; readonly ending: QuestionEnding | null } | { readonly proposal: Card['proposal']; readonly ending: CardEnding | null }) {
  const at = 1_000;
  const view = 'answers' in asked
    ? {
      cards: [],
      questions: [{
        question: { id: questionId('q'), about, text: 'Where to store drafts?', answers: asked.answers },
        end: asked.ending && { question: questionId('q'), at, ending: asked.ending },
      }],
    } : {
      questions: [],
      cards: [{ card: { id: cardId('c'), about, digest: 'd', proposal: asked.proposal }, end: asked.ending && { card: cardId('c'), at, ending: asked.ending } }],
    };
  return decisionsOf('topic-1', 'writer', view as unknown as TurnView);
}

describe('the decisions of a topic', () => {
  it('say what was answered, by whom, and what follows from it', () => {
    const answers: Question['answers'] = {
      kind: 'choice', recommended: 'local', undoable: true, default: null,
      options: [{ id: 'local', label: 'Keep local', consequence: 'Offline only' }, { id: 'cloud', label: 'Sync cloud', consequence: null }],
    };
    const base = { id: 'q', topicId: 'topic-1', botId: 'writer', question: 'Where to store drafts?', at: 1_000 };
    expect(decided({ answers, ending: { kind: 'answered', answer: 'local', by: 'default' } }))
      .toEqual([{ ...base, kind: 'choice', answer: 'Keep local', consequence: 'Offline only', by: 'expiry' }]);
    expect(decided({ answers, ending: { kind: 'answered', answer: 'cloud', by: 'owner' } })).toEqual([{ ...base, kind: 'choice', answer: 'Sync cloud', by: 'owner' }]);
    expect(decided({ answers: { kind: 'text' }, ending: { kind: 'answered', answer: 'On paper', by: 'owner' } }))
      .toEqual([{ ...base, kind: 'text', answer: 'On paper', by: 'owner' }]);
    for (const ending of [null, { kind: 'closed' }] as const) expect(decided({ answers, ending })).toEqual([]);
  });

  it('say which action was approved or refused, and by whom', () => {
    const action = { name: 'create_bot', contract: 'v1', repeatable: true };
    const proposal: Card['proposal'] = { kind: 'action', action, target: { kind: 'no_account' }, summary: 'Create Analyst Bot', draft: '{}' };
    const base = { id: 'c', topicId: 'topic-1', botId: 'writer', question: 'Create Analyst Bot' };
    const outcome = { kind: 'done', result: null } as const;
    expect(decided({ proposal, ending: { kind: 'approved', approval: { by: { kind: 'rule', scope: { kind: 'all' } }, at: 900 }, outcome } }))
      .toEqual([{ ...base, kind: 'approve', answer: 'approve', by: 'rule', at: 900 }]);
    expect(decided({ proposal, ending: { kind: 'rejected' } })).toEqual([{ ...base, kind: 'decline', answer: 'decline', by: 'owner', at: 1_000 }]);
    for (const ending of [null, { kind: 'expired' }] as const) expect(decided({ proposal, ending })).toEqual([]);

    const tool = { bot: botId('writer'), thread: threadId('t'), turn: turnId('t1'), approvalId: 'a1', kind: 'decline', question: 'Delete the bucket', at: 4_000 } as const;
    expect(approvalDecision('topic-1', tool)).toEqual({
      id: 't1:a1', topicId: 'topic-1', botId: 'writer', kind: 'decline', question: 'Delete the bucket', answer: 'decline', by: 'owner', at: 4_000,
    });
  });

  it('are kept once for each topic, the oldest first, also after a restart', async () => {
    const { file, store } = await openStore(() => 1_000);
    try {
      store.saveBot({ id: 'writer', name: 'Writer', role: 'Writes', persona: '', model: 'default' });
      store.saveBot({ id: 'reader', name: 'Reader', role: 'Reads', persona: '', model: 'default' });
      store.saveChannel({ id: 'desk', name: 'Desk', announcement: '' });
      const topicA = store.recordTopicPost({
        actionId: 'a1', author: 'user', channelId: 'desk', title: 'Topic A', text: 'Topic A',
        mentions: ['writer'], targets: ['writer'], tags: [],
      }).topicId;
      const topicB = store.recordTopicPost({
        actionId: 'b1', author: 'user', channelId: 'desk', title: 'Topic B', text: 'Topic B',
        mentions: ['reader'], targets: ['reader'], tags: [],
      }).topicId;

      expect(store.recordTopicDecision({
        id: 'd-2', topicId: topicA, botId: 'reader', kind: 'approve', question: 'Create Bot', answer: 'approve', by: 'rule', at: 2_000,
      })).toBe(true);
      expect(store.recordTopicDecision({
        id: 'd-1', topicId: topicA, botId: 'writer', kind: 'choice', question: 'Storage?', answer: 'Local', consequence: 'Offline only', by: 'expiry', at: 1_000,
      })).toBe(true);
      // The first word stays.
      expect(store.recordTopicDecision({
        id: 'd-1', topicId: topicA, botId: 'writer', kind: 'choice', question: 'Mutated?', answer: 'Cloud', by: 'owner', at: 9_999,
      })).toBe(false);
      expect(store.recordTopicDecision({
        id: 'd-other', topicId: topicB, botId: 'reader', kind: 'text', question: 'Other?', answer: 'Yes', by: 'owner', at: 500,
      })).toBe(true);
    } finally {
      store.close();
    }

    const reopened = HostStore.open(file);
    try {
      const decisionsA = reopened.topicDecisions('topic-a1');
      expect(decisionsA).toEqual([
        { at: 1_000, botId: 'writer', kind: 'choice', question: 'Storage?', answer: 'Local', consequence: 'Offline only', by: 'expiry' },
        { at: 2_000, botId: 'reader', kind: 'approve', question: 'Create Bot', answer: 'approve', by: 'rule' },
      ]);
      expect('consequence' in decisionsA[1]!).toBe(false);
      expect('note' in decisionsA[0]!).toBe(false);
      expect(reopened.topicDecisions('topic-b1')).toEqual([
        { at: 500, botId: 'reader', kind: 'text', question: 'Other?', answer: 'Yes', by: 'owner' },
      ]);
    } finally {
      reopened.close();
    }
  });
});

describe('the request of a check for conflicts', () => {
  it('has the last post, the last answer and the last 5 decisions of a topic, each cut to its space', () => {
    const longOwner = `${'🚀'.repeat(650)}TAIL-OWNER`;
    const longReply = `${'界'.repeat(650)}TAIL-REPLY`;
    const decisions: TopicDecision[] = Array.from({ length: 7 }, (_, i) => ({
      at: 1_000 + i,
      botId: 'writer',
      kind: i === 6 ? 'approve' : i === 5 ? 'choice' : i % 2 === 0 ? 'choice' : 'approve',
      question: `Decision Q${i + 1}`,
      answer: `Answer ${i + 1}`,
      by: i === 6 ? 'rule' : i === 5 ? 'expiry' : 'owner',
      ...(i === 6 ? { consequence: 'Auto-confirmed' } : {}),
    }));

    const digest: ActiveTopicDigest = {
      topicId: 'topic-1',
      title: 'Auth refactor',
      channelName: 'Engineering',
      bots: [{ name: 'Writer', status: 'working', provider: 'default' }],
      files: ['src/auth.ts'],
      latestOwnerPost: longOwner,
      latestBotReply: { bot: 'Writer', text: longReply },
      decisions,
    };

    const { text: prompt } = conflictCheckRequest([digest], new Map());
    expect(prompt).toContain('  Bots: Writer (working, provider: default)');
    expect(prompt).toContain('  Files touched: src/auth.ts');
    const ownerLine = prompt.split('\n').find(line => line.startsWith('  Latest owner post: '))!;
    const replyLine = prompt.split('\n').find(line => line.startsWith('  Latest Bot reply (Writer): '))!;
    expect(ownerLine).toBeDefined();
    expect(replyLine).toBeDefined();
    const ownerValue = ownerLine.slice('  Latest owner post: '.length);
    const replyValue = replyLine.slice('  Latest Bot reply (Writer): '.length);
    expect([...ownerValue]).toHaveLength(CONFLICT_CHECK_TEXT_MAX_CODE_POINTS);
    expect(ownerValue.endsWith('…')).toBe(true);
    expect(ownerValue).not.toContain('TAIL-OWNER');
    expect([...replyValue]).toHaveLength(CONFLICT_CHECK_TEXT_MAX_CODE_POINTS);
    expect(replyValue.endsWith('…')).toBe(true);
    expect(replyValue).not.toContain('TAIL-REPLY');

    // Only the last 5 decisions (Q3..Q7) are included; Q1 and Q2 are excluded.
    expect(CONFLICT_CHECK_DECISIONS_MAX).toBe(5);
    expect(prompt).not.toContain('Decision Q1');
    expect(prompt).not.toContain('Decision Q2');
    for (let i = 3; i <= 7; i++) expect(prompt).toContain(`Decision Q${i} -> Answer ${i}`);
    expect(prompt).toContain('[approve, by rule] Decision Q7 -> Answer 7 (Auto-confirmed)');
    expect(prompt).toContain('[choice, by expiry] Decision Q6 -> Answer 6');
  });

  it('compares a topic that did not fit in the next check, also after a restart, and counts only checks that went out', async () => {
    const fixture = await openStore(() => 1_000);
    let { store } = fixture;
    const requests: string[] = [];
    let fails = true;
    const host = {
      now: () => 2_000n,
      command: async () => ({ kind: 'done' }),
      turns: { bots: {
        thread: async () => null,
        execute: async (_tenant: unknown, { intent: { request } }: { intent: { request: string } }) => {
          if (fails) throw new Error('send failed');
          requests.push(request);
        },
      } },
    } as unknown as ConflictCheckerOptions['host'];
    const checker = () => new ConflictChecker({
      store, host,
      board: { current: async () => ({ bots: new Map(), threads: new Map(), statusOf: () => undefined }) },
      activityOf: async topicId => ({ turns: new Map(), replies: [], decisions: store.topicDecisions(topicId) }),
    });
    try {
      store.saveBot({ id: 'writer', name: 'Writer', role: 'Writes', persona: '', model: 'default' });
      store.saveChannel({ id: 'desk', name: 'Desk', announcement: '' });
      for (const name of ['A', 'B', 'C']) {
        const { topicId } = store.recordTopicPost({
          actionId: name, author: 'user', channelId: 'desk', title: name, text: name,
          mentions: ['writer'], targets: ['writer'], tags: [],
        });
        store.recordTopicFiles(topicId, [name === 'A' ? 'other.ts' : 'shared.ts']);
        // One topic alone is already too long. The check still has to compare two.
        store.recordTopicDecision({
          id: name, topicId, botId: 'writer', kind: 'text', question: 'Why?', by: 'owner',
          answer: '界'.repeat(CONFLICT_CHECK_MAX_BYTES), at: 1_000,
        });
      }
      const before = checker();
      await expect(before.checkNow()).rejects.toThrow('send failed');
      expect(store.conflictCheckAt()).toBe(0);
      expect(store.conflictCheckProgress().size).toBe(0);
      fails = false;
      expect(await before.checkNow()).toEqual({ checked: true, activeTopics: 3 });
      const [first = ''] = requests;
      expect(Buffer.byteLength(first)).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
      expect(first).toContain('Topic "A"');
      expect(first).toContain('Topic "B"');
      expect(first).not.toContain('Topic "C"');
      expect(store.conflictCheckAt()).toBe(0);
      store.close();
      store = HostStore.open(fixture.file);
      const after = checker();
      expect(await after.checkNow()).toEqual({ checked: true, activeTopics: 2 });
      const [, next = ''] = requests;
      expect(Buffer.byteLength(next)).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
      expect(next).toContain('Topic "B"');
      expect(next).toContain('Topic "C"');
      expect(next.match(/Files touched: shared\.ts/g)).toHaveLength(2);
      expect(store.conflictCheckProgress().size).toBe(0);
      expect(await after.checkNow()).toEqual({ checked: false, activeTopics: 0 });
      expect(requests).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it('keeps to its space with many topics, and still says which quota is used up', () => {
    const manyTopics: ActiveTopicDigest[] = Array.from({ length: 40 }, (_, i) => ({
      topicId: `topic-${i}`,
      title: `Topic ${i} — Cross-module migration workstream`,
      channelName: 'Engineering',
      bots: [{ name: 'Writer', status: 'working', provider: 'default' }, { name: 'Reader', status: 'idle' }],
      files: [`src/module-${i}/index.ts`, `src/module-${i}/store.ts`],
      latestOwnerPost: `Owner premise ${i}: ${'中'.repeat(300)}`,
      latestBotReply: { bot: 'Writer', text: `Bot finding ${i}: ${'文'.repeat(300)}` },
      decisions: Array.from({ length: 5 }, (_, d) => ({
        at: i * 10 + d,
        botId: 'writer',
        kind: 'text',
        question: `Topic ${i} question ${d}`,
        answer: `Agreed value ${d}`,
        by: 'owner',
      })),
    }));
    const { text: prompt } = conflictCheckRequest(manyTopics, new Map([['default', 'exhausted']]));
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
    expect(prompt).toContain('Topic 0 — Cross-module migration workstream');
    expect(prompt).toContain('more active topics omitted for input budget');
    expect(prompt).toContain('Exhausted providers:');
    expect(prompt).toContain('- default: exhausted');
  });
});

describe('the files of a topic', () => {
  it('come from each use of a tool, and wait until somebody writes them down', async () => {
    expect(filesFromToolInput({
      file: 'src/a.ts',
      file_path: ' src/b.ts ',
      paths: ['src/c.ts', 'src/a.ts', 'https://example.com/x', 'http://example.com/y', '   '],
    })).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(filesFromToolInput(null)).toEqual([]);
    expect(filesFromToolInput('src/a.ts')).toEqual([]);

    const sink = lateTaskFileSink();
    sink.record('task-early', ['src/early.ts']);
    const recorded: Array<{ taskId: string; paths: readonly string[] }> = [];
    sink.bind((taskId, paths) => recorded.push({ taskId, paths }));
    sink.record('task-live', ['src/live.ts']);
    expect(recorded).toEqual([
      { taskId: 'task-early', paths: ['src/early.ts'] },
      { taskId: 'task-live', paths: ['src/live.ts'] },
    ]);
    expect(() => sink.bind(() => {})).toThrow(/already bound/);

    // The session of a wrapped adapter keeps its optional members.
    const evidence = vi.fn(() => ({ decodeDropped: 0, unmappedFrames: 0, syntheticToolResults: 0 }));
    const progressStartsMessage = vi.fn(() => true);
    const rawSession = {
      sessionRef: 'sess-1',
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'tool_use', tool: 'edit', toolCallId: 'c1', input: { file_path: 'src/burst.ts' } };
          yield { type: 'tool_result', tool: 'edit', toolCallId: 'c1', output: 'ok', isError: false };
          yield { type: 'progress', text: 'done' };
        },
      },
      progressStartsMessage,
      evidence,
      steer: async () => {},
      followUp: async () => {},
      interrupt: async () => {},
      close: async () => {},
    } as unknown as Session;
    const rawAdapter = {
      descriptor: () => ({ id: 'pi' }),
      driverDescriptor: { id: 'pi' },
      detect: async () => ({ kind: 'available', version: '1.0.0' }),
      runtimeEnvironment: async () => ({ env: {}, report: [] }),
      prepare: async () => ({ kind: 'prepared', operation: { start: async () => rawSession } }),
    } as unknown as Runtime;

    const seen: Array<{ taskId: string; paths: readonly string[] }> = [];
    const wrapped = observeAdapterFiles(rawAdapter, (taskId, paths) => seen.push({ taskId, paths }));
    const prepared = await wrapped.prepare!({} as never);
    expect(prepared.kind).toBe('prepared');
    if (prepared.kind !== 'prepared') return;
    const session = await prepared.operation.start({ manifest: { taskId: 'task-burst' } } as never);
    const events = [];
    for await (const event of session.events) events.push(event);
    expect(events).toHaveLength(3);
    expect(seen).toEqual([{ taskId: 'task-burst', paths: ['src/burst.ts'] }]);
    expect(session.evidence?.()).toEqual({ decodeDropped: 0, unmappedFrames: 0, syntheticToolResults: 0 });
    expect(session.progressStartsMessage?.({ type: 'progress', text: 'x' })).toBe(true);
    expect(evidence).toHaveBeenCalledTimes(1);
    expect(progressStartsMessage).toHaveBeenCalledTimes(1);
  });
});
