import type { AnyHistoryKline, StockSDK } from 'stock-sdk';
import { CURRENCIES, benchmarkCandidates, benchmarkName, fundInstrument, lookupKey, parseInstrument, searchInstrument, type Instrument } from './instruments.js';

export class MarketDataError extends Error {
  constructor(readonly code: 'not_found' | 'market_closed' | 'source_unavailable' | 'invalid_arguments', message: string) {
    super(message);
  }
}

const notFound = () => new MarketDataError('not_found', 'No market data was found for that instrument or date range.');
const unavailable = () => new MarketDataError('source_unavailable', 'The market data source returned incomplete data. Try again shortly.');

export const HISTORY_ROWS_MAX = 250;
export const TIMELINE_ROWS_MAX = 390;

export interface DateRange {
  from?: string;
  to?: string;
  limit?: number;
}
type Fields = Record<string, number>;
export interface PriceRow { date: string; fields: Partial<Fields> }
export type Adjustment = 'provider_qfq' | 'provider_hfq' | 'raw';
type Period = 'daily' | 'weekly' | 'monthly';

export interface QuoteResult {
  status: 'found';
  asOf: string;
  quote: Instrument & { name: string; currency: string; asOf: string; fields: Fields };
}
export interface HistoryResult {
  status: 'found';
  asOf: string;
  /** `null` when the source gives no display name for the instrument. */
  history: Instrument & { name: string | null; currency: string; adjustment: Adjustment; period: Period; rows: PriceRow[] };
}
export interface NavResult {
  status: 'found';
  asOf: string;
  instrumentId: string;
  symbol: string;
  currency: 'CNY';
  name: string | null;
  rows: { date: string; nav: number; accumulated_nav: number | null; daily_return_ratio: number | null; unit_money: string | null }[];
}

function instrumentOf(id: string, accepted: Instrument['assetType']): Instrument {
  const instrument = parseInstrument(id);
  if (instrument?.assetType !== accepted) throw notFound();
  return instrument;
}

function selectFields(values: Record<string, number | null | undefined>, requested?: readonly string[]): Fields {
  return Object.fromEntries(Object.entries(values)
    .filter(([key, value]) => (requested === undefined || requested.includes(key)) && Number.isFinite(value))) as Fields;
}

function last<T>(rows: readonly T[]): T {
  const row = rows.at(-1);
  if (row === undefined) throw notFound();
  return row;
}

export async function resolveSecurity(client: StockSDK, input: { query: string; asset_type?: 'fund' | 'security'; market?: string }) {
  const key = lookupKey(input.query);
  const query = parseInstrument(input.query)?.code ?? input.query
    .replace(/^(?:sh|sz|bj|hk)(?=\d)/i, '').replace(/\.(?:SH|SZ|BJ|HK|OF)$/i, '');
  const market = input.market?.trim().toUpperCase();
  const fundOnly = input.asset_type === 'fund' || market === 'FUND' || market === 'OF' || market === 'CN_FUND';
  const candidates = (await client.search(query)).flatMap(row => {
    const instrument = searchInstrument(row);
    if (!instrument) return [];
    const fund = row.category === 'fund' || instrument.assetType === 'fund' || /ETF|LOF/i.test(row.type);
    if (fundOnly && !fund || input.asset_type === 'security' && instrument.assetType === 'fund') return [];
    if (market === 'BSE' && instrument.exchange !== 'BSE') return [];
    if ((market === 'CN' || market === 'HK' || market === 'US') && instrument.market !== market) return [];
    return [{ ...instrument, name: row.name, currency: CURRENCIES[instrument.market] }];
  });
  const exact = candidates.filter(item => [item.name, item.code, item.symbol, item.instrumentId, item.providerSymbol]
    .some(value => lookupKey(value) === key));
  return resolved([...new Map((exact.length ? exact : candidates).map(item => [item.instrumentId, item])).values()].slice(0, 10));
}

function resolved<T extends { instrumentId: string }>(candidates: T[]) {
  const selected = candidates.length === 1 ? candidates[0] : undefined;
  if (candidates.length === 0) throw notFound();
  return {
    asOf: new Date().toISOString().slice(0, 10), // The current lookup has no provider data date.
    status: selected ? 'resolved' as const : 'ambiguous' as const,
    candidates,
    ...(selected ? { selectedInstrumentId: selected.instrumentId } : {}),
  };
}

export function resolveBenchmark(query: string) {
  return resolved(benchmarkCandidates(lookupKey(query)));
}

