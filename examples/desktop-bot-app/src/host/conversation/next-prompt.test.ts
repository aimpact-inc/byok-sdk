import { describe, expect, it } from 'vitest';
import { instructionsOf } from '../bots/instructions.ts';
import { draftWithoutNextPrompt, NEXT_PROMPT_GUIDANCE, NEXT_PROMPT_MAX_CHARS, splitReply } from './next-prompt.ts';

it('is asked of a Bot only while the switch is on', () => {
  const told = (offersNext: boolean) => instructionsOf({ role: 'Research', persona: 'Short.' }, { brand: 'reply', hasWidgets: false, offersNext, actions: [], more: [] });
  expect(told(true)).toContain(NEXT_PROMPT_GUIDANCE);
  expect(told(false)).not.toContain(NEXT_PROMPT_GUIDANCE);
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
