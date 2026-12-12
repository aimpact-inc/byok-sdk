import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  REPORT_LIMITS,
  REPORT_PATCH_RULES,
  REPORT_SPEC_RULES,
  applyReportSpecPatch,
  defaultReportFilterSelection,
  visibleReportElements,
  parseReportPatch,
  reportLayoutSpec,
  validateReportLayout,
  type ReportLayoutSpec,
  type ReportPatchOp,
  type ReportResult,
} from "../report-layout";
import {
  INVALID_CASES,
  INVALID_PATCH_CASES,
  PATCH_SCENARIO,
  VALID_SPEC,
  FILTERED_SPEC,
} from "../report-layout-testing";

describe("validateReportLayout", () => {
  it("accepts the golden spec", () => {
    expect(validateReportLayout(VALID_SPEC)).toEqual({ ok: true, value: VALID_SPEC });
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

  it("refuses a block that two data_block elements mount", () => {
    const spec = structuredClone(VALID_SPEC);
    spec.elements[2] = { id: "blocks", type: "grid", props: { columns: 3 }, children: ["revenue", "margin", "again"] };
    spec.elements.push({ id: "again", type: "data_block", props: { blockId: "b_revenue", emphasis: "compact" } });
    expect(validateReportLayout(spec)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", field: "elements[6].props.blockId", rule: "duplicate_block_id" },
    });
  });

  it("has a golden case for every structural spec rule", () => {
    const covered = new Set<string>(INVALID_CASES.map((c) => c.expected.rule));
    // `forbidden_term` is the host's text check (gen-ui `checkText`), not a structural rule.
    expect(REPORT_SPEC_RULES.filter((rule) => rule !== "forbidden_term" && !covered.has(rule))).toEqual([]);
  });

  it("exports a JSON Schema for providers", () => {
    const schema = z.toJSONSchema(reportLayoutSpec, { io: "input" });
    expect(JSON.stringify(schema).length).toBeLessThan(8 * 1024);
  });
});

describe("report patches", () => {
  const input = (ops: readonly unknown[]) => ({ reportId: "r1", baseRev: 1, ops });
  const accepted = <T>(result: ReportResult<T, unknown>): T => {
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value;
  };
  const apply = (spec: ReportLayoutSpec, ops: readonly ReportPatchOp[]) =>
    accepted(applyReportSpecPatch(spec, accepted(parseReportPatch(input(ops))).ops));

  it.each(INVALID_PATCH_CASES)("refuses $name without editing its input", ({ input, expected }) => {
    const original = structuredClone(VALID_SPEC);
    const parsed = parseReportPatch(input);
    expect(parsed.ok ? applyReportSpecPatch(VALID_SPEC, parsed.value.ops) : parsed).toEqual({ ok: false, error: expected });
    expect(VALID_SPEC).toEqual(original);
  });

  it("adds a filter bar and a condition on an existing element atomically", () => {
    const candidate = apply(VALID_SPEC, [
      { op: "add", path: "/elements/-", value: FILTERED_SPEC.elements[6] },
      { op: "add", path: "/elements/0/children/0", value: "filters" },
      { op: "add", path: "/elements/4/visibleWhen", value: { filter: "period", in: ["fy"] } },
    ]);
    expect(validateReportLayout(candidate)).toEqual({ ok: true, value: FILTERED_SPEC });
  });

  const replaceFilters = {
    op: "replace", path: "/elements/6/props/filters",
    value: [{ id: "period", label: "期间", options: [{ value: "h1", label: "上半年" }, { value: "h2", label: "下半年" }], defaultValue: "h1" }],
  } as const;

  it("revalidates the filter rules on a patched filter bar", () => {
    const patched = apply(FILTERED_SPEC, [replaceFilters]);
    expect(validateReportLayout(patched)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "visible_when_unknown_value", field: "elements[4].visibleWhen.in[0]" },
    });
  });

  it("replaces an existing condition in the same patch as its filter options", () => {
    const condition = { filter: "period", in: ["h2"] };
    const candidate = apply(FILTERED_SPEC, [replaceFilters, { op: "replace", path: "/elements/4/visibleWhen", value: condition }]);
    expect(accepted(validateReportLayout(candidate)).elements[4]).toMatchObject({ id: "margin", visibleWhen: condition });
  });

  it("clears a condition before removing a lower-index filter bar and refuses the shifted target in reverse order", () => {
    const elements = [...FILTERED_SPEC.elements];
    elements.splice(4, 0, elements.pop()!);
    const spec = { ...FILTERED_SPEC, elements };
    const clearCondition = { op: "remove", path: "/elements/5/visibleWhen" } as const;
    const removeBar = [{ op: "remove", path: "/elements/0/children/0" }, { op: "remove", path: "/elements/4" }] as const;

    expect(validateReportLayout(apply(spec, [clearCondition, ...removeBar]))).toEqual({ ok: true, value: VALID_SPEC });
    const reversed = accepted(parseReportPatch(input([...removeBar, clearCondition])));
    expect(applyReportSpecPatch(spec, reversed.ops)).toEqual({
      ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "path_not_found", opIndex: 2 },
    });
  });

  it.each([
    { op: "replace", path: "/elements/3/visibleWhen", value: { filter: "period", in: ["fy"] } },
    { op: "remove", path: "/elements/3/visibleWhen" },
  ])("refuses $op when the element has no condition", op => {
    const parsed = accepted(parseReportPatch(input([op])));
    expect(applyReportSpecPatch(FILTERED_SPEC, parsed.ops)).toEqual({
      ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "path_not_found", opIndex: 0 },
    });
  });

  it.each([
    { condition: { filter: "market", in: ["fy"] }, rule: "visible_when_unknown_filter", field: "elements[4].visibleWhen.filter" },
    { condition: { filter: "period", in: ["q1"] }, rule: "visible_when_unknown_value", field: "elements[4].visibleWhen.in[0]" },
  ])("refuses a patched condition with $rule", ({ condition, rule, field }) => {
    const candidate = apply(FILTERED_SPEC, [{ op: "replace", path: "/elements/4/visibleWhen", value: condition }]);
    expect(validateReportLayout(candidate)).toEqual({ ok: false, error: { code: "REPORT_SPEC_INVALID", rule, field } });
  });

  it("lets the shared schema refuse a condition on the root", () => {
    const candidate = apply(FILTERED_SPEC, [{ op: "add", path: "/elements/0/visibleWhen", value: { filter: "period", in: ["fy"] } }]);
    expect(validateReportLayout(candidate)).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: [{ pointer: "/elements/0/visibleWhen", problem: "unknown" }] },
    });
  });

  it("validates each patch when clearing conditions across a subtree", () => {
    const condition = { filter: "period", in: ["fy"] };
    const spec = accepted(validateReportLayout(apply(FILTERED_SPEC, [
      { op: "add", path: "/elements/2/visibleWhen", value: condition },
      { op: "add", path: "/elements/3/visibleWhen", value: condition },
    ])));
    const clearGrid = { op: "remove", path: "/elements/2/visibleWhen" } as const;

    expect(validateReportLayout(apply(spec, [clearGrid]))).toEqual({
      ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "filter_empty_container", field: "elements[2]" },
    });
    const afterChild = accepted(validateReportLayout(apply(spec, [{ op: "remove", path: "/elements/3/visibleWhen" }])));
    expect(validateReportLayout(apply(afterChild, [clearGrid]))).toEqual({ ok: true, value: FILTERED_SPEC });
  });

  it("has a golden fixture for every patch rule", () => {
    expect(new Set(INVALID_PATCH_CASES.map(({ expected }) => expected.rule))).toEqual(new Set(REPORT_PATCH_RULES));
  });

  it.each(["copy", "test"])("refuses %s as an unsupported op", op => {
    expect(parseReportPatch(input([{ op, path: "/elements/0/props/title" }]))).toMatchObject({
      ok: false, error: { rule: "schema", issues: [{ pointer: "/ops/0/op" }] },
    });
  });

  it.each([
    "", "elements/0/props/title", "/schemaVersion", "/root", "/elements", "/blocks",
    "/elements/0", "/elements/0/id", "/elements/0/type", "/elements/0/props/constructor",
    "/elements/0/props/__proto__", "/elements/0/props/prototype", "/elements/0/props/~2",
    "/elements/0/props/title~1", "/elements/01/props/title", "/elements/-1/props/title",
    "/elements/0/children/-", "/elements/5/props/citations/-", "/elements/4/visibleWhen/in/0", "/blocks/0", "/blocks/0/binding/widgetId",
    "/payload/blocks/0/attempts/0/snapshot", "/rev",
  ])("refuses a replacement at %j in preflight", path => {
    expect(parseReportPatch(input([{ op: "replace", path, value: {} }]))).toMatchObject({
      ok: false, error: { rule: "path_forbidden", opIndex: 0 },
    });
  });

  it("accepts the maximum op count and refuses one more", () => {
    const ops = Array(REPORT_LIMITS.maxOpsPerPatch).fill(PATCH_SCENARIO.title[0]);
    expect(parseReportPatch(input(ops)).ok).toBe(true);
    expect(parseReportPatch(input([...ops, ops[0]]))).toMatchObject({
      ok: false, error: { rule: "schema", issues: [{ pointer: "/ops", problem: "too_big" }] },
    });
  });

  it("edits text and layout", () => {
    const spec = accepted(validateReportLayout(apply(VALID_SPEC, [...PATCH_SCENARIO.title, ...PATCH_SCENARIO.reorder, ...PATCH_SCENARIO.optionalFields])));
    expect(spec.elements[0]).toMatchObject({ props: { title: "Earnings overview" } });
    expect(spec.elements[0]!.props).not.toHaveProperty("subtitle");
    expect(spec.elements[1]!.props).not.toHaveProperty("description");
    expect(spec.elements[2]).toMatchObject({ children: ["margin", "revenue"] });
  });

  it("adds and mounts a block atomically", () => {
    const spec = accepted(validateReportLayout(apply(VALID_SPEC, PATCH_SCENARIO.addBlock)));
    expect(spec.blocks.map(block => block.blockId)).toEqual(["b_revenue", "b_margin", "b_price"]);
    expect(spec.elements[1]).toMatchObject({ children: ["blocks", "reading", "price"] });
    expect(spec.elements[5]).toMatchObject({ props: { citations: ["b_revenue", "b_price", "b_margin"] } });
  });

  it("removes a cited block together with its citation", () => {
    const spec = accepted(validateReportLayout(apply(VALID_SPEC, PATCH_SCENARIO.removeMargin)));
    expect(spec.blocks.map(block => block.blockId)).toEqual(["b_revenue"]);
  });

  it("lets the shared layout schema diagnose invalid values after the whole edit", () => {
    const candidate = apply(VALID_SPEC, [
      ...PATCH_SCENARIO.title,
      { op: "add", path: "/elements/3/props/subtitle", value: "Invalid here" },
      { op: "replace", path: "/elements/2/children", value: false },
    ]);
    expect(validateReportLayout(candidate)).toMatchObject({ ok: false, error: {
      code: "REPORT_SPEC_INVALID", rule: "schema", issues: [
        { pointer: "/elements/2/children", problem: "type" }, { pointer: "/elements/3/props/subtitle", problem: "unknown" },
      ],
    } });
  });
});
