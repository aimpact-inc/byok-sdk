import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { describe, expect, it } from 'vitest';
import { HostStore } from '../store/store.ts';
import type { ThreadSummary } from '../threads/project.ts';
import { executionCatalog } from './catalog.ts';
import { draftWithoutNextPrompt, NEXT_PROMPT_GUIDANCE, NEXT_PROMPT_MAX_CHARS, splitReply } from './next-prompt.ts';
import { botPreview, conversationItems } from './view.ts';

describe('next-message guidance', () => {
  it('is in every template instruction only while the switch is on', () => {
    const claude = { descriptor: { id: 'claude', selectionModes: ['device-default'], capabilities: {} } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    const brand = { instruction: 'reply', models: {} };
    const on = executionCatalog(brand, 'device', [claude], [], [], { nextPrompt: true });
    const off = executionCatalog(brand, 'device', [claude], [], [], { nextPrompt: false });
    expect(on.execution.payload.instruction).toContain(NEXT_PROMPT_GUIDANCE);
    for (const model of Object.values(on.models)) expect(model.payload.instruction).toContain(NEXT_PROMPT_GUIDANCE);
    expect(off.execution.payload.instruction).not.toContain(NEXT_PROMPT_GUIDANCE);
  });
});

describe('splitReply', () => {
  it('takes the messages of the trailing marker in order and drops it from the text', () => {
    expect(splitReply('Revenue rose 62%.\n\n<!-- next: 和 AMD 比一下毛利率 | 查 2025 年業績公告 -->\n')).toEqual({
      text: 'Revenue rose 62%.', suggestions: ['和 AMD 比一下毛利率', '查 2025 年業績公告'],
    });
    expect(splitReply('Revenue rose 62%.\n<!-- next: 和 AMD 比一下毛利率 -->')).toEqual({
      text: 'Revenue rose 62%.', suggestions: ['和 AMD 比一下毛利率'],
    });
  });

  it('offers three messages at most and drops empty, repeated and overlong ones', () => {
    const overlong = 'x'.repeat(NEXT_PROMPT_MAX_CHARS + 1);
    expect(splitReply(`Hi.\n<!-- next: a | | a | ${overlong} | b | c | d -->`)).toEqual({ text: 'Hi.', suggestions: ['a', 'b', 'c'] });
  });

  it('leaves a reply without a marker as it is', () => {
    expect(splitReply('Done.\n')).toEqual({ text: 'Done.\n' });
  });

  it('only counts a marker on the last line', () => {
    const body = 'See <!-- next: a --> here.\nMore text.';
    expect(splitReply(body)).toEqual({ text: body });
  });

  it('drops a marker that holds no usable message', () => {
    expect(splitReply('Hi.\n<!-- next:  -->')).toEqual({ text: 'Hi.' });
    expect(splitReply(`Hi.\n<!-- next: ${'x'.repeat(NEXT_PROMPT_MAX_CHARS + 1)} -->`)).toEqual({ text: 'Hi.' });
  });
});

describe('draftWithoutNextPrompt', () => {
  it('hides the marker while it is written, character by character', () => {
    const full = 'Revenue rose.\n<!-- next: compare with AMD | open the filing -->';
    for (let end = 'Revenue rose.'.length; end <= full.length; end += 1) {
      expect(draftWithoutNextPrompt(full.slice(0, end)).trimEnd()).toBe('Revenue rose.');
    }
  });

  it('keeps a closed comment that is not the last line', () => {
    const draft = 'a <!-- note --> b';
    expect(draftWithoutNextPrompt(draft)).toBe(draft);
  });
});

describe('Host store and view projection', () => {
  it('keeps the accepted body verbatim in the store and strips the marker with suggestions in display projections', async () => {
    const store = HostStore.open(path.join(await mkdtemp(path.join(tmpdir(), 'next-prompt-')), 'store.sqlite'), () => 1);
    try {
      store.saveBot({ id: 'ace', name: 'Ace', role: 'Research', persona: 'Short.', model: 'pi' }, () => {});
      const body = 'Revenue rose 62%.\n\n<!-- next: 和 AMD 比一下 | 看現金流 -->';
      store.recordInput('in-1', 'ace', 'main:ace', 'How was the quarter?');
      store.bindInput('in-1', 'turn-1');
      store.recordTurn({ id: 'turn-1', root: 'turn-1', botId: 'ace', threadId: 'main:ace', ordinal: 1, owner: 'ace', source: 'user',
        request: 'How was the quarter?', status: 'succeeded', conclusion: 'succeeded' } as never, { taskId: 'task-1', text: body });
      // A replay of the same accepted body is still the same reply.
      store.recordTurn({ id: 'turn-1', root: 'turn-1', botId: 'ace', threadId: 'main:ace', ordinal: 1, owner: 'ace', source: 'user',
        request: 'How was the quarter?', status: 'succeeded', conclusion: 'succeeded' } as never, { taskId: 'task-1', text: body });
      const entries = store.transcript('main:ace');
      const replyEntry = entries.find(entry => entry.kind === 'reply')!;
      expect(replyEntry).toMatchObject({ text: body });
      expect(replyEntry).not.toHaveProperty('suggestions');
      expect(store.entry(replyEntry.seq)).toEqual(replyEntry);
      expect(store.history('ace', 'main:ace', 'turn-2').map(turn => turn.reply)).toEqual([body]);

      const thread: ThreadSummary = {
        id: 'main:ace', botId: 'ace', origin: 'main', title: null, state: 'open', status: 'idle', approvals: [], at: 1,
      };
      const view = conversationItems(thread, {
        entries, ended: store.turns('ace'), open: [], questions: [], widgets: [], reports: [], drafts: new Map(),
        taskReasons: new Map(), tasks: new Map(), cards: [], confirmations: [], prompts: new Map(), forwardTargets: [],
        liveTurns: new Set(['turn-1']),
      });
      expect(view.items.find(item => item.kind === 'reply')).toMatchObject({
        text: 'Revenue rose 62%.', suggestions: ['和 AMD 比一下', '看現金流'], forwardable: true,
      });
      expect(botPreview(replyEntry, undefined)).toEqual({ kind: 'reply', text: 'Revenue rose 62%.', at: replyEntry.at });
    } finally { store.close(); }
  });
});
