import { FIN_UI_LIMITS, validateSnapshot } from '@aimpact-inc/fin-ui-spec';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ADDED, GOLDEN, HOST_REFUSED, LIVE_UPDATES, peers, priceTrend, REFUSED, relativeTrend } from './fixtures.ts';
import { WIDGET_LIMITS } from './limits.ts';
import {
  BASE_CATALOG, CORE_WIDGET_CATALOG, DATA_TABLE_WIDGET_COMPONENT, type ModelArgs,
} from './spec.ts';
import { HostSurfaceItem, type HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { DEFAULT_GENUI_RUNTIME } from '../host/genui/config.ts';
import {
  FINANCE_CATALOG_ID, FINANCE_GENUI_RUNTIME, FINANCE_PROPS, FINANCE_WIDGET_ASSEMBLY, FULL_WIDGET_CATALOG,
  type FinanceComponent, type FinanceModelArgs,
} from '../host/genui/finance-assembly.ts';
import { widgetView } from '../host/genui/project.ts';
import { STANDARD_CATALOG_ID } from '../host/genui/catalogs.ts';
import { admitWidget } from '../host/widgets/service.ts';
import type { WidgetFailure, WidgetOutcome } from './types.ts';
import { validateSnapshot as selectSnapshot, validateWidgetArgs as validateArgs } from './validate.ts';

const { argsSchemas: ARGS_SCHEMAS, inputSchema: renderWidgetInputSchema } = FULL_WIDGET_CATALOG;
const validateWidgetArgs = (args: unknown) => validateArgs(args, FULL_WIDGET_CATALOG);
const ref = { server: 'findata', tool: 'get', input: {} };
const nested = (depth: number): unknown => JSON.parse('['.repeat(depth) + ']'.repeat(depth));
/** Read back from the emitted JSON Schema, not from the zod schema that it came from. */
const advertised = z.fromJSONSchema(JSON.parse(JSON.stringify(renderWidgetInputSchema)));
const submit = { actionId: 'go', label: 'Go' };
const option = { id: 'a', label: 'A' };

/** The snapshot step and gen-ui's admission of a validated call, as the Host's write step runs them. */
function admit(args: ModelArgs, payload: unknown, id: `w${number}` = 'w1', current?: HostItemRecord) {
  if (!('snapshotRef' in args)) return admitWidget(args, undefined, { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] })(id, current);
  const selected = selectSnapshot(args, payload, [FINANCE_WIDGET_ASSEMBLY]);
  return selected.ok ? admitWidget(args, selected.value, { runtime: FINANCE_GENUI_RUNTIME, widgetAssemblies: [FINANCE_WIDGET_ASSEMBLY] })(id, current) : selected;
}

/** Every step, as the Host runs them. */
function render(args: Record<string, unknown>, payload?: unknown): WidgetOutcome<unknown> {
  const parsed = validateWidgetArgs(args);
  return parsed.ok ? admit(parsed.value, payload) : parsed;
}

const recordOf = (outcome: WidgetOutcome<{ record: HostItemRecord }>): HostItemRecord => {
  if (!outcome.ok) throw new Error(`Expected an admitted widget, got ${JSON.stringify(outcome.failure)}`);
  return outcome.value.record;
};

function failure(outcome: WidgetOutcome<unknown>): WidgetFailure {
  if (outcome.ok) throw new Error('Expected a refusal');
  return outcome.failure;
}

const summary = (outcome: WidgetOutcome<unknown>) => {
  const { error, issues } = failure(outcome);
  return [error, ...issues.map(({ pointer, keyword }) => `${pointer} ${keyword}`)];
};

const snapshotIssues = (component: FinanceComponent, snapshot: unknown, props: Record<string, unknown> = {}) =>
  summary(render({ component, props, snapshotRef: ref }, snapshot));

