import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  REPORT_LAYOUT_SCHEMA_VERSION,
  REPORT_LIMITS,
  REPORT_PATCH_RULES,
  REPORT_SPEC_RULES,
  applyReportSpecPatch,
  defaultReportFilterSelection,
  parseReportPatch,
  reportLayoutSpec,
  translateReportSpec,
  validateReportLayout,
  visibleReportElements,
  type ReportLayoutSpec,
  type ReportPatchOp,
  type ReportResult,
} from "../report-layout";
import {
  FILTERED_SPEC,
  INVALID_CASES,
  INVALID_PATCH_CASES,
  PATCH_SCENARIO,
  PURE_NARRATIVE_SPEC,
  TABLE_SPEC,
  VALID_SPEC,
} from "../report-layout-testing";

describe("validateReportLayout", () => {
  it("accepts the golden data-block, table, and pure-narrative specs", () => {
    expect(REPORT_LAYOUT_SCHEMA_VERSION).toBe("dynamic_report.v2");
    expect(validateReportLayout(VALID_SPEC)).toEqual({ ok: true, value: VALID_SPEC });
    expect(validateReportLayout(TABLE_SPEC)).toEqual({ ok: true, value: TABLE_SPEC });
    expect(validateReportLayout(PURE_NARRATIVE_SPEC)).toEqual({ ok: true, value: PURE_NARRATIVE_SPEC });
  });

  it("refuses v1 specs, mixed v1/v2 fields, and zero-source specs that reference tables or citations", () => {
    expect(validateReportLayout({
      schemaVersion: "dynamic_report.v1",
      root: "root",
      elements: VALID_SPEC.elements,
      blocks: [{ blockId: "b_revenue", kind: "statement_chart", binding: {} }],
    })).toMatchObject({ ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "schema" } });

    expect(validateReportLayout({
      ...VALID_SPEC,
      blocks: [{ blockId: "b_legacy", kind: "statement_chart", binding: {} }],
    })).toMatchObject({
      ok: false,
      error: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/blocks", problem: "unknown" }] },
    });

    expect(validateReportLayout({
      ...PURE_NARRATIVE_SPEC,
      elements: [
        { id: "root", type: "report_root", props: { title: "Bad", layout: "report" }, children: ["tbl"] },
        { id: "tbl", type: "table", props: { sourceId: "s_missing", columns: ["contract_id"] } },
      ],
    })).toEqual({
      ok: false,
      error: { code: "REPORT_SPEC_INVALID", field: "elements[1].props.sourceId", rule: "unknown_source" },
    });

    expect(validateReportLayout({
      ...PURE_NARRATIVE_SPEC,
      elements: [
        { id: "root", type: "report_root", props: { title: "Bad", layout: "report" }, children: ["note"] },
        { id: "note", type: "narrative", props: { markdown: "请核对到期合同", citations: ["s_missing"] } },
      ],
    })).toEqual({
      ok: false,
      error: { code: "REPORT_SPEC_INVALID", field: "elements[1].props.citations[0]", rule: "unknown_source" },
    });
  });

  it("accepts the golden spec with a filter bar, and shows what each filter value selects", () => {
    expect(validateReportLayout(FILTERED_SPEC)).toEqual({ ok: true, value: FILTERED_SPEC });
    expect(defaultReportFilterSelection(FILTERED_SPEC)).toEqual({ period: "fy" });
    expect([...visibleReportElements(FILTERED_SPEC, { period: "fy" })].sort()).toEqual(["blocks", "filters", "margin", "profit", "reading", "revenue", "root"]);
    expect(visibleReportElements(FILTERED_SPEC, { period: "h1" }).has("margin")).toBe(false);
    // A missing filter value hides what depends on it, and nothing else.
    expect(visibleReportElements(FILTERED_SPEC, {}).has("margin")).toBe(false);
    expect(defaultReportFilterSelection(VALID_SPEC)).toEqual({});
  });

  for (const testCase of INVALID_CASES)
    it(`rejects ${testCase.name}`, () => {
      const result = validateReportLayout(testCase.build(VALID_SPEC));
      expect(result).toEqual({ ok: false, error: testCase.expected });
    });

  it("refuses a source that two data elements mount", () => {
    const spec = structuredClone(VALID_SPEC);
    spec.elements[2] = { id: "blocks", type: "grid", props: { columns: 3 }, children: ["revenue", "margin", "again"] };
    spec.elements.push({ id: "again", type: "data_block", props: { sourceId: "s_revenue", emphasis: "compact" } });
    expect(validateReportLayout(spec)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.sourceId", rule: "duplicate_source_id" },
    });
  });

  it("has a golden case for every structural spec rule", () => {
    const covered = new Set<string>(INVALID_CASES.map((c) => c.expected.rule));
    // `forbidden_term` is the host's text check (gen-ui `checkText`), not a structural rule.
    expect(REPORT_SPEC_RULES.filter((rule) => rule !== "forbidden_term" && !covered.has(rule))).toEqual([]);
  });

  it("exports a compact JSON Schema for providers", () => {
    const schema = z.toJSONSchema(reportLayoutSpec, { io: "input" });
    expect(JSON.stringify(schema).length).toBeLessThan(10 * 1024);
  });

  it("translates table, data_block, and pure-narrative specs into A2UI submissions", () => {
    const tableOut = translateReportSpec(TABLE_SPEC, () => ({
      ok: true, catalogId: "aimpact-inc/byok/data/v1", component: "DataTable",
    }));
    expect(tableOut.ok).toBe(true);
    if (!tableOut.ok) return;
    expect(tableOut.value.components).toContainEqual({
      id: "renewals_table",
      component: "DataTable",
      "@catalogId": "aimpact-inc/byok/data/v1",
      snapshot: { "@path": "/bindings/s_renewals" },
      columns: ["contract_id", "customer", "days_left", "arr_usd"],
      title: "到期合同",
      layout: "full",
    });
    expect(tableOut.value.fields.renewals_table).toEqual({ title: "/elements/2/props/title" });
    expect(tableOut.value.components).toContainEqual({
      id: "reading",
      component: "Narrative",
      text: "合同 CTR-1001 距离到期还有 5 天。",
      citations: ["renewals_table"],
    });

    const narrativeOut = translateReportSpec(PURE_NARRATIVE_SPEC, () => {
      throw new Error("no sources to translate");
    });
    expect(narrativeOut.ok).toBe(true);
    if (!narrativeOut.ok) return;
    expect(narrativeOut.value.bindings).toEqual({});
    expect(narrativeOut.value.components).toContainEqual({
      id: "note",
      component: "Narrative",
      text: "请核对到期合同",
    });
  });
});

