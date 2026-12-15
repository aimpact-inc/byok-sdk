import { describe, expect, it } from 'vitest';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { present } from './presentation.ts';
import { conversationItems, type ConversationSources } from './view.ts';

describe('one answer, one object (ADR-0090)', () => {
  const block = (key: `w${number}`, turnId: string, asksOwner = false) => ({ key, turnId, asksOwner });

  it('folds cited blocks into their report and keeps an action card a card', () => {
    const shown = present(
      [block('w1', 't1'), block('w2', 't1'), block('w3', 't1', true)],
      [{ key: 'r1', turnId: 't1', cites: ['w1', 'w2'] }],
      new Set(),
    );
    expect(Object.fromEntries(shown.widgets)).toEqual({
      w1: { as: 'absorbed', in: 'r1' }, w2: { as: 'absorbed', in: 'r1' }, w3: { as: 'action' },
    });
    expect(shown.briefs).toEqual([]);
  });

  it('makes two or more blocks of an ended Turn without a report its brief, and one block inline', () => {
    const shown = present([block('w1', 't1'), block('w2', 't1'), block('w3', 't2')], [], new Set());
    expect(shown.briefs).toEqual([{ key: 'bt1', turnId: 't1', widgets: ['w1', 'w2'] }]);
    expect(Object.fromEntries(shown.widgets)).toEqual({
      w1: { as: 'absorbed', in: 'bt1' }, w2: { as: 'absorbed', in: 'bt1' }, w3: { as: 'inline' },
    });
  });

  it('keeps blocks a composing model left out of its report inline beside it', () => {
    const shown = present([block('w1', 't1'), block('w2', 't1'), block('w3', 't1')], [{ key: 'r1', turnId: 't1', cites: ['w1'] }], new Set());
    expect(shown.briefs).toEqual([]);
    expect(shown.widgets.get('w2')).toEqual({ as: 'inline' });
    expect(shown.widgets.get('w3')).toEqual({ as: 'inline' });
  });

  it('gathers the blocks and reports of a running Turn, counting its blocks, and still shows its action cards', () => {
    const shown = present(
      [block('w1', 't1'), block('w2', 't1'), block('w3', 't1', true)],
      [{ key: 'r1', turnId: 't1', cites: ['w1'] }],
      new Set(['t1']),
    );
    expect(Object.fromEntries(shown.widgets)).toEqual({
      w1: { as: 'absorbed', in: 'r1' }, w2: { as: 'gathering' }, w3: { as: 'action' },
    });
    expect([...shown.gatheringReports]).toEqual(['r1']);
    expect(shown.gathered.get('t1')).toBe(2);
    expect(shown.briefs).toEqual([]);
  });

  it('places an ended Turn\'s one object after its reply and its handed-out tasks, and keeps folded blocks in the view', () => {
    const thread = { id: mainThreadId('b'), botId: 'b', origin: 'main' as const, title: null, state: 'open' as const, status: 'idle' as const, approvals: [], at: 0 };
    const ended = (turnId: string, seq: number) => ({
      turnId, botId: 'b', root: turnId, seq, reply: 'reply',
      projection: { id: turnId, root: turnId, botId: 'b', source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', owner: 'b' },
    }) as never;
    const widget = (key: `w${number}`, anchor: number, turnId: string, actions = {}) => ({
      anchor, turnId, item: { kind: 'widget' as const, key, rev: 1, component: 'progress', surface: null, actions },
    });
    const sources: ConversationSources = {
      entries: [
        { seq: 1, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a1', text: 'one', turnId: 't1', at: 0 },
        { seq: 2, kind: 'reply', botId: 'b', threadId: thread.id, turnId: 't1', taskId: 'k1', text: 'reply one', at: 0 },
        { seq: 3, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a2', text: 'two', turnId: 't2', at: 0 },
        { seq: 4, kind: 'reply', botId: 'b', threadId: thread.id, turnId: 't2', taskId: 'k2', text: 'reply two', at: 0 },
        { seq: 5, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a3', text: 'three', turnId: 't3', at: 0 },
      ],
      ended: [ended('t1', 1), ended('t2', 3)],
      open: [{ id: 't3', root: 't3', botId: 'b', source: 'user', request: '', status: 'processing' } as never],
      questions: [],
      widgets: [
        widget('w1', 1, 't1'), widget('w2', 1, 't1'), widget('w3', 1, 't1', { go: { label: 'Go' } }),
        widget('w4', 3, 't2'), widget('w5', 3, 't2'),
        widget('w6', 5, 't3'), widget('w7', 5, 't3'),
      ],
      reports: [{
        anchor: 3, turnId: 't2', cites: ['w4', 'w5'],
        item: { kind: 'report', key: 'r1', rev: 1, title: 'Profit grew faster than revenue', layout: 'report', subjects: [], envelope: null },
      }],
      drafts: new Map(), taskReasons: new Map(), tasks: new Map(), confirmations: [], prompts: new Map(), forwardTargets: [], liveTurns: new Set(),
      cards: [{ key: 'n1', anchorTurnId: 't1', thread: { id: 'th1', botId: 'b', origin: 'bot', title: 'Dig', state: 'open', status: 'working', approvals: [], at: 0 } as never }],
    };
    const view = conversationItems(thread, sources);
    expect(view.items.map(item => item.key)).toEqual([
      'e1', 'w1', 'w2', 'w3', 'e2', 'st1', 'bt1',
      'e3', 'w4', 'w5', 'e4', 'r1',
      'e5', 'tt3', 'w6', 'w7',
    ]);
    const byKey = new Map(view.items.map(item => [item.key, item]));
    expect(byKey.get('bt1')).toEqual({ kind: 'brief', key: 'bt1', turnId: 't1', widgets: ['w1', 'w2'], folded: false });
    expect(byKey.get('w3')).toMatchObject({ shown: { as: 'action' } });
    expect(byKey.get('w4')).toMatchObject({ shown: { as: 'absorbed', in: 'r1' } });
    expect(byKey.get('w6')).toMatchObject({ shown: { as: 'gathering' } });
    expect(byKey.get('tt3')).toMatchObject({ kind: 'working', gathered: 2 });
    // The Library and the carousel still list every stored widget and report; a brief is not stored.
    expect(view.artifacts).toEqual(['w7', 'w6', 'r1', 'w5', 'w4', 'w3', 'w2', 'w1']);
  });
});
