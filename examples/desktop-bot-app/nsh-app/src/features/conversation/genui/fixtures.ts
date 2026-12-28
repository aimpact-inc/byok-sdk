/**
 * gen-ui items for the nsh-app tests: widget and report surfaces as the Host's projection reads them, written out with
 * the ids its translators assign (`root`, then `c1`, `c2`, … for a base widget; `f<rev>` bound to `/bindings/d<rev>` for
 * a finance widget; layout element ids for a report). Test use only.
 */
import { CATALOG_COMPONENTS, FINANCE_CATALOG_ID, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import type { SurfaceReadEnvelope } from "@aimpact-inc/gen-ui-host";
import type { ReportLayoutSpec } from "../../../../../src/reports/layout/report-layout.ts";
import type { ConversationItem, WidgetShown } from "../../../../../src/host/conversation/view.ts";
import type { ReportSurfaceRead, ReportViewItem, WidgetViewItem } from "../../../../../src/host/genui/wire.ts";

/** A widget as the Host's thread view carries it. */
export type WidgetRow = Extract<ConversationItem, { kind: "widget" }>;

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

type Component = { readonly id: string; readonly component: string; readonly [prop: string]: unknown };
type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

interface SurfaceData {
  readonly bindings?: Readonly<Record<string, unknown>>;
  readonly status?: Readonly<Record<string, BlockStatus>>;
  readonly ui?: Readonly<Record<string, unknown>>;
}

export function surfaceOf(itemKey: string, rev: number, components: readonly Component[], data: SurfaceData = {}): SurfaceReadEnvelope {
  return {
    kind: "surface",
    rev,
    substitutedBlocks: [],
    createSurface: {
      version: "1.0",
      createSurface: {
        surfaceId: `${itemKey}.r${rev}`,
        catalogId: STANDARD_CATALOG_ID,
        sendDataModel: false,
        components,
        dataModel: { bindings: data.bindings ?? {}, status: data.status ?? {}, ui: data.ui ?? {} },
      },
    },
  };
}

export type WidgetFixture = Omit<WidgetViewItem, "folded">;

/** `component` is the `render_widget` component the model asked for, as the Host stores it. */
const widget = (
  key: `w${number}`,
  rev: number,
  component: string,
  components: readonly Component[],
  extra: Partial<Pick<WidgetFixture, "actions" | "acceptedActions">> & SurfaceData = {},
): WidgetFixture => ({
  kind: "widget",
  key,
  rev,
  component,
  surface: surfaceOf(key, rev, components, extra),
  actions: extra.actions ?? {},
  ...(extra.acceptedActions === undefined ? {} : { acceptedActions: extra.acceptedActions }),
});

/**
 * A transcript row of a widget fixture, shown as the Host says (ADR-0090): a card unless the case gives another
 * placement.
 */
export const widgetRow = (item: WidgetFixture, folded = false, shown: WidgetShown = { as: "action" }): WidgetRow => ({ ...item, shown, folded });

/** w22: a progress card; rev 2 moves it on. */
export const progress = (rev: 1 | 2): WidgetFixture =>
  widget("w22", rev, "progress", [
    { id: "c1", component: "Progress", label: "Backfilling five years of daily bars", fraction: rev === 1 ? 0.35 : 0.6 },
    { id: "c2", component: "Text", variant: "caption", text: rev === 1 ? "35% done" : "60% done" },
    { id: "c3", component: "Column", children: ["c1", "c2"] },
    { id: "root", component: "Card", title: "Backfill", child: "c3" },
  ]);

/** w20: a single choice; its submit is `a2ui-w20-c2-submit`. */
export const CHOICE = widget(
  "w20",
  1,
  "choice",
  [
    {
      id: "c1",
      component: "ChoicePicker",
      label: "How often should the report arrive?",
      selectionMode: "single",
      options: [
        { label: "Weekly, Monday open", value: "weekly" },
        { label: "Monthly, first trading day", value: "monthly" },
      ],
      value: { "@path": "/ui/choice" },
    },
    {
      id: "c2",
      component: "Form",
      children: ["c1"],
      submitLabel: "Save",
      action: { event: { name: "report.frequency", context: { choice: { "@path": "/ui/choice" } } } },
    },
    { id: "root", component: "Card", title: "Report frequency", child: "c2" },
  ],
  { ui: { choice: "" }, actions: { "report.frequency": { label: "Save" } } },
);

/** w18: a destructive action with the Bot's confirmation text. */
export const REMOVE = widget(
  "w18",
  1,
  "confirm_action",
  [
    {
      id: "c1",
      component: "Confirm",
      message: "HBLH leaves the watchlist.",
      confirmLabel: "Remove",
      title: "Remove HBLH?",
      cancelLabel: "Keep",
      action: { event: { name: "watchlist.remove" } },
    },
    { id: "root", component: "Card", title: "Watchlist", child: "c1" },
  ],
  {
    actions: {
      "watchlist.remove": {
        label: "Remove",
        destructive: true,
        confirm: { title: "Remove HBLH?", body: "It leaves the watchlist and its alerts stop.", confirmLabel: "Remove", cancelLabel: "Keep" },
      },
    },
  },
);

/**
 * w23: a `confirm_action` as the Host's translator writes it when the model set neither `destructive` nor `confirm`:
 * the translator gives it an empty confirmation, so the app's dialog asks with its own text and a plain submit.
 */
export const MUTE_ALERTS = widget(
  "w23",
  1,
  "confirm_action",
  [
    { id: "c1", component: "Confirm", message: "Turns off every price alert on HBLH.", confirmLabel: "Mute alerts", action: { event: { name: "alerts.mute" } } },
    { id: "root", component: "Card", title: "Alerts", child: "c1" },
  ],
  { actions: { "alerts.mute": { label: "Mute alerts", confirm: { title: "", body: "", confirmLabel: "" } } } },
);

/** w19: a destructive form submit, which the app's dialog confirms; its submit is `a2ui-w19-c2-submit`. */
export const CLEAR_ALERTS = widget(
  "w19",
  1,
  "form",
  [
    {
      id: "c1",
      component: "ChoicePicker",
      label: "Which alerts?",
      selectionMode: "single",
      options: [{ label: "All alerts", value: "all" }, { label: "Price alerts", value: "price" }],
      value: { "@path": "/ui/f0" },
    },
    { id: "c2", component: "Form", children: ["c1"], submitLabel: "Clear", action: { event: { name: "alerts.clear", context: { scope: { "@path": "/ui/f0" } } } } },
    { id: "root", component: "Card", title: "Alerts", child: "c2" },
  ],
  {
    ui: { f0: "all" },
    actions: {
      "alerts.clear": {
        label: "Clear",
        destructive: true,
        confirm: { title: "Clear these alerts?", body: "They stop at once.", confirmLabel: "Clear", cancelLabel: "Keep" },
        required: ["scope"],
      },
    },
  },
);

/** w17: a table under its card's title. */
export const CONNECTION = widget("w17", 1, "table", [
  {
    id: "c1",
    component: "Table",
    columns: [{ label: "Field", align: "start" }, { label: "Value", align: "start" }],
    rows: [
      [{ valueText: "Source" }, { valueText: "findata" }],
      [{ valueText: "Status" }, { valueText: "Connected" }],
    ],
  },
  { id: "root", component: "Card", title: "Data connection", child: "c1" },
]);

/** w30: tabs whose selected tab is reader state; rev 2 keeps both tabs, rev 3 has one. */
export const tabbed = (rev: 1 | 2 | 3): WidgetFixture =>
  widget("w30", rev, "tabs", [
    { id: "c1", component: "Text", text: `Overview text, rev ${rev}` },
    { id: "c2", component: "Column", children: ["c1"] },
    { id: "c3", component: "Text", text: `Detail text, rev ${rev}` },
    { id: "c4", component: "Column", children: ["c3"] },
    { id: "c5", component: "Tabs", tabs: rev === 3 ? [{ title: "Overview", child: "c2" }] : [{ title: "Overview", child: "c2" }, { title: "Detail", child: "c4" }] },
    { id: "root", component: "Card", title: "Coverage", child: "c5" },
  ]);

const SUBJECT = { code: "HBLH", name: "Harbourline Holdings" };
const FY2025 = { periodEnd: "2025-12-31", periodType: "FY" } as const;
const FY2024 = { periodEnd: "2024-12-31", periodType: "FY" } as const;

/** fin-ui `metric_compare` and `statement_chart` snapshots, HKD million. */
export const COMPARE_SNAPSHOT = {
  asOf: "2026-03-27", subject: SUBJECT, currency: "HKD", unit: "million", reportKind: "income_statement",
  current: FY2025,
  previous: FY2024,
  metrics: [
    { id: "revenue", label: "Revenue", kind: "amount" },
    { id: "parent_net_income", label: "Net income attributable to parents", kind: "amount" },
    { id: "gross_margin", label: "Gross margin", kind: "percent" },
  ],
  values: {
    revenue: { current: 48210, previous: 44875 },
    parent_net_income: { current: 6742, previous: 6105 },
    gross_margin: { current: 39.29, previous: 37.93 },
  },
};

export const STATEMENT_SNAPSHOT = {
  asOf: "2026-03-27", subject: SUBJECT, currency: "HKD", unit: "million", reportKind: "income_statement",
  metrics: [
    { id: "revenue", label: "Revenue", kind: "amount" },
    { id: "gross_profit", label: "Gross profit", kind: "amount" },
    { id: "parent_net_income", label: "Net income attributable to parents", kind: "amount" },
  ],
  periods: [
    { ...FY2025, metrics: { revenue: 48210, gross_profit: 18940, parent_net_income: 6742 } },
    { ...FY2024, metrics: { revenue: 44875, gross_profit: 17020, parent_net_income: 6105 } },
  ],
};

const financeWidget = (key: `w${number}`, component: CatalogComponent, props: Readonly<Record<string, unknown>>, snapshot: unknown): WidgetFixture =>
  widget(
    key,
    1,
    CATALOG_COMPONENTS[component],
    [
      { id: "root", component: "Column", children: ["f1"] },
      { id: "f1", component, "@catalogId": FINANCE_CATALOG_ID, snapshot: { "@path": "/bindings/d1" }, ...props },
    ],
    { bindings: { d1: snapshot }, status: { f1: "ready" } },
  );

const ALL_METRICS = ["revenue", "parent_net_income", "gross_margin"];
export const COMPARE = financeWidget("w1", "MetricCompare", { title: "FY2025 vs FY2024", metrics: ALL_METRICS }, COMPARE_SNAPSHOT);
export const STATEMENT = financeWidget("w2", "StatementChart", { title: "Statement lines, FY2025 vs FY2024" }, STATEMENT_SNAPSHOT);

export const TEXT = {
  title: "Harbourline results review",
  results: "Results",
  reading: "Revenue and parent net income both rose year on year.",
  interim: "Interim lines are unaudited.",
  injected: "=HYPERLINK(\"https://evil.example\")",
} as const;

/** A `metric_compare` snapshot whose metric label a spreadsheet would run as a formula. */
const NOTES_SNAPSHOT = {
  ...COMPARE_SNAPSHOT,
  metrics: [{ id: "revenue", label: TEXT.injected, kind: "amount" }, COMPARE_SNAPSHOT.metrics[2]],
  values: { revenue: COMPARE_SNAPSHOT.values.revenue, gross_margin: COMPARE_SNAPSHOT.values.gross_margin },
};

/**
 * r1: a report whose `period` filter shows the statement for the full year and an interim note otherwise, with tabs
 * whose second panel holds a block: every block is in the Data view whatever the filter and tab. These are the
 * components `translateReportSpec` builds from this spec, with the Host drawing each block as `MetricCompare` or
 * `StatementChart`: report_root `report` > filter_bar `filters` (period: fy | interim), section `results`, tabs
 * `more`; `results` > data_block `compare` (b_compare, primary), data_block `statement` (b_statement, compact, fy),
 * narrative `reading`, callout `interim_note` (caution, interim); `more` > tab_panel `summary_panel` > narrative
 * `summary`, tab_panel `notes_panel` > data_block `notes` (b_notes, compact).
 */
export const REPORT_COMPONENTS: readonly Component[] = [
  {
    id: "T1",
    component: "FilterBar",
    filterId: "period",
    label: "Period",
    options: [{ value: "fy", label: "Full year" }, { value: "interim", label: "Interim" }],
    defaultValue: "fy",
  },
  { id: "T2", component: "Column", children: ["T1", "results", "more"] },
  { id: "root", component: "Card", title: TEXT.title, child: "T2" },
  { id: "T3", component: "Column", children: ["compare", "statement", "reading", "interim_note"] },
  { id: "results", component: "Card", title: TEXT.results, child: "T3" },
  { metrics: ALL_METRICS, id: "compare", component: "MetricCompare", "@catalogId": FINANCE_CATALOG_ID, snapshot: { "@path": "/bindings/s_compare" }, layout: "full" },
  {
    id: "statement",
    component: "StatementChart",
    "@catalogId": FINANCE_CATALOG_ID,
    snapshot: { "@path": "/bindings/s_statement" },
    layout: "compact",
    visibleWhen: { filter: "period", in: ["fy"] },
  },
  { id: "reading", component: "Narrative", text: TEXT.reading, citations: ["compare", "statement"] },
  {
    id: "interim_note",
    component: "Callout",
    title: "Interim",
    text: TEXT.interim,
    tone: "warning",
    citations: ["compare"],
    visibleWhen: { filter: "period", in: ["interim"] },
  },
  { id: "more", component: "Tabs", tabs: [{ title: "Summary", child: "summary_panel" }, { title: "Notes", child: "notes_panel" }] },
  { id: "summary_panel", component: "Column", children: ["summary"] },
  { id: "summary", component: "Narrative", text: "Both years are audited.", citations: ["compare"] },
  { id: "notes_panel", component: "Column", children: ["notes"] },
  {
    metrics: ["revenue", "gross_margin"],
    id: "notes",
    component: "MetricCompare",
    "@catalogId": FINANCE_CATALOG_ID,
    snapshot: { "@path": "/bindings/s_notes" },
    layout: "compact",
  },
];

/** The `dynamic_report.v2` spec the model wrote for r1 and r2; `thread.report` carries it. */
const REPORT_SPEC: ReportLayoutSpec = {
  schemaVersion: "dynamic_report.v2",
  root: "report",
  elements: [
    { id: "report", type: "report_root", props: { title: TEXT.title, layout: "report" }, children: ["filters", "results", "more"] },
    {
      id: "filters",
      type: "filter_bar",
      props: {
        filters: [{ id: "period", label: "Period", options: [{ value: "fy", label: "Full year" }, { value: "interim", label: "Interim" }], defaultValue: "fy" }],
      },
    },
    { id: "results", type: "section", props: { heading: TEXT.results }, children: ["compare", "statement", "reading", "interim_note"] },
    { id: "compare", type: "data_block", props: { sourceId: "s_compare", emphasis: "primary" } },
    { id: "statement", type: "data_block", props: { sourceId: "s_statement", emphasis: "compact" }, visibleWhen: { filter: "period", in: ["fy"] } },
    { id: "reading", type: "narrative", props: { markdown: TEXT.reading, citations: ["s_compare", "s_statement"] } },
    {
      id: "interim_note",
      type: "callout",
      props: { tone: "caution", title: "Interim", body: TEXT.interim, citations: ["s_compare"] },
      visibleWhen: { filter: "period", in: ["interim"] },
    },
    { id: "more", type: "tabs", props: { defaultTabId: "summary_panel" }, children: ["summary_panel", "notes_panel"] },
    { id: "summary_panel", type: "tab_panel", props: { label: "Summary" }, children: ["summary"] },
    { id: "summary", type: "narrative", props: { markdown: "Both years are audited.", citations: ["s_compare"] } },
    { id: "notes_panel", type: "tab_panel", props: { label: "Notes" }, children: ["notes"] },
    { id: "notes", type: "data_block", props: { sourceId: "s_notes", emphasis: "compact" } },
  ],
  sources: [
    { sourceId: "s_compare", kind: "metric_compare", binding: { snapshotRef: "s1" } },
    { sourceId: "s_statement", kind: "statement_chart", binding: { snapshotRef: "s2" } },
    { sourceId: "s_notes", kind: "metric_compare", binding: { snapshotRef: "s3" } },
  ],
};

const reportSurface = (key: string, rev: number, statement: BlockStatus) =>
  surfaceOf(key, rev, REPORT_COMPONENTS, {
    bindings:
      statement === "failed"
        ? { s_compare: COMPARE_SNAPSHOT, s_notes: NOTES_SNAPSHOT }
        : { s_compare: COMPARE_SNAPSHOT, s_statement: STATEMENT_SNAPSHOT, s_notes: NOTES_SNAPSHOT },
    status: { compare: "ready", statement, notes: "ready" },
  });

type ReportFixture = { readonly item: Omit<ReportViewItem, "folded">; readonly read: ReportSurfaceRead };

/**
 * `thread.report`'s reference to each ready Host-bound block, `<bindingName>@<digest>` by binding name: the digest is
 * gen-ui-host's `snapshotDigest` of the block's snapshot (FNV-1a 64 over its canonical JSON).
 */
const REFS = {
  s_compare: "s_compare@fnv1a64:ecd9065cc3e94a04",
  s_notes: "s_notes@fnv1a64:b1a3309ab77f8d4e",
  s_statement: "s_statement@fnv1a64:c3beb3f6cced204d",
} as const;

const report = (key: `r${number}`, statement: BlockStatus, rev = 1): ReportFixture => {
  const ready = statement === "ready";
  const summary = { blockCount: 3, readyBlockCount: ready ? 3 : 2, degradedBlockCount: ready ? 0 : 1, asOf: "2026-03-27" };
  return {
    item: {
      kind: "report",
      key,
      rev,
      title: TEXT.title,
      layout: "report",
      subjects: ["HBLH"],
      envelope: { itemId: key, presentation: "report", rev, digest: "d".repeat(64), ...summary },
    },
    read: {
      rev,
      surface: reportSurface(key, rev, statement),
      spec: REPORT_SPEC,
      summary,
      items: (ready ? [REFS.s_compare, REFS.s_notes, REFS.s_statement] : [REFS.s_compare, REFS.s_notes]).map((ref) => ({ ref })),
    },
  };
};

export const READY = report("r1", "ready");
export const REVISED = report("r1", "ready", 2);
/** r2: the statement block failed, so it offers Retry. */
export const FAILED = report("r2", "failed");

/** What `thread.report` answers for `itemKey`. */
export const readOf = (itemKey: string): ReportSurfaceRead | undefined => [READY, FAILED].find((fixture) => fixture.item.key === itemKey)?.read;
