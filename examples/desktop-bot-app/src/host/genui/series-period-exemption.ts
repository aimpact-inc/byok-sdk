import { FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import type { NumberCheckScope, NumberExemptionPredicate } from '@aimpact-inc/gen-ui-host';

/**
 * Exempts a verified bound-series period count in a Host-bound finance component's own text (`scope === 'own_binding'`,
 * i.e. its card/block `title` in both `card` and `report` presentations). Cited narratives and callouts (`scope ===
 * 'cited'`) are never exempted here.
 *
 * All four guards must hold:
 * 1. Unsigned bare integer token matching exact canonical digits, with no currency prefix immediately before it.
 * 2. Exact equality with the single bound finance snapshot's series length.
 * 3. Explicit period-count unit immediately after the token.
 * 4. Unit matches the snapshot's verified date cadence (and `periodType` for `StatementChart`), failing closed when
 *    cadence cannot be established unambiguously.
 */

type SeriesCadence = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual';

interface BoundSeries {
  readonly length: number;
  readonly cadence: SeriesCadence;
}

const DAY_MS = 86_400_000;
const QUARTER_TYPES = new Set(['Q1', 'Q2', 'Q3', 'Q4']);
const FINANCIAL_TREND_CADENCES = new Set<SeriesCadence>(['monthly', 'quarterly', 'annual']);

const CURRENCY_BEFORE = /(?:[$€£¥￥₩₹]|\b(?:HKD|USD|CNY|RMB|EUR|GBP|JPY))\s*$/i;
const EN_SEP = String.raw`(?:\s+|[-–])`;
const ZH_SEP = String.raw`\s*`;

const CADENCE_PERIOD_AFTER: Readonly<Record<SeriesCadence, RegExp>> = {
  daily: new RegExp(
    `^(?:${EN_SEP}(?:trading[\\s\\-–](?:days?|sessions?)|sessions?|days?|bars?)(?![A-Za-z])|${ZH_SEP}(?:(?:[个個])?交易日|(?:根\\s*)?K\\s*[线線]|日|天))`,
    'i',
  ),
  weekly: new RegExp(
    `^(?:${EN_SEP}(?:weeks?|bars?)(?![A-Za-z])|${ZH_SEP}(?:(?:[个個])?[周週]|(?:根\\s*)?K\\s*[线線]))`,
    'i',
  ),
  monthly: new RegExp(
    `^(?:${EN_SEP}(?:months?|bars?)(?![A-Za-z])|${ZH_SEP}(?:[个個]月|(?:根\\s*)?K\\s*[线線]))`,
    'i',
  ),
  quarterly: new RegExp(
    `^(?:${EN_SEP}(?:quarters?|periods?)(?![A-Za-z])|${ZH_SEP}(?:(?:[个個])?季度|期))`,
    'i',
  ),
  annual: new RegExp(
    `^(?:${EN_SEP}(?:fiscal[\\s\\-–]years?|years?|periods?)(?![A-Za-z])|${ZH_SEP}(?:(?:[个個])?[财財]年|年(?!化)|期))`,
    'i',
  ),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strict `YYYY-MM-DD` calendar date as an exact UTC day index, or `undefined` if malformed/impossible. */
function parseIsoDay(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  return utc / DAY_MS;
}

function parseIsoDays(values: readonly unknown[]): number[] | undefined {
  const days: number[] = [];
  for (const value of values) {
    const day = parseIsoDay(value);
    if (day === undefined) return undefined;
    days.push(day);
  }
  return days;
}

/** Infers cadence from strictly ascending UTC day indices; fails closed (`undefined`) on ambiguous or irregular gaps. */
function cadenceFromAscendingDays(days: readonly number[]): SeriesCadence | undefined {
  if (days.length < 2) return undefined;
  const gaps: number[] = [];
  for (let i = 1; i < days.length; i += 1) {
    const gap = days[i]! - days[i - 1]!;
    if (gap <= 0) return undefined;
    gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const minGap = gaps[0]!;
  const maxGap = gaps[gaps.length - 1]!;
  const mid = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 === 1 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;

  if (median >= 1 && median <= 4 && maxGap <= 21) return 'daily';
  if (median >= 5 && median <= 10 && minGap >= 4 && maxGap <= 28) return 'weekly';
  if (median >= 24 && median <= 36 && minGap >= 20 && maxGap <= 65) return 'monthly';
  if (median >= 80 && median <= 105 && minGap >= 75 && maxGap <= 120) return 'quarterly';
  if (median >= 340 && median <= 390 && minGap >= 330 && maxGap <= 400) return 'annual';
  return undefined;
}

function cadenceFromDates(rawDates: readonly unknown[]): SeriesCadence | undefined {
  const days = parseIsoDays(rawDates);
  return days === undefined ? undefined : cadenceFromAscendingDays(days);
}

function boundSeriesOf(componentType: string, snapshotRoot: unknown): BoundSeries | undefined {
  if (!isRecord(snapshotRoot)) return undefined;
  switch (componentType) {
    case 'PriceChart': {
      const { points } = snapshotRoot;
      if (!Array.isArray(points)) return undefined;
      const cadence = cadenceFromDates(points.map(point => (Array.isArray(point) ? point[0] : undefined)));
      return cadence === undefined ? undefined : { length: points.length, cadence };
    }
    case 'PriceTrend': {
      const { bars } = snapshotRoot;
      if (!Array.isArray(bars)) return undefined;
      const cadence = cadenceFromDates(bars.map(bar => (isRecord(bar) ? bar.date : undefined)));
      return cadence === undefined ? undefined : { length: bars.length, cadence };
    }
    case 'RelativeTrend': {
      const { dates } = snapshotRoot;
      if (!Array.isArray(dates)) return undefined;
      const cadence = cadenceFromDates(dates);
      return cadence === undefined ? undefined : { length: dates.length, cadence };
    }
    case 'FinancialTrend': {
      const { periods } = snapshotRoot;
      if (!Array.isArray(periods)) return undefined;
      const cadence = cadenceFromDates(periods.map(period => (isRecord(period) ? period.periodEnd : undefined)));
      return cadence !== undefined && FINANCIAL_TREND_CADENCES.has(cadence) ? { length: periods.length, cadence } : undefined;
    }
    case 'StatementChart': {
      const { periods } = snapshotRoot;
      if (!Array.isArray(periods) || periods.length < 2) return undefined;
      const types = periods.map(period => (isRecord(period) ? period.periodType : undefined));
      const allFy = types.every(type => type === 'FY');
      const allQuarter = types.every(type => typeof type === 'string' && QUARTER_TYPES.has(type));
      if (!allFy && !allQuarter) return undefined;
      // StatementChart periods have no schema ordering constraint (fixtures list latest first).
      const days = parseIsoDays(periods.map(period => (isRecord(period) ? period.periodEnd : undefined)));
      if (days === undefined) return undefined;
      const cadence = cadenceFromAscendingDays([...days].sort((a, b) => a - b));
      if (allFy && cadence === 'annual') return { length: periods.length, cadence: 'annual' };
      if (allQuarter && cadence === 'quarterly') return { length: periods.length, cadence: 'quarterly' };
      return undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Per-scope exemption hook for `createReportNumberCheckHook`: exempts a verified period count in a bound finance
 * time-series component's own title while leaving cited narratives, non-series components, and non-finance catalogs
 * untouched.
 */
export function seriesPeriodExemption(scope: NumberCheckScope): NumberExemptionPredicate | undefined {
  if (scope.scope !== 'own_binding' || scope.sourceBlocks.length !== 1) return undefined;
  const block = scope.sourceBlocks[0]!;
  if (block.catalogId !== FINANCE_CATALOG_ID) return undefined;
  const series = boundSeriesOf(block.componentType, block.snapshotRoot);
  if (series === undefined) return undefined;
  const periodAfter = CADENCE_PERIOD_AFTER[series.cadence];
  const expectedDigits = String(series.length);
  return input => (
    input.integer
    && !input.signed
    && input.unit === 'none'
    && input.value === series.length
    && input.digits === expectedDigits
    && !CURRENCY_BEFORE.test(input.before)
    && periodAfter.test(input.after)
  );
}
