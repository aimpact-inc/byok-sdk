/**
 * `dynamic_report.v2` layout layer (L1): a product-neutral report spec, its limits, its structural validator,
 * element-ID patch operations, and the translation of a spec into an A2UI report surface (ADR-068 D2, #3214, #3216).
 *
 * L1 knows no component, no finance field, and no product. Sources (`sources`) are separated from display elements
 * (`table`, `data_block`, `narrative`, `callout`): `table` declares only `sourceId` and ordered column keys while
 * rows, types, units, provenance, and snapshots belong to the Host. Pure narrative reports allow zero sources and zero
 * citations. The admitted surface, number/identifier/text checks, retries, and summary envelope belong to gen-ui's
 * host entry.
 */
import { z } from "zod";

export const REPORT_LAYOUT_SCHEMA_VERSION = "dynamic_report.v2" as const;

export const REPORT_LIMITS = {
  maxElements: 40,
  maxDepth: 4,
  maxSources: 8,
  maxTableColumns: 16,
  maxAttemptsPerBlock: 4,
  maxSpecBytes: 16 * 1024,
  maxPayloadBytes: 64 * 1024,
  maxOpsPerPatch: 16,
  maxPatchBytes: 16 * 1024,
  maxFilters: 3,
  maxFilterOptions: 8,
} as const;

/** Report-level failure codes of the report tools. Source-level codes are each host's own closed list. */
export const REPORT_ERROR_CODES = [
  "REPORT_SPEC_INVALID",
  "REPORT_NARRATIVE_UNSUPPORTED_NUMBER",
  "REPORT_PAYLOAD_LIMIT",
  "REPORT_NO_READY_BLOCK",
  "REPORT_PATCH_INVALID",
  "REPORT_REV_CONFLICT",
] as const;
export type ReportErrorCode = (typeof REPORT_ERROR_CODES)[number];

/** Closed list of `REPORT_SPEC_INVALID.rule`. */
export const REPORT_SPEC_RULES = [
  "schema",
  "spec_bytes",
  "duplicate_id",
  "root_not_report_root",
  "multiple_report_root",
  "unknown_child",
  "multiple_parents",
  "cycle",
  "orphan",
  "depth",
  "tabs_child_not_tab_panel",
  "tab_panel_outside_tabs",
  "default_tab_missing",
  "grid_nested_container",
  "duplicate_source_id",
  "unknown_source",
  "source_not_mounted",
  "duplicate_column",
  "raw_html",
  "forbidden_term",
  "filter_bar_placement",
  "multiple_filter_bar",
  "duplicate_filter_id",
  "duplicate_filter_value",
  "default_filter_value_missing",
  "visible_when_unknown_filter",
  "visible_when_unknown_value",
  "filter_empty_container",
] as const;
export type ReportSpecRule = (typeof REPORT_SPEC_RULES)[number];

/** Closed list of `REPORT_PATCH_INVALID.rule`. */
export const REPORT_PATCH_RULES = [
  "patch_bytes",
  "schema",
  "element_not_found",
  "parent_not_found",
  "element_not_container",
  "duplicate_element_id",
  "root_remove_forbidden",
  "index_out_of_bounds",
  "source_not_found",
  "source_id_reused",
  "source_replace_forbidden",
] as const;
export type ReportPatchRule = (typeof REPORT_PATCH_RULES)[number];

export const reportElementId = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
export const reportSourceId = z.string().regex(/^s_[a-z0-9_]{1,46}$/);
export const reportColumnKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/);
/** A filter's id and each of its option values. */
export const reportFilterKey = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/** Registry key of a host's source kind; opaque to L1. */
export const reportSourceKind = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);

const text = (max: number) => z.string().min(1).max(max);
const citations = z.array(reportSourceId).min(1).max(REPORT_LIMITS.maxSources).optional();

/**
 * Shows an element only while the report's filter `filter` has one of the values `in`. Readers filter on their own;
 * nothing goes back to the host, and a hidden element keeps its sources.
 */
export const reportVisibleWhen = z
  .object({ filter: reportFilterKey, in: z.array(reportFilterKey).min(1).max(REPORT_LIMITS.maxFilterOptions) })
  .strict()
  // One `$defs` entry in the JSON Schema instead of a copy on each element type that takes it.
  .meta({ id: "visibleWhen" });
export type ReportVisibleWhen = z.infer<typeof reportVisibleWhen>;