describe('golden fixtures', () => {
  // The drift check between the widget fixtures and gen-ui's admission under the desktop item config.
  it.each([...GOLDEN, ...ADDED])('$name admits under the card item config', ({ args, payload, item }) => {
    const parsed = validateWidgetArgs({ ...args });
    expect(parsed).toEqual({ ok: true, value: args });
    expect(advertised.safeParse(args).success).toBe(true);
    const record = recordOf(admit(args, payload, item.id));
    expect(record).toMatchObject({ itemId: item.id, rev: 1, presentation: 'card' });
    // A finance widget binds its one snapshot, whose status is the state the mock shows.
    expect(Object.values(record.bindings).map(({ status }) => status)).toEqual('snapshotRef' in args ? [item.state] : []);
  });

  it.each(LIVE_UPDATES)('$name admits as the next rev of its target', ({ args, payload, item }) => {
    const target = [...GOLDEN, ...ADDED].find(({ item: { id } }) => id === item.id)!;
    const current = recordOf(admit(target.args, target.payload, item.id));
    expect(recordOf(admit(args, payload, item.id, current))).toMatchObject({ itemId: item.id, rev: item.rev });
  });

  it('cover every component, so each one is checked against the advertised schema', () => {
    expect(new Set([...GOLDEN, ...ADDED].map(({ args }) => args.component))).toEqual(
      new Set([...ARGS_SCHEMAS.keys()].filter(name => name !== DATA_TABLE_WIDGET_COMPONENT)),
    );
  });

  it.each(REFUSED)('$name is refused by the spec', ({ args, payload, error, pointers }) => {
    const refused = failure(render(args, payload));
    expect({ error: refused.error, pointers: refused.issues.map(({ pointer }) => pointer) }).toEqual({ error, pointers });
  });

  it.each(REFUSED.filter(({ name }) => name === 'w27' || name === 'w28'))('$name is refused by the advertised schema too', ({ args }) => {
    expect(advertised.safeParse(args).success).toBe(false);
  });

  it.each(HOST_REFUSED)('$name has valid arguments', ({ args }) => {
    expect(validateWidgetArgs({ ...args }).ok).toBe(true);
  });
});

/**
 * The bridge upgrade outcomes of a stored finance card (ADR-068 D4): the desktop renderer reads the Host's catalogs; a
 * renderer without a catalog that the record uses reads what gen-ui projects for it from the Host's record and config.
 */
describe('renderer reads of a stored finance card', () => {
  const compare = GOLDEN.find(({ name }) => name === 'w01')!;
  const record = recordOf(admit(compare.args, compare.payload, 'w1'));
  const standard = STANDARD_CATALOG_ID;
  const finance = FINANCE_CATALOG_ID;
  const readBy = (catalogs: readonly string[]) => {
    const restored = HostSurfaceItem.restore(FINANCE_GENUI_RUNTIME.itemConfig('w1', 'card', () => ({ ok: false, reason: 'unresolved' })), record);
    if (!restored.ok) throw new Error('The card no longer restores');
    return restored.item.readForRenderer(new Set(catalogs));
  };

  it('gives the desktop renderer, which reads every catalog, the surface with its bound snapshot', () => {
    const { surface } = widgetView({ id: 'w1', record, actions: {}, acceptedActions: [], anchor: 0, threadId: 'main', turnId: 't1', component: 'metric_compare', request: null }, code => { throw new Error(code); }, FINANCE_GENUI_RUNTIME);
    expect(surface).toMatchObject({ kind: 'surface', rev: 1, substitutedBlocks: [] });
    if (surface?.kind !== 'surface') return;
    expect(Object.values(surface.createSurface.createSurface.dataModel.bindings)).toEqual(Object.values(record.bindings).map(({ snapshotRoot }) => snapshotRoot));
  });

  it('answers upgrade_required to a renderer without the item catalog', () => {
    expect(readBy([finance])).toEqual({ kind: 'upgrade_required', scope: 'envelope', reason: 'unknown_item_catalog', missingCatalogIds: [standard] });
  });

  it('draws an unknown domain block as UpgradeRequired in its place, with no binding', () => {
    const read = readBy([standard]);
    expect(read).toMatchObject({ kind: 'surface', substitutedBlocks: ['f1'] });
    if (read.kind !== 'surface') return;
    const { components, dataModel } = read.createSurface.createSurface;
    expect(components.find(({ id }) => id === 'f1')).toEqual({
      id: 'f1', component: 'UpgradeRequired', '@catalogId': standard, missingCatalogId: finance, missingComponent: 'MetricCompare',
    });
    expect(components.map(({ id }) => id)).toEqual(record.components.map(({ id }) => id));
    expect(Object.keys(dataModel.bindings)).toEqual([]);
  });
});

