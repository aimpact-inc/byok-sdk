import { FINANCE_CATALOG_ID, FINANCE_NUMBER_UNITS } from '@aimpact-inc/fin-ui-spec/adapters';
import { createNumberComparator, createReportNumberCheckHook, type NumberCheckScope, type PinnedEvidenceBlock } from '@aimpact-inc/gen-ui-host';
import { describe, expect, it } from 'vitest';
import { callFixtureTool } from '../../../scripts/report-checks/fixture-data.ts';
import { seriesPeriodExemption } from './series-period-exemption.ts';

const COMPARATOR = createNumberComparator({ extraUnits: FINANCE_NUMBER_UNITS });
const CHECK = createReportNumberCheckHook({
  comparator: COMPARATOR,
  exemptionForScope: seriesPeriodExemption,
});

function blockOf(componentType: string, snapshotRoot: unknown, catalogId: string = FINANCE_CATALOG_ID): PinnedEvidenceBlock {
  return {
    componentId: 'f1',
    bindingName: 'd1',
    componentType,
    catalogId,
    sourceId: 'task-observation',
    snapshotRoot,
    digest: 'sha256:test',
    evidence: [{ value: 14.38, unit: 'plain' }],
  };
}

function checkText(
  text: string,
  block: PinnedEvidenceBlock,
  options: { scope?: NumberCheckScope['scope']; presentation?: NumberCheckScope['presentation'] } = {},
) {
  const scope = options.scope ?? 'own_binding';
  return CHECK({
    text,
    pointer: '/components/1/title',
    componentId: block.componentId,
    componentType: block.componentType,
    presentation: options.presentation ?? 'card',
    scope,
    cited: scope !== 'uncited',
    evidence: block.evidence,
    sourceBlocks: [block],
  });
}

function fixtureSnapshot(tool: string, args: Record<string, unknown>): unknown {
  const reply = callFixtureTool(tool, args) as { structuredContent: { snapshot: unknown } };
  return reply.structuredContent.snapshot;
}

