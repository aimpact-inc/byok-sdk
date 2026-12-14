/**
 * The canned finance data of the report checks (ADR-056 D14.4). Every company, code and figure here is fictional and
 * deterministic: the checks measure how real models use `render_widget` and `compose_report`, not market data. Each
 * data tool answers `{ dataset, snapshot }`, where `snapshot` is a finance widget snapshot (`FINANCE_SNAPSHOTS`) that
 * `render_widget` pins through `snapshotRef` with the pointer `/snapshot` (ADR-053 D5, O4: the Host copies, never maps).
 *
 * Plain Node loads this file in the data MCP child, so it uses only erasable TypeScript and imports types only.
 */
import type { FinanceSnapshotMap } from '../../src/host/genui/finance-assembly.ts';

/** The toolset id and its one server name. */
export const FIXTURE_TOOLSET_ID = 'report-fixture-data';
/** Stated in every result and every tool description, so no reader takes these figures for market data. */
export const FIXTURE_DATASET = 'report-checks fixture: fictional companies and figures, not market data';
export const SNAPSHOT_POINTER = '/snapshot';

const END = '2026-11-27';
const FILED = '2026-03-27';
const REGISTER = '2026-09-30';
const SESSIONS = 60;
const DAY_MS = 86_400_000;

const round = (value: number, places = 2): number => Math.round(value * 10 ** places) / 10 ** places;
/** Year-on-year change in percent, as the fixture provider reports it. */
const growth = (current: number, previous: number): number => round((current / previous - 1) * 100);

/** The last `length` weekdays up to `end`, oldest first. */
function weekdays(end: string, length: number): string[] {
  const days: string[] = [];
  for (let day = new Date(`${end}T00:00:00Z`); days.length < length; day = new Date(day.getTime() - DAY_MS)) {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) days.push(day.toISOString().slice(0, 10));
  }
  return days.reverse();
}

/** A smooth deterministic close series: a drift and two waves, two decimals. */
function closes(start: number, drift: number, phase: number): number[] {
  return Array.from({ length: SESSIONS }, (_, index) =>
    round(start * (1 + drift * index + 0.045 * Math.sin((index + phase) / 6) + 0.015 * Math.sin((index + phase) / 2.3))));
}

interface Statement {
  readonly revenue: number;
  readonly grossProfit: number;
  readonly operatingProfit: number;
  readonly netIncome: number;
  readonly operatingCashFlow: number;
}

interface Company {
  readonly code: string;
  readonly name: string;
  /** HKD million. */
  readonly fy2025: Statement;
  readonly fy2024: Statement;
  /** HKD million, FY2021 to FY2025. */
  readonly revenueHistory: readonly [number, number, number, number, number];
  readonly netIncomeHistory: readonly [number, number, number, number, number];
  readonly marketCap: number;
  readonly roe: number;
  readonly pe: number;
  readonly price: { readonly start: number; readonly drift: number; readonly phase: number };
  readonly holders: readonly { readonly name: string; readonly heldPercent: number; readonly heldShares: number }[];
  readonly totalHolders: number;
  readonly freeFloatPercent: number;
  readonly events: FinanceSnapshotMap['event_timeline']['events'];
}

const statement = (revenue: number, grossProfit: number, operatingProfit: number, netIncome: number, operatingCashFlow: number): Statement =>
  ({ revenue, grossProfit, operatingProfit, netIncome, operatingCashFlow });