describe('arguments', () => {
  const props = { columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [] as Record<string, unknown>[] };

  it('reports only WIDGET_TOO_LARGE over the byte cap, whatever else is wrong', () => {
    expect(summary(render({ component: 'nope', props: 'x'.repeat(WIDGET_LIMITS.argsBytes) }))).toEqual(['WIDGET_TOO_LARGE', ' over-cap']);
  });

  it.each([null, undefined, [], 'text', 1])('refuses %j', args => {
    expect(summary(validateWidgetArgs(args))).toEqual(['WIDGET_INVALID', ' type']);
  });

  it('refuses deep nesting under the byte cap as invalid, and over it as too large', () => {
    expect(summary(validateWidgetArgs({ component: 'text', props: nested(8_000) }))).toEqual(['WIDGET_INVALID', `/props${'/0'.repeat(7)} too-deep`]);
    expect(summary(validateWidgetArgs({ component: 'text', props: nested(40_000) }))).toEqual(['WIDGET_TOO_LARGE', ' over-cap']);
  });

  it('measures the same bytes as JSON.stringify', () => {
    const args = { component: 'nope', 'ké"y': ['漲😀\n\ud800', -0, 1.5e21, true, null, {}, []], pad: '' };
    args.pad = 'x'.repeat(WIDGET_LIMITS.argsBytes - Buffer.byteLength(JSON.stringify(args)));
    expect(failure(validateWidgetArgs(args)).error).toBe('WIDGET_UNKNOWN_COMPONENT');
    expect(failure(validateWidgetArgs({ ...args, pad: `${args.pad}x` })).error).toBe('WIDGET_TOO_LARGE');
    expect(failure(validateWidgetArgs({ ...args, pad: `${args.pad}xx` })).error).toBe('WIDGET_TOO_LARGE');
  });

  it('counts an infinite number as the null that JSON.stringify writes, then refuses it', () => {
    const input = JSON.parse('{"numbers":[1e999,-1e999],"pad":""}');
    const args = { component: 'price_chart', props: {}, snapshotRef: { ...ref, input } };
    input.pad = 'x'.repeat(WIDGET_LIMITS.argsBytes - Buffer.byteLength(JSON.stringify(args)));
    expect(Buffer.byteLength(JSON.stringify(args))).toBe(32_768);
    expect(summary(validateWidgetArgs(args))).toEqual(['WIDGET_INVALID', '/snapshotRef/input/numbers/0 not-plain-json']);
    input.pad += 'x';
    expect(summary(validateWidgetArgs(args))).toEqual(['WIDGET_TOO_LARGE', ' over-cap']);
  });

  it.each<[string, unknown]>([
    ['array', Array.from({ length: 200_000 }, () => 0)],
    ['object', Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [index, 0]))],
    ['string', 'x'.repeat(200_000)],
  ])('refuses a very large %s as too large', (_name, props) => {
    expect(summary(validateWidgetArgs({ component: 'text', props }))).toEqual(['WIDGET_TOO_LARGE', ' over-cap']);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['Date props', { props: new Date(0), snapshotRef: ref }, '/props'],
    ['a Date as snapshotRef.input', { props: {}, snapshotRef: { ...ref, input: new Date(0) } }, '/snapshotRef/input'],
    ['a class instance inside snapshotRef.input', { props: {}, snapshotRef: { ...ref, input: { a: [new URL('https://example.com')] } } }, '/snapshotRef/input/a/0'],
  ])('refuses %s', (_name, args, pointer) => {
    expect(summary(validateWidgetArgs({ component: 'price_chart', ...args }))).toEqual(['WIDGET_INVALID', `${pointer} not-plain-json`]);
  });

  it('refuses a Date in the record schema itself', () => {
    const args = { component: 'price_chart', props: {}, snapshotRef: { ...ref, input: new Date(0) } };
    expect(ARGS_SCHEMAS.get('price_chart')?.safeParse(args).error?.issues[0]?.path).toEqual(['snapshotRef', 'input']);
  });

  it('returns a copy of the arguments', () => {
    const rows = [{ a: 'x' }];
    const parsed = validateWidgetArgs({ component: 'table', props: { columns: [{ key: 'a', label: '', type: 'text' }], rows } });
    const before = JSON.stringify(parsed);
    rows[0]!.a = 'changed';
    expect(JSON.stringify(parsed)).toBe(before);
  });

  it('returns snapshotRef.input with every own key and value', () => {
    const input = '{"__proto__":{"__proto__":[1]},"constructor":null,"code":"HBLH"}';
    const parsed = validateWidgetArgs({ component: 'price_chart', props: {}, snapshotRef: { ...ref, input: JSON.parse(input) } });
    expect(parsed.ok && JSON.stringify((parsed.value as FinanceModelArgs).snapshotRef.input)).toBe(input);
  });

  it('refuses a number that JSON.parse made infinite', () => {
    const input = JSON.parse('{"a":[{"b":1e999}]}');
    expect(summary(validateWidgetArgs({ component: 'price_chart', props: {}, snapshotRef: { ...ref, input } })))
      .toEqual(['WIDGET_INVALID', '/snapshotRef/input/a/0/b not-plain-json']);
  });

  it('checks and keeps an own __proto__ cell like any other', () => {
    const table = (key: string, row: string) => ({
      component: 'table', props: { columns: [{ key, label: '', type: 'text' }], rows: [JSON.parse(row)] },
    });
    const kept = table('__proto__', '{"__proto__":"x"}');
    expect(JSON.stringify(validateWidgetArgs(kept))).toBe(JSON.stringify({ ok: true, value: kept }));
    expect(advertised.safeParse(kept).success).toBe(true);
    expect(summary(validateWidgetArgs(table('a', '{"__proto__":"x"}')))).toEqual(['WIDGET_INVALID', '/props/rows/0/__proto__ unknown-key']);
    expect(summary(validateWidgetArgs(table('__proto__', '{"__proto__":{}}')))).toEqual(['WIDGET_INVALID', '/props/rows/0/__proto__ anyOf']);
  });

  it('stops at 20 issues and says so', () => {
    const extra = Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`x/${index}`, 1]));
    const { issues, truncated } = failure(render({ component: 'text', props: { markdown: '', ...extra } }));
    expect({ first: issues[0]?.pointer, count: issues.length, truncated }).toEqual({ first: '/props/x~10', count: 20, truncated: true });
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ['a missing component', { props: {} }, ['/component type']],
    ['a finance widget without snapshotRef', { component: 'price_chart', props: {} }, ['/snapshotRef type']],
    ['a base widget with snapshotRef', { component: 'text', props: { markdown: '' }, snapshotRef: ref }, ['/snapshotRef additionalProperties']],
    ['a number in finance props', { component: 'price_chart', props: { price: 1 }, snapshotRef: ref }, ['/props/price additionalProperties']],
    ['an indicator price_trend does not draw', { component: 'price_trend', props: { indicator: 'cci' }, snapshotRef: ref }, ['/props/indicator enum']],
    ['an indicator on another chart', { component: 'price_chart', props: { indicator: 'macd' }, snapshotRef: ref }, ['/props/indicator additionalProperties']],
    ['a padded replaces id', { component: 'text', props: { markdown: '' }, replaces: 'w05' }, ['/replaces pattern']],
    ['an overlong metric ID', { component: 'metric_compare', props: { metrics: ['roe', 'x'.repeat(65)] }, snapshotRef: ref }, ['/props/metrics/1 maxLength']],
    ['a repeated metric ID', { component: 'metric_compare', props: { metrics: ['roe', 'roe'] }, snapshotRef: ref }, ['/props/metrics/1 duplicate']],
    ['model-supplied comparison periods', {
      component: 'metric_compare', props: { metrics: ['roe', 'ebitda'], period: 'FY', against: 'FY' }, snapshotRef: ref,
    }, ['/props/period additionalProperties', '/props/against additionalProperties']],
    ['a free-text form field', { component: 'form', props: { fields: [{ id: 'key', type: 'text', label: 'API key' }], submit } }, ['/props/fields/0/type enum', '/props/fields/0/options type']],
    ['a default outside the options', {
      component: 'form',
      props: { fields: [{ id: 'f', type: 'select', label: 'F', options: [{ value: 'a', label: 'A' }], default: 'b' }], submit },
    }, ['/props/fields/0/default enum']],
    ['repeated field ids and option values', {
      component: 'form',
      props: {
        fields: [
          { id: 'f', type: 'select', label: 'F', options: [{ value: 'a', label: 'A' }] },
          { id: 'f', type: 'select', label: 'F', options: [{ value: 'a', label: 'A' }, { value: 'a', label: 'B' }] },
        ],
        submit,
      },
    }, ['/props/fields/1/id duplicate', '/props/fields/1/options/1/value duplicate']],
    ['repeated option ids', { component: 'choice', props: { prompt: '', mode: 'single', options: [option, option], submit } }, ['/props/options/1/id duplicate']],
    ['a selection count on a choice', {
      component: 'choice', props: { prompt: '', mode: 'multi', min: 2, max: 1, options: [option, { id: 'b', label: 'B' }], submit },
    }, ['/props/min additionalProperties', '/props/max additionalProperties']],
    ['repeated column keys', { component: 'table', props: { ...props, columns: [...props.columns, ...props.columns] } }, ['/props/columns/1/key duplicate']],
    ['a cell of another type', { component: 'table', props: { ...props, rows: [{ a: null }, { a: 1 }] } }, ['/props/rows/1/a cell-type']],
    ['a cell outside the columns', { component: 'table', props: { ...props, rows: [{ b: '' }] } }, ['/props/rows/0/b unknown-key']],
    ['a total below the rows', { component: 'table', props: { ...props, rows: [{ a: '' }], total: 0 } }, ['/props/total minimum']],
    ['an action surface in tabs', {
      component: 'tabs', props: { tabs: [{ label: '', blocks: [{ component: 'choice', props: {} }] }] },
    }, ['/props/tabs/0/blocks/0/component enum']],
    ['17 blocks in tabs', {
      component: 'tabs', props: { tabs: [8, 9].map(length => ({ label: '', blocks: Array.from({ length }, () => ({ component: 'text', props: { markdown: '' } })) })) },
    }, ['/props/tabs blocks']],
  ])('refuses %s', (_name, args, issues) => {
    expect(summary(render(args))).toEqual(['WIDGET_INVALID', ...issues]);
  });
});

