/**
 * Pure non-finance NSH UI fixture (#3216): imports ZERO `fin-ui`, ZERO `fin-ui/catalog`, ZERO `@aimpact-inc/fin-ui-spec`,
 * and NEVER imports `finance-assembly.tsx`. Exercises `aimpact-inc/byok/data/v1#DataTable` rendering, column reorder on
 * rev 2, empty verified table, invalid/unknown-column error state, and failed-block retry.
 */
import { effect, mount, signal, View, windowSize, type JSX } from "nsh";
import type { SurfaceReadEnvelope } from "@aimpact-inc/gen-ui-host";
import type { ReportLayoutSpec } from "../../../../../src/reports/layout/report-layout.ts";
import type { ReportSurfaceRead, ReportViewItem } from "../../../../../src/host/genui/wire.ts";
import { DATA_CATALOG_ID, DATA_TABLE_COMPONENT, type DataTableSnapshot } from "../../../../../src/widgets/data-table.ts";
import { dropWidgetDetail, noteWindowWidth, openWidgetDetail, widgetDetailInInspector, type DetailItem } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { ReportDetails, WidgetDetailPane, WidgetDetailSheet } from "./Details.tsx";
import { ReportChip } from "./ReportChip.tsx";

const BOT = "nofin-bot";
const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

type Component = { readonly id: string; readonly component: string; readonly [prop: string]: unknown };
type BlockStatus = "ready" | "partial" | "empty" | "degraded" | "failed";

function surfaceOf(
  itemKey: string,
  rev: number,
  components: readonly Component[],
  bindings: Readonly<Record<string, unknown>>,
  status: Readonly<Record<string, BlockStatus>>,
): SurfaceReadEnvelope {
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
        dataModel: { bindings, status, ui: {} },
      },
    },
  };
}

export const RENEWALS_SNAPSHOT: DataTableSnapshot = {
  asOf: "2026-12-10",
  title: "Contracts due within 30 days",
  source: { label: "Renewals API", ref: "renewals_due(days=30)" },
  columns: [
    { key: "contract_id", label: "Contract ID", type: "identifier" },
    { key: "customer", label: "Customer", type: "text" },
    { key: "days_left", label: "Days Left", type: "number", unit: "days" },
    { key: "amount", label: "Amount", type: "currency", currency: "USD" },
  ],
  rows: [
    { contract_id: "CTR-1001", customer: "=HYPERLINK(\"https://evil.example\") | <script>alert(1)</script>", days_left: 5, amount: 12500 },
    { contract_id: "CTR-1003", customer: "Northwind, Inc.", days_left: 14, amount: 48000 },
  ],
};

export const EMPTY_SNAPSHOT: DataTableSnapshot = {
  asOf: "2026-12-10",
  title: "Overdue contracts",
  source: { label: "Renewals API", ref: "renewals_overdue()" },
  columns: [
    { key: "contract_id", label: "Contract ID", type: "identifier" },
    { key: "days_overdue", label: "Days Overdue", type: "number" },
  ],
  rows: [],
};

export interface NonFinanceReportFixture {
  readonly item: Omit<ReportViewItem, "folded">;
  readonly read: ReportSurfaceRead;
}

function buildReport(options: {
  readonly key: `r${number}`;
  readonly rev: number;
  readonly title: string;
  readonly columns: readonly string[];
  readonly snapshot: unknown;
  readonly status: BlockStatus;
}): NonFinanceReportFixture {
  const ready = options.status === "ready";
  const summary = {
    blockCount: 1,
    readyBlockCount: ready ? 1 : 0,
    degradedBlockCount: ready ? 0 : 1,
    asOf: "2026-12-10",
  };
  const spec: ReportLayoutSpec = {
    schemaVersion: "dynamic_report.v2",
    root: "root",
    elements: [
      { id: "root", type: "report_root", props: { title: options.title, layout: "report" }, children: ["sec"] },
      { id: "sec", type: "section", props: { heading: "Renewals" }, children: ["tbl", "note"] },
      { id: "tbl", type: "table", props: { sourceId: "s_contracts", columns: [...options.columns], title: "Due contracts" } },
      { id: "note", type: "narrative", props: { markdown: "Contract CTR-1001 has 5 days left.", citations: ["s_contracts"] } },
    ],
    sources: [
      { sourceId: "s_contracts", kind: "data_table", binding: { widgetId: "w1" } },
    ],
  };
  const components: readonly Component[] = [
    { id: "T1", component: "Column", children: ["sec"] },
    { id: "root", component: "Card", title: options.title, child: "T1" },
    { id: "T2", component: "Column", children: ["tbl", "note"] },
    { id: "sec", component: "Card", title: "Renewals", child: "T2" },
    {
      id: "tbl",
      component: DATA_TABLE_COMPONENT,
      "@catalogId": DATA_CATALOG_ID,
      snapshot: { "@path": "/bindings/s_contracts" },
      columns: options.columns,
      title: "Due contracts",
    },
    { id: "note", component: "Narrative", text: "Contract CTR-1001 has 5 days left.", citations: ["tbl"] },
  ];
  const bindings = options.status === "failed" ? {} : { s_contracts: options.snapshot };
  return {
    item: {
      kind: "report",
      key: options.key,
      rev: options.rev,
      title: options.title,
      layout: "report",
      subjects: [],
      envelope: { itemId: options.key, presentation: "report", rev: options.rev, digest: "a".repeat(64), ...summary },
    },
    read: {
      rev: options.rev,
      surface: surfaceOf(options.key, options.rev, components, bindings, { tbl: options.status }),
      spec,
      summary,
      items: ready ? [{ ref: "s_contracts@fnv1a64:0000000000000001" }] : [],
    },
  };
}