export async function quoteSnapshot(client: StockSDK, input: { instrumentId: string; fields?: string[] }): Promise<QuoteResult> {
  const instrument = parseInstrument(input.instrumentId);
  if (!instrument || instrument.assetType === 'index') throw notFound();
  const { market, providerSymbol, code } = instrument;
  if (instrument.assetType === 'fund') {
    const quote = (await client.quotes.fund([code])).find(row => row.code === code);
    if (!quote || !Number.isFinite(quote.nav)) throw notFound();
    const asOf = quote.navDate;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw unavailable();
    return { status: 'found', asOf, quote: { ...instrument, name: quote.name, currency: 'CNY', asOf,
      fields: selectFields({ nav: quote.nav, accumulatedNav: quote.accNav, dailyChange: quote.change }, input.fields) } };
  }
  const route = market === 'CN' ? 'cn' : market === 'HK' ? 'hk' : 'us';
  const quote = (await client.quotes[route]([providerSymbol])).find(row => (market === 'US' ? row.code.replace(/\.(?:OQ|N|AM)$/i, '') : row.code).toUpperCase() === code);
  if (!quote || !Number.isFinite(quote.price)) throw notFound();
  if (quote.timestamp === null || !Number.isFinite(quote.timestamp)) throw unavailable();
  const asOf = new Intl.DateTimeFormat('sv-SE', { timeZone: quote.tz, dateStyle: 'short' }).format(quote.timestamp);
  const fields = selectFields({
    lastPrice: quote.price, change: quote.change, changePercent: quote.changePercent, open: quote.open,
    high: quote.high, low: quote.low, previousClose: quote.prevClose,
    volume: quote.volume * (market === 'CN' ? 100 : 1), turnover: quote.amount * (market === 'CN' ? 10_000 : 1),
    ...('avgPrice' in quote ? {
      averagePrice: quote.avgPrice, innerVolume: quote.innerVolume, outerVolume: quote.outerVolume,
      limitDown: quote.limitDown, limitUp: quote.limitUp, volumeRatio: quote.volumeRatio,
    } : {}),
    ...('turnoverRate' in quote ? { turnoverRate: quote.turnoverRate, amplitude: quote.amplitude } : {}),
  }, input.fields);
  return { status: 'found', asOf, quote: {
    ...instrument, fields, asOf, name: quote.name, currency: 'currency' in quote ? quote.currency : CURRENCIES[market],
  } };
}

const SDK_ADJUSTMENT = { provider_qfq: 'qfq', provider_hfq: 'hfq', raw: '' } as const;

function rangeRows<T extends { date: string }>(rows: T[], input: DateRange, limit: number): T[] {
  const { from, to } = input;
  return [...new Map(rows.filter(({ date }) => (from === undefined || from <= date) && (to === undefined || date <= to))
    .map(row => [row.date, row])).values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-(input.limit ?? limit));
}

export async function priceHistory(client: StockSDK, instrumentId: string, input: DateRange & {
  adjustment?: Adjustment; period?: Period; fields?: string[];
}, benchmark = false): Promise<HistoryResult> {
  const instrument = instrumentOf(instrumentId, benchmark ? 'index' : 'stock');
  const { market, providerSymbol } = instrument;
  const adjustment = input.adjustment ?? 'provider_qfq';
  const period = input.period ?? 'daily';
  const options = { period, adjust: SDK_ADJUSTMENT[adjustment], startDate: input.from?.replaceAll('-', ''), endDate: input.to?.replaceAll('-', '') };
  const route = market === 'CN' ? 'cn' : market === 'HK' ? 'hk' : 'us';
  // Tencent's CN K-lines carry no instrument name, so CN securities read it from the quote feed. A failed quote leaves
  // the history without a name (`null`), which the result type already states; the K-lines stand on their own.
  const [source, cnName]: [AnyHistoryKline[], string | undefined] = await Promise.all([
    client.kline[route](providerSymbol, options),
    market === 'CN' && !benchmark
      ? client.quotes.cn([providerSymbol]).then(rows => rows.find(row => row.code === instrument.code)?.name, () => undefined)
      : undefined,
  ]);
  const name = (benchmark ? benchmarkName(instrument.instrumentId) : cnName ?? source.find(row => 'name' in row)?.name) || null;
  let previous: number | undefined;
  let peak = 0;
  const rows = rangeRows(source, input, HISTORY_ROWS_MAX).flatMap(row => {
    const { close } = row;
    if (close === null || !Number.isFinite(close) || close <= 0) return [];
    peak = Math.max(peak, close);
    const fields = selectFields({
      close, open: row.open, high: row.high, low: row.low, turnover: row.amount,
      volume: row.volume === null ? null : row.volume * (market === 'CN' ? 100 : 1),
      return: previous === undefined ? 0 : close / previous - 1, drawdown: close / peak - 1,
    }, input.fields);
    previous = close;
    return [{ date: row.date, fields }];
  });
  return { status: 'found', asOf: last(rows).date, history: { ...instrument, name, currency: CURRENCIES[market], adjustment, period, rows } };
}

export async function intradayTimeline(client: StockSDK, input: { instrumentId: string; limit?: number }) {
  const instrument = instrumentOf(input.instrumentId, 'stock');
  const { market, providerSymbol } = instrument;
  const points = market === 'CN'
    ? await client.quotes.timeline(providerSymbol).then(({ date, data }) => data.map(row => ({
      ...row, time: `${date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')} ${row.time}`, close: row.price,
    })))
    : await client.kline[market === 'HK' ? 'hkMinute' : 'usMinute'](providerSymbol, { period: '1' });
  const rows = points.flatMap(row => row.close === null || !Number.isFinite(row.close) ? [] : [{
    time: row.time, timestamp: row.timestamp, close: row.close, volume: row.volume,
    amount: row.amount, avg_price: 'avgPrice' in row ? row.avgPrice : null,
  }]).sort((a, b) => a.time.localeCompare(b.time)).slice(-(input.limit ?? TIMELINE_ROWS_MAX));
  if (rows.length === 0) throw new MarketDataError('market_closed', 'No intraday data is available. Try again during market hours.');
  const date = last(rows).time.slice(0, 10);
  return { ...instrument, status: 'found' as const, asOf: date, date, period: '1m' as const, rows };
}

