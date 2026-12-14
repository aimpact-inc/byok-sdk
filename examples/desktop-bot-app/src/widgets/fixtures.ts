import { FIN_UI_LIMITS, type FinanceSnapshotMap } from '@aimpact-inc/fin-ui-spec';
import type { FinanceItem, FinanceModelArgs } from '../host/genui/finance-assembly.ts';
import type { ModelArgs, SnapshotRef, WidgetItemId } from './spec.ts';
import type { HostItem, WidgetErrorCode } from './types.ts';

/**
 * The golden fixtures of widget spec v1 (ADR-053 D7.8), converted from the Owner's mock. Every company and figure is
 * fictional. The generated series are deterministic. A fixture keeps its mock name (`w01` to `w31`); its item id is
 * the same number without padding, because the Host assigns ids.
 */

/** A data tool call, and the payload of its result when there is one. */
interface DataCall {
  readonly ref: SnapshotRef;
  readonly payload?: unknown;
}

export interface AcceptedFixture {
  readonly name: string;
  readonly args: ModelArgs;
  readonly payload?: unknown;
  readonly item: HostItem;
}

export interface RefusedFixture {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly payload?: unknown;
  readonly error: WidgetErrorCode;
  /** The pointers of all issues. */
  readonly pointers: readonly string[];
}

/** What the Host must hold when the call arrives. The Host tests (#2554 S2) build it; the arguments are valid. */
export type HostSituation =
  | 'no result within the wait'
  | 'called only in an earlier task'
  | 'called twice with the same input'
  | 'observation index overflowed'
  | 'result is an error'
  | 'task cancelled or ended'
  | 'eight widgets in this turn'
  | 'target at rev 100'
  | 'no replaces target';

export interface HostFixture {
  readonly name: string;
  readonly args: ModelArgs;
  readonly situation: HostSituation;
  readonly error: WidgetErrorCode;
}

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const round = (value: number): number => Math.round(value * 100) / 100;
const DAY_MS = 86_400_000;

/** The last `length` weekdays up to `end`, oldest first. */
function weekdays(end: string, length: number): string[] {
  const days: string[] = [];
  for (let day = new Date(`${end}T00:00:00Z`); days.length < length; day = new Date(day.getTime() - DAY_MS)) {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) days.push(day.toISOString().slice(0, 10));
  }
  return days.reverse();
}

function bars(seed: number, length: number, start: number, volatility: number, drift: number, volume: number) {
  const random = rng(seed);
  let last = start;
  return weekdays(END, length).map(date => {
    const open = last * (1 + (random() - 0.5) * volatility * 0.6);
    last = Math.max(1, last * (1 + drift + (random() - 0.5) * volatility));
    const high = Math.max(open, last) * (1 + random() * volatility * 0.4);
    const low = Math.min(open, last) * (1 - random() * volatility * 0.4);
    return { date, open: round(open), high: round(high), low: round(low), close: round(last), volume: Math.round(volume * (0.6 + random() * 0.9)) };
  });
}

function spark(seed: number, start: number, drift: number): number[] {
  const random = rng(seed);
  let last = start;
  return Array.from({ length: 24 }, () => {
    last *= 1 + drift + (random() - 0.5) * 0.02;
    return round(last);
  });
}

function call(tool: string, input: Record<string, unknown>, payload?: unknown): DataCall {
  return { ref: { server: 'findata', tool, input }, payload };
}

const at = ({ ref }: DataCall, pointer?: string): SnapshotRef => pointer === undefined ? ref : { ...ref, pointer };

const END = '2026-11-27';
/** The security of the single-subject snapshots, as the data tools return it (ADR-068 D3.5). */
const SUBJECT = { code: 'HBLH', name: 'Harbourline Holdings' };
const HBLH = bars(7, 180, 33.2, 0.028, 0.0012, 8_400_000);
const HBLH_120 = HBLH.slice(-120);
const CLOSES = HBLH_120.map(bar => bar.close);