/** The report root, a tab panel and the filter bar always show; every other element may take `visibleWhen`. */
const filterable = { visibleWhen: reportVisibleWhen.optional() };

function container<T extends string, P extends z.ZodRawShape>(type: T, props: P, min: number, max: number, filtered = true) {
  return z
    .object({
      id: reportElementId,
      type: z.literal(type),
      props: z.object(props).strict(),
      children: z.array(reportElementId).min(min).max(max),
      ...(filtered ? filterable : {}),
    })
    .strict();
}
function leaf<T extends string, P extends z.ZodRawShape>(type: T, props: P, filtered = true) {
  return z.object({ id: reportElementId, type: z.literal(type), props: z.object(props).strict(), ...(filtered ? filterable : {}) }).strict();
}

const reportFilter = z
  .object({
    id: reportFilterKey,
    label: text(24),
    options: z.array(z.object({ value: reportFilterKey, label: text(24) }).strict()).min(2).max(REPORT_LIMITS.maxFilterOptions),
    defaultValue: reportFilterKey,
  })
  .strict();
export type ReportFilter = z.infer<typeof reportFilter>;

export const reportLayoutElement = z.discriminatedUnion("type", [
  container("report_root", { title: text(80), subtitle: text(140).optional(), layout: z.enum(["report", "dashboard"]) }, 1, 12, false),
  container("section", { heading: text(60), description: text(160).optional() }, 1, 8),
  container("grid", { columns: z.union([z.literal(2), z.literal(3)]) }, 2, 6),
  container("tabs", { defaultTabId: reportElementId }, 2, 5),
  container("tab_panel", { label: text(24) }, 1, 8, false),
  leaf("narrative", { markdown: text(2000), citations }),
  leaf("callout", { tone: z.enum(["info", "caution", "neutral"]), title: text(60), body: text(400), citations }),
  leaf("data_block", { sourceId: reportSourceId, emphasis: z.enum(["primary", "compact"]) }),
  leaf("table", {
    sourceId: reportSourceId,
    columns: z.array(reportColumnKey).min(1).max(REPORT_LIMITS.maxTableColumns),
    title: text(80).optional(),
    emphasis: z.enum(["primary", "compact"]).optional(),
  }),
  leaf("filter_bar", { filters: z.array(reportFilter).min(1).max(REPORT_LIMITS.maxFilters) }, false),
]);
export type ReportLayoutElement = z.infer<typeof reportLayoutElement>;
export type ReportLayoutElementType = ReportLayoutElement["type"];

/** One source as composed: its stable id, the host registry key, and the original binding the host reruns on retry. */
export const reportSourceSpec = z
  .object({ sourceId: reportSourceId, kind: reportSourceKind, binding: z.unknown() })
  .strict();
export type ReportSourceSpec = z.infer<typeof reportSourceSpec>;

export const reportLayoutSpec = z
  .object({
    schemaVersion: z.literal(REPORT_LAYOUT_SCHEMA_VERSION),
    root: reportElementId,
    elements: z.array(reportLayoutElement).min(2).max(REPORT_LIMITS.maxElements),
    sources: z.array(reportSourceSpec).max(REPORT_LIMITS.maxSources),
  })
  .strict();
export type ReportLayoutSpec = z.infer<typeof reportLayoutSpec>;

const reportId = z.string().min(1).max(160);
const patchProps = z.looseObject({});
const patchOps = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("update_element"),
    elementId: reportElementId,
    props: patchProps.optional(),
    visibleWhen: reportVisibleWhen.nullable().optional(),
  }).strict(),
  z.object({
    op: z.literal("set_children"),
    elementId: reportElementId,
    children: z.array(reportElementId).min(1).max(12),
  }).strict(),
  z.object({
    op: z.literal("add_element"),
    element: reportLayoutElement,
    parentId: reportElementId,
    index: z.number().int().min(0).optional(),
  }).strict(),
  z.object({
    op: z.literal("remove_element"),
    elementId: reportElementId,
  }).strict(),
  z.object({
    op: z.literal("add_source"),
    source: reportSourceSpec,
  }).strict(),
  z.object({
    op: z.literal("remove_source"),
    sourceId: reportSourceId,
  }).strict(),
]);

export const reportPatchInput = z.object({
  reportId,
  baseRev: z.number().int().min(1),
  ops: z.array(patchOps).min(1).max(REPORT_LIMITS.maxOpsPerPatch),
}).strict();
export type ReportPatchInput = z.infer<typeof reportPatchInput>;
export type ReportPatchOp = ReportPatchInput["ops"][number];

