/**
 * Golden fixtures for `dynamic_report.v1` (L1), published as
 * `@byok-sdk/protocol/report-layout/testing`. Every host that implements L1
 * runs these unchanged: one valid report, one invalid sample per structural
 * spec rule, and the patch edits. Number, text and retry cases belong to
 * gen-ui's shared fixtures (ADR-068).
 *
 * TEST USE ONLY. Import this entry from test code, never from runtime code.
 * It is a separate entry point that no runtime entry imports, so it never
 * reaches a runtime bundle. This module is the single copy of the fixtures:
 * hosts import it rather than keeping their own.
 */
import type { ReportLayoutError, ReportLayoutSpec, ReportPatchError, ReportPatchOp } from "./report-layout.js";

/** Two blocks under one grid, with a narrative citing both. */
export const VALID_SPEC: ReportLayoutSpec = {
  schemaVersion: "dynamic_report.v1",
  root: "root",
  elements: [
    { id: "root", type: "report_root", props: { title: "腾讯控股 FY25 盈利概览", layout: "report" }, children: ["profit"] },
    { id: "profit", type: "section", props: { heading: "盈利", description: "FY25 年报" }, children: ["blocks", "reading"] },
    { id: "blocks", type: "grid", props: { columns: 2 }, children: ["revenue", "margin"] },
    { id: "revenue", type: "data_block", props: { blockId: "b_revenue", emphasis: "primary" } },
    { id: "margin", type: "data_block", props: { blockId: "b_margin", emphasis: "compact" } },
    {
      id: "reading",
      type: "narrative",
      props: {
        markdown: "腾讯控股（00700）2025年营业额按年增长 12.3%，毛利率 45.7%，营业额约 6,603亿。",
        citations: ["b_revenue", "b_margin"],
      },
    },
  ],
  blocks: [
    { blockId: "b_revenue", kind: "statement_chart", binding: { opaque: "host binding for revenue" } },
    { blockId: "b_margin", kind: "metric_compare", binding: { opaque: "host binding for margin" } },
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
        { pointer: "/elements/5/props/citations", problem: "missing", expected: "array" },
        { pointer: "/elements/5/citations", problem: "unknown" },
      ],
    },
  },
  { name: "spec_bytes", build: withElements((e) => { for (let i = 0; i < 30; i += 1) e.push({ id: `pad_${i}`, type: "narrative", props: { markdown: "填".repeat(2000), citations: ["b_revenue"] } }); }), expected: { code: "REPORT_SPEC_INVALID", field: "", rule: "spec_bytes" } },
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
      e.push({ id: "solo", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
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
      e.push({ id: "solo", type: "data_block", props: { blockId: "b_margin", emphasis: "compact" } });
      e.push({ id: "solo_a", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].children[1]", rule: "tabs_child_not_tab_panel" },
  },
  {
    name: "tab_panel_outside_tabs",
    build: withElements((e) => {
      e[0].children = ["profit", "panel"];
      e.push({ id: "panel", type: "tab_panel", props: { label: "甲" }, children: ["solo"] });
      e.push({ id: "solo", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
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
      e.push({ id: "solo_a", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
      e.push({ id: "solo_b", type: "data_block", props: { blockId: "b_margin", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.defaultTabId", rule: "default_tab_missing" },
  },
  {
    name: "grid_nested_container",
    build: withElements((e) => {
      e[0].children = ["profit", "outer_grid"];
      e.push({ id: "outer_grid", type: "grid", props: { columns: 2 }, children: ["solo", "inner"] });
      e.push({ id: "inner", type: "grid", props: { columns: 2 }, children: ["solo_a", "solo_b"] });
      e.push({ id: "solo", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
      e.push({ id: "solo_a", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
      e.push({ id: "solo_b", type: "data_block", props: { blockId: "b_margin", emphasis: "compact" } });
    }),
    expected: { code: "REPORT_SPEC_INVALID", field: "elements[6].children[1]", rule: "grid_nested_container" },
  },
  { name: "duplicate_block_id", build: (s) => { const n = clone(s); n.blocks.push({ ...n.blocks[0]! }); return n; }, expected: { code: "REPORT_SPEC_INVALID", field: "blocks[2].blockId", rule: "duplicate_block_id" } },
  { name: "unknown_block: data_block", build: withElements((e) => (e[4].props.blockId = "b_ghost")), expected: { code: "REPORT_SPEC_INVALID", field: "elements[4].props.blockId", rule: "unknown_block" } },
  { name: "unknown_block: citation", build: withElements((e) => (e[5].props.citations = ["b_revenue", "b_ghost"])), expected: { code: "REPORT_SPEC_INVALID", field: "elements[5].props.citations[1]", rule: "unknown_block" } },
  { name: "block_not_mounted", build: (s) => { const n = clone(s); n.blocks.push({ blockId: "b_spare", kind: "price_chart", binding: null }); return n; }, expected: { code: "REPORT_SPEC_INVALID", field: "blocks[2]", rule: "block_not_mounted" } },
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

type PatchEdits = "title" | "reorder" | "addBlock" | "removeMargin" | "removeRevenue" | "reviseReading" | "optionalFields";

/** ADR-062 edits against VALID_SPEC. Append first; remove indices in descending order. */
export const PATCH_SCENARIO: Readonly<Record<PatchEdits, readonly ReportPatchOp[]>> = {
  title: [{ op: "replace", path: "/elements/0/props/title", value: "Earnings overview" }],
  reorder: [{ op: "replace", path: "/elements/2/children", value: ["margin", "revenue"] }],
  addBlock: [
    { op: "add", path: "/blocks/-", value: { blockId: "b_price", kind: "price_chart", binding: { opaque: "price history" } } },
    { op: "add", path: "/elements/-", value: { id: "price", type: "data_block", props: { blockId: "b_price", emphasis: "primary" } } },
    { op: "add", path: "/elements/1/children/-", value: "price" },
    { op: "add", path: "/elements/5/props/citations/1", value: "b_price" },
  ],
  removeMargin: [
    { op: "replace", path: "/elements/1/children/0", value: "revenue" },
    { op: "remove", path: "/elements/5/props/citations/1" },
    { op: "remove", path: "/elements/4" },
    { op: "remove", path: "/elements/2" },
    { op: "remove", path: "/blocks/1" },
  ],
  removeRevenue: [
    { op: "replace", path: "/elements/1/children", value: ["margin"] },
    { op: "remove", path: "/elements/5" },
    { op: "remove", path: "/elements/3" },
    { op: "remove", path: "/elements/2" },
    { op: "remove", path: "/blocks/0" },
  ],
  reviseReading: [{
    op: "replace", path: "/elements/5/props",
    value: { markdown: "腾讯控股（00700）营业额约 6,603亿。", citations: ["b_revenue", "b_margin"] },
  }],
  optionalFields: [
    { op: "add", path: "/elements/0/props/subtitle", value: "Annual results" },
    { op: "remove", path: "/elements/0/props/subtitle" },
    { op: "add", path: "/elements/1/props/description", value: "Annual earnings" },
    { op: "remove", path: "/elements/1/props/description" },
  ],
};

const patch = (ops: unknown[]) => ({ reportId: "r1", baseRev: 1, ops });
const invalidPatch = (rule: Exclude<ReportPatchError["rule"], "schema">, opIndex = 0) => ({
  code: "REPORT_PATCH_INVALID", rule, opIndex,
} as const);

/** One refusal per patch rule. Application failures start from VALID_SPEC. */
export const INVALID_PATCH_CASES: readonly { name: string; input: unknown; expected: ReportPatchError }[] = [
  { name: "patch bytes before schema", input: { oversize: "字".repeat(6_000) }, expected: invalidPatch("patch_bytes", -1) },
  {
    name: "operation outside the subset",
    input: patch([{ op: "move", path: "/elements/0/children/0", from: "/elements/1/children/0" }]),
    expected: {
      code: "REPORT_PATCH_INVALID", rule: "schema",
      issues: [{ pointer: "/ops/0/op", problem: "value", expected: '"add" | "remove" | "replace"' }],
    },
  },
  { name: "a block's immutable binding", input: patch([{ op: "replace", path: "/blocks/0/binding", value: {} }]), expected: invalidPatch("path_forbidden") },
  { name: "root removal", input: patch([{ op: "remove", path: "/elements/0" }]), expected: invalidPatch("root_remove_forbidden") },
  {
    name: "missing target on a later op", input: patch([...PATCH_SCENARIO.title, { op: "replace", path: "/elements/0/props/subtitle", value: "Absent" }]),
    expected: invalidPatch("path_not_found", 1),
  },
  { name: "out of bounds insertion", input: patch([{ op: "add", path: "/elements/0/children/2", value: "reading" }]), expected: invalidPatch("index_out_of_bounds") },
  {
    name: "reuse after removal in the same patch",
    input: patch([{ op: "remove", path: "/blocks/1" }, { op: "add", path: "/blocks/-", value: VALID_SPEC.blocks[1] }]),
    expected: invalidPatch("block_id_reused", 1),
  },
];