/** Subjects of the scenarios: HBLH, KWNE and PRLR. LNTU appears only as a peer. */
export const FIXTURE_COMPANIES: readonly Company[] = [
  {
    code: 'HBLH.FIX', name: 'Harbourline Holdings (fixture)',
    fy2025: statement(48210, 18940, 9815, 6742, 8904), fy2024: statement(44875, 17020, 8640, 6105, 9310),
    revenueHistory: [36120, 39480, 41950, 44875, 48210], netIncomeHistory: [3980, -1240, 4870, 6105, 6742],
    marketCap: 152800, roe: 14.2, pe: 11.4, price: { start: 33.2, drift: 0.0021, phase: 1 },
    holders: [
      { name: 'Harbour Family Trust (fixture)', heldPercent: 32.15, heldShares: 1286000000 },
      { name: 'Pacific Crest Capital (fixture)', heldPercent: 8.42, heldShares: 336800000 },
      { name: 'Lantern Asset Management (fixture)', heldPercent: 5.1, heldShares: 204000000 },
      { name: 'Northgate Pension Fund (fixture)', heldPercent: 3.86, heldShares: 154400000 },
    ],
    totalHolders: 18642, freeFloatPercent: 47.8,
    events: [
      { date: '2026-11-03', type: 'buyback', title: 'On-market repurchase', terms: '2.1M shares over 6 sessions' },
      { date: '2026-08-21', type: 'dividend', title: 'Final dividend FY2025', terms: 'HK$0.88 per share' },
      { date: '2026-03-28', type: 'announcement', title: 'FY2025 annual results' },
    ],
  },
  {
    code: 'KWNE.FIX', name: 'Kowloon Neon (fixture)',
    fy2025: statement(22650, 7112, 2830, 1890, 2410), fy2024: statement(21800, 6758, 2615, 1735, 2290),
    revenueHistory: [18400, 19950, 20870, 21800, 22650], netIncomeHistory: [1210, 1460, 1720, 1735, 1890],
    marketCap: 64300, roe: 9.8, pe: 16.9, price: { start: 21.5, drift: -0.0004, phase: 4 },
    holders: [
      { name: 'Neon Founders Holdings (fixture)', heldPercent: 41.3, heldShares: 826000000 },
      { name: 'Victoria Peak Partners (fixture)', heldPercent: 6.75, heldShares: 135000000 },
      { name: 'Kestrel Investments (fixture)', heldPercent: 4.02, heldShares: 80400000 },
    ],
    totalHolders: 9310, freeFloatPercent: 52.7,
    events: [
      { date: '2026-09-12', type: 'dividend', title: 'Interim dividend', terms: 'HK$0.21 per share' },
      { date: '2026-06-15', type: 'placing', title: 'Top-up placing', terms: '60M new shares' },
    ],
  },
  {
    code: 'PRLR.FIX', name: 'Pearl River Logistics (fixture)',
    fy2025: statement(17480, 3985, 2105, 1520, 1930), fy2024: statement(16210, 3631, 1890, 1388, 1702),
    revenueHistory: [13900, 14870, 15420, 16210, 17480], netIncomeHistory: [980, 1105, 1240, 1388, 1520],
    marketCap: 38900, roe: 11.6, pe: 13.2, price: { start: 14.1, drift: 0.0012, phase: 7 },
    holders: [
      { name: 'Delta Freight Group (fixture)', heldPercent: 28.4, heldShares: 568000000 },
      { name: 'Lantern Asset Management (fixture)', heldPercent: 7.2, heldShares: 144000000 },
    ],
    totalHolders: 6120, freeFloatPercent: 61.3,
    events: [
      { date: '2026-10-08', type: 'announcement', title: 'New Shenzhen depot opens' },
      { date: '2026-08-28', type: 'dividend', title: 'Final dividend FY2025', terms: 'HK$0.35 per share' },
    ],
  },
  {
    code: 'LNTU.FIX', name: 'Lantau Utilities (fixture)',
    fy2025: statement(9840, 4054, 1980, 1310, 2650), fy2024: statement(9544, 3912, 1905, 1262, 2580),
    revenueHistory: [8610, 8920, 9230, 9544, 9840], netIncomeHistory: [1120, 1165, 1201, 1262, 1310],
    marketCap: 41200, roe: 8.1, pe: 18.6, price: { start: 41, drift: 0.0002, phase: 10 },
    holders: [{ name: 'Lantau Holdings (fixture)', heldPercent: 51, heldShares: 1020000000 }],
    totalHolders: 4310, freeFloatPercent: 44.5,
    events: [{ date: '2026-09-05', type: 'dividend', title: 'Interim dividend', terms: 'HK$0.64 per share' }],
  },
];

export const FIXTURE_CODES = FIXTURE_COMPANIES.map(({ code }) => code);
const byCode = new Map(FIXTURE_COMPANIES.map(company => [company.code, company]));
const FY2025 = { periodEnd: '2025-12-31', periodType: 'FY' } as const;
const FY2024 = { periodEnd: '2024-12-31', periodType: 'FY' } as const;
const BENCHMARK = { name: 'FIX Composite (fixture)', price: { start: 24100, drift: 0.0003, phase: 2 } };
/** The security a single-subject snapshot is about, as the data tool returns it (ADR-068 D3.5). */
const subjectOf = (c: Company) => ({ code: c.code, name: c.name });