describe('snapshots', () => {
  const [bar] = priceTrend.bars;
  const asOf = '2026-11-27';
  const subject = { code: 'A', name: 'A' };
  const priced = { asOf, subject, currency: 'HKD' };
  const scaled = { ...priced, unit: 'million' };
  const reportKind = 'income_statement';
  const current = { periodEnd: asOf, periodType: 'FY' };
  const comparison = { ...scaled, reportKind, current, previous: null };
  const roeMetric = { id: 'roe', label: 'Return on equity', kind: 'percent' };
  const revenueMetric = { id: 'revenue', label: 'Revenue', kind: 'amount' };
  const roeComparison = {
    ...comparison,
    metrics: [roeMetric],
    values: { roe: { current: 1, previous: null } },
  };
  const comparisonProps = { metrics: ['roe', 'pb'] };
  const [series] = relativeTrend.series;
  const withSeries = (values: (number | null)[]) => ({ ...relativeTrend, series: [{ ...series, values }] });
  const event = (date: string) => ({ date, type: 'split', title: '', terms: '' });
  const period = (periodEnd: string) => ({ periodEnd, revenue: 1, parentNetIncome: 1 });

  it.each<[string, FinanceComponent, unknown, string[]]>([
    ['an undeclared member', 'shareholding', { asOf, subject, holders: [], totalHolders: 0, note: '' }, ['/note additionalProperties']],
    ['an empty declared metric ID', 'peer_comparison', {
      ...peers, subject: 'A', companies: [{ code: 'A', name: '' }], metrics: [{ ...roeMetric, id: '' }], values: { '': { A: 1 } },
    }, ['/metrics/0/id minLength', '/values/ propertyNames']],
    ['a metric that is not an amount', 'statement_chart', {
      ...scaled, reportKind, metrics: [roeMetric], periods: [{ ...current, metrics: { roe: 1 } }],
    }, ['/metrics/0/kind enum']],
    ['a period without every declared metric', 'statement_chart', {
      ...scaled, reportKind, metrics: [revenueMetric], periods: [{ ...current, metrics: { market_cap: 1 } }],
    }, ['/periods/0/metrics/revenue missing-key', '/periods/0/metrics/market_cap unknown-key']],
    ['a repeated date', 'price_chart', { ...priced, points: [[asOf, 1], [asOf, 2]] }, ['/points/1/0 order']],
    ['a series over 250 points', 'change_list', {
      asOf, items: [{ code: '', name: '', changePercent: null, note: '', series: Array.from({ length: 251 }, () => 1) }],
    }, ['/items/0/series maxItems']],
    // ADR-061 D5: the chart computes its indicators, so the snapshot holds OHLCV only.
    ['precomputed moving averages', 'price_trend', { ...priceTrend, movingAverages: [] }, ['/movingAverages additionalProperties']],
    ['a relative series that does not line up', 'relative_trend', withSeries([1]), ['/series/0/values misaligned']],
    ['a relative series without a base', 'relative_trend', withSeries(relativeTrend.dates.map((_, index) => index === 0 ? null : 1)), ['/series/0/values/0 base']],
    ['periods out of order', 'financial_trend', { ...priced, periods: [period('2025-12-31'), period('2024-12-31')] }, ['/periods/1/periodEnd order']],
    ['events out of order', 'event_timeline', { asOf, subject, events: [event('2026-01-01'), event('2026-01-02')] }, ['/events/1/date order']],
    ['a missing metric and a missing company', 'peer_comparison', {
      ...peers, values: { roe: peers.values.roe, pe_ttm: { HBLH: 1, KWNE: 1, PRLR: 1, TMSQ: 1 } },
    }, ['/values/dividend_yield missing-key', '/values/pe_ttm/LNTU missing-key']],
    ['a subject outside the companies', 'peer_comparison', { ...peers, subject: 'NONE' }, ['/subject enum']],
    ['a repeated company code', 'metric_table', {
      asOf, metrics: [roeMetric], companies: [{ code: 'A', name: '' }, { code: 'A', name: '' }], cells: { roe: { A: null } },
    }, ['/companies/1/code duplicate']],
  ])('refuses %s', (_name, component, snapshot, issues) => {
    expect(snapshotIssues(component, snapshot)).toEqual(['SNAPSHOT_INVALID', ...issues]);
  });

  it('refuses a comparison without a metric that the props show', () => {
    expect(snapshotIssues('metric_compare', roeComparison, comparisonProps))
      .toEqual(['SNAPSHOT_INVALID', '/values/pb missing-key']);
  });

  it('accepts every fin-ui periodType and amount unit, and refuses unknown ones', () => {
    for (const periodType of ['FY', 'H1', 'Q1', 'Q2', 'Q3', 'Q4', '9M', 'TTM'] as const) {
      expect(validateSnapshot('metric_compare', { ...roeComparison, current: { periodEnd: asOf, periodType } }).ok).toBe(true);
    }
    for (const unit of ['one', 'thousand', 'ten_thousand', 'million', 'hundred_million', 'trillion'] as const) {
      expect(validateSnapshot('metric_compare', { ...roeComparison, unit }).ok).toBe(true);
    }
    expect(snapshotIssues('metric_compare', { ...roeComparison, current: { periodEnd: asOf, periodType: 'H2' } }, { metrics: ['roe', 'revenue'] }))
      .toEqual(['SNAPSHOT_INVALID', '/current/periodType enum']);
    expect(snapshotIssues('metric_compare', { ...roeComparison, unit: 'billion' }, { metrics: ['roe', 'revenue'] }))
      .toEqual(['SNAPSHOT_INVALID', '/unit enum']);
  });

  it('refuses a figure in a card title that its bound snapshot does not show', () => {
    const compare = GOLDEN.find(({ name }) => name === 'w01')!;
    const titled = (title: string) => ({ ...compare.args, props: { ...compare.args.props, title } });
    // w01 shows revenue 48,210 against 44,875 (HKD million).
    expect(summary(render(titled('Revenue 99,999'), compare.payload))).toEqual(['WIDGET_INVALID', '/props unsupported_number']);
    expect(summary(render(titled('Revenue — Last 60 Sessions'), compare.payload))).toEqual(['WIDGET_INVALID', '/props unsupported_number']);
    expect(render(titled('Revenue 48,210'), compare.payload).ok).toBe(true);
  });

  it('reports an item over the byte cap as too large, though its snapshot is valid', () => {
    const series = Array.from({ length: FIN_UI_LIMITS.SERIES_POINTS }, () => 12345.67);
    const items = Array.from({ length: FIN_UI_LIMITS.SNAPSHOT_ROWS }, () => ({ code: '', name: '', changePercent: 0, note: '', series }));
    expect(validateSnapshot('change_list', { asOf, items }).ok).toBe(true);
    expect(snapshotIssues('change_list', { asOf, items })).toEqual(['WIDGET_TOO_LARGE', ' over-cap']);
  });

  it('keeps missing cells empty in a sparse table with keys shared by Object.prototype', () => {
    const columns = ['constructor', 'toString', '__proto__'].map(key => ({ key, label: key, type: 'text' as const }));
    const rows = [{}, JSON.parse('{"constructor":"a","toString":"b","__proto__":"c"}')];
    const record = recordOf(admit({ component: 'table', props: { columns, rows } }, undefined));
    const table = record.components.find(({ component }) => component === 'Table');
    expect(table?.rows).toEqual([[{}, {}, {}], [{ valueText: 'a' }, { valueText: 'b' }, { valueText: 'c' }]]);
  });

  it('copies the tool result and the props into the record', () => {
    const payload = structuredClone(peers);
    const args: FinanceModelArgs = { component: 'peer_comparison', props: { title: 'Peers' }, snapshotRef: ref };
    const finance = recordOf(admit(args, payload));
    const table: ModelArgs = { component: 'table', props: { columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [{ a: 'x' }] } };
    const base = recordOf(admit(table, undefined));
    const before = JSON.stringify([finance, base]);
    payload.values.roe.HBLH = 999;
    payload.metrics[0]!.label = 'changed';
    payload.metrics.push({ ...payload.metrics[0]! });
    payload.companies[0]!.name = 'changed';
    args.props.title = 'changed';
    table.props.rows[0]!.a = 'changed';
    expect(JSON.stringify([finance, base])).toBe(before);
  });

  it('copies an own __proto__ company key as a key, not as a prototype', () => {
    const roe = JSON.parse('{"__proto__":{"value":1,"asOf":"2026-11-27"}}');
    const record = recordOf(admit({ component: 'metric_table', props: {}, snapshotRef: ref }, {
      asOf, metrics: [roeMetric], companies: [{ code: '__proto__', name: '' }], cells: { roe },
    }));
    const [binding] = Object.values(record.bindings);
    const copied = (binding!.snapshotRoot as { cells: { roe: object } }).cells.roe;
    expect(JSON.stringify(copied)).toBe('{"__proto__":{"value":1,"asOf":"2026-11-27"}}');
    expect(copied).not.toBe(roe);
    expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
  });

  it('reports an invalid snapshot as invalid even when it is over the byte cap', () => {
    const holders = [{ name: 'x'.repeat(WIDGET_LIMITS.itemBytes), heldPercent: 1, heldShares: 1 }];
    expect(snapshotIssues('shareholding', { asOf, subject, holders, totalHolders: 1 })).toEqual(['SNAPSHOT_INVALID', '/holders/0/name maxLength']);
  });

  it('limits the depth of the selected snapshot, not of the tool result around it', () => {
    const payload = { deep: nested(100_000), snapshot: { asOf, subject, holders: [], totalHolders: 0 } };
    const at = (pointer: string) => render({ component: 'shareholding', props: {}, snapshotRef: { ...ref, pointer } }, payload);
    expect(at('/snapshot').ok).toBe(true);
    expect(summary(at('/deep'))).toEqual(['SNAPSHOT_INVALID', `/deep${'/0'.repeat(8)} too-deep`]);
  });

  it.each<[string, FinanceComponent, unknown]>([
    ['array', 'relative_trend', { ...relativeTrend, series: [{ ...series, values: Array.from({ length: 200_000 }, () => 'x') }] }],
    ['record', 'statement_chart', {
      ...scaled, reportKind, metrics: [revenueMetric],
      periods: [{ ...current, metrics: Object.fromEntries(Array.from({ length: 200_000 }, (_, index) => [`k${index}`, 'x'])) }],
    }],
  ])('refuses an %s of very many invalid members', (_name, component, snapshot) => {
    expect(snapshotIssues(component, snapshot)[0]).toBe('SNAPSHOT_INVALID');
  });

  it('checks own __proto__ metric and company keys', () => {
    const own = JSON.parse('{"roe":{"current":1,"previous":null},"__proto__":{"current":1,"previous":null}}');
    const roe = JSON.parse('{"A":1,"__proto__":1}');
    expect(snapshotIssues('metric_compare', { ...roeComparison, values: own }, comparisonProps))
      .toEqual(['SNAPSHOT_INVALID', '/values/__proto__ unknown-key']);
    expect(snapshotIssues('peer_comparison', { asOf, subject: 'A', metrics: [roeMetric], companies: [{ code: 'A', name: '' }], values: { roe } }))
      .toEqual(['SNAPSHOT_INVALID', '/values/roe/__proto__ unknown-key']);
  });

  it('does not echo a malformed pointer', () => {
    const { error, reason, issues } = failure(render({ component: 'shareholding', props: {}, snapshotRef: { ...ref, pointer: 'secret~2' } }, {}));
    expect({ error, reason, pointer: issues[0]?.pointer }).toEqual({ error: 'SNAPSHOT_INVALID', reason: 'pointer-malformed', pointer: '' });
    expect(JSON.stringify(issues)).not.toContain('secret');
  });

  it('follows RFC 6901 escapes and array indexes, and refuses a malformed pointer', () => {
    const snapshot = { asOf, subject, holders: [], totalHolders: 0 };
    const at = (pointer: string) =>
      selectSnapshot({ component: 'shareholding', props: {}, snapshotRef: { ...ref, pointer } } as FinanceModelArgs, { 'a/b~c': [snapshot] }, [FINANCE_WIDGET_ASSEMBLY]).ok;
    expect(['/a~1b~0c/0', '/a~1b~0c/00', '/a~1b~0c/length', 'a~1b~0c/0', '/a~1b~2c/0'].map(at)).toEqual([true, false, false, false, false]);
  });
});