export const RENEWALS_R1 = buildReport({
  key: "r10",
  rev: 1,
  title: "Q4 Contract Renewals",
  columns: ["contract_id", "customer", "days_left", "amount"],
  snapshot: RENEWALS_SNAPSHOT,
  status: "ready",
});

export const RENEWALS_R2 = buildReport({
  key: "r10",
  rev: 2,
  title: "Q4 Contract Renewals (Reordered)",
  columns: ["days_left", "contract_id", "amount"],
  snapshot: RENEWALS_SNAPSHOT,
  status: "ready",
});

export const EMPTY_R1 = buildReport({
  key: "r11",
  rev: 1,
  title: "Overdue Contract Check",
  columns: ["contract_id", "days_overdue"],
  snapshot: EMPTY_SNAPSHOT,
  status: "ready",
});

export const FAILED_R1 = buildReport({
  key: "r12",
  rev: 1,
  title: "Failed Renewals Source",
  columns: ["contract_id", "days_left"],
  snapshot: RENEWALS_SNAPSHOT,
  status: "failed",
});

export const BAD_COLUMN_R1 = buildReport({
  key: "r13",
  rev: 1,
  title: "Corrupted Column Report",
  columns: ["contract_id", "nonexistent_col"],
  snapshot: RENEWALS_SNAPSHOT,
  status: "ready",
});

export const nofinReadOf = (itemKey: string, rev = 1): ReportSurfaceRead | undefined => {
  if (itemKey === "r10") return rev === 2 ? RENEWALS_R2.read : RENEWALS_R1.read;
  if (itemKey === "r11") return EMPTY_R1.read;
  if (itemKey === "r12") return FAILED_R1.read;
  if (itemKey === "r13") return BAD_COLUMN_R1.read;
  return undefined;
};

const selected = signal("");
const rev = signal<1 | 2>(1);

function show(name: string): void {
  dropWidgetDetail();
  rev.set(1);
  selected.set(name);
}

function Stage(props: { item: DetailItem; card: JSX.Element }) {
  return (
    <View class="flex-1 min-h-0 flex-row gap-3">
      <View class="flex-1 min-h-0">
        {props.card}
        <WidgetDetailSheet item={props.item} />
      </View>
      <If when={widgetDetailInInspector()}>
        <View testID="inspector" class="w-96 shrink-0">
          <WidgetDetailPane item={props.item} />
        </View>
      </If>
    </View>
  );
}

function ReportStage(props: { item: NonFinanceReportFixture["item"] }) {
  return (
    <Stage
      item={{ ...props.item, folded: false }}
      card={
        <ReportChip
          item={props.item}
          onOpen={(restoreFocus) => openWidgetDetail(BOT, "nofin-thread", props.item.key, "report", restoreFocus)}
        />
      }
    />
  );
}

const CASES: Readonly<Record<string, () => JSX.Element>> = {
  renewals: () => <ReportStage item={RENEWALS_R1.item} />,
  "renewals-rev": () => (
    <View class="flex-1 min-h-0 gap-2">
      <Button testID="next-rev" onPress={() => rev.set(2)}>rev 2</Button>
      <ReportDetails
        testID="rev-details"
        botId={BOT}
        item={rev() === 1 ? RENEWALS_R1.item : RENEWALS_R2.item}
        tab="report"
        onTabChange={() => {}}
      />
    </View>
  ),
  empty: () => <ReportStage item={EMPTY_R1.item} />,
  failed: () => <ReportStage item={FAILED_R1.item} />,
  "bad-column": () => <ReportStage item={BAD_COLUMN_R1.item} />,
};

effect(() => noteWindowWidth(windowSize().width));

mount(() => (
  <View class="flex-1 bg-background p-4 gap-3">
    <View class="flex-row flex-wrap gap-1">
      <Each of={Object.keys(CASES)}>
        {(name) => (
          <Button testID={`show-${name()}`} size="sm" variant="ghost" onPress={() => show(name())}>
            {name()}
          </Button>
        )}
      </Each>
    </View>
    {/* Match the shell's bounded Inspector viewport. A flex Scroll in a content-sized fixture has no height in NSH 0.12. */}
    <View testID="stage" class="flex-1 min-h-0">
      <Each of={selected() === "" ? [] : [selected()]}>{(name) => CASES[name()]!()}</Each>
    </View>
  </View>
));