describe('seriesPeriodExemption (#3148)', () => {
  const priceChart60 = blockOf('PriceChart', fixtureSnapshot('get_price_history', { code: 'PRLR.FIX' }));
  const relativeTrend60 = blockOf('RelativeTrend', fixtureSnapshot('get_relative_performance', { codes: ['HBLH.FIX', 'KWNE.FIX'] }));
  const financialTrend5 = blockOf('FinancialTrend', fixtureSnapshot('get_financial_trend', { code: 'PRLR.FIX' }));
  const incomeStatement2 = blockOf('StatementChart', fixtureSnapshot('get_income_statement', { code: 'HBLH.FIX' }));
  const metricCompare = blockOf('MetricCompare', fixtureSnapshot('get_financial_summary', { code: 'HBLH.FIX' }));

  const priceTrendWeekly12 = blockOf('PriceTrend', {
    asOf: '2026-03-27',
    subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
    currency: 'HKD',
    bars: Array.from({ length: 12 }, (_, index) => {
      const date = new Date(Date.UTC(2026, 0, 2 + index * 7)).toISOString().slice(0, 10);
      return { date, open: 14, high: 15, low: 13.5, close: 14.38, volume: 1000 };
    }),
  });

  const priceChartMonthly12 = blockOf('PriceChart', {
    asOf: '2026-12-31',
    subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
    currency: 'HKD',
    points: Array.from({ length: 12 }, (_, index) => [
      `${2026}-${String(index + 1).padStart(2, '0')}-28`,
      14.38,
    ]),
  });

  const quarterlyTrend4 = blockOf('FinancialTrend', {
    asOf: '2025-12-31',
    subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
    currency: 'HKD',
    periods: ['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31'].map(periodEnd => ({
      periodEnd, revenue: 1e9, parentNetIncome: 1e8,
    })),
  });

  it('admits exact matching period counts in own_binding titles across card and report presentations', () => {
    for (const presentation of ['card', 'report'] as const) {
      for (const title of [
        'PRLR.FIX daily close, last 60 sessions (HKD)',
        'PRLR.FIX 股价走势（近 60 个交易日，HKD）',
        '近 60 個交易日收盤價',
        'Share Price — Last 60 Sessions',
        '60-Trading-Day Close',
        '60–Session Closing Price',
        '近60日收盘价',
        'PRLR.FIX (HKD) 60-day close',
      ]) {
        expect(checkText(title, priceChart60, { presentation }), `${presentation}: ${title}`).toEqual({ ok: true });
      }
      expect(checkText('60-Session Relative Share-Price Performance', relativeTrend60, { presentation })).toEqual({ ok: true });
      expect(checkText('PRLR.FIX 5-Year Financial Trend', financialTrend5, { presentation })).toEqual({ ok: true });
      expect(checkText('PRLR.FIX 近 5 年财务趋势', financialTrend5, { presentation })).toEqual({ ok: true });
      expect(checkText('PRLR.FIX 5 个财年收入与利润', financialTrend5, { presentation })).toEqual({ ok: true });
      expect(checkText('HBLH.FIX 2-Year Income Statement', incomeStatement2, { presentation })).toEqual({ ok: true });
      expect(checkText('HBLH.FIX 近 2 期利润表', incomeStatement2, { presentation })).toEqual({ ok: true });
      expect(checkText('12-Week OHLCV Trend', priceTrendWeekly12, { presentation })).toEqual({ ok: true });
      expect(checkText('近 12 周 K 线', priceTrendWeekly12, { presentation })).toEqual({ ok: true });
      expect(checkText('12-Month Close', priceChartMonthly12, { presentation })).toEqual({ ok: true });
      expect(checkText('近 12 个月收盘价', priceChartMonthly12, { presentation })).toEqual({ ok: true });
      expect(checkText('4-Quarter Financial Trend', quarterlyTrend4, { presentation })).toEqual({ ok: true });
      expect(checkText('近 4 个季度财务趋势', quarterlyTrend4, { presentation })).toEqual({ ok: true });
    }
  });

  it('refuses mismatched counts, wrong cadence units, non-period figures, currency-prefixed counts, and non-series components', () => {
    const refused: readonly [string, PinnedEvidenceBlock, string][] = [
      ['wrong count on 60-session price_chart', priceChart60, 'Share Price — Last 30 Sessions'],
      ['approximate months on 60-session daily chart', priceChart60, 'Share Price — Last 3 Months'],
      ['wrong cadence unit (years) on daily chart', priceChart60, 'Share Price — Last 60 Years'],
      ['wrong cadence unit (weeks) on daily chart', priceChart60, 'Share Price — Last 60 Weeks'],
      ['wrong cadence unit (months) on daily chart', priceChart60, 'Share Price — Last 60 Months'],
      ['bare figure without period unit', priceChart60, 'PRLR.FIX Close 60'],
      ['fabricated figure alongside valid period count', priceChart60, 'PRLR.FIX 60 sessions target 99'],
      ['signed period count', priceChart60, 'PRLR.FIX -60 sessions'],
      ['decimal period count', priceChart60, 'PRLR.FIX 60.0 sessions'],
      ['leading-zero period count', priceChart60, 'PRLR.FIX 060 sessions'],
      ['scaled unit', priceChart60, 'Revenue 60M'],
      ['percent unit', priceChart60, 'Up 60%'],
      ['currency symbol prefix before period count', priceChart60, 'HK$60 sessions'],
      ['ISO currency prefix before period count', priceChart60, 'HKD 60 sessions'],
      ['word starting with period stem', priceChart60, '60 daybreak'],
      ['daily unit on weekly price_trend', priceTrendWeekly12, '12-Session Trend'],
      ['weekly unit on monthly price_chart', priceChartMonthly12, '12-Week Close'],
      ['daily unit on annual financial_trend', financialTrend5, '5-Session Financial Trend'],
      ['annualized wording (年化) on annual financial_trend', financialTrend5, '5 年化增速'],
      ['quarter unit on annual statement_chart', incomeStatement2, '2-Quarter Income Statement'],
      ['period count on non-series metric_compare', metricCompare, 'Summary — Last 60 Sessions'],
      ['custom non-finance catalog even with PriceChart name', blockOf('PriceChart', priceChart60.snapshotRoot, 'custom/crm/v1'), 'Last 60 Sessions'],
    ];
    for (const [label, block, title] of refused) {
      expect(checkText(title, block), label).toMatchObject({ ok: false });
    }
  });

  it('keeps cited narratives unchanged (#3148 / 2026-12-04 §13.2)', () => {
    expect(checkText('Over the last 60 sessions, price ended at 14.38.', priceChart60, { scope: 'cited', presentation: 'report' }))
      .toMatchObject({ ok: false, token: '60' });
    expect(checkText('近 60 个交易日收盘价为 14.38。', priceChart60, { scope: 'cited', presentation: 'report' }))
      .toMatchObject({ ok: false, token: '60' });
  });

  it('fails closed when series cadence or StatementChart periodType is ambiguous or irregular', () => {
    const singleBar = blockOf('PriceTrend', {
      asOf: '2026-11-27',
      subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
      currency: 'HKD',
      bars: [{ date: '2026-11-27', open: 14, high: 15, low: 13.5, close: 14.38, volume: 1000 }],
    });
    const duplicateDates = blockOf('FinancialTrend', {
      asOf: '2025-12-31',
      subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
      currency: 'HKD',
      periods: [
        { periodEnd: '2025-12-31', revenue: 1e9, parentNetIncome: 1e8 },
        { periodEnd: '2025-12-31', revenue: 1e9, parentNetIncome: 1e8 },
      ],
    });
    const irregularGap = blockOf('PriceChart', {
      asOf: '2026-06-01',
      subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
      currency: 'HKD',
      points: [['2026-01-01', 14], ['2026-01-02', 14.1], ['2026-01-03', 14.2], ['2026-06-01', 14.38]],
    });
    const yoySameQuarter = blockOf('StatementChart', {
      ...(incomeStatement2.snapshotRoot as Record<string, unknown>),
      periods: [
        { periodEnd: '2025-03-31', periodType: 'Q1', metrics: { revenue: 100, gross_profit: 50, operating_profit: 20, parent_net_income: 10 } },
        { periodEnd: '2024-03-31', periodType: 'Q1', metrics: { revenue: 90, gross_profit: 45, operating_profit: 18, parent_net_income: 9 } },
      ],
    });
    const mixedStatement = blockOf('StatementChart', {
      ...(incomeStatement2.snapshotRoot as Record<string, unknown>),
      periods: [
        { periodEnd: '2025-12-31', periodType: 'FY', metrics: { revenue: 100, gross_profit: 50, operating_profit: 20, parent_net_income: 10 } },
        { periodEnd: '2025-06-30', periodType: 'H1', metrics: { revenue: 50, gross_profit: 25, operating_profit: 10, parent_net_income: 5 } },
      ],
    });
    const consecutiveQuarters = blockOf('StatementChart', {
      ...(incomeStatement2.snapshotRoot as Record<string, unknown>),
      periods: [
        { periodEnd: '2025-06-30', periodType: 'Q2', metrics: { revenue: 100, gross_profit: 50, operating_profit: 20, parent_net_income: 10 } },
        { periodEnd: '2025-03-31', periodType: 'Q1', metrics: { revenue: 90, gross_profit: 45, operating_profit: 18, parent_net_income: 9 } },
      ],
    });

    const skippedMonth = blockOf('PriceChart', {
      asOf: '2026-05-31',
      subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
      currency: 'HKD',
      points: [['2026-01-31', 14], ['2026-02-28', 14.1], ['2026-04-30', 14.2], ['2026-05-31', 14.38]],
    });
    const skippedWeek = blockOf('PriceTrend', {
      asOf: '2026-01-30',
      subject: { code: 'PRLR.FIX', name: 'Pearl River Logistics' },
      currency: 'HKD',
      bars: ['2026-01-02', '2026-01-09', '2026-01-23', '2026-01-30'].map(date => ({
        date, open: 14, high: 15, low: 13.5, close: 14.38, volume: 1000,
      })),
    });

    expect(checkText('1-Session Bar', singleBar)).toMatchObject({ ok: false });
    expect(checkText('2-Year Trend', duplicateDates)).toMatchObject({ ok: false });
    expect(checkText('4-Session Close', irregularGap)).toMatchObject({ ok: false });
    expect(checkText('Last 4 months', skippedMonth)).toMatchObject({ ok: false });
    expect(checkText('Last 4 weeks', skippedWeek)).toMatchObject({ ok: false });
    expect(checkText('2-Year Income Statement', yoySameQuarter)).toMatchObject({ ok: false });
    expect(checkText('2-Quarter Income Statement', yoySameQuarter)).toMatchObject({ ok: false });
    expect(checkText('2-Period Income Statement', mixedStatement)).toMatchObject({ ok: false });
    expect(checkText('2-Quarter Income Statement', consecutiveQuarters)).toEqual({ ok: true });
    expect(checkText('2-Year Income Statement', consecutiveQuarters)).toMatchObject({ ok: false });
  });
});