const FY2025 = { periodEnd: '2025-12-31', periodType: 'FY' } as const;
const FY2024 = { periodEnd: '2024-12-31', periodType: 'FY' } as const;
const compare = {
  asOf: '2026-03-27', subject: SUBJECT, currency: 'HKD', unit: 'million', reportKind: 'income_statement',
  current: FY2025,
  previous: FY2024,
  metrics: [
    { id: 'revenue', label: 'Revenue', kind: 'amount' },
    { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
    { id: 'gross_margin', label: 'Gross margin', kind: 'percent' },
    { id: 'operating_cash_flow', label: 'Operating cash flow', kind: 'amount' },
  ],
  values: {
    revenue: { current: 48210, previous: 44875 },
    parent_net_income: { current: 6742, previous: 6105 },
    gross_margin: { current: 39.29, previous: 37.93 },
    operating_cash_flow: { current: 8904, previous: 9310 },
  },
} satisfies FinanceSnapshotMap['metric_compare'];
const statement = {
  asOf: '2026-03-27', subject: SUBJECT, currency: 'HKD', unit: 'million', reportKind: 'income_statement',
  metrics: [
    { id: 'revenue', label: 'Revenue', kind: 'amount' },
    { id: 'gross_profit', label: 'Gross profit', kind: 'amount' },
    { id: 'operating_profit', label: 'Operating profit', kind: 'amount' },
    { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
    { id: 'operating_cash_flow', label: 'Operating cash flow', kind: 'amount' },
  ],
  periods: [
    { ...FY2025, metrics: { revenue: 48210, gross_profit: 18940, operating_profit: 9815, parent_net_income: 6742, operating_cash_flow: 8904 } },
    { ...FY2024, metrics: { revenue: 44875, gross_profit: 17020, operating_profit: 8640, parent_net_income: 6105, operating_cash_flow: 9310 } },
  ],
} satisfies FinanceSnapshotMap['statement_chart'];
const FIN_INPUT = { code: 'HBLH', periods: ['FY2025', 'FY2024'] };
const C_COMPARE = call('get_financials', { ...FIN_INPUT, view: 'compare' }, { compare });
const C_STATEMENT = call('get_financials', { ...FIN_INPUT, view: 'statement' }, { statement });

const fiveYears = {
  asOf: '2026-03-27', subject: SUBJECT, currency: 'HKD',
  periods: [
    { periodEnd: '2021-12-31', revenue: 36120000000, parentNetIncome: 3980000000 },
    { periodEnd: '2022-12-31', revenue: 39480000000, parentNetIncome: -1240000000 },
    { periodEnd: '2023-12-31', revenue: 41950000000, parentNetIncome: 4870000000 },
    { periodEnd: '2024-12-31', revenue: 44875000000, parentNetIncome: 6105000000 },
    { periodEnd: '2025-12-31', revenue: 48210000000, parentNetIncome: 6742000000 },
  ],
};
const C_TREND = call('get_financial_trend', { code: 'HBLH', years: 5 }, { trend: fiveYears });

const BARS_INPUT = { code: 'HBLH', start: HBLH[0]!.date, end: END, adjust: 'forward' };
const closes = { asOf: END, subject: SUBJECT, currency: 'HKD', points: HBLH.map(bar => [bar.date, bar.close] as [string, number]) };
export const priceTrend = { asOf: END, subject: SUBJECT, currency: 'HKD', bars: HBLH_120 };
const C_BARS_TREND = call('get_daily_bars', { ...BARS_INPUT, start: HBLH_120[0]!.date, view: 'trend' }, { trend: priceTrend });
const C_BARS_SERIES = call('get_daily_bars', BARS_INPUT, { series: closes });

export const relativeTrend = {
  asOf: END,
  dates: HBLH_120.map(bar => bar.date),
  series: [
    { name: 'HBLH', role: 'subject' as const, values: CLOSES },
    { name: 'KWNE', role: 'subject' as const, values: bars(11, 120, 21.5, 0.03, -0.0004, 1).map(bar => bar.close) },
    {
      name: 'Sample HK Composite', role: 'benchmark' as const,
      values: bars(3, 120, 24100, 0.012, 0.0004, 1).map((bar, index) => [41, 42, 77].includes(index) ? null : bar.close),
    },
  ],
};
const C_REL = call('get_relative_performance', { codes: ['HBLH', 'KWNE'], benchmark: 'SHKC', sessions: 120 }, relativeTrend);

const holders = {
  asOf: '2026-09-30',
  subject: SUBJECT,
  holders: [
    { name: 'Harbour Family Trust', heldPercent: 32.15, heldShares: 1286000000 },
    { name: 'Pacific Crest Capital', heldPercent: 8.42, heldShares: 336800000 },
    { name: 'Lantern Asset Management', heldPercent: 5.1, heldShares: 204000000 },
    { name: 'Northgate Pension Fund', heldPercent: 3.86, heldShares: 154400000 },
    { name: 'Kestrel Investments', heldPercent: 2.47, heldShares: 98800000 },
  ],
  totalHolders: 18642,
  freeFloatPercent: 47.8,
};
const C_HOLD = call('get_shareholders', { code: 'HBLH', top: 5 }, holders);

const COMPANIES = [
  { code: 'HBLH', name: 'Harbourline Holdings' }, { code: 'KWNE', name: 'Kowloon Neon' },
  { code: 'PRLR', name: 'Pearl River Logistics' }, { code: 'TMSQ', name: 'Tamsui Quay' }, { code: 'LNTU', name: 'Lantau Utilities' },
];
export const peers = {
  asOf: END, subject: 'HBLH',
  metrics: [
    { id: 'roe', label: 'Return on equity', kind: 'percent' },
    { id: 'pe_ttm', label: 'P/E (TTM)', kind: 'ratio' },
    { id: 'dividend_yield', label: 'Dividend yield', kind: 'percent' },
  ],
  companies: COMPANIES.map(company => ({ ...company, currency: 'HKD' })),
  values: {
    roe: { HBLH: 14.2, KWNE: 9.8, PRLR: 11.6, TMSQ: -2.4, LNTU: 8.1 },
    pe_ttm: { HBLH: 11.4, KWNE: 16.9, PRLR: 13.2, TMSQ: null, LNTU: 18.6 },
    dividend_yield: { HBLH: 4.35, KWNE: 2.1, PRLR: 3.4, TMSQ: 0, LNTU: 5.2 },
  },
} satisfies FinanceSnapshotMap['peer_comparison'];
const C_PEER = call('get_peer_metrics', { codes: COMPANIES.map(({ code }) => code), metrics: peers.metrics.map(({ id }) => id) }, { peer: peers });

const figure = (value: number, asOf = '2025-12-31') => ({ value, asOf });
const metricTable = {
  asOf: END, unit: 'million',
  metrics: [
    { id: 'market_cap', label: 'Market capitalization', kind: 'amount' },
    { id: 'revenue', label: 'Revenue', kind: 'amount' },
    { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
    { id: 'gross_margin', label: 'Gross margin', kind: 'percent' },
    { id: 'roe', label: 'Return on equity', kind: 'percent' },
    { id: 'pe_ttm', label: 'P/E (TTM)', kind: 'ratio' },
  ],
  companies: peers.companies.slice(0, 4),
  cells: {
    market_cap: { HBLH: figure(152800, END), KWNE: figure(64300, END), PRLR: figure(38900, END), TMSQ: figure(11200, '2026-11-20') },
    revenue: { HBLH: figure(48210), KWNE: figure(22650), PRLR: figure(17480), TMSQ: figure(6930, '2025-06-30') },
    parent_net_income: { HBLH: figure(6742), KWNE: figure(1890), PRLR: figure(1520), TMSQ: figure(-210, '2025-06-30') },
    gross_margin: { HBLH: figure(39.29), KWNE: figure(31.4), PRLR: figure(22.8), TMSQ: null },
    roe: { HBLH: figure(14.2), KWNE: figure(9.8), PRLR: figure(11.6), TMSQ: figure(-2.4, '2025-06-30') },
    pe_ttm: { HBLH: figure(11.4, END), KWNE: figure(16.9, END), PRLR: figure(13.2, END), TMSQ: null },
  },
} satisfies FinanceSnapshotMap['metric_table'];
const C_TABLE = call('get_metric_table', { codes: ['HBLH', 'KWNE', 'PRLR', 'TMSQ'], metrics: metricTable.metrics.map(({ id }) => id) }, { table: metricTable });
const C_TTM = call('get_ttm_metrics', { codes: ['HBLH', 'KWNE', 'PRLR', 'TMSQ'] });

const actions = {
  asOf: END,
  subject: SUBJECT,
  events: [
    {
      date: '2026-12-12', type: 'dividend' as const, title: 'Interim dividend', terms: 'HK$0.42 per share; ex-date 2026-12-12, payable 2027-01-08',
      link: { label: 'Announcement on HKEXnews', url: 'https://www.hkexnews.hk/index.htm' },
    },
    { date: '2026-11-03', type: 'buyback' as const, title: 'On-market repurchase', terms: '2.1M shares at HK$37.10–38.25 over 6 sessions' },
    { date: '2026-08-21', type: 'dividend' as const, title: 'Final dividend FY2025', terms: 'HK$0.88 per share; paid 2026-09-18' },
    { date: '2026-06-15', type: 'bonus' as const, title: 'Bonus issue', terms: '1 new share for every 10 held' },
    { date: '2026-03-28', type: 'placing' as const, title: 'Top-up placing', terms: '120M shares at HK$31.60, 4.8% discount' },
  ],
};
const C_ACT = call('get_corporate_actions', { code: 'HBLH', since: '2026-01-01' }, actions);

const watchlist = {
  asOf: END,
  items: [
    { code: 'HBLH', name: 'Harbourline Holdings', changePercent: 2.31, series: spark(21, 38, 0.001), note: 'Interim dividend declared' },
    { code: 'KWNE', name: 'Kowloon Neon', changePercent: -1.84, series: spark(22, 22, -0.001), note: 'Q3 traffic below guidance' },
    { code: 'PRLR', name: 'Pearl River Logistics', changePercent: 0.42, series: spark(23, 14, 0.0003), note: 'New Shenzhen depot opens' },
    { code: 'TMSQ', name: 'Tamsui Quay', changePercent: -3.95, series: spark(24, 6.1, -0.002), note: 'Placing at a 6% discount' },
    { code: 'LNTU', name: 'Lantau Utilities', changePercent: 0, series: spark(25, 41, 0), note: 'No news' },
  ],
};
const C_WATCH = call('get_watchlist_changes', { watchlist: 'default', date: END }, watchlist);

const C_OPT = call('get_option_chain', { code: 'HBLH', expiry: '2026-12' }, { chain: { expiry: '2026-12-30', strikes: [] } });
const C_TMSQ = call('get_daily_bars', { ...BARS_INPUT, code: 'TMSQ' }, { error: 'trading_halted', since: '2026-11-20' });
const C_KWNE = call('get_financial_trend', { code: 'KWNE', years: 5 }, {
  trend: {
    asOf: '2026-03-30', subject: { code: 'KWNE', name: 'Kowloon Neon' }, currency: 'HKD',
    periods: [
      { periodEnd: '2021-12-31', revenue: 18400000000, parentNetIncome: 1210000000 },
      { periodEnd: '2022-12-31', revenue: 19950000000, parentNetIncome: 1460000000 },
      { periodEnd: '2023-12-31', revenue: 'n/a', parentNetIncome: 1720000000 },
      { periodEnd: '2024-12-31', revenue: 21800000000, parentNetIncome: null },
      { periodEnd: '2025-12-31', revenue: 22650000000, parentNetIncome: 1890000000 },
    ],
  },
});
const C_PRLR = call('get_financials', { code: 'PRLR', periods: ['FY2025', 'FY2024'] }, { code: 'PRLR', compare: { currency: 'HKD', unit: 'million', values: {} } });

/** The mock's live step: one more session, fetched by a new call. */
const NEXT = '2026-11-30';
const nextCloses = {
  ...closes, asOf: NEXT,
  points: [...closes.points, [NEXT, round(HBLH.at(-1)!.close * (1 + (rng(1000)() - 0.48) * 0.035))] as [string, number]],
};
const C_BARS_NEXT = call('get_daily_bars', { ...BARS_INPUT, end: NEXT }, { series: nextCloses });

function toolLog() {
  const tools = ['get_daily_bars', 'get_financials', 'get_peer_metrics', 'get_shareholders', 'get_corporate_actions', 'get_watchlist_changes'];
  const random = rng(99);
  return Array.from({ length: 12 }, (_, index) => ({
    time: `16:1${9 - Math.floor(index / 2)}:${String(59 - index * 4).padStart(2, '0')}`,
    tool: `findata.${tools[index % tools.length]}`,
    rows: Math.round(20 + random() * 240),
    ms: Math.round(240 + random() * 1300),
    cache: round(40 + random() * 55),
  }));
}

type Expected = Pick<HostItem, 'state'> & { page?: { shown: number; total: number } };
type Revision = { id: WidgetItemId; rev: number };
const firstRevision = (name: string): Revision => ({ id: `w${Number(name.slice(1))}`, rev: 1 });

function base(name: string, args: ModelArgs, expected: Expected = { state: 'ready' }, { id, rev } = firstRevision(name)): AcceptedFixture {
  return { name, args, item: { kind: 'widget', specVersion: 1, id, rev, component: args.component, props: args.props, snapshot: null, ...expected } as HostItem };
}

function finance(
  name: string, args: FinanceModelArgs, { payload }: DataCall, snapshot: FinanceSnapshotMap[FinanceModelArgs['component']],
  state: FinanceItem['state'] = 'ready', { id, rev } = firstRevision(name),
): AcceptedFixture {
  const source = { label: `findata · ${args.snapshotRef.tool}`, asOf: snapshot.asOf };
  return { name, args, payload, item: { kind: 'widget', specVersion: 1, id, rev, component: args.component, props: args.props, snapshot, state, source } as HostItem };
}

const dailyClose = { title: 'Daily close, nine months' };
const backfill = { title: 'Backfill', label: 'Backfilling five years of daily bars', value: 35, detail: 'Step 2 of 4' };

/** The 24 mock widgets that v1 accepts. */
export const GOLDEN: readonly AcceptedFixture[] = [
  finance('w01', {
    component: 'metric_compare',
    props: { title: 'FY2025 vs FY2024', metrics: ['revenue', 'parent_net_income', 'gross_margin'] },
    snapshotRef: at(C_COMPARE, '/compare'),
  }, C_COMPARE, compare),
  finance('w02', { component: 'statement_chart', props: { title: 'Statement lines, FY2025 vs FY2024' }, snapshotRef: at(C_STATEMENT, '/statement') }, C_STATEMENT, statement),
  finance('w03', { component: 'financial_trend', props: { title: 'Revenue and net income, five years' }, snapshotRef: at(C_TREND, '/trend') }, C_TREND, fiveYears),
  finance('w04', { component: 'price_trend', props: { title: 'Close, moving averages and volume' }, snapshotRef: at(C_BARS_TREND, '/trend') }, C_BARS_TREND, priceTrend),
  finance('w05', { component: 'price_chart', props: dailyClose, snapshotRef: at(C_BARS_SERIES, '/series') }, C_BARS_SERIES, closes),
  finance('w06', { component: 'relative_trend', props: { title: 'Change since the first session' }, snapshotRef: at(C_REL) }, C_REL, relativeTrend, 'degraded'),
  finance('w07', { component: 'shareholding', props: { title: 'Top five holders' }, snapshotRef: at(C_HOLD) }, C_HOLD, holders),
  finance('w08', { component: 'peer_comparison', props: { title: 'Peers: returns, valuation and yield' }, snapshotRef: at(C_PEER, '/peer') }, C_PEER, peers),
  finance('w09', { component: 'metric_table', props: { title: 'Peer metric table' }, snapshotRef: at(C_TABLE, '/table') }, C_TABLE, metricTable),
  finance('w11', { component: 'event_timeline', props: { title: 'Corporate actions, 2026' }, snapshotRef: at(C_ACT) }, C_ACT, actions),
  base('w12', {
    component: 'link',
    props: {
      title: 'Filings and sources',
      links: [
        { label: 'HKEXnews: listed company announcements', url: 'https://www.hkexnews.hk/index.htm' },
        { label: 'SEC EDGAR full-text search', url: 'https://www.sec.gov/edgar/search/' },
        { label: 'Company investor relations site', url: 'https://ir.harbourline.example/results' },
        { label: 'Dividend notice (insecure copy)', url: 'http://www.hkexnews.hk/notice' },
        { label: 'Open in app', url: 'javascript:alert(1)' },
      ],
    },
  }),
  base('w13', {
    component: 'text',
    props: {
      markdown: '**Coming up:** the interim dividend goes ex on 2026-12-12.\n\n- Buybacks continued through November.\n- The bonus issue shares were credited in July.\n\nAsk for the `event_timeline` in full with Expand. A link typed into text, like [HKEXnews](https://www.hkexnews.hk), stays plain text.',
    },
  }),
  finance('w14', { component: 'change_list', props: { title: 'Watchlist, 2026-11-27' }, snapshotRef: at(C_WATCH) }, C_WATCH, watchlist),
  base('w15', { component: 'list', props: { title: 'Alerts triggered today', items: [] } }, { state: 'empty' }),
  base('w16', {
    component: 'badge',
    props: {
      title: 'Session',
      items: [
        { label: 'HK market closed', variant: 'muted' }, { label: 'Quotes delayed 15 min', variant: 'warning' }, { label: 'Watchlist synced', variant: 'positive' },
      ],
    },
  }),
  base('w17', { component: 'status', props: { title: 'Data connection', label: 'findata server reachable', detail: 'Last check 2026-11-27 16:10 HKT', variant: 'positive' } }),
  base('w18', {
    component: 'confirm_action',
    props: {
      title: 'Watchlist',
      description: 'Removes Harbourline Holdings (HBLH) from your default watchlist and deletes its 2 price alerts.',
      action: {
        actionId: 'watchlist.remove', label: 'Remove HBLH', destructive: true,
        confirm: {
          title: 'Remove HBLH from your watchlist?', body: 'Its 2 price alerts are deleted too. This can’t be undone.',
          confirmLabel: 'Remove', cancelLabel: 'Keep',
        },
      },
    },
  }),
  base('w19', {
    component: 'form',
    props: {
      title: 'New price alert',
      fields: [
        {
          id: 'instrument', type: 'select', label: 'Instrument', required: true, default: 'HBLH',
          options: [
            { value: 'HBLH', label: 'HBLH · Harbourline Holdings' }, { value: 'KWNE', label: 'KWNE · Kowloon Neon' },
            { value: 'PRLR', label: 'PRLR · Pearl River Logistics' },
          ],
        },
        {
          id: 'condition', type: 'select', label: 'Condition', required: true,
          options: [
            { value: 'cross_above_ma20', label: 'Close crosses above MA20' }, { value: 'cross_below_ma20', label: 'Close crosses below MA20' },
            { value: 'move_5pct', label: 'Daily move beyond ±5%' },
          ],
        },
        {
          id: 'channel', type: 'select', label: 'Notify by', required: true, default: 'in_app',
          options: [{ value: 'in_app', label: 'In-app' }, { value: 'digest', label: 'Daily digest' }],
        },
        {
          id: 'weekends', type: 'select', label: 'Include weekend digests', default: 'no',
          options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }],
        },
      ],
      submit: { actionId: 'alert.create', label: 'Create alert' },
    },
  }),
  base('w20', {
    component: 'choice',
    props: {
      title: 'Report frequency', prompt: 'How often should the report arrive?', mode: 'single',
      options: [
        { id: 'weekly_mon', label: 'Weekly, Monday morning' }, { id: 'weekly_fri', label: 'Weekly, Friday after the close' },
        { id: 'monthly', label: 'Monthly, first trading day' },
      ],
      submit: { actionId: 'report.frequency', label: 'Set frequency' },
    },
  }),
  base('w21', {
    component: 'choice',
    props: {
      title: 'Report sections', prompt: 'Pick the sections to include.', mode: 'multi',
      options: [
        { id: 'price', label: 'Price trend' }, { id: 'peers', label: 'Peer comparison' }, { id: 'actions', label: 'Corporate actions' },
        { id: 'holders', label: 'Shareholding' }, { id: 'watchlist', label: 'Watchlist changes' },
      ],
      submit: { actionId: 'report.sections', label: 'Save sections' },
    },
  }),
  base('w22', { component: 'progress', props: backfill }),
  base('w24', {
    component: 'metric_tiles',
    props: {
      title: 'This research session',
      tiles: [
        { label: 'Tool calls', value: '14', delta: { value: 3, unit: 'abs', direction: 'up', sentiment: 'neutral' }, vs: 'vs yesterday' },
        { label: 'Median tool latency', value: '820 ms', delta: { value: -12, unit: 'percent', direction: 'down', sentiment: 'positive' }, vs: 'vs last week' },
        { label: 'Cache hit rate', value: '72%', delta: { value: -4, unit: 'pp', direction: 'down', sentiment: 'negative' }, vs: 'vs last week' },
        { label: 'Widgets rendered', value: '31' },
      ],
    },
  }),
  base('w25', {
    component: 'key_value',
    props: {
      title: 'Alert defaults',
      rows: [
        { label: 'Quiet hours', value: '22:00–08:00 HKT' }, { label: 'Max alerts per day', value: 5 },
        { label: 'Digest time', value: '18:00 HKT' }, { label: 'Status', value: 'Active' },
      ],
    },
  }),
  base('w26', {
    component: 'table',
    props: {
      title: 'Tool-call log',
      columns: [
        { key: 'time', label: 'Time', type: 'text' }, { key: 'tool', label: 'Tool', type: 'text' }, { key: 'rows', label: 'Rows', type: 'number' },
        { key: 'ms', label: 'Latency (ms)', type: 'number' }, { key: 'cache', label: 'Cache hit', type: 'percent' },
      ],
      rows: toolLog(),
      total: 1284,
    },
  }, { state: 'partial', page: { shown: 12, total: 1284 } }),
];

/** The mock's in-place updates (O5). The Host has checked the target and passes its id and the next rev. */
export const LIVE_UPDATES: readonly AcceptedFixture[] = [
  finance('w05 rev 2', { component: 'price_chart', props: dailyClose, snapshotRef: at(C_BARS_NEXT, '/series'), replaces: 'w5' },
    C_BARS_NEXT, nextCloses, 'ready', { id: 'w5', rev: 2 }),
  base('w22 rev 2', { component: 'progress', props: { ...backfill, value: 60 }, replaces: 'w22' }, { state: 'ready' }, { id: 'w22', rev: 2 }),
];

const gappedYears = { ...fiveYears, periods: [{ periodEnd: '2021-12-31', revenue: 36120000000, parentNetIncome: null }] };

/** Headline figures of HBLH on the last close (ADR-056 D15). */
export const kpis = {
  asOf: END,
  subject: SUBJECT,
  currency: 'HKD',
  unit: 'hundred_million',
  items: [
    { id: 'close', label: 'Last close', kind: 'per_share', value: 41.85, change: { value: 1.23, unit: 'percent', vs: 'Previous close' } },
    { id: 'market_cap', label: 'Market cap', kind: 'amount', value: 1245.6, change: { value: -12.4, unit: 'abs', vs: '2026-10-31' } },
    { id: 'pe_ttm', label: 'P/E (TTM)', kind: 'ratio', value: 14.2 },
    { id: 'dividend_yield', label: 'Dividend yield', kind: 'percent', value: 4.6, change: { value: 0.3, unit: 'pp', vs: 'FY2024' } },
    { id: 'roe', label: 'ROE', kind: 'percent', value: null },
  ],
} satisfies FinanceSnapshotMap['kpi_strip'];
const C_KPI = call('get_quote_summary', { code: 'HBLH' }, { summary: kpis });

/** DCF value per share by WACC and terminal growth, against the last close (ADR-056 D15). */
export const sensitivity = {
  asOf: END,
  subject: SUBJECT,
  currency: 'HKD',
  metric: { label: 'DCF value per share', kind: 'per_share' },
  rows: { label: 'WACC', kind: 'percent', values: [7, 7.5, 8, 8.5, 9] },
  columns: { label: 'Terminal growth', kind: 'percent', values: [1.5, 2, 2.5, 3] },
  values: [
    [51.2, 54.6, 58.7, 63.8],
    [46.9, 49.7, 53.1, 57.2],
    [43.2, 45.5, 48.3, 51.6],
    [40.0, 41.9, 44.2, 46.9],
    [37.2, 38.8, null, 42.8],
  ],
  base: { row: 2, column: 1 },
  reference: { label: 'Last close', value: 41.85 },
} satisfies FinanceSnapshotMap['valuation_sensitivity'];
const C_SENSITIVITY = call('get_valuation', { code: 'HBLH', model: 'dcf' }, { sensitivity });

const compareArgs = {
  component: 'metric_compare', props: { metrics: ['revenue', 'parent_net_income'] }, snapshotRef: at(C_COMPARE),
} satisfies FinanceModelArgs;
const statementArgs = { component: 'statement_chart', props: {}, snapshotRef: at(C_STATEMENT) } satisfies FinanceModelArgs;
const trendArgs = { component: 'price_trend', props: {}, snapshotRef: at(C_BARS_TREND) } satisfies FinanceModelArgs;
const relativeArgs = { component: 'relative_trend', props: {}, snapshotRef: at(C_REL) } satisfies FinanceModelArgs;
const peerArgs = { component: 'peer_comparison', props: {}, snapshotRef: at(C_PEER) } satisfies FinanceModelArgs;
const tableArgs = { component: 'metric_table', props: {}, snapshotRef: at(C_TABLE) } satisfies FinanceModelArgs;
const eventArgs = { component: 'event_timeline', props: {}, snapshotRef: at(C_ACT) } satisfies FinanceModelArgs;
const changeArgs = { component: 'change_list', props: {}, snapshotRef: at(C_WATCH) } satisfies FinanceModelArgs;

const kpiArgs = { component: 'kpi_strip', props: { title: 'HBLH at a glance' }, snapshotRef: at(C_KPI, '/summary') } satisfies FinanceModelArgs;
const sensitivityArgs = {
  component: 'valuation_sensitivity', props: { title: 'DCF sensitivity' }, snapshotRef: at(C_SENSITIVITY, '/sensitivity'),
} satisfies FinanceModelArgs;

export const CHANGE_LIST_BYTE_ARGS = { ...changeArgs, snapshotRef: at(C_WATCH, '/watchlist') } satisfies FinanceModelArgs;

/** Pad valid notes so the single ASCII snapshot fits exactly into the test's tool result event. */
export function changeListSnapshotOfSize(bytes: number): FinanceSnapshotMap['change_list'] {
  const snapshot = {
    asOf: END,
    items: Array.from({ length: 48 }, (_, row) => ({
      code: `W${row + 1}`, name: `Company ${row + 1}`, changePercent: 1.25,
      series: Array.from({ length: FIN_UI_LIMITS.SERIES_POINTS }, (_, point) => 1000 + row + point), note: '',
    })),
  };
  let remaining = bytes - JSON.stringify(snapshot).length;
  for (const item of snapshot.items) {
    const characters = Math.min(remaining, FIN_UI_LIMITS.FINANCE_DETAIL_CHARS);
    item.note = 'x'.repeat(characters);
    remaining -= characters;
  }
  if (remaining !== 0) throw new Error('The requested fixture size exceeds its note budget');
  return snapshot;
}

const newReportMetrics = [
  { id: 'ebitda', label: 'EBITDA', kind: 'amount' as const },
  { id: 'headcount', label: 'Headcount', kind: 'count' as const },
  ...Array.from({ length: 63 }, (_, index) => ({ id: `metric_${index}`, label: `Metric ${index}`, kind: 'count' as const })),
];
const singlePeriod = {
  ...compare, previous: null, metrics: newReportMetrics,
  values: Object.fromEntries(newReportMetrics.map(({ id }, index) => [id, { current: index + 1, previous: null }])),
} satisfies FinanceSnapshotMap['metric_compare'];

const priceGap = (field: 'open' | 'high' | 'low' | 'volume'): FinanceSnapshotMap['price_trend'] => ({
  ...priceTrend,
  bars: [{ ...priceTrend.bars[0]!, [field]: null }, ...priceTrend.bars.slice(1)],
});

const sixSeries = {
  asOf: END,
  dates: relativeTrend.dates.slice(0, 2),
  series: Array.from({ length: 6 }, (_, index) => ({
    name: index === 5 ? 'Benchmark' : `Subject ${index + 1}`,
    role: index === 5 ? 'benchmark' as const : 'subject' as const,
    values: [100, 100 + index],
  })),
} satisfies FinanceSnapshotMap['relative_trend'];

const perShare = {
  asOf: END, subject: 'HBLH',
  metrics: [{ id: 'earnings_per_share', label: 'Earnings per share', kind: 'per_share' }],
  companies: [peers.companies[0]!],
  values: { earnings_per_share: { HBLH: 1.23 } },
} satisfies FinanceSnapshotMap['peer_comparison'];
const mixedAmounts = {
  asOf: END, unit: metricTable.unit,
  metrics: [metricTable.metrics[0]!],
  companies: [peers.companies[0]!, { ...peers.companies[3]!, currency: 'TWD' }],
};
const marketCap = metricTable.cells.market_cap;
const mixedPeers = {
  ...mixedAmounts, subject: 'HBLH', values: { market_cap: { HBLH: marketCap.HBLH.value, TMSQ: marketCap.TMSQ.value } },
} satisfies FinanceSnapshotMap['peer_comparison'];
const mixedTable = {
  ...mixedAmounts, cells: { market_cap: { HBLH: marketCap.HBLH, TMSQ: marketCap.TMSQ } },
} satisfies FinanceSnapshotMap['metric_table'];

const eventKinds = {
  asOf: END,
  subject: SUBJECT,
  events: [
    { date: '2026-11-20', type: 'consolidation', title: 'Share consolidation', terms: 'x'.repeat(240) },
    { date: '2026-10-12', type: 'announcement', title: 'Company announcement' },
    { date: '2026-08-26', type: 'other', title: 'Other corporate action' },
  ],
} satisfies FinanceSnapshotMap['event_timeline'];
const withoutSparkline = {
  asOf: END,
  items: [{ code: 'HBLH', name: 'Harbourline Holdings', changePercent: null, series: [], note: 'x'.repeat(240) }],
} satisfies FinanceSnapshotMap['change_list'];

function fromSnapshot(
  name: string, args: FinanceModelArgs, snapshot: FinanceSnapshotMap[FinanceModelArgs['component']],
  id: WidgetItemId, state: FinanceItem['state'] = 'ready',
): AcceptedFixture {
  return finance(name, args, { ref: args.snapshotRef, payload: snapshot }, snapshot, state, { id, rev: 1 });
}

/** Accepted cases that the mock lacks. */
export const ADDED: readonly AcceptedFixture[] = [
  base('tabs within the depth limit', {
    component: 'tabs',
    props: {
      title: 'Weekly report preview',
      tabs: [
        {
          label: 'Summary',
          blocks: [
            { component: 'status', props: { label: 'In-app card, 2 sections', variant: 'positive' } },
            { component: 'progress', props: { label: 'Building the first issue', value: 40 } },
          ],
        },
        { label: 'Notes', blocks: [{ component: 'text', props: { markdown: 'The report reuses the widgets in this chat.' } }] },
      ],
    },
  }, undefined, { id: 'w32', rev: 1 }),
  base('partial wins over empty', {
    component: 'table', props: { columns: [{ key: 'issue', label: 'Issue', type: 'text' }], rows: [], total: 51 },
  }, { state: 'partial', page: { shown: 0, total: 51 } }, { id: 'w33', rev: 1 }),
  base('a table without rows', {
    component: 'table', props: { columns: [{ key: 'issue', label: 'Issue', type: 'text' }], rows: [], total: 0 },
  }, { state: 'empty' }, { id: 'w34', rev: 1 }),
  ...([
    ['shareholding', C_HOLD, { ...holders, holders: [] }],
    ['event_timeline', C_ACT, { ...actions, events: [] }],
    ['change_list', C_WATCH, { ...watchlist, items: [] }],
  ] satisfies [
    'shareholding' | 'event_timeline' | 'change_list', DataCall, FinanceSnapshotMap['shareholding' | 'event_timeline' | 'change_list'],
  ][]).map(([component, { ref }, snapshot]) =>
    finance(`${component} without rows`, { component, props: {}, snapshotRef: ref }, { ref, payload: snapshot }, snapshot, 'empty', { id: 'w35', rev: 1 })),
  finance('financial_trend with a gap', { component: 'financial_trend', props: {}, snapshotRef: at(C_TREND) },
    { ref: C_TREND.ref, payload: gappedYears }, gappedYears, 'degraded', { id: 'w36', rev: 1 }),
  ...(['open', 'high', 'low', 'volume'] as const).map((field, index) =>
    fromSnapshot(`price without ${field}`, trendArgs, priceGap(field), `w${37 + index}`, 'degraded')),
  fromSnapshot('new metrics in a single period', { ...compareArgs, props: { metrics: ['ebitda', 'headcount'] } }, singlePeriod, 'w41'),
  fromSnapshot('peers without currency', peerArgs, { ...peers, companies: COMPANIES }, 'w42'),
  fromSnapshot('per-share values without a unit', peerArgs, perShare, 'w43'),
  fromSnapshot('mixed currencies in a table', tableArgs, mixedTable, 'w44'),
  fromSnapshot('six relative series', relativeArgs, sixSeries, 'w45'),
  fromSnapshot('new event types and optional terms', eventArgs, eventKinds, 'w46'),
  fromSnapshot('watchlist row without a sparkline', changeArgs, withoutSparkline, 'w47'),
  fromSnapshot('same date with distinct period types', statementArgs, {
    ...statement,
    periods: [statement.periods[0]!, { ...statement.periods[1]!, periodEnd: FY2025.periodEnd, periodType: 'H1' }],
  }, 'w48'),
  // ADR-061 D5: the Bot picks the chart's indicators in props; the snapshot stays OHLCV.
  fromSnapshot('price_trend with bollinger and macd', { ...trendArgs, props: { overlay: 'boll', indicator: 'macd' } }, priceTrend, 'w49'),
  finance('key figures', kpiArgs, C_KPI, kpis, 'ready', { id: 'w60', rev: 1 }),
  finance('valuation sensitivity', sensitivityArgs, C_SENSITIVITY, sensitivity, 'ready', { id: 'w61', rev: 1 }),
  fromSnapshot('two key figures without a currency', { ...kpiArgs, snapshotRef: at(C_KPI) }, {
    asOf: END, subject: SUBJECT, items: [{ id: 'holders', label: 'Holders', kind: 'count', value: 18_204 }, { id: 'turnover', label: 'Turnover', kind: 'days', value: 2.4 }],
  }, 'w62'),
  fromSnapshot('a sensitivity grid without a base or reference', { ...sensitivityArgs, snapshotRef: at(C_SENSITIVITY) }, {
    asOf: END,
    subject: SUBJECT,
    metric: { label: 'Implied EV/EBITDA', kind: 'ratio' },
    rows: { label: 'Exit multiple', kind: 'ratio', values: [8, 10] },
    columns: { label: 'Margin', kind: 'percent', values: [18, 20, 22] },
    values: [[6.1, 6.8, 7.4], [7.6, 8.4, 9.2]],
  }, 'w63'),
  fromSnapshot('trailing and nine-month comparison in trillions', compareArgs, {
    ...compare,
    unit: 'trillion',
    current: { periodEnd: '2025-09-30', periodType: 'TTM' },
    previous: { periodEnd: '2025-09-30', periodType: '9M' },
    values: {
      revenue: { current: 1.5, previous: 1.1 },
      parent_net_income: { current: 0.24, previous: 0.18 },
      gross_margin: { current: 39.29, previous: 37.93 },
      operating_cash_flow: { current: 0.31, previous: 0.25 },
    },
  }, 'w64'),
];

function invalidSnapshot(name: string, args: FinanceModelArgs, payload: unknown, ...pointers: string[]): RefusedFixture {
  return { name, args: { ...args }, payload, error: 'SNAPSHOT_INVALID', pointers };
}

/** Mock and edge cases refused by the spec itself. */
export const REFUSED: readonly RefusedFixture[] = [
  {
    name: 'w23',
    args: {
      component: 'tabs',
      props: {
        title: 'Weekly report preview',
        tabs: [
          {
            label: 'Summary',
            blocks: [
              {
                component: 'key_value',
                props: { rows: [{ label: 'Recipient', value: 'You' }, { label: 'Format', value: 'In-app card' }, { label: 'Sections', value: 'Price trend, Corporate actions' }] },
              },
              { component: 'progress', props: { label: 'Building the first issue', value: 40 } },
            ],
          },
          {
            label: 'Schedule',
            blocks: [{
              component: 'table',
              props: {
                columns: [{ key: 'issue', label: 'Issue', type: 'text' }, { key: 'date', label: 'Send date', type: 'date' }],
                rows: [{ issue: '#1', date: '2026-11-30' }, { issue: '#2', date: '2026-12-07' }, { issue: '#3', date: '2026-12-14' }],
              },
            }],
          },
          {
            label: 'Notes',
            blocks: [{
              component: 'text',
              props: { markdown: 'The report reuses the widgets in this chat.\n\n- Figures come from **findata** only.\n- Nothing leaves the app.' },
            }],
          },
        ],
      },
    },
    error: 'WIDGET_INVALID',
    pointers: ['/props/tabs/0/blocks/0/props/rows/0'],
  },
  {
    name: 'w27',
    args: { component: 'options_chain', props: { title: 'Option chain, December', code: 'HBLH' }, snapshotRef: at(C_OPT, '/chain') },
    error: 'WIDGET_UNKNOWN_COMPONENT',
    pointers: ['/component'],
  },
  {
    name: 'w28',
    args: {
      specVersion: 2, component: 'price_chart', props: { title: 'Close with event markers', markers: 'corporate_actions' },
      snapshotRef: at(C_BARS_SERIES, '/series'),
    },
    error: 'WIDGET_INVALID',
    pointers: ['/specVersion', '/props/markers'],
  },
  {
    name: 'w29',
    args: { component: 'price_chart', props: { title: 'Daily close' }, snapshotRef: at(C_TMSQ, '/series') },
    payload: C_TMSQ.payload,
    error: 'SNAPSHOT_INVALID',
    pointers: ['/series'],
  },
  {
    name: 'w30',
    args: { component: 'financial_trend', props: { title: 'Revenue and net income, five years' }, snapshotRef: at(C_KWNE, '/trend') },
    payload: C_KWNE.payload,
    error: 'SNAPSHOT_INVALID',
    pointers: ['/trend/periods/2/revenue'],
  },
  {
    name: 'w31',
    args: { component: 'statement_chart', props: { title: 'Statement lines, FY2025 vs FY2024' }, snapshotRef: at(C_PRLR, '/statement') },
    payload: C_PRLR.payload,
    error: 'SNAPSHOT_INVALID',
    pointers: ['/statement'],
  },
  invalidSnapshot('duplicate declared metric', compareArgs, { ...compare, metrics: [...compare.metrics, compare.metrics[0]!] }, '/metrics/4/id'),
  invalidSnapshot('empty metric label', compareArgs, {
    ...compare, metrics: [{ ...compare.metrics[0]!, label: '' }, ...compare.metrics.slice(1)],
  }, '/metrics/0/label'),
  invalidSnapshot('metric label of 121 characters', compareArgs, {
    ...compare, metrics: [{ ...compare.metrics[0]!, label: 'x'.repeat(121) }, ...compare.metrics.slice(1)],
  }, '/metrics/0/label'),
  invalidSnapshot('missing metric kind', compareArgs, {
    ...compare, metrics: [{ id: 'revenue', label: 'Revenue' }, ...compare.metrics.slice(1)],
  }, '/metrics/0/kind'),
  invalidSnapshot('unknown metric kind', compareArgs, {
    ...compare, metrics: [{ ...compare.metrics[0]!, kind: 'currency' }, ...compare.metrics.slice(1)],
  }, '/metrics/0/kind'),
  invalidSnapshot('missing value for an unselected metric', compareArgs, {
    ...compare,
    values: {
      revenue: compare.values.revenue, parent_net_income: compare.values.parent_net_income, gross_margin: compare.values.gross_margin,
    },
  }, '/values/operating_cash_flow'),
  invalidSnapshot('extra comparison value', compareArgs, {
    ...compare, values: { ...compare.values, ebitda: { current: 1, previous: null } },
  }, '/values/ebitda'),
  invalidSnapshot('comparison value without a prior period', compareArgs, {
    ...compare, previous: null,
    values: Object.fromEntries(Object.entries(compare.values).map(([id, value]) => [id, id === 'revenue' ? value : { ...value, previous: null }])),
  }, '/values/revenue/previous'),
  invalidSnapshot('repeated comparison period', compareArgs, { ...compare, previous: compare.current }, '/previous'),
  invalidSnapshot('repeated statement period', statementArgs, { ...statement, periods: [statement.periods[0], statement.periods[0]] }, '/periods/1'),
  invalidSnapshot('ratios as a statement', statementArgs, { ...statement, reportKind: 'ratios' }, '/reportKind'),
  invalidSnapshot('null close', trendArgs, {
    ...priceTrend, bars: [{ ...priceTrend.bars[0]!, close: null }, ...priceTrend.bars.slice(1)],
  }, '/bars/0/close'),
  invalidSnapshot('per-share values without company currency', peerArgs, { ...perShare, companies: COMPANIES.slice(0, 1) }, '/companies/0/currency'),
  invalidSnapshot('amounts without a company currency', tableArgs, { ...mixedTable, companies: [mixedTable.companies[0], COMPANIES[3]] }, '/companies/1/currency'),
  invalidSnapshot('amounts without a unit', peerArgs, {
    asOf: mixedPeers.asOf, subject: mixedPeers.subject, metrics: mixedPeers.metrics,
    companies: [mixedPeers.companies[0], peers.companies[3]], values: mixedPeers.values,
  }, '/unit'),
  invalidSnapshot('mixed currencies in a peer chart', peerArgs, mixedPeers, '/companies/1/currency'),
  invalidSnapshot('seven relative series', relativeArgs, {
    ...sixSeries, series: [...sixSeries.series, { name: 'Extra subject', role: 'subject', values: [100, 100] }],
  }, '/series'),
  invalidSnapshot('terms of 241 characters', eventArgs, {
    ...eventKinds, events: [{ ...eventKinds.events[0], terms: 'x'.repeat(241) }],
  }, '/events/0/terms'),
  invalidSnapshot('one sparkline point', changeArgs, {
    ...withoutSparkline, items: [{ ...withoutSparkline.items[0], series: [1] }],
  }, '/items/0/series'),
  invalidSnapshot('note of 241 characters', changeArgs, {
    ...withoutSparkline, items: [{ ...withoutSparkline.items[0], note: 'x'.repeat(241) }],
  }, '/items/0/note'),
  ...((args: FinanceModelArgs) => [
    invalidSnapshot('one key figure', args, { ...kpis, items: [kpis.items[0]] }, '/items'),
    invalidSnapshot('duplicate key figure id', args, { ...kpis, items: [kpis.items[0], kpis.items[0]] }, '/items/1/id'),
    invalidSnapshot('an amount key figure without a unit', args, { ...kpis, unit: undefined }, '/unit'),
    invalidSnapshot('a per-share key figure without a currency', args, { ...kpis, currency: undefined }, '/currency'),
    invalidSnapshot('a pp change of a price', args, {
      ...kpis, items: [{ ...kpis.items[0], change: { value: 1, unit: 'pp' } }, kpis.items[1]],
    }, '/items/0/change/unit'),
  ])({ ...kpiArgs, snapshotRef: at(C_KPI) }),
  ...((args: FinanceModelArgs) => [
    invalidSnapshot('a grid with a row too few', args, { ...sensitivity, values: sensitivity.values.slice(1) }, '/values'),
    invalidSnapshot('a grid row with a cell too few', args, {
      ...sensitivity, values: [sensitivity.values[0]!.slice(1), ...sensitivity.values.slice(1)],
    }, '/values/0'),
    invalidSnapshot('a base outside the grid', args, { ...sensitivity, base: { row: 5, column: 0 } }, '/base/row'),
    invalidSnapshot('a repeated axis value', args, {
      ...sensitivity, columns: { ...sensitivity.columns, values: [1.5, 1.5, 2.5, 3] },
    }, '/columns/values/1'),
    invalidSnapshot('an amount axis', args, { ...sensitivity, rows: { ...sensitivity.rows, kind: 'amount' } }, '/rows/kind'),
  ])({ ...sensitivityArgs, snapshotRef: at(C_SENSITIVITY) }),
];

const newPriceChart: ModelArgs = { component: 'price_chart', props: { title: 'Daily close' }, snapshotRef: at(C_BARS_SERIES, '/series') };

/** Valid calls that only Host state refuses; w10 and the `w99` target are the mock's. */
export const HOST_REFUSED: readonly HostFixture[] = [
  {
    name: 'w10',
    args: { component: 'metric_table', props: { title: 'Trailing-twelve-month metrics' }, snapshotRef: at(C_TTM) },
    situation: 'no result within the wait',
    error: 'SNAPSHOT_REF_UNRESOLVED',
  },
  {
    name: 'a call of an earlier task',
    args: { component: 'price_chart', props: { title: 'Close with event markers' }, snapshotRef: at(C_BARS_SERIES, '/series') },
    situation: 'called only in an earlier task',
    error: 'SNAPSHOT_REF_UNRESOLVED',
  },
  { name: 'two calls with the same input', args: newPriceChart, situation: 'called twice with the same input', error: 'SNAPSHOT_REF_AMBIGUOUS' },
  { name: 'an evicted activity tail', args: newPriceChart, situation: 'observation index overflowed', error: 'SNAPSHOT_REF_UNAVAILABLE' },
  {
    name: 'w29 with an error result',
    args: { component: 'price_chart', props: { title: 'Daily close' }, snapshotRef: at(C_TMSQ, '/series') },
    situation: 'result is an error',
    error: 'SNAPSHOT_REF_UNAVAILABLE',
  },
  { name: 'a call after cancel or End', args: newPriceChart, situation: 'task cancelled or ended', error: 'WIDGET_TASK_INACTIVE' },
  { name: 'the ninth widget of a turn', args: { component: 'progress', props: backfill }, situation: 'eight widgets in this turn', error: 'WIDGET_TURN_LIMIT' },
  { name: 'rev 101', args: { component: 'progress', props: backfill, replaces: 'w22' }, situation: 'target at rev 100', error: 'WIDGET_TURN_LIMIT' },
  { name: 'a missing replaces target', args: { ...newPriceChart, replaces: 'w99' }, situation: 'no replaces target', error: 'WIDGET_NOT_FOUND' },
];