/** Closed list of what is wrong with one field of a spec that fails the schema (`ReportSchemaIssue.problem`). */
export const REPORT_SCHEMA_PROBLEMS = ["missing", "unknown", "type", "value", "format", "too_small", "too_big"] as const;
export type ReportSchemaProblem = (typeof REPORT_SCHEMA_PROBLEMS)[number];

/**
 * One field of a spec or patch that fails the schema. `missing`: a required field is absent; `unknown`: the object does
 * not have this field; `type`, `value`, `format`, `too_small`, `too_big`: the field is present and wrong.
 */
export interface ReportSchemaIssue {
  /** RFC 6901 JSON Pointer to the field, such as `/elements/1/props/citations`; a literal key keeps its dots and brackets. */
  pointer: string;
  problem: ReportSchemaProblem;
  /** What the schema takes here, such as `array`, `"primary" | "compact"` or `at most 80 characters`. Absent for `unknown`. */
  expected?: string;
}

export type ReportLayoutError =
  | { code: "REPORT_SPEC_INVALID"; rule: "schema"; issues: ReportSchemaIssue[] }
  | { code: "REPORT_SPEC_INVALID"; field: string; rule: Exclude<ReportSpecRule, "schema" | "forbidden_term"> };

export type ReportResult<T, E> = { ok: true; value: T } | { ok: false; error: E };

type ReportPatchApplicationError = {
  code: "REPORT_PATCH_INVALID";
  opIndex: number;
  rule: Exclude<ReportPatchRule, "schema">;
};
export type ReportPatchError = ReportPatchApplicationError
  | { code: "REPORT_PATCH_INVALID"; rule: "schema"; issues: ReportSchemaIssue[] };

const patchInvalid = (opIndex: number, rule: ReportPatchApplicationError["rule"]): ReportResult<never, ReportPatchApplicationError> =>
  ({ ok: false, error: { code: "REPORT_PATCH_INVALID", opIndex, rule } });

/** Preflight before looking up the report: serialized bytes, schema, and non-empty `update_element` ops. */
export function parseReportPatch(input: unknown): ReportResult<ReportPatchInput, ReportPatchError> {
  if (utf8Bytes(JSON.stringify(input ?? null)) > REPORT_LIMITS.maxPatchBytes) return patchInvalid(-1, "patch_bytes");
  const parsed = reportPatchInput.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "schema", issues: schemaIssues(parsed.error, input) } };
  }
  const extraIssues: ReportSchemaIssue[] = [];
  const rawOps = (input as { ops?: unknown[] }).ops;
  for (const [opIndex, op] of parsed.data.ops.entries()) {
    if (op.op === "update_element") {
      const rawProps = (rawOps?.[opIndex] as { props?: unknown } | undefined)?.props;
      if (rawProps !== null && typeof rawProps === "object" && Object.hasOwn(rawProps, "__proto__")) {
        extraIssues.push({ pointer: `/ops/${opIndex}/props/__proto__`, problem: "unknown" });
      }
      if (op.props === undefined && op.visibleWhen === undefined) {
        extraIssues.push({ pointer: `/ops/${opIndex}`, problem: "missing", expected: "props or visibleWhen" });
      }
    }
  }
  if (extraIssues.length > 0) {
    return { ok: false, error: { code: "REPORT_PATCH_INVALID", rule: "schema", issues: extraIssues } };
  }
  return { ok: true, value: parsed.data };
}

// NSH QuickJS has no structuredClone. Copy report wire data without a JSON
// round trip, which can drop properties or turn invalid numbers into null
// before validation. fromEntries preserves "__proto__" as an own data key.
function copyReportValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(copyReportValue) as T;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copyReportValue(child)])) as T;
}

/**
 * Apply parsed element-ID ops in order to a private copy. Pass the candidate to `validateReportLayout` before using it.
 * Intermediate states can be temporarily unvalidated, while immutable identities (root removal, replacing a data
 * element's `sourceId`, reusing a base `sourceId`) fail closed immediately.
 */