interface FundInput {
  instrumentId: string;
  exchange?: 'CN_FUND' | 'SSE' | 'SZSE';
  fundType?: 'etf' | 'lof' | 'mutual_fund' | 'unknown';
  asOf?: string;
}
function fundOf(input: FundInput) {
  const { instrumentId, exchange } = input;
  const fund = /^\d{6}$/.test(instrumentId) ? fundInstrument(instrumentId, exchange === 'SSE' ? 'sh' : exchange === 'SZSE' ? 'sz' : undefined)
    : instrumentOf(instrumentId, 'fund');
  if (exchange !== undefined && exchange !== fund.exchange) throw notFound();
  return fund;
}

export async function fundNavHistory(client: StockSDK, input: FundInput & DateRange): Promise<NavResult> {
  const fund = fundOf(input);
  const result = await client.fund.navHistory(fund.code);
  if (result.code !== fund.code) throw unavailable();
  const cutoff = input.asOf?.slice(0, 10);
  const to = cutoff !== undefined && (input.to === undefined || cutoff < input.to) ? cutoff : input.to;
  const rows = rangeRows(result.items.flatMap(row => row.nav === null || !Number.isFinite(row.nav) ? [] : [{
    date: row.date, nav: row.nav, accumulated_nav: row.accNav, daily_return_ratio: row.dailyReturn === null ? null : row.dailyReturn / 100,
    unit_money: row.unitMoney || null,
  }]), { ...input, to }, HISTORY_ROWS_MAX);
  return { status: 'found', asOf: last(rows).date, instrumentId: fund.instrumentId, symbol: fund.symbol, currency: 'CNY', name: result.name, rows };
}

export async function fundProfile(client: StockSDK, input: FundInput) {
  const fund = fundOf(input);
  const profile = await client.fund.profile(fund.code);
  if (profile.code !== fund.code) throw unavailable();
  const dates = [
    ...profile.assetAllocation.map(row => row.date),
    ...profile.positions.map(row => row.date),
  ].filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  return {
    ...fund, status: 'found' as const, asOf: dates.at(-1) ?? null, name: profile.name,
    ...(input.fundType === undefined ? {} : { fundType: input.fundType }),
    profile,
  };
}

export interface RelativeInput {
  instrumentId: string;
  benchmarkInstrumentId: string;
  from: string;
  to: string;
  securityRows: PriceRow[];
  benchmarkRows: PriceRow[];
}

export function relativeReturns(input: RelativeInput) {
  const { instrumentId, benchmarkInstrumentId, from, to, securityRows, benchmarkRows } = input;
  const closes = (rows: PriceRow[]) => new Map(rangeRows(rows, { from, to }, rows.length)
    .flatMap(({ date, fields }) => fields.close !== undefined && fields.close > 0 ? [[date, fields.close] as const] : []));
  const benchmark = closes(benchmarkRows);
  const aligned = [...closes(securityRows)].flatMap(([date, close]) => {
    const other = benchmark.get(date);
    return other === undefined ? [] : [{ date, security_close: close, benchmark_close: other }];
  });
  if (aligned.length < 2) throw new MarketDataError('not_found', 'The histories need at least two matching trading dates.');
  const first = aligned[0]!;
  const round = (value: number) => Number(value.toFixed(8));
  const rows = aligned.map((point, index) => {
    const previous = aligned[index - 1] ?? first;
    const securityReturn = point.security_close / previous.security_close - 1;
    const benchmarkReturn = point.benchmark_close / previous.benchmark_close - 1;
    const cumulativeSecurity = point.security_close / first.security_close - 1;
    const cumulativeBenchmark = point.benchmark_close / first.benchmark_close - 1;
    return {
      ...point, security_return: round(securityReturn), benchmark_return: round(benchmarkReturn),
      excess_return: round(securityReturn - benchmarkReturn), cumulative_security_return: round(cumulativeSecurity),
      cumulative_benchmark_return: round(cumulativeBenchmark), cumulative_excess_return: round(cumulativeSecurity - cumulativeBenchmark),
    };
  });
  const end = last(aligned);
  const security = end.security_close / first.security_close;
  const base = end.benchmark_close / first.benchmark_close;
  return {
    status: 'computed' as const, asOf: end.date, instrumentId, benchmarkInstrumentId, from, to, rows,
    metrics: {
      security_return: round(security - 1), benchmark_return: round(base - 1), excess_return: round(security - base),
      relative_wealth_return: round(security / base - 1), outperformed: security > base,
    },
  };
}

export type RelativeResult = ReturnType<typeof relativeReturns>;
