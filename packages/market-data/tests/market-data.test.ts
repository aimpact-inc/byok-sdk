import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { callMarketTool, MARKET_TOOL_CATALOG } from '../src/index.js';
import { marketFetch, recordedDates } from './fixtures/market-fetch.js';

let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
beforeEach(() => {
  fetchMock = vi.fn(marketFetch);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function call(name: string, args: unknown) {
  const outcome = await callMarketTool(name, args);
  if (!outcome.ok) throw new Error(`${name}: ${outcome.code} ${outcome.message}`);
  return outcome;
}

test('publishes nine read-only object schemas', () => {
  expect(MARKET_TOOL_CATALOG.map(({ name }) => name)).toEqual([
    'resolve_security', 'get_quote_snapshot', 'get_price_history', 'resolve_benchmark',
    'get_benchmark_price_history', 'calculate_relative_returns', 'get_intraday_timeline',
    'get_fund_nav_history', 'get_fund_profile',
  ]);
  expect(MARKET_TOOL_CATALOG.every(({ annotations, inputSchema }) =>
    annotations.readOnlyHint && inputSchema.type === 'object' && inputSchema.additionalProperties === false)).toBe(true);
});

test.each([
  [{ query: 'AAPL', market: 'US' }, 'eq_us_105_aapl'],
  [{ query: '00700', market: 'HK' }, 'eq_hk_00700'],
  [{ query: '000001', market: 'CN', asset_type: 'fund' }, 'fund_cn_000001'],
  [{ query: '510300', market: 'CN' }, 'eq_cn_sh_510300'],
])('resolves %j to a routable instrument', async (input, id) => {
  expect((await call('resolve_security', input)).result).toMatchObject({ status: 'resolved', selectedInstrumentId: id });
});

test.each([
  ['eq_cn_sh_600519', '2026-12-11', 'CNY', 'lastPrice', 1542],
  ['eq_hk_00700', '2026-12-11', 'HKD', 'lastPrice', 347.2],
  ['eq_us_105_aapl', '2026-12-10', 'USD', 'lastPrice', 341.43],
  ['fund_cn_000001', '2026-12-10', 'CNY', 'nav', 1.061],
])('projects a dated quote for %s', async (instrumentId, asOf, currency, field, figure) => {
  const { result, widgets } = await call('get_quote_snapshot', { instrumentId });
  expect(result).toMatchObject({ asOf, quote: { currency, fields: { [field]: figure } } });
  expect(widgets.kpi_strip).toMatchObject({ asOf, currency, items: [{ value: figure }, ...widgets.kpi_strip!.items.slice(1)] });
});

test('projects OHLCV with its trading date and adjustment basis', async () => {
  const { widgets } = await call('get_price_history', {
    ...recordedDates, instrumentId: 'eq_cn_sh_600519', adjustment: 'raw', limit: 2,
  });
  expect(widgets.price_trend).toEqual({
    asOf: '2025-10-13', subject: { code: '600519.SH', name: '贵州茅台' }, adjustmentBasis: 'unadjusted', currency: 'CNY', bars: [
      { date: '2025-10-10', open: 1437.6, high: 1439.94, low: 1427.5, close: 1430, volume: 3600100 },
      { date: '2025-10-13', open: 1415.7, high: 1422.85, low: 1415.12, close: 1419.2, volume: 4606900 },
    ],
  });
});

test('returns CN K-lines without a name when the quote feed fails', async () => {
  fetchMock.mockImplementation(async input => {
    if (new URL(input instanceof Request ? input.url : input).hostname === 'qt.gtimg.cn') return new Response(null, { status: 514 });
    return marketFetch(input);
  });
  const { result, widgets } = await call('get_price_history', { ...recordedDates, instrumentId: 'eq_cn_sh_600519', adjustment: 'raw', limit: 2 });
  expect(result).toMatchObject({ asOf: '2025-10-13', history: { name: null, rows: [{ date: '2025-10-10' }, { date: '2025-10-13' }] } });
  expect(widgets).toEqual({});
});

test('leaves a valid quote result usable when its selected fields cannot form a KPI strip', async () => {
  const { result, widgets } = await call('get_quote_snapshot', { instrumentId: 'eq_cn_sh_600519', fields: ['lastPrice'] });
  expect(result).toMatchObject({ quote: { fields: { lastPrice: 1542 } } });
  expect(widgets).toEqual({});
});

test('resolves the benchmark locally and reads its dated closes', async () => {
  const { result } = await call('resolve_benchmark', { query: 'CSI300' });
  expect(result.selectedInstrumentId).toBe('idx_cn_sh_000300');
  expect(fetchMock).not.toHaveBeenCalled();
  const { widgets } = await call('get_benchmark_price_history', { ...recordedDates, benchmarkInstrumentId: result.selectedInstrumentId });
  expect(widgets.price_chart?.subject).toEqual({ code: '000300.SH', name: '沪深300' });
  expect(widgets.price_chart?.points).toEqual([
    ['2025-10-09', 4709.48], ['2025-10-10', 4616.83], ['2025-10-13', 4593.98],
  ]);
});

test('uses explicit HK index and US exchange IDs with the upstream K-line routes', async () => {
  await expect(callMarketTool('get_benchmark_price_history', { ...recordedDates, benchmarkInstrumentId: 'idx_hk_hsi' }))
    .resolves.toMatchObject({ ok: false, code: 'source_busy' });
  await expect(callMarketTool('get_price_history', { ...recordedDates, instrumentId: 'eq_us_105_aapl' }))
    .resolves.toMatchObject({ ok: false, code: 'source_busy' });
  const routes = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
  expect(new Set(routes.map(url => url.searchParams.get('secid')))).toEqual(new Set(['100.HSI', '105.AAPL']));
});

test('aligns two histories by date and keeps calculation on device', async () => {
  const row = (date: string, close: number) => ({ date, fields: { close } });
  const { result, widgets } = await call('calculate_relative_returns', {
    ...recordedDates, instrumentId: 'eq_us_105_aapl', benchmarkInstrumentId: 'idx_cn_sh_000300',
    securityRows: [row('2025-10-13', 110), row('2025-10-09', 100), row('2025-10-10', 105)],
    benchmarkRows: [row('2025-10-09', 200), row('2025-10-13', 210)],
  });
  expect(result).toMatchObject({ asOf: '2025-10-13', metrics: { security_return: 0.1, benchmark_return: 0.05, excess_return: 0.05 } });
  expect(widgets.relative_trend?.dates).toEqual(['2025-10-09', '2025-10-13']);
  expect(fetchMock).not.toHaveBeenCalled();
});

test('lets the fund NAV and profile use the provider data dates', async () => {
  const { result, widgets } = await call('get_fund_nav_history', { instrumentId: 'fund_cn_000001', limit: 2 });
  expect(result).toMatchObject({ asOf: '2026-12-10', rows: [
    { date: '2026-12-09', nav: 1.055 }, { date: '2026-12-10', nav: 1.061 },
  ] });
  expect(widgets.price_chart?.points).toEqual([['2026-12-09', 1.055], ['2026-12-10', 1.061]]);
  expect((await call('get_fund_profile', { instrumentId: 'fund_cn_000001' })).result)
    .toMatchObject({ instrumentId: 'fund_cn_000001', name: '华夏成长混合' });
});

test('reads the latest trading session without a timeline widget', async () => {
  const { result, widgets } = await call('get_intraday_timeline', { instrumentId: 'eq_cn_sh_600519', limit: 1 });
  expect(result).toMatchObject({ asOf: '2026-12-11', rows: [{ time: '2026-12-11 15:30', close: 1542 }] });
  expect(widgets).toEqual({});
});

test('refuses invalid date ranges before fetching data', async () => {
  await expect(callMarketTool('get_price_history', { instrumentId: 'eq_cn_sh_600519', from: '2025-10-13', to: '2025-10-09' }))
    .resolves.toMatchObject({ ok: false, code: 'invalid_arguments' });
  expect(fetchMock).not.toHaveBeenCalled();
});

test('aborts the request with the calling task signal', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  controller.abort(reason);
  await expect(callMarketTool('get_quote_snapshot', { instrumentId: 'eq_cn_sh_600519' }, controller.signal)).rejects.toBe(reason);
  expect(fetchMock).not.toHaveBeenCalled();
});
