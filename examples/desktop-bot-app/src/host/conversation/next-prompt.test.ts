import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RuntimeAdapter } from '@byok-sdk/client';
import { describe, expect, it } from 'vitest';
import { HostStore } from '../store/store.ts';
import { executionCatalog } from './catalog.ts';
import { draftWithoutNextPrompt, NEXT_PROMPT_GUIDANCE, NEXT_PROMPT_MAX_CHARS, splitReply } from './next-prompt.ts';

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
  it('takes the trailing marker as the suggestion and drops it from the text', () => {
    expect(splitReply('Revenue rose 62%.\n\n<!-- next: 和 AMD 比一下毛利率 -->\n')).toEqual({
      text: 'Revenue rose 62%.', suggestion: '和 AMD 比一下毛利率',
    });
  });

  it('leaves a reply without a marker as it is', () => {
    expect(splitReply('Done.\n')).toEqual({ text: 'Done.\n' });
  });

  it('only counts a marker on the last line', () => {
    const body = 'See <!-- next: a --> here.\nMore text.';
    expect(splitReply(body)).toEqual({ text: body });
  });

  it('drops an empty or overlong marker without a suggestion', () => {
    expect(splitReply('Hi.\n<!-- next:  -->')).toEqual({ text: 'Hi.' });
    expect(splitReply(`Hi.\n<!-- next: ${'x'.repeat(NEXT_PROMPT_MAX_CHARS + 1)} -->`)).toEqual({ text: 'Hi.' });
  });
});

describe('draftWithoutNextPrompt', () => {
  it('hides the marker while it is written, character by character', () => {
    const full = 'Revenue rose.\n<!-- next: compare with AMD -->';
    for (let end = 'Revenue rose.'.length; end <= full.length; end += 1) {
      expect(draftWithoutNextPrompt(full.slice(0, end)).trimEnd()).toBe('Revenue rose.');
    }
  });

  it('keeps a closed comment that is not the last line', () => {
    const draft = 'a <!-- note --> b';
    expect(draftWithoutNextPrompt(draft)).toBe(draft);
  });
});

describe('Host store', () => {
  it('keeps the accepted body and reads the reply without its marker, the suggestion beside it', async () => {
    const store = HostStore.open(path.join(await mkdtemp(path.join(tmpdir(), 'next-prompt-')), 'store.sqlite'), () => 1);
    try {
      store.saveBot({ id: 'ace', name: 'Ace', role: 'Research', persona: 'Short.', model: 'pi' }, () => {});
      const body = 'Revenue rose 62%.\n\n<!-- next: 和 AMD 比一下 -->';
      store.recordInput('in-1', 'ace', 'main:ace', 'How was the quarter?');
      store.bindInput('in-1', 'turn-1');
      store.recordTurn({ id: 'turn-1', root: 'turn-1', botId: 'ace', threadId: 'main:ace', ordinal: 1, owner: 'ace', source: 'user',
        request: 'How was the quarter?', status: 'succeeded', conclusion: 'succeeded' } as never, { taskId: 'task-1', text: body });
      // A replay of the same accepted body is still the same reply.
      store.recordTurn({ id: 'turn-1', root: 'turn-1', botId: 'ace', threadId: 'main:ace', ordinal: 1, owner: 'ace', source: 'user',
        request: 'How was the quarter?', status: 'succeeded', conclusion: 'succeeded' } as never, { taskId: 'task-1', text: body });
      expect(store.transcript('main:ace').find(entry => entry.kind === 'reply')).toMatchObject({ text: 'Revenue rose 62%.', suggestion: '和 AMD 比一下' });
      expect(store.history('ace', 'main:ace', 'turn-2').map(turn => turn.reply)).toEqual(['Revenue rose 62%.']);
    } finally { store.close(); }
  });
});