export function applyReportSpecPatch(baseSpec: ReportLayoutSpec, ops: readonly ReportPatchOp[]): ReportResult<unknown, ReportPatchApplicationError> {
  const candidate = copyReportValue(baseSpec);
  const originalSourceIds = new Set(baseSpec.sources.map((source) => source.sourceId));
  const originalElementSources = new Map<string, string>();
  for (const element of baseSpec.elements) {
    if (element.type === "data_block" || element.type === "table") {
      originalElementSources.set(element.id, element.props.sourceId);
    }
  }

  for (const [opIndex, op] of ops.entries()) {
    switch (op.op) {
      case "update_element": {
        const element = candidate.elements.find((entry) => entry.id === op.elementId);
        if (element === undefined) return patchInvalid(opIndex, "element_not_found");
        if (op.props !== undefined) {
          if (
            (element.type === "data_block" || element.type === "table")
            && Object.hasOwn(op.props, "sourceId")
            && op.props.sourceId !== element.props.sourceId
          ) {
            return patchInvalid(opIndex, "source_replace_forbidden");
          }
          const fields = element.props as Record<string, unknown>;
          for (const [key, rawValue] of Object.entries(op.props)) {
            if (rawValue === null) {
              delete fields[key];
            } else {
              Object.defineProperty(fields, key, {
                value: copyReportValue(rawValue),
                writable: true,
                enumerable: true,
                configurable: true,
              });
            }
          }
        }
        if (op.visibleWhen !== undefined) {
          if (op.visibleWhen === null) {
            delete (element as Record<string, unknown>).visibleWhen;
          } else {
            (element as Record<string, unknown>).visibleWhen = copyReportValue(op.visibleWhen);
          }
        }
        break;
      }
      case "set_children": {
        const element = candidate.elements.find((entry) => entry.id === op.elementId);
        if (element === undefined) return patchInvalid(opIndex, "element_not_found");
        if (!("children" in element)) return patchInvalid(opIndex, "element_not_container");
        element.children = [...op.children];
        break;
      }
      case "add_element": {
        if (candidate.elements.some((entry) => entry.id === op.element.id)) {
          return patchInvalid(opIndex, "duplicate_element_id");
        }
        if (op.element.type === "data_block" || op.element.type === "table") {
          const originalSource = originalElementSources.get(op.element.id);
          if (originalSource !== undefined && originalSource !== op.element.props.sourceId) {
            return patchInvalid(opIndex, "source_replace_forbidden");
          }
        }
        const parent = candidate.elements.find((entry) => entry.id === op.parentId);
        if (parent === undefined) return patchInvalid(opIndex, "parent_not_found");
        if (!("children" in parent)) return patchInvalid(opIndex, "element_not_container");
        if (op.index !== undefined) {
          if (op.index > parent.children.length) return patchInvalid(opIndex, "index_out_of_bounds");
          parent.children.splice(op.index, 0, op.element.id);
        } else if (!parent.children.includes(op.element.id)) {
          parent.children.push(op.element.id);
        }
        candidate.elements.push(copyReportValue(op.element));
        break;
      }
      case "remove_element": {
        const elementIndex = candidate.elements.findIndex((entry) => entry.id === op.elementId);
        if (elementIndex < 0) return patchInvalid(opIndex, "element_not_found");
        const target = candidate.elements[elementIndex]!;
        if (target.id === candidate.root || target.type === "report_root") {
          return patchInvalid(opIndex, "root_remove_forbidden");
        }
        candidate.elements.splice(elementIndex, 1);
        for (const element of candidate.elements) {
          if ("children" in element) {
            element.children = element.children.filter((childId) => childId !== op.elementId);
          }
        }
        break;
      }
      case "add_source": {
        if (
          originalSourceIds.has(op.source.sourceId)
          || candidate.sources.some((source) => source.sourceId === op.source.sourceId)
        ) {
          return patchInvalid(opIndex, "source_id_reused");
        }
        candidate.sources.push(copyReportValue(op.source));
        break;
      }
      case "remove_source": {
        const sourceIndex = candidate.sources.findIndex((source) => source.sourceId === op.sourceId);
        if (sourceIndex < 0) return patchInvalid(opIndex, "source_not_found");
        candidate.sources.splice(sourceIndex, 1);
        break;
      }
    }
  }
  return { ok: true, value: candidate };
}

const RAW_HTML = /<\/?[A-Za-z][^>]*>/;
const CONTAINERS = new Set<ReportLayoutElementType>(["grid", "tabs"]);

/**
 * Validate a spec. Rules run in a fixed order and the first failing rule is
 * returned. A `schema` failure lists every field the schema refuses, so a
 * model can fix them in one call; every other rule names one field.
 */
