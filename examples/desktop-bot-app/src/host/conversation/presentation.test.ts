import { describe, expect, it } from 'vitest';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { FIGURES_MAX, present } from './presentation.ts';
import { figureChipHeadline, kpiHeadline } from '../genui/finance-assembly.ts';
import { conversationItems, type ConversationSources } from './view.ts';

describe('one answer, one object (ADR-0090)', () => {
  const block = (key: `w${number}`, turnId: string, asksOwner = false) => ({ key, turnId, asksOwner, figure: false });
  const figure = (key: `w${number}`, turnId: string) => ({ key, turnId, asksOwner: false, figure: true });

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

  it('answers with figure chips when an ended Turn has only one or two blocks that are each one verified figure', () => {
    const shown = present(
      [figure('w1', 't1'), figure('w2', 't2'), figure('w3', 't2'), figure('w4', 't3'), figure('w5', 't3'), figure('w6', 't3'),
        figure('w7', 't4'), block('w8', 't4'), figure('w9', 't5')],
      [{ key: 'r1', turnId: 't5', cites: [] }],
      new Set(),
    );
    expect(FIGURES_MAX).toBe(2);
    expect(Object.fromEntries(shown.widgets)).toEqual({
      w1: { as: 'figure' }, w2: { as: 'figure' }, w3: { as: 'figure' },
      // Three figures are a table of numbers: a brief, as a figure beside a chart is.
      w4: { as: 'absorbed', in: 'bt3' }, w5: { as: 'absorbed', in: 'bt3' }, w6: { as: 'absorbed', in: 'bt3' },
      w7: { as: 'absorbed', in: 'bt4' }, w8: { as: 'absorbed', in: 'bt4' },
      // Beside a composed report a figure stays inline.
      w9: { as: 'inline' },
    });
  });

  it('names a Turn whose blocks a report of an earlier Turn cites as that report\'s update, once it ended', () => {
    const reports = [
      { key: 'r1' as const, turnId: 't1', cites: ['w1', 'w3'] },
      { key: 'r2' as const, turnId: 't1', cites: ['w2', 'w4'] },
    ];
    const ended = present([block('w1', 't1'), block('w2', 't1'), block('w3', 't2'), block('w4', 't2')], reports, new Set());
    expect(ended.updates).toEqual([{ key: 'ut2', turnId: 't2', reports: ['r1', 'r2'] }]);
    expect(ended.widgets.get('w3')).toEqual({ as: 'absorbed', in: 'r1' });
    const running = present([block('w1', 't1'), block('w2', 't1'), block('w3', 't2'), block('w4', 't2')], reports, new Set(['t2']));
    expect(running.updates).toEqual([]);
    expect(running.gathered.get('t2')).toBe(2);

    // One new block cited by two earlier reports still marks both reports as updated.
    const sharedBlock = present(
      [block('w1', 't1'), block('w2', 't1'), block('w3', 't2')],
      [
        { key: 'r1' as const, turnId: 't1', cites: ['w1', 'w3'] },
        { key: 'r2' as const, turnId: 't1', cites: ['w2', 'w3'] },
      ],
      new Set(),
    );
    expect(sharedBlock.updates).toEqual([{ key: 'ut2', turnId: 't2', reports: ['r1', 'r2'] }]);
    expect(sharedBlock.widgets.get('w3')).toEqual({ as: 'absorbed', in: 'r1' });
  });

  it('reads a quote strip\'s headline from its snapshot only: the item with the change, else a lone item', () => {
    const quote = {
      asOf: '2026-12-05', subject: { code: '0700.HK', name: 'Tencent' }, currency: 'HKD', source: 'HKEX filings',
      items: [
        { id: 'last_price', label: 'Last price', kind: 'per_share', value: 128.4, change: { value: 2.35, unit: 'percent' } },
        { id: 'volume', label: 'Volume', kind: 'count', value: 1_200_000 },
      ],
    };
    expect(kpiHeadline(quote)).toEqual({
      asOf: '2026-12-05', label: 'Tencent', subject: { code: '0700.HK', name: 'Tencent' }, value: 128.4,
      kind: 'per_share', currency: 'HKD', change: { value: 2.35, kind: 'percent' }, source: 'HKEX filings',
    });
    expect(kpiHeadline({ ...quote, items: [{ id: 'nav', label: 'NAV', kind: 'per_share', value: 1.02 }] }))
      .toMatchObject({ label: 'Tencent', value: 1.02, currency: 'HKD' });
    expect(kpiHeadline({ ...quote, items: quote.items.map(({ change: _change, ...item }) => item) })).toBeUndefined();
    expect(kpiHeadline({ ...quote, items: [{ id: 'rate', label: 'Turnover rate', kind: 'percent', value: 0.4 }] }))
      .not.toHaveProperty('currency');
    // Amounts require fin-ui's unit and currency; without unit the headline is rejected.
    expect(kpiHeadline({ ...quote, unit: 'million', items: [{ id: 'rev', label: 'Revenue', kind: 'amount', value: 120.5 }] }))
      .toMatchObject({ kind: 'amount', unit: 'million', currency: 'HKD', value: 120.5 });
    expect(kpiHeadline({ ...quote, items: [{ id: 'rev', label: 'Revenue', kind: 'amount', value: 120.5 }] }))
      .toBeUndefined();
    // Percentage-point changes are allowed only on percent figures.
    expect(kpiHeadline({ ...quote, items: [{ id: 'margin', label: 'Margin', kind: 'percent', value: 12.4, change: { value: 0.5, unit: 'pp' } }] }))
      .toMatchObject({ kind: 'percent', change: { value: 0.5, kind: 'pp' } });
    expect(kpiHeadline({ ...quote, items: [{ id: 'last_price', label: 'Last price', kind: 'per_share', value: 128.4, change: { value: 0.5, unit: 'pp' } }] }))
      .toBeUndefined();
    // A direct FigureChipSnapshot is admitted as its own headline.
    const chip = {
      asOf: '2026-12-05', label: 'Tencent', subject: { code: '0700.HK', name: 'Tencent' }, value: 128.4,
      kind: 'per_share', currency: 'HKD', change: { value: 2.35, kind: 'percent' }, source: 'HKEX filings',
    };
    expect(figureChipHeadline(chip)).toEqual(chip);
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

    // A later Turn that refreshed r1 shows one update line after its reply, and its figure chip after that reply too.
    const refreshed = conversationItems(thread, {
      ...sources,
      entries: [...sources.entries.slice(0, 4),
        { seq: 5, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a3', text: 'three', turnId: 't3', at: 0 },
        { seq: 6, kind: 'reply', botId: 'b', threadId: thread.id, turnId: 't3', taskId: 'k3', text: 'reply three', at: 0 },
        { seq: 7, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a4', text: 'four', turnId: 't4', at: 0 },
        { seq: 8, kind: 'reply', botId: 'b', threadId: thread.id, turnId: 't4', taskId: 'k4', text: 'reply four', at: 0 },
      ],
      ended: [ended('t1', 1), ended('t2', 3), ended('t3', 5), ended('t4', 7)],
      open: [],
      widgets: [...sources.widgets.slice(0, 5), widget('w6', 5, 't3'),
        { ...widget('w7', 7, 't4'), item: { ...widget('w7', 7, 't4').item, figure: { label: 'Tencent', value: 128.4, kind: 'per_share', currency: 'HKD', asOf: '2026-12-05' } } }],
      reports: [{ ...sources.reports[0]!, cites: ['w4', 'w5', 'w6'] }],
    });
    expect(refreshed.items.map(item => item.key).slice(-7)).toEqual(['e5', 'w6', 'e6', 'ut3', 'e7', 'e8', 'w7']);
    const byRefreshed = new Map(refreshed.items.map(item => [item.key, item]));
    expect(byRefreshed.get('ut3')).toEqual({
      kind: 'update', key: 'ut3', turnId: 't3', folded: false, reports: [{ key: 'r1', title: 'Profit grew faster than revenue' }],
    });
    expect(byRefreshed.get('w6')).toMatchObject({ shown: { as: 'absorbed', in: 'r1' } });
    expect(byRefreshed.get('w7')).toMatchObject({ shown: { as: 'figure' } });
  });
});

describe('plugin tool results (#3406)', () => {
  it('places a Turn\'s tool results under its status row, before its blocks, folding them with their Turn', () => {
    const thread = { id: mainThreadId('b'), botId: 'b', origin: 'main' as const, title: null, state: 'open' as const, status: 'idle' as const, approvals: [], at: 0 };
    const toolview = (key: `v${number}`, text: string) => ({ kind: 'toolview' as const, key, slotBindingId: 'local.creator.p/card', source: 'P', text });
    const view = conversationItems(thread, {
      entries: [
        { seq: 1, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a1', text: 'one', turnId: 't1', at: 0 },
        { seq: 2, kind: 'reply', botId: 'b', threadId: thread.id, turnId: 't1', taskId: 'k1', text: 'reply one', at: 0 },
        { seq: 3, kind: 'clear', botId: 'b', threadId: thread.id, actionId: 'c1', at: 0 },
        { seq: 4, kind: 'input', botId: 'b', threadId: thread.id, actionId: 'a2', text: 'two', turnId: 't2', at: 0 },
      ],
      ended: [{
        turnId: 't1', botId: 'b', root: 't1', seq: 1, reply: 'reply one', taskId: 'k1',
        projection: { id: 't1', root: 't1', botId: 'b', source: 'user', request: '', status: 'succeeded', conclusion: 'succeeded', owner: 'b' },
      } as never],
      open: [{ id: 't2', root: 't2', botId: 'b', source: 'user', request: '', status: 'processing' } as never],
      questions: [],
      widgets: [{ anchor: 1, turnId: 't1', item: { kind: 'widget', key: 'w1', rev: 1, component: 'progress', surface: null, actions: {} } }],
      reports: [],
      drafts: new Map(), taskReasons: new Map(), tasks: new Map(), confirmations: [], prompts: new Map(), forwardTargets: [], liveTurns: new Set(), cards: [],
      toolviews: [
        { turnId: 't1', item: { ...toolview('v1', 'first'), card: null } },
        { turnId: 't1', item: toolview('v2', 'second') },
        { turnId: 't2', item: toolview('v3', 'third') },
        { turnId: 't9', item: toolview('v4', 'hidden') },
      ],
      hiddenTurnIds: new Set(['t9']),
    });
    expect(view.items.map(item => item.key)).toEqual(['e1', 'v1', 'v2', 'e2', 'w1', 'e3', 'e4', 'tt2', 'v3']);
    const byKey = new Map(view.items.map(item => [item.key, item]));
    expect(byKey.get('v1')).toEqual({ ...toolview('v1', 'first'), card: null, folded: true });
    expect(byKey.get('v3')).toEqual({ ...toolview('v3', 'third'), folded: false });
    // A tool result is not an artifact: the Library and the carousel list none.
    expect(view.artifacts).toEqual(['w1']);
  });
});
