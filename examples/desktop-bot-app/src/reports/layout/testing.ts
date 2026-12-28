/**
 * Golden fixtures for `dynamic_report.v2` (L1), published as
 * `examples/desktop-bot-app/src/reports/layout/testing.ts`. Every host that implements L1
 * runs these unchanged: valid data-block, tabular, and pure-narrative reports,
 * one invalid sample per structural spec rule, and element-ID patch edits.
 *
 * TEST USE ONLY. Import this entry from test code, never from runtime code.
 * It is a separate entry point that no runtime entry imports, so it never
 * reaches a runtime bundle. This module is the single copy of the fixtures:
 * hosts import it rather than keeping their own.
 */
import type { ReportLayoutError, ReportLayoutSpec, ReportPatchError, ReportPatchOp } from "./report-layout.ts";

/** Two data blocks under one grid, with a narrative citing both. */
export const VALID_SPEC: ReportLayoutSpec = {
  schemaVersion: "dynamic_report.v2",
  root: "root",
  elements: [
    { id: "root", type: "report_root", props: { title: "腾讯控股 FY25 盈利概览", layout: "report" }, children: ["profit"] },
    { id: "profit", type: "section", props: { heading: "盈利", description: "FY25 年报" }, children: ["blocks", "reading"] },
    { id: "blocks", type: "grid", props: { columns: 2 }, children: ["revenue", "margin"] },
    { id: "revenue", type: "data_block", props: { sourceId: "s_revenue", emphasis: "primary" } },
    { id: "margin", type: "data_block", props: { sourceId: "s_margin", emphasis: "compact" } },
    {
      id: "reading",
      type: "narrative",
      props: {
        markdown: "腾讯控股（00700）2025年营业额按年增长 12.3%，毛利率 45.7%，营业额约 6,603亿。",
        citations: ["s_revenue", "s_margin"],
      },
    },
  ],
  sources: [
    { sourceId: "s_revenue", kind: "statement_chart", binding: { opaque: "host binding for revenue" } },
    { sourceId: "s_margin", kind: "metric_compare", binding: { opaque: "host binding for margin" } },
  ],
};

/** Pure narrative report with zero sources and zero citations. */
export const PURE_NARRATIVE_SPEC: ReportLayoutSpec = {
  schemaVersion: "dynamic_report.v2",
  root: "root",
  elements: [
    { id: "root", type: "report_root", props: { title: "续约说明", layout: "report" }, children: ["note"] },
    { id: "note", type: "narrative", props: { markdown: "请核对到期合同" } },
  ],
  sources: [],
};

/** Non-finance tabular report with Host-bound table columns and a cited narrative. */
export const TABLE_SPEC: ReportLayoutSpec = {
  schemaVersion: "dynamic_report.v2",
  root: "root",
  elements: [
    { id: "root", type: "report_root", props: { title: "周度续约清单", layout: "report" }, children: ["summary"] },
    { id: "summary", type: "section", props: { heading: "即将到期合同" }, children: ["renewals_table", "reading"] },
    {
      id: "renewals_table",
      type: "table",
      props: { sourceId: "s_renewals", columns: ["contract_id", "customer", "days_left", "arr_usd"], title: "到期合同", emphasis: "primary" },
    },
    {
      id: "reading",
      type: "narrative",
      props: { markdown: "合同 CTR-1001 距离到期还有 5 天。", citations: ["s_renewals"] },
    },
  ],
  sources: [
    { sourceId: "s_renewals", kind: "data_table", binding: { opaque: "host binding for renewals" } },
  ],
};

/**
 * The golden spec with a filter bar under the root: the margin block shows only for the full year. Elements 0 to 5 are
 * those of `VALID_SPEC`, so its cases keep their fields; the bar is element 6.
 */
export const FILTERED_SPEC: ReportLayoutSpec = {
  ...VALID_SPEC,
  elements: [
    { ...VALID_SPEC.elements[0]!, children: ["filters", "profit"] } as ReportLayoutSpec["elements"][number],
    ...VALID_SPEC.elements.slice(1, 4),
    { ...VALID_SPEC.elements[4]!, visibleWhen: { filter: "period", in: ["fy"] } } as ReportLayoutSpec["elements"][number],
    VALID_SPEC.elements[5]!,
    {
      id: "filters",
      type: "filter_bar",
      props: { filters: [{ id: "period", label: "期间", options: [{ value: "fy", label: "全年" }, { value: "h1", label: "上半年" }], defaultValue: "fy" }] },
    },
  ],
};

