import { describe, expect, it } from 'vitest';
import { type TurnView, botId, threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { DIRECT_OWNER, type Thread, type TurnEnd } from '@byok-sdk/bot-collaboration/next/rules';
import { OWNER, mainThread } from '../bots/contract.ts';
import { FIGURES_MAX, present } from './presentation.ts';
import { figureChipHeadline, kpiHeadline } from '../genui/finance-assembly.ts';
import { type ChatSources, chatOf } from './chat.ts';

const BOT = botId('b');
const MAIN = mainThread(BOT);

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

  it('stands after the answer of its turn and the threads that it started, and the blocks in it stay in the chat', () => {
    const turn = (ordinal: number, more: Partial<TurnView> = {}): TurnView => {
      const id = turnId(`t${ordinal}`);
      const message = { id: 'm', text: 'ask', quoted: [], images: [], receivedAt: ordinal * 10 };
      return {
        turn: {
          id, thread: MAIN, root: id, ordinal, authority: 'owner', audience: DIRECT_OWNER, joinsUntil: null,
          source: { kind: 'owner', sender: OWNER, messages: [message] },
        },
        end: { turn: id, at: ordinal * 10 + 9, ending: { kind: 'succeeded', note: null }, refused: [] } as unknown as TurnEnd,
        answer: { turn: id, thread: MAIN, bot: BOT, ordinal, at: ordinal * 10 + 9, request: 'ask', text: 'reply', threads: [], unfit: [] },
        reactions: null, cards: [], questions: [], ...more,
      };
    };
    const widget = (key: `w${number}`, ordinal: number, actions = {}, figure?: object) => ({
      at: ordinal * 10 + Number(key.slice(1)) / 10, turnId: `t${ordinal}`,
      item: { kind: 'widget' as const, key, rev: 1, component: 'progress', surface: null, actions, ...(figure === undefined ? {} : { figure }) },
    });
    const report = (cites: readonly string[]) => ({
      at: 28, turnId: 't2', cites,
      item: { kind: 'report' as const, key: 'r1' as const, rev: 1, title: 'Profit grew faster than revenue', layout: 'report' as const, subjects: [], envelope: null },
    });
    const summary = { id: MAIN, botId: BOT, origin: 'main', title: null, state: 'open', status: 'idle', approvals: [], at: 0 } as const;
    const started = turn(1);
    const row = { origin: { kind: 'main' }, cleared: null, running: null, state: { kind: 'open', queue: [], asks: [] } } as unknown as Thread;
    const sources: ChatSources = {
      thread: summary, row,
      turns: [
        { ...started, answer: started.answer && { ...started.answer, threads: [threadId('dig')] } }, turn(2), turn(3, { end: null, answer: null }),
      ],
      widgets: [
        widget('w1', 1), widget('w2', 1), widget('w3', 1, { go: { label: 'Go' } }), widget('w4', 2), widget('w5', 2), widget('w6', 3), widget('w7', 3),
      ],
      reports: [report(['w4', 'w5'])], pages: [], elsewhere: new Map(), task: null, draft: null, isWatchHit: () => false, forwardTargets: [],
      cardItem: () => { throw new Error('This chat has no card'); },
      summaryOf: id => ({ ...summary, id, origin: 'bot', title: 'Dig' }),
    };
    const view = chatOf(sources);
    expect(view.items.map(({ key }) => key)).toEqual([
      'it1/0', 'w1', 'w2', 'w3', 'at1', 'st1', 'bt1',
      'it2/0', 'w4', 'w5', 'at2', 'r1',
      'it3/0', 'tt3', 'w6', 'w7',
    ]);
    const byKey = new Map(view.items.map(item => [item.key, item]));
    expect(byKey.get('bt1')).toEqual({ kind: 'brief', key: 'bt1', turnId: 't1', widgets: ['w1', 'w2'], folded: false });
    expect(byKey.get('w3')).toMatchObject({ shown: { as: 'action' } });
    expect(byKey.get('w4')).toMatchObject({ shown: { as: 'absorbed', in: 'r1' } });
    expect(byKey.get('w6')).toMatchObject({ shown: { as: 'gathering' } });
    expect(byKey.get('tt3')).toMatchObject({ kind: 'working', gathered: 2 });
    // A brief is not stored, so it is not among the artifacts.
    expect(view.artifacts).toEqual(['w7', 'w6', 'r1', 'w5', 'w4', 'w3', 'w2', 'w1']);

    // A later turn that changed r1 shows one line about it, and a figure stands after the answer too.
    const refreshed = chatOf({
      ...sources,
      turns: [...sources.turns.slice(0, 2), turn(3), turn(4)],
      widgets: [...sources.widgets.slice(0, 5), widget('w6', 3), widget('w7', 4, {}, { label: 'Tencent', value: 128.4, kind: 'per_share', currency: 'HKD', asOf: '2026-12-05' })],
      reports: [report(['w4', 'w5', 'w6'])],
    });
    expect(refreshed.items.map(({ key }) => key).slice(-7)).toEqual(['it3/0', 'w6', 'at3', 'ut3', 'it4/0', 'at4', 'w7']);
    const byRefreshed = new Map(refreshed.items.map(item => [item.key, item]));
    expect(byRefreshed.get('ut3')).toEqual({
      kind: 'update', key: 'ut3', turnId: 't3', folded: false, reports: [{ key: 'r1', title: 'Profit grew faster than revenue' }],
    });
    expect(byRefreshed.get('w6')).toMatchObject({ shown: { as: 'absorbed', in: 'r1' } });
    expect(byRefreshed.get('w7')).toMatchObject({ shown: { as: 'figure' } });
  });
});