const financialSummary = (c: Company): FinanceSnapshotMap['metric_compare'] => ({
  asOf: FILED, subject: subjectOf(c), currency: 'HKD', unit: 'million', reportKind: 'income_statement', current: FY2025, previous: FY2024,
  metrics: [
    { id: 'revenue', label: 'Revenue', kind: 'amount' },
    { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
    { id: 'gross_margin', label: 'Gross margin', kind: 'percent' },
    { id: 'operating_cash_flow', label: 'Operating cash flow', kind: 'amount' },
    { id: 'revenue_growth_yoy', label: 'Revenue growth, year on year', kind: 'percent' },
    { id: 'net_income_growth_yoy', label: 'Net income growth, year on year', kind: 'percent' },
  ],
  values: {
    revenue: { current: c.fy2025.revenue, previous: c.fy2024.revenue },
    parent_net_income: { current: c.fy2025.netIncome, previous: c.fy2024.netIncome },
    gross_margin: { current: round(c.fy2025.grossProfit / c.fy2025.revenue * 100), previous: round(c.fy2024.grossProfit / c.fy2024.revenue * 100) },
    operating_cash_flow: { current: c.fy2025.operatingCashFlow, previous: c.fy2024.operatingCashFlow },
    revenue_growth_yoy: { current: growth(c.revenueHistory[4], c.revenueHistory[3]), previous: growth(c.revenueHistory[3], c.revenueHistory[2]) },
    net_income_growth_yoy: { current: growth(c.netIncomeHistory[4], c.netIncomeHistory[3]), previous: growth(c.netIncomeHistory[3], c.netIncomeHistory[2]) },
  },
});

const incomeStatement = (c: Company): FinanceSnapshotMap['statement_chart'] => {
  const metrics = (s: Statement) => ({
    revenue: s.revenue, gross_profit: s.grossProfit, operating_profit: s.operatingProfit, parent_net_income: s.netIncome,
  });
  return {
    asOf: FILED, subject: subjectOf(c), currency: 'HKD', unit: 'million', reportKind: 'income_statement',
    metrics: [
      { id: 'revenue', label: 'Revenue', kind: 'amount' },
      { id: 'gross_profit', label: 'Gross profit', kind: 'amount' },
      { id: 'operating_profit', label: 'Operating profit', kind: 'amount' },
      { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
    ],
    periods: [{ ...FY2025, metrics: metrics(c.fy2025) }, { ...FY2024, metrics: metrics(c.fy2024) }],
  };
};

const financialTrend = (c: Company): FinanceSnapshotMap['financial_trend'] => ({
  asOf: FILED, subject: subjectOf(c), currency: 'HKD',
  periods: c.revenueHistory.map((revenue, index) => ({
    periodEnd: `${2021 + index}-12-31`, revenue: revenue * 1e6, parentNetIncome: c.netIncomeHistory[index]! * 1e6,
  })),
});

const priceHistory = (c: Company): FinanceSnapshotMap['price_chart'] => {
  const values = closes(c.price.start, c.price.drift, c.price.phase);
  return { asOf: END, subject: subjectOf(c), currency: 'HKD', points: weekdays(END, SESSIONS).map((date, index) => [date, values[index]!] as [string, number]) };
};

const relativePerformance = (codes: readonly Company[]): FinanceSnapshotMap['relative_trend'] => ({
  asOf: END, dates: weekdays(END, SESSIONS),
  series: [
    ...codes.map(c => ({ name: c.code, role: 'subject' as const, values: closes(c.price.start, c.price.drift, c.price.phase) })),
    { name: BENCHMARK.name, role: 'benchmark' as const, values: closes(BENCHMARK.price.start, BENCHMARK.price.drift, BENCHMARK.price.phase) },
  ],
});

const peerComparison = (subject: Company): FinanceSnapshotMap['peer_comparison'] => {
  const row = (value: (c: Company) => number) => Object.fromEntries(FIXTURE_COMPANIES.map(c => [c.code, value(c)]));
  return {
    asOf: END, subject: subject.code,
    metrics: [
      { id: 'roe', label: 'Return on equity', kind: 'percent' },
      { id: 'pe_ttm', label: 'P/E (TTM)', kind: 'ratio' },
      { id: 'revenue_growth_yoy', label: 'Revenue growth, year on year', kind: 'percent' },
    ],
    companies: FIXTURE_COMPANIES.map(c => ({ code: c.code, name: c.name, currency: 'HKD' })),
    values: {
      roe: row(c => c.roe), pe_ttm: row(c => c.pe), revenue_growth_yoy: row(c => growth(c.revenueHistory[4], c.revenueHistory[3])),
    },
  };
};

const metricTable = (companies: readonly Company[]): FinanceSnapshotMap['metric_table'] => {
  const cells = (value: (c: Company) => number, asOf = '2025-12-31') =>
    Object.fromEntries(companies.map(c => [c.code, { value: value(c), asOf }]));
  return {
    asOf: END, unit: 'million',
    metrics: [
      { id: 'market_cap', label: 'Market capitalization', kind: 'amount' },
      { id: 'revenue', label: 'Revenue', kind: 'amount' },
      { id: 'parent_net_income', label: 'Net income attributable to parents', kind: 'amount' },
      { id: 'gross_margin', label: 'Gross margin', kind: 'percent' },
      { id: 'roe', label: 'Return on equity', kind: 'percent' },
      { id: 'pe_ttm', label: 'P/E (TTM)', kind: 'ratio' },
      { id: 'revenue_growth_yoy', label: 'Revenue growth, year on year', kind: 'percent' },
    ],
    companies: companies.map(c => ({ code: c.code, name: c.name, currency: 'HKD' })),
    cells: {
      market_cap: cells(c => c.marketCap, END),
      revenue: cells(c => c.fy2025.revenue),
      parent_net_income: cells(c => c.fy2025.netIncome),
      gross_margin: cells(c => round(c.fy2025.grossProfit / c.fy2025.revenue * 100)),
      roe: cells(c => c.roe),
      pe_ttm: cells(c => c.pe, END),
      revenue_growth_yoy: cells(c => growth(c.revenueHistory[4], c.revenueHistory[3])),
    },
  };
};

const shareholders = (c: Company): FinanceSnapshotMap['shareholding'] =>
  ({ asOf: REGISTER, subject: subjectOf(c), holders: c.holders.map(holder => ({ ...holder })), totalHolders: c.totalHolders, freeFloatPercent: c.freeFloatPercent });

const corporateActions = (c: Company): FinanceSnapshotMap['event_timeline'] => ({ asOf: END, subject: subjectOf(c), events: c.events.map(event => ({ ...event })) });

/** One data tool: its MCP definition, the finance component its snapshot fits, and its answer. */
export interface FixtureTool {
  readonly name: string;
  readonly component: keyof FinanceSnapshotMap;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** The snapshot for valid arguments, or the reason they are refused. */
  readonly answer: (args: Readonly<Record<string, unknown>>) => { ok: true; snapshot: unknown } | { ok: false; reason: string };
}

const codeSchema = { type: 'string', enum: FIXTURE_CODES, description: 'A fixture company code.' };
const oneCode = { type: 'object', properties: { code: codeSchema }, required: ['code'], additionalProperties: false };
const someCodes = (max: number) => ({
  type: 'object', additionalProperties: false, required: ['codes'],
  properties: { codes: { type: 'array', items: codeSchema, minItems: 1, maxItems: max, uniqueItems: true } },
});

function company(args: Readonly<Record<string, unknown>>): Company | string {
  const keys = Object.keys(args);
  const found = typeof args.code === 'string' ? byCode.get(args.code) : undefined;
  return keys.length === 1 && found !== undefined ? found : `code must be one of ${FIXTURE_CODES.join(', ')}`;
}

function companies(args: Readonly<Record<string, unknown>>, max: number): readonly Company[] | string {
  const { codes } = args;
  const reason = `codes must list 1 to ${max} distinct codes of ${FIXTURE_CODES.join(', ')}`;
  if (Object.keys(args).length !== 1 || !Array.isArray(codes) || codes.length < 1 || codes.length > max || new Set(codes).size !== codes.length) return reason;
  const found = codes.map(code => typeof code === 'string' ? byCode.get(code) : undefined);
  return found.every(value => value !== undefined) ? found : reason;
}

const single = (make: (c: Company) => unknown) => (args: Readonly<Record<string, unknown>>) => {
  const c = company(args);
  return typeof c === 'string' ? { ok: false as const, reason: c } : { ok: true as const, snapshot: make(c) };
};
const multiple = (max: number, make: (cs: readonly Company[]) => unknown) => (args: Readonly<Record<string, unknown>>) => {
  const cs = companies(args, max);
  return typeof cs === 'string' ? { ok: false as const, reason: cs } : { ok: true as const, snapshot: make(cs) };
};

const describe = (what: string, component: string) =>
  `${what} Fixture data: fictional companies and figures, not market data. The result's snapshot member is a ${component} snapshot: render it with render_widget, component ${component}, snapshotRef pointer ${SNAPSHOT_POINTER}.`;

export const FIXTURE_TOOLS: readonly FixtureTool[] = [
  {
    name: 'get_financial_summary', component: 'metric_compare', inputSchema: oneCode, answer: single(financialSummary),
    description: describe('FY2025 against FY2024: revenue, net income, gross margin, operating cash flow and year-on-year growth (HKD million, %).', 'metric_compare'),
  },
  {
    name: 'get_income_statement', component: 'statement_chart', inputSchema: oneCode, answer: single(incomeStatement),
    description: describe('Income statement for FY2025 and FY2024 (HKD million).', 'statement_chart'),
  },
  {
    name: 'get_financial_trend', component: 'financial_trend', inputSchema: oneCode, answer: single(financialTrend),
    description: describe('Revenue and net income for FY2021 to FY2025 (HKD).', 'financial_trend'),
  },
  {
    name: 'get_price_history', component: 'price_chart', inputSchema: oneCode, answer: single(priceHistory),
    description: describe(`Daily closing prices for the last ${SESSIONS} sessions (HKD).`, 'price_chart'),
  },
  {
    name: 'get_peer_comparison', component: 'peer_comparison', inputSchema: oneCode, answer: single(peerComparison),
    description: describe('Return on equity, P/E and revenue growth of the company against its fixture peers.', 'peer_comparison'),
  },
  {
    name: 'get_metric_table', component: 'metric_table', inputSchema: someCodes(FIXTURE_CODES.length), answer: multiple(FIXTURE_CODES.length, metricTable),
    description: describe('Market capitalization, FY2025 revenue and net income (HKD million), gross margin, ROE, P/E and revenue growth of the listed companies.', 'metric_table'),
  },
  {
    name: 'get_relative_performance', component: 'relative_trend', inputSchema: someCodes(3), answer: multiple(3, relativePerformance),
    description: describe(`Closing prices of the listed companies and the fixture benchmark over the last ${SESSIONS} sessions.`, 'relative_trend'),
  },
  {
    name: 'get_shareholders', component: 'shareholding', inputSchema: oneCode, answer: single(shareholders),
    description: describe('Largest shareholders, holder count and free float.', 'shareholding'),
  },
  {
    name: 'get_corporate_actions', component: 'event_timeline', inputSchema: oneCode, answer: single(corporateActions),
    description: describe('Dividends, buybacks, placings and announcements of 2026.', 'event_timeline'),
  },
];

export const fixtureSnapshotSources = FIXTURE_TOOLS.map(({ name }) => ({
  server: FIXTURE_TOOLSET_ID, toolsetId: FIXTURE_TOOLSET_ID, tool: name,
}));

/** The MCP `CallToolResult` of one call: the snapshot under `structuredContent` and as one JSON text item. */
export function callFixtureTool(name: string, args: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  const tool = FIXTURE_TOOLS.find(candidate => candidate.name === name);
  if (tool === undefined) return undefined;
  const answer = tool.answer(args ?? {});
  if (!answer.ok) return { content: [{ type: 'text', text: JSON.stringify({ error: 'invalid_arguments', reason: answer.reason }) }], isError: true };
  const result = { dataset: FIXTURE_DATASET, snapshot: answer.snapshot };
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}