it('advertises one closed root object that names every component', () => {
  expect(renderWidgetInputSchema).toMatchObject({
    type: 'object', additionalProperties: false, required: ['component', 'props'],
    properties: { component: { enum: [...ARGS_SCHEMAS.keys()] } },
  });
  expect(ARGS_SCHEMAS.size).toBe(27);
  for (const union of ['oneOf', 'anyOf', 'allOf']) expect(renderWidgetInputSchema).not.toHaveProperty(union);
});

it('limits the base catalog to the 13 components without snapshotRef, and core catalog to base + data_table (zero finance)', () => {
  const { argsSchemas, inputSchema } = BASE_CATALOG;
  const base = [...ARGS_SCHEMAS.keys()].filter(name => !Object.hasOwn(FINANCE_PROPS, name) && name !== DATA_TABLE_WIDGET_COMPONENT);
  expect([...argsSchemas.keys()]).toEqual(base);
  expect(argsSchemas.size).toBe(13);
  expect(inputSchema).toMatchObject({ properties: { component: { enum: base } } });
  expect(JSON.stringify(inputSchema)).not.toContain('snapshotRef');
  expect(JSON.stringify(inputSchema)).not.toContain('metric_compare');
  expect([...CORE_WIDGET_CATALOG.argsSchemas.keys()]).toEqual([...base, DATA_TABLE_WIDGET_COMPONENT]);
  expect(JSON.stringify(CORE_WIDGET_CATALOG.inputSchema)).not.toContain('metric_compare');
  // Built-in Host-bound data_table admits cleanly on the no-finance DEFAULT_GENUI_RUNTIME.
  const dtArgs = validateArgs({
    component: DATA_TABLE_WIDGET_COMPONENT,
    props: { title: 'Due contracts', columns: ['contract_id', 'days_left'] },
    snapshotRef: ref,
  }, CORE_WIDGET_CATALOG);
  expect(dtArgs.ok).toBe(true);
  if (dtArgs.ok && 'snapshotRef' in dtArgs.value) {
    const dtSnap = selectSnapshot(dtArgs.value, {
      asOf: '2026-12-10',
      columns: [
        { key: 'contract_id', label: 'Contract ID', type: 'identifier' },
        { key: 'days_left', label: 'Days Left', type: 'number' },
      ],
      rows: [{ contract_id: 'CTR-1001', days_left: 5 }],
    });
    expect(dtSnap.ok).toBe(true);
    if (dtSnap.ok) {
      const admitted = admitWidget(dtArgs.value, dtSnap.value, { runtime: DEFAULT_GENUI_RUNTIME })('w1', undefined);
      expect(admitted.ok).toBe(true);
    }
  }
  for (const { name, args } of [...GOLDEN, ...LIVE_UPDATES, ...ADDED]) {
    const parsed = validateArgs({ ...args }, BASE_CATALOG);
    if (base.includes(args.component)) expect(parsed, name).toEqual({ ok: true, value: args });
    else expect(summary(parsed), name).toEqual(['WIDGET_UNKNOWN_COMPONENT', '/component enum']);
  }
});