export function validateReportLayout(input: unknown): ReportResult<ReportLayoutSpec, ReportLayoutError> {
  const invalid = (field: string, rule: Exclude<ReportSpecRule, "schema" | "forbidden_term">): ReportResult<never, ReportLayoutError> => ({
    ok: false,
    error: { code: "REPORT_SPEC_INVALID", field, rule },
  });
  if (utf8Bytes(JSON.stringify(input ?? null)) > REPORT_LIMITS.maxSpecBytes) return invalid("", "spec_bytes");
  const parsed = reportLayoutSpec.safeParse(input);
  if (!parsed.success) return { ok: false, error: { code: "REPORT_SPEC_INVALID", rule: "schema", issues: schemaIssues(parsed.error, input) } };
  const spec = parsed.data;

  // 1. Tree.
  const index = new Map<string, number>();
  for (const [i, element] of spec.elements.entries()) {
    if (index.has(element.id)) return invalid(`elements[${i}].id`, "duplicate_id");
    index.set(element.id, i);
  }
  const rootIndex = index.get(spec.root);
  if (rootIndex === undefined || spec.elements[rootIndex]!.type !== "report_root") return invalid("root", "root_not_report_root");
  for (const [i, element] of spec.elements.entries())
    if (element.type === "report_root" && i !== rootIndex) return invalid(`elements[${i}].type`, "multiple_report_root");
  const parent = new Map<string, string>();
  for (const [i, element] of spec.elements.entries()) {
    if (!("children" in element)) continue;
    for (const [j, child] of element.children.entries()) {
      const field = `elements[${i}].children[${j}]`;
      if (!index.has(child)) return invalid(field, "unknown_child");
      if (child === spec.root) return invalid(field, "cycle");
      if (parent.has(child)) return invalid(field, "multiple_parents");
      parent.set(child, element.id);
    }
  }
  for (const [i, element] of spec.elements.entries()) {
    if (element.id === spec.root) continue;
    // Walk up; a chain that never reaches the root is an orphan, a repeat is a cycle.
    const seen = new Set<string>([element.id]);
    let at = parent.get(element.id);
    if (at === undefined) return invalid(`elements[${i}]`, "orphan");
    while (at !== undefined && at !== spec.root) {
      if (seen.has(at)) return invalid(`elements[${i}]`, "cycle");
      seen.add(at);
      at = parent.get(at);
    }
    if (at === undefined) return invalid(`elements[${i}]`, "orphan");
    if (seen.size + 1 > REPORT_LIMITS.maxDepth) return invalid(`elements[${i}]`, "depth");
  }

  // 2. Nesting.
  const byId = (id: string) => spec.elements[index.get(id)!]!;
  for (const [i, element] of spec.elements.entries()) {
    if (element.type === "tab_panel" && byId(parent.get(element.id)!).type !== "tabs") return invalid(`elements[${i}]`, "tab_panel_outside_tabs");
    if (element.type === "tabs") {
      for (const [j, child] of element.children.entries())
        if (byId(child).type !== "tab_panel") return invalid(`elements[${i}].children[${j}]`, "tabs_child_not_tab_panel");
      if (!element.children.includes(element.props.defaultTabId)) return invalid(`elements[${i}].props.defaultTabId`, "default_tab_missing");
    }
    if (element.type === "grid")
      for (const [j, child] of element.children.entries())
        if (CONTAINERS.has(byId(child).type)) return invalid(`elements[${i}].children[${j}]`, "grid_nested_container");
  }

  // 3. Filters: one bar, directly under the root; every visibleWhen names its options; no filter choice empties a container.
  const filters = new Map<string, Set<string>>();
  let bar: number | undefined;
  for (const [i, element] of spec.elements.entries()) {
    if (element.type !== "filter_bar") continue;
    if (parent.get(element.id) !== spec.root) return invalid(`elements[${i}]`, "filter_bar_placement");
    if (bar !== undefined) return invalid(`elements[${i}]`, "multiple_filter_bar");
    bar = i;
    for (const [j, filter] of element.props.filters.entries()) {
      const at = `elements[${i}].props.filters[${j}]`;
      if (filters.has(filter.id)) return invalid(`${at}.id`, "duplicate_filter_id");
      const values = new Set<string>();
      for (const [k, option] of filter.options.entries()) {
        if (values.has(option.value)) return invalid(`${at}.options[${k}].value`, "duplicate_filter_value");
        values.add(option.value);
      }
      if (!values.has(filter.defaultValue)) return invalid(`${at}.defaultValue`, "default_filter_value_missing");
      filters.set(filter.id, values);
    }
  }
  for (const [i, element] of spec.elements.entries()) {
    const condition = visibleWhenOf(element);
    if (condition === undefined) continue;
    const values = filters.get(condition.filter);
    if (values === undefined) return invalid(`elements[${i}].visibleWhen.filter`, "visible_when_unknown_filter");
    for (const [k, value] of condition.in.entries())
      if (!values.has(value)) return invalid(`elements[${i}].visibleWhen.in[${k}]`, "visible_when_unknown_value");
  }
  if (bar !== undefined) {
    for (const selection of filterSelections(spec.elements[bar] as Extract<ReportLayoutElement, { type: "filter_bar" }>)) {
      const shown = visibleReportElements(spec, selection);
      for (const [i, element] of spec.elements.entries()) {
        if (!("children" in element) || !shown.has(element.id)) continue;
        if (!element.children.some((child) => shown.has(child) && byId(child).type !== "filter_bar")) return invalid(`elements[${i}]`, "filter_empty_container");
      }
    }
  }

  // 4. Source references and table columns.
  const sources = new Set<string>();
  for (const [i, source] of spec.sources.entries()) {
    if (sources.has(source.sourceId)) return invalid(`sources[${i}].sourceId`, "duplicate_source_id");
    sources.add(source.sourceId);
  }
  const mounted = new Set<string>();
  for (const [i, element] of spec.elements.entries()) {
    if (element.type === "data_block" || element.type === "table") {
      if (!sources.has(element.props.sourceId)) return invalid(`elements[${i}].props.sourceId`, "unknown_source");
      // A source has one binding, which one surface component draws; a citation names that one element.
      if (mounted.has(element.props.sourceId)) return invalid(`elements[${i}].props.sourceId`, "duplicate_source_id");
      mounted.add(element.props.sourceId);
      if (element.type === "table") {
        const columns = new Set<string>();
        for (const [j, column] of element.props.columns.entries()) {
          if (columns.has(column)) return invalid(`elements[${i}].props.columns[${j}]`, "duplicate_column");
          columns.add(column);
        }
      }
    }
    if ((element.type === "narrative" || element.type === "callout") && element.props.citations !== undefined) {
      for (const [j, cited] of element.props.citations.entries()) {
        if (!sources.has(cited)) return invalid(`elements[${i}].props.citations[${j}]`, "unknown_source");
      }
    }
  }
  for (const [i, source] of spec.sources.entries()) if (!mounted.has(source.sourceId)) return invalid(`sources[${i}]`, "source_not_mounted");

  // 5. Markdown: no raw HTML.
  for (const item of markdownFields(spec)) if (RAW_HTML.test(item.text)) return invalid(item.field, "raw_html");
  return { ok: true, value: spec };
}

