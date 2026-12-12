import { FIN_UI_LIMITS, validateSnapshot, type AdjustmentBasis, type FinanceSnapshotMap, type Kpi, type Subject } from '@aimpact-inc/fin-ui-spec';
import type { Adjustment, HistoryResult, NavResult, QuoteResult, RelativeResult } from './data.js';

const BASIS: Record<Adjustment, AdjustmentBasis> = { raw: 'unadjusted', provider_qfq: 'forward', provider_hfq: 'backward' };
type Component = 'price_trend' | 'price_chart' | 'relative_trend' | 'kpi_strip';
export type MarketWidgets = Partial<Pick<FinanceSnapshotMap, Component>>;

function validated<C extends Component>(component: C, snapshot: FinanceSnapshotMap[C]): MarketWidgets {
  const checked = validateSnapshot(component, snapshot);
  return checked.ok ? { [component]: checked.value } : {};
}

/** A single-subject snapshot names its security as the source returned it; without a source name there is no card. */
function subjectOf(code: string, name: string | null): Subject | undefined {
  return name === null ? undefined : { code, name };
}

export function projectPriceTrend({ asOf, history }: HistoryResult): MarketWidgets {
  const subject = subjectOf(history.symbol, history.name);
  if (subject === undefined) return {};
  return validated('price_trend', {
    asOf, subject, currency: history.currency, adjustmentBasis: BASIS[history.adjustment],
    bars: history.rows.slice(-FIN_UI_LIMITS.SERIES_POINTS).flatMap(({ date, fields }) => fields.close === undefined ? [] : [{
      date, close: fields.close, open: fields.open ?? null, high: fields.high ?? null,
      low: fields.low ?? null, volume: fields.volume ?? null,
    }]),
  });
}

export function projectBenchmarkChart({ asOf, history }: HistoryResult): MarketWidgets {
  const subject = subjectOf(history.symbol, history.name);
  if (subject === undefined) return {};
  return validated('price_chart', {
    asOf, subject, currency: history.currency, adjustmentBasis: BASIS[history.adjustment],
    points: history.rows.slice(-FIN_UI_LIMITS.SERIES_POINTS)
      .flatMap(({ date, fields }) => fields.close === undefined ? [] : [[date, fields.close]]),
  });
}

export function projectFundNavChart({ asOf, symbol, name, currency, rows }: NavResult): MarketWidgets {
  const subject = subjectOf(symbol, name);
  if (subject === undefined) return {};
  return validated('price_chart', { asOf, subject, currency,
    points: rows.slice(-FIN_UI_LIMITS.SERIES_POINTS).map(({ date, nav }) => [date, nav]),
  });
}

export function projectRelativeTrend(result: RelativeResult): MarketWidgets {
  const rows = result.rows.slice(-FIN_UI_LIMITS.SERIES_POINTS);
  return validated('relative_trend', {
    asOf: result.asOf,
    dates: rows.map(row => row.date),
    series: [
      { role: 'subject', name: result.instrumentId, values: rows.map(row => row.security_close) },
      { role: 'benchmark', name: result.benchmarkInstrumentId, values: rows.map(row => row.benchmark_close) },
    ],
  });
}

const QUOTE_KPIS = [
  ['lastPrice', 'last_price', 'Last price', 'per_share'],
  ['open', 'open', 'Open', 'per_share'],
  ['high', 'high', 'High', 'per_share'],
  ['low', 'low', 'Low', 'per_share'],
  ['volume', 'volume', 'Volume', 'count'],
  ['turnover', 'turnover', 'Turnover', 'amount'],
  ['previousClose', 'previous_close', 'Previous close', 'per_share'],
  ['turnoverRate', 'turnover_rate', 'Turnover rate', 'percent'],
  ['amplitude', 'amplitude', 'Amplitude', 'percent'],
  ['volumeRatio', 'volume_ratio', 'Volume ratio', 'ratio'],
] as const;
const FUND_KPIS = [
  ['nav', 'nav', 'Net asset value', 'per_share'],
  ['accumulatedNav', 'accumulated_nav', 'Accumulated net asset value', 'per_share'],
] as const;

export function projectQuoteStrip({ quote, asOf }: QuoteResult): MarketWidgets {
  const { fields } = quote;
  const change = fields.changePercent !== undefined ? { value: fields.changePercent, unit: 'percent' as const }
    : fields.change === undefined ? undefined : { value: fields.change, unit: 'abs' as const };
  const items = (quote.assetType === 'fund' ? FUND_KPIS : QUOTE_KPIS).flatMap(([field, id, label, kind]): Kpi[] => {
    const value = fields[field];
    return value === undefined ? [] : [{ id, label, kind, value, ...(change && field === 'lastPrice' ? { change } : {}) }];
  }).slice(0, FIN_UI_LIMITS.KPIS_MAX);
  return validated('kpi_strip', { asOf, subject: { code: quote.symbol, name: quote.name }, currency: quote.currency, items,
    ...(items.some(item => item.kind === 'amount') ? { unit: 'one' as const } : {}),
  });
}