describe("report patches (element-ID)", () => {
  const input = (ops: readonly unknown[]) => ({ reportId: "r1", baseRev: 1, ops });
  const accepted = <T>(result: ReportResult<T, unknown>): T => {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };
  const apply = (spec: ReportLayoutSpec, ops: readonly ReportPatchOp[]) =>
    accepted(applyReportSpecPatch(spec, accepted(parseReportPatch(input(ops))).ops));

  it.each(INVALID_PATCH_CASES)("refuses $name without editing its input", ({ input: patchInput, expected }) => {
    const original = structuredClone(VALID_SPEC);
    const parsed = parseReportPatch(patchInput);
    expect(parsed.ok ? applyReportSpecPatch(VALID_SPEC, parsed.value.ops) : parsed).toEqual({ ok: false, error: expected });
    expect(VALID_SPEC).toEqual(original);
  });

  it("refuses an update_element op that sets neither props nor visibleWhen", () => {
    expect(parseReportPatch(input([{ op: "update_element", elementId: "root" }]))).toEqual({
      ok: false,
      error: {
        code: "REPORT_PATCH_INVALID",
        rule: "schema",
        issues: [{ pointer: "/ops/0", problem: "missing", expected: "props or visibleWhen" }],
      },
    });
  });

  it("reorders table columns and edits summary while forbidding source replacement", () => {
    const reordered = apply(TABLE_SPEC, [
      { op: "update_element", elementId: "renewals_table", props: { columns: ["customer", "contract_id", "days_left"] } },
      { op: "update_element", elementId: "reading", props: { markdown: "按客户排序查看 CTR-1001（5 天）。" } },
    ]);
    const validated = accepted(validateReportLayout(reordered));
    expect(validated.elements.find((el) => el.id === "renewals_table")).toMatchObject({
      type: "table",
      props: { sourceId: "s_renewals", columns: ["customer", "contract_id", "days_left"], title: "到期合同" },
    });

    const parsed = accepted(parseReportPatch(input([
      { op: "update_element", elementId: "renewals_table", props: { sourceId: "s_other" } },
    ])));
    expect(applyReportSpecPatch(TABLE_SPEC, parsed.ops)).toEqual({
      ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "source_replace_forbidden", opIndex: 0 },
    });
  });

  it("forbids replacing a data element's sourceId via remove_element + add_element with the same id", () => {
    const parsed = accepted(parseReportPatch(input([
      { op: "add_source", source: { sourceId: "s_new", kind: "data_table", binding: { opaque: "new" } } },
      { op: "remove_element", elementId: "renewals_table" },
      { op: "add_element", parentId: "summary", element: { id: "renewals_table", type: "table", props: { sourceId: "s_new", columns: ["contract_id"] } } },
    ])));
    expect(applyReportSpecPatch(TABLE_SPEC, parsed.ops)).toEqual({
      ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "source_replace_forbidden", opIndex: 2 },
    });
  });

  it("adds a filter bar and a condition on an existing element atomically", () => {
    const candidate = apply(VALID_SPEC, [
      { op: "add_element", parentId: "root", index: 0, element: FILTERED_SPEC.elements[6]! },
      { op: "update_element", elementId: "margin", visibleWhen: { filter: "period", in: ["fy"] } },
    ]);
    expect(validateReportLayout(candidate)).toEqual({ ok: true, value: FILTERED_SPEC });
  });

  const replaceFilters: ReportPatchOp = {
    op: "update_element",
    elementId: "filters",
    props: {
      filters: [{ id: "period", label: "期间", options: [{ value: "h1", label: "上半年" }, { value: "h2", label: "下半年" }], defaultValue: "h1" }],
    },
  };

  it("revalidates the filter rules on a patched filter bar", () => {
    const patched = apply(FILTERED_SPEC, [replaceFilters]);
    expect(validateReportLayout(patched)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "visible_when_unknown_value", field: "elements[4].visibleWhen.in[0]" },
    });
  });

  it("replaces an existing condition in the same patch as its filter options", () => {
    const condition = { filter: "period", in: ["h2"] };
    const candidate = apply(FILTERED_SPEC, [replaceFilters, { op: "update_element", elementId: "margin", visibleWhen: condition }]);
    expect(accepted(validateReportLayout(candidate)).elements[4]).toMatchObject({ id: "margin", visibleWhen: condition });
  });

  it("clears a condition and removes the filter bar cleanly by elementId", () => {
    const candidate = apply(FILTERED_SPEC, [
      { op: "update_element", elementId: "margin", visibleWhen: null },
      { op: "remove_element", elementId: "filters" },
    ]);
    expect(validateReportLayout(candidate)).toEqual({ ok: true, value: VALID_SPEC });
  });

  it("lets the shared schema refuse a condition on the root", () => {
    const candidate = apply(FILTERED_SPEC, [{ op: "update_element", elementId: "root", visibleWhen: { filter: "period", in: ["fy"] } }]);
    expect(validateReportLayout(candidate)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/0/visibleWhen", problem: "unknown" }] },
    });
  });

  it("validates each patch when clearing conditions across a subtree", () => {
    const condition = { filter: "period", in: ["fy"] };
    const spec = accepted(validateReportLayout(apply(FILTERED_SPEC, [
      { op: "update_element", elementId: "blocks", visibleWhen: condition },
      { op: "update_element", elementId: "revenue", visibleWhen: condition },
    ])));
    const clearGrid: ReportPatchOp = { op: "update_element", elementId: "blocks", visibleWhen: null };

    expect(validateReportLayout(apply(spec, [clearGrid]))).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "filter_empty_container", field: "elements[2]" },
    });
    const afterChild = accepted(validateReportLayout(apply(spec, [{ op: "update_element", elementId: "revenue", visibleWhen: null }])));
    expect(validateReportLayout(apply(afterChild, [clearGrid]))).toEqual({ ok: true, value: FILTERED_SPEC });
  });

  it("has a golden fixture for every patch rule", () => {
    expect(new Set(INVALID_PATCH_CASES.map(({ expected }) => expected.rule))).toEqual(new Set(REPORT_PATCH_RULES));
  });

  it.each(["add", "remove", "replace", "copy", "test", "move"])("refuses legacy/unsupported op %s", op => {
    expect(parseReportPatch(input([{ op, path: "/elements/0/props/title" }]))).toMatchObject({
      ok: false, error: { rule: "schema", issues: [{ pointer: "/ops/0/op" }] },
    });
  });

  it("accepts the maximum op count and refuses one more", () => {
    const ops = Array(REPORT_LIMITS.maxOpsPerPatch).fill(PATCH_SCENARIO.title[0]);
    expect(parseReportPatch(input(ops)).ok).toBe(true);
    expect(parseReportPatch(input([...ops, ops[0]]))).toMatchObject({
      ok: false, error: { rule: "schema", issues: [{ pointer: "/ops", problem: "too_big" }] },
    });
  });

  it("edits text, layout, and optional fields", () => {
    const spec = accepted(validateReportLayout(apply(VALID_SPEC, [...PATCH_SCENARIO.title, ...PATCH_SCENARIO.reorder, ...PATCH_SCENARIO.optionalFields])));
    expect(spec.elements[0]).toMatchObject({ props: { title: "Earnings overview" } });
    expect(spec.elements[0]!.props).not.toHaveProperty("subtitle");
    expect(spec.elements[1]!.props).not.toHaveProperty("description");
    expect(spec.elements[2]).toMatchObject({ children: ["margin", "revenue"] });
  });

  it("adds and removes sources", () => {
    const added = accepted(validateReportLayout(apply(VALID_SPEC, PATCH_SCENARIO.addSource)));
    expect(added.sources.map((source) => source.sourceId)).toEqual(["s_revenue", "s_margin", "s_price"]);
    expect(added.elements.find((element) => element.id === "reading")).toMatchObject({ props: { citations: ["s_revenue", "s_price", "s_margin"] } });

    const trimmed = accepted(validateReportLayout(apply(VALID_SPEC, PATCH_SCENARIO.removeMargin)));
    expect(trimmed.sources.map((source) => source.sourceId)).toEqual(["s_revenue"]);
    expect(trimmed.elements.map((element) => element.id)).toEqual(["root", "profit", "revenue", "reading"]);

    const remaining = accepted(validateReportLayout(apply(VALID_SPEC, PATCH_SCENARIO.removeRevenue)));
    expect(remaining.sources.map((source) => source.sourceId)).toEqual(["s_margin"]);
    expect(remaining.elements.map((element) => element.id)).toEqual(["root", "profit", "margin"]);
  });

  it("rejects an attempt to smuggle __proto__ via update_element props", () => {
    const payload = JSON.parse('{"reportId":"r1","baseRev":1,"ops":[{"op":"update_element","elementId":"root","props":{"__proto__":{"polluted":true}}}]}');
    expect(parseReportPatch(payload)).toMatchObject({
      ok: false,
      error: { code: "REPORT_PATCH_INVALID", rule: "schema", issues: [{ pointer: "/ops/0/props/__proto__", problem: "unknown" }] },
    });
    const directCandidate = accepted(applyReportSpecPatch(VALID_SPEC, payload.ops));
    expect(validateReportLayout(directCandidate)).toMatchObject({
      ok: false,
      error: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/0/props/__proto__", problem: "unknown" }] },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