it('advertises only keywords that the import in this test enforces', () => {
  // z.fromJSONSchema ignores a keyword or format that it does not know.
  const annotations = ['$schema', 'title', 'description'];
  const enforced = [
    'type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'anyOf', 'oneOf', 'pattern', 'format',
    'minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum', 'propertyNames',
  ];
  const unsupported = new Set<string>();
  const visit = (schema: unknown): void => {
    if (Array.isArray(schema)) return schema.forEach(visit);
    if (typeof schema !== 'object' || schema === null) return;
    for (const [keyword, value] of Object.entries(schema)) {
      if (![...annotations, ...enforced].includes(keyword) || (keyword === 'format' && value !== 'date')) unsupported.add(keyword);
      if (keyword === 'properties') Object.values(value as object).forEach(visit);
      else if (['items', 'additionalProperties', 'anyOf', 'oneOf', 'propertyNames'].includes(keyword)) visit(value);
    }
  };
  visit(renderWidgetInputSchema);
  expect([...unsupported]).toEqual([]);
});

it('steers snapshotRef props against asOf and restricts props.metrics to metric_compare', () => {
  const props = (renderWidgetInputSchema.properties as Record<string, { description?: string; anyOf?: { title?: string; description?: string; properties?: Record<string, { description?: string }> }[] }>).props!;
  expect(props.description).toMatch(/no asOf/i);
  expect(props.description).toMatch(/Only metric_compare takes props\.metrics/);
  expect(props.description).toContain(`${FIN_UI_LIMITS.COMPARE_METRICS_MIN} to ${FIN_UI_LIMITS.COMPARE_METRICS_MAX}`);
  const compare = props.anyOf?.find(({ title }) => title === 'metric_compare');
  const otherFinance = props.anyOf?.find(({ title }) => title?.includes('statement_chart'));
  expect(compare?.properties?.metrics?.description).toContain(`${FIN_UI_LIMITS.COMPARE_METRICS_MIN} to ${FIN_UI_LIMITS.COMPARE_METRICS_MAX}`);
  expect(compare?.properties?.metrics?.description).toMatch(/metric_compare only/i);
  expect(otherFinance?.description).toMatch(/no asOf/i);
  expect(otherFinance?.description).toMatch(/no metrics/i);
});