/** The Markdown fields of a spec: a narrative's text and a callout's body. */
function markdownFields(spec: ReportLayoutSpec): { field: string; text: string }[] {
  return spec.elements.flatMap((element, i) => {
    if (element.type === "narrative") return [{ field: `elements[${i}].props.markdown`, text: element.props.markdown }];
    if (element.type === "callout") return [{ field: `elements[${i}].props.body`, text: element.props.body }];
    return [];
  });
}

/** An element's `visibleWhen`; the root, a tab panel and the filter bar have none. */
const visibleWhenOf = (element: ReportLayoutElement): ReportVisibleWhen | undefined =>
  (element as { readonly visibleWhen?: ReportVisibleWhen }).visibleWhen;

/** A value for each filter of the report: the filter id to one of its option values. */
export type ReportFilterSelection = Readonly<Record<string, string>>;

/** The filter bar of a report, or null when it has none. */
export function reportFilterBar(spec: ReportLayoutSpec): Extract<ReportLayoutElement, { type: "filter_bar" }> | null {
  return spec.elements.find((element): element is Extract<ReportLayoutElement, { type: "filter_bar" }> => element.type === "filter_bar") ?? null;
}

/** Each filter at its default value: what a reader shows first. Empty without a filter bar. */
export function defaultReportFilterSelection(spec: ReportLayoutSpec): ReportFilterSelection {
  return Object.fromEntries((reportFilterBar(spec)?.props.filters ?? []).map((filter) => [filter.id, filter.defaultValue]));
}