type Mutate = (spec: ReportLayoutSpec) => unknown;

const clone = (spec: ReportLayoutSpec): ReportLayoutSpec => structuredClone(spec);
const withElements = (mutate: (elements: any[]) => void): Mutate => (spec) => {
  const next = clone(spec) as any;
  mutate(next.elements);
  return next;
};
/** A case on `FILTERED_SPEC`, whatever spec the runner passes. */
const withFilters = (mutate: (elements: any[]) => void): Mutate => () => withElements(mutate)(FILTERED_SPEC);

export interface InvalidCase {
  name: string;
  build: Mutate;
  expected: ReportLayoutError;
}

export const INVALID_CASES: readonly InvalidCase[] = [
  { name: "schema: unknown prop", build: withElements((e) => (e[1].props.color = "red")), expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/1/props/color", problem: "unknown" }] } },
  { name: "schema: leaf with children", build: withElements((e) => (e[3].children = ["margin"])), expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/3/children", problem: "unknown" }] } },
  {
    name: "schema: dynamic_report.v1 refused",
    build: (s) => {
      const n = clone(s) as any;
      n.schemaVersion = "dynamic_report.v1";
      return n;
    },
    expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/schemaVersion", problem: "value", expected: '"dynamic_report.v2"' }] },
  },
  {
    name: "schema: model-filled table rows refused",
    build: () => withElements((e) => (e[2].props.rows = [{ contract_id: "CTR-1001" }]))(TABLE_SPEC),
    expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/2/props/rows", problem: "unknown" }] },
  },
  {
    // A literal key keeps its dots and slashes: the pointer names the key to remove, not a nested field.
    name: "schema: literal key with a dot",
    build: withElements((e) => (e[5]["props.citations/x"] = e[5].props.citations)),
    expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/5/props.citations~1x", problem: "unknown" }] },
  },
  {
    // Every field the schema refuses comes back at once: props fields written on the element, a wrong type, a value outside the enum.
    name: "schema: every refused field",
    build: withElements((e) => {
      e[3].emphasis = e[3].props.emphasis;
      delete e[3].props.emphasis;
      e[5].citations = e[5].props.citations;
      delete e[5].props.citations;
      e[2].props.columns = "2";
      e[4].props.emphasis = "large";
    }),
    expected: {
      code: "REPORT_SPEC_INVALID",
      rule: "schema",
      issues: [
        { pointer: "/elements/2/props/columns", problem: "value", expected: "2 | 3" },
        { pointer: "/elements/3/props/emphasis", problem: "missing", expected: '"primary" | "compact"' },
        { pointer: "/elements/3/emphasis", problem: "unknown" },
        { pointer: "/elements/4/props/emphasis", problem: "value", expected: '"primary" | "compact"' },
        { pointer: "/elements/5/citations", problem: "unknown" },
      ],
    },
  },
  { name: "spec_bytes", build: withElements((e) => { for (let i = 0; i < 30; i += 1) e.push({ id: `pad_${i}`, type: "narrative", props: { markdown: "填".repeat(2000), citations: ["s_revenue"] } }); }), expected: { code: "REPORT_SPEC_INVALID", field: "", rule: "spec_bytes" } },
  { name: "duplicate_id", build: withElements((e) => (e[4].id = "revenue")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].id", rule: "duplicate_id" } },
  { name: "root_not_report_root", build: (s) => ({ ...clone(s), root: "profit" }), expected: { code: "REPORT_SPEC_INVALID", field: "root", rule: "root_not_report_root" } },
  { name: "multiple_report_root", build: withElements((e) => e.push({ id: "root2", type: "report_root", props: { title: "另一个", layout: "report" }, children: ["profit"] })), expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].type", rule: "multiple_report_root" } },
  { name: "unknown_child", build: withElements((e) => e[1].children.push("ghost")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[1].children[2]", rule: "unknown_child" } },
  { name: "multiple_parents", build: withElements((e) => e[1].children.push("revenue")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[2].children[0]", rule: "multiple_parents" } },
  { name: "cycle: child is root", build: withElements((e) => e[1].children.push("root")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[1].children[2]", rule: "cycle" } },
  {
    name: "cycle: detached loop",
    build: withElements((e) => {
      e.push({ id: "loop_a", type: "section", props: { heading: "甲" }, children: ["loop_b"] });
      e.push({ id: "loop_b", type: "section", props: { heading: "乙" }, children: ["loop_a"] });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6]", rule: "cycle" },
  },
  {
    name: "orphan",
    build: withElements((e) => {
      e.push({ id: "lost", type: "section", props: { heading: "孤儿" }, children: ["solo"] });
      e.push({ id: "solo", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6]", rule: "orphan" },
  },
  {
    name: "depth",
    build: withElements((e) => {
      e[0].children = ["outer"];
      e.push({ id: "outer", type: "section", props: { heading: "外层" }, children: ["profit"] });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[3]", rule: "depth" },
  },
  {
    name: "tabs_child_not_tab_panel",
    build: withElements((e) => {
      e[0].children = ["profit", "switch"];
      e.push({ id: "switch", type: "tabs", props: { defaultTabId: "tab_a" }, children: ["tab_a", "solo"] });
      e.push({ id: "tab_a", type: "tab_panel", props: { label: "甲" }, children: ["solo_a"] });
      e.push({ id: "solo", type: "data_block", props: { sourceId: "s_margin", emphasis: "compact" } });
      e.push({ id: "solo_a", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].children[1]", rule: "tabs_child_not_tab_panel" },
  },
  {
    name: "tab_panel_outside_tabs",
    build: withElements((e) => {
      e[0].children = ["profit", "panel"];
      e.push({ id: "panel", type: "tab_panel", props: { label: "甲" }, children: ["solo"] });
      e.push({ id: "solo", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6]", rule: "tab_panel_outside_tabs" },
  },
  {
    name: "default_tab_missing",
    build: withElements((e) => {
      e[0].children = ["profit", "switch"];
      e.push({ id: "switch", type: "tabs", props: { defaultTabId: "tab_c" }, children: ["tab_a", "tab_b"] });
      e.push({ id: "tab_a", type: "tab_panel", props: { label: "甲" }, children: ["solo_a"] });
      e.push({ id: "tab_b", type: "tab_panel", props: { label: "乙" }, children: ["solo_b"] });
      e.push({ id: "solo_a", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
      e.push({ id: "solo_b", type: "data_block", props: { sourceId: "s_margin", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.defaultTabId", rule: "default_tab_missing" },
  },
  {
    name: "grid_nested_container",
    build: withElements((e) => {
      e[0].children = ["profit", "outer_grid"];
      e.push({ id: "outer_grid", type: "grid", props: { columns: 2 }, children: ["solo", "inner"] });
      e.push({ id: "inner", type: "grid", props: { columns: 2 }, children: ["solo_a", "solo_b"] });
      e.push({ id: "solo", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
      e.push({ id: "solo_a", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
      e.push({ id: "solo_b", type: "data_block", props: { sourceId: "s_margin", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].children[1]", rule: "grid_nested_container" },
  },
  { name: "duplicate_source_id", build: (s) => { const n = clone(s); n.sources.push({ ...n.sources[0]! }); return n; }, expected: { code: "REPORT_SPEC_INVALID", field: "sources[2].sourceId", rule: "duplicate_source_id" } },
  { name: "unknown_source: data_block", build: withElements((e) => (e[4].props.sourceId = "s_ghost")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].props.sourceId", rule: "unknown_source" } },
  { name: "unknown_source: citation", build: withElements((e) => (e[5].props.citations = ["s_revenue", "s_ghost"])), expected: { code: "REPORT_SPEC_INVALID", field: "elements[5].props.citations[1]", rule: "unknown_source" } },
  { name: "source_not_mounted", build: (s) => { const n = clone(s); n.sources.push({ sourceId: "s_spare", kind: "price_chart", binding: null }); return n; }, expected: { code: "REPORT_SPEC_INVALID", field: "sources[2]", rule: "source_not_mounted" } },
  { name: "duplicate_column", build: () => withElements((e) => (e[2].props.columns = ["contract_id", "customer", "contract_id"]))(TABLE_SPEC), expected: { code: "REPORT_SPEC_INVALID", field: "elements[2].props.columns[2]", rule: "duplicate_column" } },
  { name: "raw_html", build: withElements((e) => (e[5].props.markdown = "营业额按年增长 12.3%<script>x</script>")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[5].props.markdown", rule: "raw_html" } },
  { name: "schema: visibleWhen on the root", build: withFilters((e) => (e[0].visibleWhen = { filter: "period", in: ["fy"] })), expected: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/0/visibleWhen", problem: "unknown" }] } },
  { name: "filter_bar_placement", build: withFilters((e) => { e[0].children = ["profit"]; e[1].children.push("filters"); }), expected: { code: "REPORT_SPEC_INVALID", field: "elements[6]", rule: "filter_bar_placement" } },
  { name: "multiple_filter_bar", build: withFilters((e) => { e.push({ ...structuredClone(e[6]), id: "filters_2" }); e[0].children.push("filters_2"); }), expected: { code: "REPORT_SPEC_INVALID", field: "elements[7]", rule: "multiple_filter_bar" } },
  { name: "duplicate_filter_id", build: withFilters((e) => e[6].props.filters.push(structuredClone(e[6].props.filters[0]))), expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.filters[1].id", rule: "duplicate_filter_id" } },
  { name: "duplicate_filter_value", build: withFilters((e) => (e[6].props.filters[0].options[1].value = "fy")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.filters[0].options[1].value", rule: "duplicate_filter_value" } },
  { name: "default_filter_value_missing", build: withFilters((e) => (e[6].props.filters[0].defaultValue = "q3")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.filters[0].defaultValue", rule: "default_filter_value_missing" } },
  { name: "visible_when_unknown_filter", build: withFilters((e) => (e[4].visibleWhen.filter = "market")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].visibleWhen.filter", rule: "visible_when_unknown_filter" } },
  { name: "visible_when_unknown_value", build: withFilters((e) => (e[4].visibleWhen.in = ["fy", "q3"])), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].visibleWhen.in[1]", rule: "visible_when_unknown_value" } },
  { name: "visibleWhen without a filter bar", build: withElements((e) => (e[4].visibleWhen = { filter: "period", in: ["fy"] })), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].visibleWhen.filter", rule: "visible_when_unknown_filter" } },
  { name: "filter_empty_container: the root", build: withFilters((e) => (e[1].visibleWhen = { filter: "period", in: ["fy"] })), expected: { code: "REPORT_SPEC_INVALID", field: "elements[0]", rule: "filter_empty_container" } },
  { name: "filter_empty_container: a grid", build: withFilters((e) => (e[3].visibleWhen = { filter: "period", in: ["h1"] }, e[4].visibleWhen.in = ["h1"])), expected: { code: "REPORT_SPEC_INVALID", field: "elements[2]", rule: "filter_empty_container" } },
];

type PatchEdits = "title" | "reorder" | "addSource" | "removeMargin" | "removeRevenue" | "reviseReading" | "optionalFields";

/** Element-ID patch edits against VALID_SPEC. */
export const PATCH_SCENARIO: Readonly<Record<PatchEdits, readonly ReportPatchOp[]>> = {
  title: [{ op: "update_element", elementId: "root", props: { title: "Earnings overview" } }],
  reorder: [{ op: "set_children", elementId: "blocks", children: ["margin", "revenue"] }],
  addSource: [
    { op: "add_source", source: { sourceId: "s_price", kind: "price_chart", binding: { opaque: "price history" } } },
    { op: "add_element", parentId: "profit", element: { id: "price", type: "data_block", props: { sourceId: "s_price", emphasis: "primary" } } },
    { op: "update_element", elementId: "reading", props: { citations: ["s_revenue", "s_price", "s_margin"] } },
  ],
  removeMargin: [
    { op: "set_children", elementId: "profit", children: ["revenue", "reading"] },
    { op: "update_element", elementId: "reading", props: { citations: ["s_revenue"] } },
    { op: "remove_element", elementId: "margin" },
    { op: "remove_element", elementId: "blocks" },
    { op: "remove_source", sourceId: "s_margin" },
  ],
  removeRevenue: [
    { op: "set_children", elementId: "profit", children: ["margin"] },
    { op: "remove_element", elementId: "reading" },
    { op: "remove_element", elementId: "revenue" },
    { op: "remove_element", elementId: "blocks" },
    { op: "remove_source", sourceId: "s_revenue" },
  ],
  reviseReading: [{
    op: "update_element",
    elementId: "reading",
    props: { markdown: "腾讯控股（00700）营业额约 6,603亿。", citations: ["s_revenue", "s_margin"] },
  }],
  optionalFields: [
    { op: "update_element", elementId: "root", props: { subtitle: "Annual results" } },
    { op: "update_element", elementId: "root", props: { subtitle: null } },
    { op: "update_element", elementId: "profit", props: { description: "Annual earnings" } },
    { op: "update_element", elementId: "profit", props: { description: null } },
  ],
};

const patch = (ops: unknown[]) => ({ reportId: "r1", baseRev: 1, ops });
const invalidPatch = (rule: Exclude<ReportPatchError["rule"], "schema">, opIndex = 0) => ({
  code: "REPORT_PATCH_INVALID", rule, opIndex,
} as const);

/** One refusal per patch rule, plus legacy JSON-Pointer path refusal. Application failures start from VALID_SPEC. */
export const INVALID_PATCH_CASES: readonly { name: string; input: unknown; expected: ReportPatchError }[] = [
  { name: "patch bytes before schema", input: { oversize: "字".repeat(6_000) }, expected: invalidPatch("patch_bytes", -1) },
  {
    name: "legacy JSON Pointer path op refused",
    input: patch([{ op: "replace", path: "/elements/0/props/title", value: "Legacy" }]),
    expected: {
      code: "REPORT_PATCH_INVALID", rule: "schema",
      issues: [{
        pointer: "/ops/0/op",
        problem: "value",
        expected: '"update_element" | "set_children" | "add_element" | "remove_element" | "add_source" | "remove_source"',
      }],
    },
  },
  { name: "missing element on update_element", input: patch([{ op: "update_element", elementId: "ghost", props: { title: "Nope" } }]), expected: invalidPatch("element_not_found") },
  {
    name: "missing parent on add_element",
    input: patch([{ op: "add_element", parentId: "ghost", element: { id: "extra", type: "narrative", props: { markdown: "Hi" } } }]),
    expected: invalidPatch("parent_not_found"),
  },
  {
    name: "leaf is not a container",
    input: patch([{ op: "set_children", elementId: "reading", children: ["revenue"] }]),
    expected: invalidPatch("element_not_container"),
  },
  {
    name: "duplicate element id on add_element",
    input: patch([{ op: "add_element", parentId: "profit", element: { id: "reading", type: "narrative", props: { markdown: "Dup" } } }]),
    expected: invalidPatch("duplicate_element_id"),
  },
  { name: "root removal", input: patch([{ op: "remove_element", elementId: "root" }]), expected: invalidPatch("root_remove_forbidden") },
  {
    name: "out of bounds insertion",
    input: patch([{ op: "add_element", parentId: "profit", index: 5, element: { id: "extra", type: "narrative", props: { markdown: "Hi" } } }]),
    expected: invalidPatch("index_out_of_bounds"),
  },
  { name: "missing source on remove_source", input: patch([{ op: "remove_source", sourceId: "s_ghost" }]), expected: invalidPatch("source_not_found") },
  {
    name: "reuse after removal in the same patch",
    input: patch([{ op: "remove_source", sourceId: "s_margin" }, { op: "add_source", source: VALID_SPEC.sources[1] }]),
    expected: invalidPatch("source_id_reused", 1),
  },
  {
    name: "replacing a data element's sourceId",
    input: patch([{ op: "update_element", elementId: "margin", props: { sourceId: "s_revenue" } }]),
    expected: invalidPatch("source_replace_forbidden"),
  },
];
