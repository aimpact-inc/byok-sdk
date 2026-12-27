import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollaborationState } from '@byok-sdk/bot-collaboration';
import type { Card, Turn } from '@byok-sdk/bot-collaboration/host-kit';
import type { RuntimeAdapter, Session } from '@byok-sdk/runtime';
import { hash } from '@byok-sdk/kernel';
import type { Conversation } from '../k8/conversation.ts';
import { HostStore } from '../store/store.ts';
import type { TopicDecision } from '../store/types.ts';
import {
  CONFLICT_CHECK_DECISIONS_MAX,
  CONFLICT_CHECK_MAX_BYTES,
  CONFLICT_CHECK_TEXT_MAX_CODE_POINTS,
  ConflictChecker,
  conflictCheckPrompt,
  type ActiveTopicDigest,
} from './conflict-check.ts';
import {
  cardDecisionRecord,
  expandTopicRoots,
  questionDecisionRecord,
  toolApprovalDecisionRecord,
} from './decisions.ts';
import { filesFromToolInput, lateTaskFileSink, observeAdapterFiles } from './touched-files.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function openStore(now?: () => number): Promise<{ dir: string; file: string; store: HostStore }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'desktop-decisions-store-'));
  dirs.push(dir);
  const file = path.join(dir, 'store.sqlite');
  return { dir, file, store: HostStore.open(file, now) };
}

function makeTurn(overrides: Partial<Turn> & Pick<Turn, 'id' | 'root' | 'botId' | 'threadId'>): Turn {
  return {
    ordinal: 1,
    source: 'user',
    request: '',
    status: 'succeeded',
    conclusion: 'succeeded',
    ...overrides,
  };
}