/** Every combination of filter values: at most `maxFilterOptions ^ maxFilters` (512). */
function filterSelections(bar: Extract<ReportLayoutElement, { type: "filter_bar" }>): ReportFilterSelection[] {
  return bar.props.filters.reduce<ReportFilterSelection[]>(
    (selections, filter) => selections.flatMap((selection) => filter.options.map((option) => ({ ...selection, [filter.id]: option.value }))),
    [{}],
  );
}

/**
 * The ids of the elements shown under `selection`: an element shows when its own `visibleWhen` holds and its parent
 * shows. The validator and every reader use this one rule. A filter missing from `selection` matches nothing.
 */
export function visibleReportElements(spec: ReportLayoutSpec, selection: ReportFilterSelection): Set<string> {
  const byId = new Map(spec.elements.map((element) => [element.id, element]));
  const shown = new Set<string>();
  const visit = (id: string) => {
    const element = byId.get(id);
    if (element === undefined || shown.has(id)) return;
    const condition = visibleWhenOf(element);
    if (condition !== undefined && !condition.in.includes(selection[condition.filter] ?? "")) return;
    shown.add(id);
    if ("children" in element) element.children.forEach(visit);
  };
  visit(spec.root);
  return shown;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** The value at `path` in `input`, or undefined when a step is not an own key. */
function valueAt(input: unknown, path: readonly PropertyKey[]): unknown {
  let node = input;
  for (const key of path) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, key)) return undefined;
    node = (node as Record<PropertyKey, unknown>)[key];
  }
  return node;
}

const literalList = (values: readonly unknown[]) => values.map((value) => JSON.stringify(value)).join(" | ");

function bound(issue: { origin: string; minimum?: unknown; maximum?: unknown; inclusive?: boolean }, side: "at least" | "at most"): string {
  const limit = side === "at least" ? issue.minimum : issue.maximum;
  const unit = issue.origin === "string" ? " characters" : issue.origin === "array" ? " items" : "";
  return issue.inclusive === false ? `${side === "at least" ? "more" : "less"} than ${String(limit)}${unit}` : `${side} ${String(limit)}${unit}`;
}

/** What one non-key issue expects: the type, the allowed values, the pattern or the bound. */
function expectedOf(issue: z.core.$ZodIssue): string | undefined {
  switch (issue.code) {
    case "invalid_type":
      return issue.expected;
    case "invalid_value":
      return literalList(issue.values);
    case "invalid_union": {
      // A discriminated union lists its options; a union of literals (`columns`) lists each branch's values.
      const options = (issue as { options?: readonly unknown[] }).options;
      if (options !== undefined) return literalList(options);
      const values = issue.errors.flatMap((branch) => branch.flatMap((inner) => (inner.code === "invalid_value" && inner.path.length === 0 ? inner.values : [])));
      return values.length > 0 ? literalList(values) : undefined;
    }
    case "invalid_format":
      return issue.format === "regex" ? (issue as { pattern?: string }).pattern : issue.format;
    case "too_small":
      return bound(issue, "at least");
    case "too_big":
      return bound(issue, "at most");
    default:
      return undefined;
  }
}

function problemOf(issue: z.core.$ZodIssue): Exclude<ReportSchemaProblem, "missing" | "unknown"> {
  switch (issue.code) {
    case "invalid_type":
      return "type";
    case "invalid_format":
      return "format";
    case "too_small":
      return "too_small";
    case "too_big":
      return "too_big";
    default:
      return "value";
  }
}

/** Every field the schema refuses, in schema order: one issue per unknown key, `missing` for an absent required field. */
function schemaIssues(error: z.ZodError, input: unknown, base: readonly PropertyKey[] = []): ReportSchemaIssue[] {
  return error.issues.flatMap((issue): ReportSchemaIssue[] => {
    const path = [...base, ...issue.path];
    if (issue.code === "unrecognized_keys") return issue.keys.map((key) => ({ pointer: jsonPointer([...path, key]), problem: "unknown" }));
    const expected = expectedOf(issue);
    const problem = valueAt(input, issue.path) === undefined ? "missing" : problemOf(issue);
    return [{ pointer: jsonPointer(path), problem, ...(expected === undefined ? {} : { expected }) }];
  });
}

function jsonPointer(path: readonly PropertyKey[]): string {
  return path.map((key) => `/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`).join("");
}

export * from "./report-layout-surface.js";