describe('topic_decisions store & record builders (#3049)', () => {
  it('projects question, card, and tool-approval records and ignores pending/expired cards', () => {
    const choiceQ: CollaborationState['questions'][string] = {
      id: 'q-choice',
      turnId: 't1',
      answer: 'local',
      answeredBy: 'expiry',
      answeredAt: 1_000,
      value: {
        question: 'Where to store drafts?',
        answerKind: 'single_choice',
        options: [
          { id: 'local', label: 'Keep local', consequence: 'Offline only' },
          { id: 'cloud', label: 'Sync cloud' },
        ],
        recommended: 'local',
        undoable: true,
      },
    };
    expect(questionDecisionRecord('topic-1', 'writer', choiceQ)).toEqual({
      id: 'q-choice',
      topicId: 'topic-1',
      botId: 'writer',
      kind: 'choice',
      question: 'Where to store drafts?',
      answer: 'Keep local',
      consequence: 'Offline only',
      by: 'expiry',
      at: 1_000,
    });

    const noConsequenceQ: CollaborationState['questions'][string] = {
      ...choiceQ,
      id: 'q-cloud',
      answer: 'cloud',
      answeredBy: 'owner',
    };
    const noConsequenceRecord = questionDecisionRecord('topic-1', 'writer', noConsequenceQ);
    expect(noConsequenceRecord).toEqual({
      id: 'q-cloud',
      topicId: 'topic-1',
      botId: 'writer',
      kind: 'choice',
      question: 'Where to store drafts?',
      answer: 'Sync cloud',
      by: 'owner',
      at: 1_000,
    });
    expect('consequence' in noConsequenceRecord).toBe(false);

    const textQ: CollaborationState['questions'][string] = {
      id: 'q-text',
      turnId: 't1',
      answer: 'Q4 2026',
      answeredBy: 'owner',
      answeredAt: 2_000,
      value: { question: 'Which quarter?', answerKind: 'text' },
    };
    expect(questionDecisionRecord('topic-1', 'reader', textQ)).toEqual({
      id: 'q-text',
      topicId: 'topic-1',
      botId: 'reader',
      kind: 'text',
      question: 'Which quarter?',
      answer: 'Q4 2026',
      by: 'owner',
      at: 2_000,
    });

    const baseCard: Card = {
      id: 'c-rule',
      turnId: 't1',
      state: 'confirmed',
      confirmedBy: 'rule',
      confirmedRuleId: 'rule-1',
      expiresAt: 10_000,
      decidedAt: 3_000,
      action: { action: 'create_bot', summary: 'Create Analyst Bot', draft: {} },
    };
    expect(cardDecisionRecord('topic-1', 'reader', baseCard)).toEqual({
      id: 'c-rule',
      topicId: 'topic-1',
      botId: 'reader',
      kind: 'approve',
      question: 'Create Analyst Bot',
      answer: 'approve',
      by: 'rule',
      at: 3_000,
    });
    expect(cardDecisionRecord('topic-1', 'reader', { ...baseCard, id: 'c-rej', state: 'rejected', confirmedBy: undefined })).toEqual({
      id: 'c-rej',
      topicId: 'topic-1',
      botId: 'reader',
      kind: 'decline',
      question: 'Create Analyst Bot',
      answer: 'decline',
      by: 'owner',
      at: 3_000,
    });
    expect(cardDecisionRecord('topic-1', 'reader', { ...baseCard, state: 'pending', decidedAt: undefined })).toBeUndefined();
    expect(cardDecisionRecord('topic-1', 'reader', { ...baseCard, state: 'expired', decidedAt: undefined })).toBeUndefined();

    expect(toolApprovalDecisionRecord('topic-1', 'reader', {
      taskId: 'task-1',
      approvalId: 'ap-1',
      kind: 'decline',
      question: 'Delete staging bucket',
      at: 4_000,
    })).toEqual({
      id: 'task-1:ap-1',
      topicId: 'topic-1',
      botId: 'reader',
      kind: 'decline',
      question: 'Delete staging bucket',
      answer: 'decline',
      by: 'owner',
      at: 4_000,
    });
  });

  it('persists decisions idempotently in schema 17 oldest first and isolates topics across reopen', async () => {
    const { file, store } = await openStore(() => 1_000);
    try {
      store.saveBot({ id: 'writer', name: 'Writer', role: 'Writes', persona: '', model: 'default' }, () => {});
      store.saveBot({ id: 'reader', name: 'Reader', role: 'Reads', persona: '', model: 'default' }, () => {});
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
      // Duplicate id is ignored and preserves the first recorded row unchanged.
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

  it('expands topic roots through answered questions on child threads', () => {
    const rChild = makeTurn({ id: 'r-child-1', root: 'r-root', botId: 'reader', threadId: 'thread:r1', source: 'thread_open' });
    const answerRoot = hash(['answer', 'q-text']);
    const rAnswer = makeTurn({ id: answerRoot, root: answerRoot, botId: 'reader', threadId: 'thread:r1', source: 'answer' });
    const chainedRoot = hash(['answer', 'q-chained']);
    const expanded = expandTopicRoots({
      turns: { [rChild.id]: rChild, [rAnswer.id]: rAnswer },
      questions: {
        'q-text': { id: 'q-text', turnId: rChild.id, answer: 'Q4', answeredBy: 'owner', answeredAt: 100, value: { question: 'Q?', answerKind: 'text' } },
        'q-chained': { id: 'q-chained', turnId: rAnswer.id, answer: 'Yes', answeredBy: 'owner', answeredAt: 200, value: { question: 'More?', answerKind: 'text' } },
      },
    }, new Map([['reader', new Set(['r-root'])]]));
    expect(expanded.get('reader')?.has(answerRoot)).toBe(true);
    expect(expanded.get('reader')?.has(chainedRoot)).toBe(true);
  });
});

describe('conflictCheckPrompt bounded topic content (#3049)', () => {
  it('includes latest owner post, latest Bot reply, and last 5 decisions with 600 code-point caps', () => {
    const longOwner = `${'🚀'.repeat(650)}TAIL-OWNER`;
    const longReply = `${'界'.repeat(650)}TAIL-REPLY`;
    const decisions: TopicDecision[] = Array.from({ length: 7 }, (_, i) => ({
      at: 1_000 + i,
      botId: 'writer',
      // A standing rule confirms a card (approve); an expiry answers a question (choice).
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
      bots: ['Writer'],
      openThreads: [],
      files: ['src/auth.ts'],
      providers: ['default'],
      latestOwnerPost: longOwner,
      latestBotReply: { bot: 'Writer', text: longReply },
      decisions,
    };

    const prompt = conflictCheckPrompt([digest], new Map());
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

  it('compares omitted topics after reopen without new activity, checkpointing only successful sends', async () => {
    const fixture = await openStore(() => 1_000);
    let store = fixture.store;
    const send = vi.fn(async (_action: string, _bot: string, _thread: string, _prompt: string) => 'turn')
      .mockRejectedValueOnce(new Error('send failed'));
    const conversation = {
      flushProjections: async () => {}, bot: { snapshot: () => ({ turns: {} }) },
      hiddenRoots: () => new Map(), modelTemplates: () => ({}), mainThreadId: () => 'main', send,
    } as unknown as Conversation;
    const checker = () => new ConflictChecker({ store, conversation: () => conversation, runtime: {}, changed: () => {} });
    try {
      store.saveBot({ id: 'writer', name: 'Writer', role: 'Writes', persona: '', model: 'default' }, () => {});
      store.saveChannel({ id: 'desk', name: 'Desk', announcement: '' });
      for (const name of ['A', 'B', 'C']) {
        const { topicId } = store.recordTopicPost({
          actionId: name, author: 'user', channelId: 'desk', title: name, text: name,
          mentions: ['writer'], targets: ['writer'], tags: [],
        });
        store.recordTopicFiles(topicId, [name === 'A' ? 'other.ts' : 'shared.ts']);
        // Even one full topic exceeds the byte budget. The check must still compare a pair.
        store.recordTopicDecision({
          id: name, topicId, botId: 'writer', kind: 'text', question: 'Why?', by: 'owner',
          answer: '界'.repeat(CONFLICT_CHECK_MAX_BYTES), at: 1_000,
        });
      }
      const initial = checker();
      await expect(initial.checkNow()).rejects.toThrow('send failed');
      expect(store.conflictCheckAt()).toBe(0);
      expect(store.conflictCheckProgress().size).toBe(0);
      expect(await initial.checkNow()).toMatchObject({ checked: true, activeTopics: 3 });
      const first = send.mock.calls[1]![3];
      expect(Buffer.byteLength(first)).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
      expect(first).toContain('Topic "A"');
      expect(first).toContain('Topic "B"');
      expect(first).not.toContain('Topic "C"');
      expect(store.conflictCheckAt()).toBe(0);
      store.close();
      store = HostStore.open(fixture.file);
      const resumed = checker();
      expect(await resumed.checkNow()).toMatchObject({ checked: true, activeTopics: 2 });
      const next = send.mock.calls[2]![3];
      expect(Buffer.byteLength(next)).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
      expect(next).toContain('Topic "B"');
      expect(next).toContain('Topic "C"');
      expect(next.match(/Files touched: shared\.ts/g)).toHaveLength(2);
      expect(store.conflictCheckProgress().size).toBe(0);
      expect(await resumed.checkNow()).toEqual({ checked: false, activeTopics: 0 });
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      store.close();
    }
  });

  it('holds the total UTF-8 byte cap with many rich topics and preserves provider quota footer', () => {
    const manyTopics: ActiveTopicDigest[] = Array.from({ length: 40 }, (_, i) => ({
      topicId: `topic-${i}`,
      title: `Topic ${i} — Cross-module migration workstream`,
      channelName: 'Engineering',
      bots: ['Writer', 'Reader'],
      openThreads: [{ title: `Thread ${i}`, bot: 'Writer', status: 'working', provider: 'default' }],
      files: [`src/module-${i}/index.ts`, `src/module-${i}/store.ts`],
      providers: ['default'],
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
    const quotaIssues = new Map([
      ['default', { provider: 'default', status: 'low' as const, detail: 'low (85% used)' }],
    ]);

    const prompt = conflictCheckPrompt(manyTopics, quotaIssues);
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThanOrEqual(CONFLICT_CHECK_MAX_BYTES);
    expect(prompt).toContain('Topic 0 — Cross-module migration workstream');
    expect(prompt).toContain('more active topics omitted for input budget');
    expect(prompt).toContain('Low or exhausted providers:');
    expect(prompt).toContain('- default: low (85% used)');
  });
});

describe('touched-files observer (#3049)', () => {
  it('extracts distinct non-URL file paths from tool inputs and buffers until late sink binds', async () => {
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

    // Wrapping an adapter captures tool_use paths immediately and preserves optional Session members.
    const evidence = vi.fn(() => ({ decodeDropped: 0, unmappedFrames: 0, syntheticToolResults: 0 }));
    const progressStartsMessage = vi.fn(() => true);
    const rawSession: Session = {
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
    };
    const rawAdapter = {
      descriptor: { id: 'pi' },
      detect: async () => ({ kind: 'available', version: '1.0.0' }),
      runtimeEnvironment: async () => ({ env: {}, report: [] }),
      prepare: async () => ({ kind: 'prepared', operation: { start: async () => rawSession } }),
    } as unknown as RuntimeAdapter;

    const seen: Array<{ taskId: string; paths: readonly string[] }> = [];
    const wrapped = observeAdapterFiles(rawAdapter, (taskId, paths) => seen.push({ taskId, paths }));
    const prepared = await wrapped.prepare({} as never);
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
