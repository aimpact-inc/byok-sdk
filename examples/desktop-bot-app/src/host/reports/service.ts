/**
 * The Host side of `dynamic_report.v2` report tools and bridge methods (ADR-056, ADR-062, ADR-068, #3214, #3216):
 * validates spec structure, resolves each source through the active registry (with no default finance fallback),
 * verifies every `table` element's column keys against its Host-bound `DataTableSnapshot`, enforces pure-narrative
 * zero-source vs data-bearing `requireReadyBlock` policy, and admits the translated surface via gen-ui.
 * Zero `fin-ui` / `@aimpact-inc/fin-ui-spec` imports.
 */
import { HostSurfaceItem, type BlockStatus, type HostItemRecord, type RetryErrorCode } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/wire';
import { translateReportSpec } from '../../reports/layout/report-layout-surface.ts';
import {
  REPORT_LIMITS,
  type ReportLayoutError,
  type ReportLayoutSpec,
  type ReportPatchError,
  type ReportPatchRule,
  type ReportSchemaIssue,
  type ReportSchemaProblem,
  type ReportSpecRule,
  applyReportSpecPatch,
  parseReportPatch,
  validateReportLayout,
} from '../../reports/layout/report-layout.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { DATA_CATALOG_ID, DATA_TABLE_COMPONENT, validateDataTableSnapshot } from '../../widgets/data-table.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import { isPlainObject } from '../../widgets/spec.ts';
import type { ReportToolOutcome } from '../../widgets/types.ts';
import type { ReportSurfaceRead } from '../genui/wire.ts';
import { createGenUiRuntime, DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE, type GenUiRuntime } from '../genui/config.ts';
import { reportHeader, reportRead } from '../genui/project.ts';
import { reportRefusal } from '../genui/errors.ts';
import { refuseCall, reportNotFound, widgetTaskInactive, type HostStore } from '../store/store.ts';
import type { AdmittedReport, ReportRecord, ReportWriteResult, WidgetCaller } from '../store/types.ts';
import { READ_REPORT_INPUT } from '../widgets/protocol.ts';
import {
  REPORT_SHARE_TARGETS, type ReportExtensions, type ReportScope, type ReportShareTarget, type ResolvedReportSource, type SourceRefRule,
} from './extensions.ts';
import { keptUpgradeMounts, upgradeMountsOf, withUpgradeMounts, type StoredUpgradeMount } from './upgrade.ts';

/** L1's `field` (`elements[5].props.markdown`) as a JSON Pointer into the arguments (`/elements/5/props/markdown`). */
export function fieldPointer(field: string): string {
  return field.replace(/\[(\d+)\]/g, '.$1').split('.').filter(token => token !== '')
    .map(token => `/${token.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

const SOURCE_REF_MESSAGES: Readonly<Record<SourceRefRule, string>> = {
  source_ref_unknown_kind: 'Not a Host-bound source kind of this app',
  source_ref_model_filled: 'This kind shows numbers from the model; only a Host-bound render_widget component (with snapshotRef) can back a report source via binding { "widgetId": "w<n>" }',
  source_ref_binding: 'The binding must name a valid source for this registry (for desktop widgets, use { "widgetId": "w<n>" } from render_widget in this turn)',
  source_ref_not_found: 'This Bot has no source with this binding',
  source_ref_other_turn: 'The source was created in another turn; fetch or render it again in this turn',
  source_ref_folded: 'The source is above a context clear',
  source_ref_kind_mismatch: 'The source does not match the declared kind or element type (mount kind "data_table" with a table element and other Host-bound kinds with a data_block element)',
  source_ref_duplicate: 'Another source of this report already cites the same underlying data',
  source_unknown_column: 'The table requested a column key that does not exist in the bound DataTable snapshot',
};

function sourceRefMessage(rule: SourceRefRule, registry: ReportExtensions['registry']): string {
  if (rule === 'source_ref_unknown_kind' && registry.hostBoundKinds && registry.hostBoundKinds.length > 0) {
    return `${SOURCE_REF_MESSAGES.source_ref_unknown_kind}; valid kinds are: ${registry.hostBoundKinds.join(', ')} (with binding { "widgetId": "w<n>" } from render_widget in this turn)`;
  }
  return SOURCE_REF_MESSAGES[rule];
}

/**
 * What each structural layout rule asks for, so the model can correct the field the pointer names. A `schema` refusal
 * lists every refused field (`SCHEMA_PROBLEM_MESSAGES`).
 */
const LAYOUT_RULE_MESSAGES: Readonly<Record<Exclude<ReportSpecRule, 'schema' | 'forbidden_term'>, string>> = {
  spec_bytes: `The report is larger than ${REPORT_LIMITS.maxSpecBytes} bytes; shorten the text or use fewer elements`,
  duplicate_id: 'Another element already has this id',
  root_not_report_root: 'root must be the id of the one report_root element',
  multiple_report_root: 'A report has exactly one report_root element',
  unknown_child: 'children may list only ids of elements in this report',
  multiple_parents: 'An element may be the child of only one parent',
  cycle: 'An element may not contain itself or the report_root',
  orphan: 'Every element must be reachable from the report_root through children',
  depth: `The report may nest at most ${REPORT_LIMITS.maxDepth} levels, counting the report_root`,
  tabs_child_not_tab_panel: 'Every child of tabs must be a tab_panel',
  tab_panel_outside_tabs: 'A tab_panel must be a child of tabs',
  default_tab_missing: 'defaultTabId must be the id of one of the tabs children',
  grid_nested_container: 'A grid cell may not hold a section, grid or tabs',
  duplicate_source_id: 'Each sourceId names one source mounted by one table or data_block element; this one is already taken',
  unknown_source: 'This is not a sourceId declared in sources',
  source_not_mounted: 'Every source must be mounted by one table or data_block element',
  duplicate_column: 'A table may not list the same column key twice',
  raw_html: 'Markdown may not contain HTML',
  filter_bar_placement: 'A filter_bar must be a direct child of the report_root',
  multiple_filter_bar: 'A report has at most one filter_bar; put every filter in it',
  duplicate_filter_id: 'Another filter already has this id',
  duplicate_filter_value: 'Another option of this filter already has this value',
  default_filter_value_missing: 'defaultValue must be the value of one of the options',
  visible_when_unknown_filter: 'visibleWhen.filter must be the id of a filter in the filter_bar',
  visible_when_unknown_value: 'visibleWhen.in may list only values of that filter\'s options',
  filter_empty_container: 'For some filter value this container shows no child; give every value something to show',
};

/** What is wrong with one field of a `schema` refusal; L1's `expected` follows it. */
const SCHEMA_PROBLEM_MESSAGES: Readonly<Record<ReportSchemaProblem, string>> = {
  missing: 'This required field is missing',
  unknown: 'This object has no such field in the schema',
  type: 'This field has the wrong type',
  value: 'This value is not allowed',
  format: 'This value does not match the pattern',
  too_small: 'This value is too short or too small',
  too_big: 'This value is too long or too large',
};

const specInvalid = (field: string, rule: string, message: string) => refuseCall('REPORT_SPEC_INVALID', rule, fieldPointer(field), message);

/** Every field the schema refuses, up to the issue limit of a tool failure (ADR-053 D6), so the model fixes them in one call. */
function schemaFailure<E extends 'REPORT_SPEC_INVALID' | 'REPORT_PATCH_INVALID'>(error: E, issues: readonly ReportSchemaIssue[]) {
  return {
    ok: false as const,
    failure: {
      error,
      reason: 'schema',
      issues: issues.slice(0, WIDGET_LIMITS.issues).map(({ pointer, problem, expected }) => ({
        pointer, keyword: problem,
        message: expected === undefined ? SCHEMA_PROBLEM_MESSAGES[problem] : `${SCHEMA_PROBLEM_MESSAGES[problem]}; expected ${expected}`,
      })),
      truncated: issues.length > WIDGET_LIMITS.issues,
    },
  };
}

function layoutFailure(error: ReportLayoutError) {
  return error.rule === 'schema' ? schemaFailure(error.code, error.issues) : specInvalid(error.field, error.rule, LAYOUT_RULE_MESSAGES[error.rule]);
}

const PATCH_RULE_MESSAGES: Readonly<Record<Exclude<ReportPatchRule, 'schema'>, string>> = {
  patch_bytes: `The patch is larger than ${REPORT_LIMITS.maxPatchBytes} bytes`,
  element_not_found: 'No element in this report has the given elementId',
  parent_not_found: 'No container in this report has the given parentId',
  element_not_container: 'The addressed element cannot hold children',
  duplicate_element_id: 'Another element already has this id',
  root_remove_forbidden: 'The report_root cannot be removed',
  index_out_of_bounds: 'The insertion index is outside the parent children list',
  source_not_found: 'No source in this report has the given sourceId',
  source_id_reused: 'Use a new sourceId for a new binding instead of reusing an existing one',
  source_replace_forbidden: 'A data_block or table element cannot replace its bound sourceId; add a new source and element instead',
};

function patchFailure(error: ReportPatchError) {
  if (error.rule === 'schema') return schemaFailure(error.code, error.issues);
  return refuseCall(error.code, error.rule, error.rule === 'patch_bytes' ? '' : `/ops/${error.opIndex}`, PATCH_RULE_MESSAGES[error.rule]);
}

/** A source the stored report already holds: the record keeps its binding and pinned snapshot. */
interface RetainedSource {
  readonly retained: true;
  readonly catalogId: string;
  readonly component: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly snapshot: unknown;
}
type SourceDraw = ResolvedReportSource | RetainedSource;

/** What a data element does not copy from a stored component: identity, binding, and spec-owned placement. */
const DRAWN_ELSEWHERE = new Set(['id', 'component', '@catalogId', 'snapshot', 'layout', 'visibleWhen']);

/** The component, props, and pinned snapshot that a stored report holds for each source, upgrade-only mounts included. */
function retainedSources(record: HostItemRecord, mounts: ReadonlyMap<string, StoredUpgradeMount>): Map<string, RetainedSource> {
  const held = new Map<string, RetainedSource>();
  for (const [componentId, identity] of Object.entries(record.hostBoundByComponentId)) {
    const drawn = record.components.find(component => component.id === componentId)!;
    const isDataTable = identity.catalogId === DATA_CATALOG_ID && identity.component === DATA_TABLE_COMPONENT;
    held.set(identity.bindingName, {
      retained: true,
      catalogId: identity.catalogId,
      component: identity.component,
      // DataTable gets `columns` and `title` directly from the v2 spec on every revision so patches can reorder or clear them.
      props: isDataTable ? {} : Object.fromEntries(Object.entries(drawn).filter(([key]) => !DRAWN_ELSEWHERE.has(key))),
      snapshot: record.bindings[identity.bindingName]?.snapshotRoot,
    });
  }
  for (const mount of mounts.values()) {
    held.set(mount.sourceId, {
      retained: true,
      catalogId: mount.missingCatalogId,
      component: mount.missingComponent,
      props: {},
      snapshot: undefined,
    });
  }
  return held;
}

/** A stored report as a patch reads it, with its upgrade-only mounts. */
type StoredReport = ReportRecord & { readonly mounts: ReadonlyMap<string, StoredUpgradeMount> };

type Resolution =
  | { readonly ok: true; readonly sources: ReadonlyMap<string, SourceDraw> }
  | { readonly ok: false; readonly index: number; readonly rule: Exclude<SourceRefRule, 'source_unknown_column'> };

/**
 * Resolves every source in spec order; the first source that fails stops it. A source the stored report already holds
 * keeps what it pinned, even if its underlying widget or data changed since.
 */
function resolveSources(spec: ReportLayoutSpec, scope: ReportScope, { registry }: ReportExtensions, stored?: StoredReport): Resolution {
  const held = stored === undefined ? new Map<string, RetainedSource>() : retainedSources(stored.record, stored.mounts);
  const seenKeys = new Set(stored?.spec.sources.flatMap(source => {
    const key = held.has(source.sourceId) ? registry.sourceOf(source) : undefined;
    return key === undefined ? [] : [key];
  }));
  const resolvedSources = new Map<string, SourceDraw>();
  for (const [index, source] of spec.sources.entries()) {
    const retained = held.get(source.sourceId);
    if (retained !== undefined) {
      resolvedSources.set(source.sourceId, retained);
      continue;
    }
    const kind = registry.kindClass(source.kind);
    if (kind !== 'host_bound') return { ok: false, index, rule: kind === undefined ? 'source_ref_unknown_kind' : 'source_ref_model_filled' };
    const resolved = registry.resolve(source, scope);
    if (!resolved.ok) return { ok: false, index, rule: resolved.rule };
    if (seenKeys.has(resolved.value.source)) return { ok: false, index, rule: 'source_ref_duplicate' };
    seenKeys.add(resolved.value.source);
    resolvedSources.set(source.sourceId, resolved.value);
  }
  return { ok: true, sources: resolvedSources };
}

/** Validates one `DataTableSnapshot` against the ordered column keys declared by its `table` element. */
function verifyTableSnapshotColumns(
  snapshot: unknown,
  columns: readonly string[],
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'invalid' }
  | { readonly ok: false; readonly reason: 'unknown_column'; readonly index: number; readonly columnKey: string } {
  const validated = validateDataTableSnapshot(snapshot);
  if (!validated.ok) return { ok: false, reason: 'invalid' };
  const knownColumns = new Set(validated.value.columns.map(column => column.key));
  for (const [index, columnKey] of columns.entries()) {
    if (!knownColumns.has(columnKey)) return { ok: false, reason: 'unknown_column', index, columnKey };
  }
  return { ok: true };
}

/** Validates every `table` element against its resolved `DataTableSnapshot` schema and ordered column keys. */
function checkTableMounts(spec: ReportLayoutSpec, sources: ReadonlyMap<string, SourceDraw>): ReportToolOutcome<void> {
  for (const [elementIndex, element] of spec.elements.entries()) {
    if (element.type !== 'table') continue;
    const draw = sources.get(element.props.sourceId)!;
    if (draw.catalogId !== DATA_CATALOG_ID || draw.component !== DATA_TABLE_COMPONENT) {
      return specInvalid(`elements[${elementIndex}].props.sourceId`, 'source_ref_kind_mismatch', SOURCE_REF_MESSAGES.source_ref_kind_mismatch);
    }
    if (draw.snapshot === undefined) continue;
    const check = verifyTableSnapshotColumns(draw.snapshot, element.props.columns);
    if (!check.ok) {
      if (check.reason === 'invalid') {
        return specInvalid(`elements[${elementIndex}].props.sourceId`, 'source_ref_kind_mismatch', SOURCE_REF_MESSAGES.source_ref_kind_mismatch);
      }
      return specInvalid(
        `elements[${elementIndex}].props.columns[${check.index}]`,
        'source_unknown_column',
        `Unknown column "${check.columnKey}"; choose only columns declared by the bound DataTable snapshot`,
      );
    }
  }
  return { ok: true, value: undefined };
}

const KIND_RULES: ReadonlySet<SourceRefRule> = new Set(['source_ref_unknown_kind', 'source_ref_model_filled', 'source_ref_kind_mismatch']);

/** The structural check, then source resolution, then `table` column verification, before gen-ui admission. */
function checkSpec(args: unknown, scope: ReportScope, extensions: ReportExtensions, stored?: StoredReport):
  ReportToolOutcome<{ spec: ReportLayoutSpec; sources: ReadonlyMap<string, SourceDraw> }> {
  const validated = validateReportLayout(args);
  if (!validated.ok) return layoutFailure(validated.error);
  const resolved = resolveSources(validated.value, scope, extensions, stored);
  if (!resolved.ok) {
    const at = `sources[${resolved.index}].${KIND_RULES.has(resolved.rule) ? 'kind' : 'binding'}`;
    return specInvalid(at, resolved.rule, sourceRefMessage(resolved.rule, extensions.registry));
  }
  const tables = checkTableMounts(validated.value, resolved.sources);
  if (!tables.ok) return tables;
  return { ok: true, value: { spec: validated.value, sources: resolved.sources } };
}

const GENUI_CACHE = new WeakMap<ReportExtensions, GenUiRuntime>();

/** One cached gen-ui runtime per `ReportExtensions` instance (returns the core no-finance runtime when `genui` is omitted). */
export function genUiRuntimeOf(extensions?: Pick<ReportExtensions, 'genui'>): GenUiRuntime {
  if (extensions?.genui === undefined) return DEFAULT_GENUI_RUNTIME;
  const cached = GENUI_CACHE.get(extensions as ReportExtensions);
  if (cached !== undefined) return cached;
  const created = createGenUiRuntime(extensions.genui);
  GENUI_CACHE.set(extensions as ReportExtensions, created);
  return created;
}

/** The report item config: a new source's binding resolves to the snapshot its registry pinned. */
function reportConfig(
  id: string,
  sources: ReadonlyMap<string, SourceDraw>,
  runtime: GenUiRuntime = DEFAULT_GENUI_RUNTIME,
  requireReadyBlock = true,
) {
  return runtime.itemConfig(id, 'report', (_entry, bindingName) => {
    const source = sources.get(bindingName);
    return source === undefined || 'retained' in source
      ? { ok: false, reason: 'source_ref_binding' }
      : { ok: true, snapshotRoot: source.snapshot, sourceId: TASK_OBSERVATION_SOURCE };
  }, { requireReadyBlock });
}

/**
 * The spec drawn for gen-ui, with each source's explicit `catalogId` (no default finance fallback), the stored report's
 * upgrade-only mounts restored where the same element still mounts the same source, and only new sources' bindings.
 */
function surfaceOf(spec: ReportLayoutSpec, sources: ReadonlyMap<string, SourceDraw>, stored?: StoredReport) {
  const translated = translateReportSpec(spec, source => {
    const draw = sources.get(source.sourceId)!;
    return { ok: true, catalogId: draw.catalogId, component: draw.component, props: draw.props };
  });
  // Every source resolved above, so the translator has nothing to refuse.
  if (!translated.ok) throw new Error(`The report translator refused source ${translated.index}: ${translated.rule}`);
  const mounts = stored === undefined ? new Map() : keptUpgradeMounts(translated.value, stored.mounts);
  const { components, bindings, sources: pointers, fields } = withUpgradeMounts(translated.value, mounts);
  const fresh = Object.fromEntries(Object.entries(bindings).filter(([sourceId]) => stored?.record.bindings[sourceId] === undefined));
  return { submission: { components, bindings: fresh }, sources: pointers, fields };
}

/** The request a stored report's source pinned, if any. */
function pinnedRequest(stored: ReportRecord, sourceId: string): JsonValue | undefined {
  return Object.hasOwn(stored.requests, sourceId) ? stored.requests[sourceId] : undefined;
}

/** Each source's request: a held source keeps the one it pinned, a new source takes its registry's. */
function requestsOf(spec: ReportLayoutSpec, sources: ReadonlyMap<string, SourceDraw>, stored?: ReportRecord): Record<string, JsonValue> {
  const requests: Record<string, JsonValue> = {};
  for (const { sourceId } of spec.sources) {
    const draw = sources.get(sourceId)!;
    const request = 'retained' in draw ? stored && pinnedRequest(stored, sourceId) : draw.request;
    if (request !== undefined && request !== null) requests[sourceId] = request;
  }
  return requests;
}

function refusalContext(spec: ReportLayoutSpec, surface: ReturnType<typeof surfaceOf>) {
  return {
    components: surface.submission.components,
    pointers: surface.sources,
    fields: surface.fields,
    bindingPointer: (sourceId: string) => `/sources/${spec.sources.findIndex(source => source.sourceId === sourceId)}/binding`,
  };
}

export function composeReport(args: unknown, caller: WidgetCaller, extensions: ReportExtensions): ReportToolOutcome<ReportWriteResult> {
  const turn = caller.activeTurn();
  if (!turn) return widgetTaskInactive();
  const checked = checkSpec(args, { botId: turn.botId, turnId: turn.id }, extensions);
  if (!checked.ok) return checked;
  const { spec, sources } = checked.value;
  const surface = surfaceOf(spec, sources);
  const runtime = genUiRuntimeOf(extensions);
  const requireReadyBlock = spec.sources.length > 0;
  return extensions.outlet.write(caller, (id): ReportToolOutcome<AdmittedReport> => {
    const created = HostSurfaceItem.create(reportConfig(id, sources, runtime, requireReadyBlock), surface.submission);
    return created.ok
      ? { ok: true, value: { spec, record: created.item.record(), requests: requestsOf(spec, sources) } }
      : reportRefusal(created.errors, refusalContext(spec, surface), 0);
  });
}

export function patchReport(args: unknown, caller: WidgetCaller, extensions: ReportExtensions): ReportToolOutcome<ReportWriteResult> {
  const parsed = parseReportPatch(args);
  if (!parsed.ok) return patchFailure(parsed.error);
  const { reportId, baseRev, ops } = parsed.value;
  const runtime = genUiRuntimeOf(extensions);
  return extensions.outlet.patch(caller, reportId, (stored, turnId): ReportToolOutcome<AdmittedReport> => {
    if (baseRev !== stored.record.rev) {
      const result = refuseCall('REPORT_REV_CONFLICT', 'rev-conflict', '/baseRev', 'Read the current report and retry with its revision');
      return { ...result, failure: { ...result.failure, currentRev: stored.record.rev } };
    }
    const applied = applyReportSpecPatch(stored.spec, ops);
    if (!applied.ok) return patchFailure(applied.error);
    const held: StoredReport = { ...stored, mounts: upgradeMountsOf(stored.record, stored.spec) };
    const checked = checkSpec(applied.value, { botId: stored.botId, turnId }, extensions, held);
    if (!checked.ok) return checked;
    const { spec, sources } = checked.value;
    const surface = surfaceOf(spec, sources, held);
    const requireReadyBlock = spec.sources.length > 0;
    const item = restore(stored, sources, runtime, requireReadyBlock);
    const edited = item.edit({ baseRev, submission: surface.submission });
    return edited.ok
      ? { ok: true, value: { spec, record: item.record(), requests: requestsOf(spec, sources, stored) } }
      : reportRefusal(edited.errors, refusalContext(spec, surface), edited.currentRev);
  });
}

/** A stored report as a live item. Its record was admitted by this build, so a refusal is a store defect. */
function restore(
  stored: ReportRecord,
  sources: ReadonlyMap<string, SourceDraw> = new Map(),
  runtime: GenUiRuntime = DEFAULT_GENUI_RUNTIME,
  requireReadyBlock = stored.spec.sources.length > 0,
): HostSurfaceItem {
  const restored = HostSurfaceItem.restore(reportConfig(stored.id, sources, runtime, requireReadyBlock), stored.record);
  if (!restored.ok) throw new Error(`Stored report ${stored.id} no longer restores: ${restored.errors[0]?.code}`);
  return restored.item;
}

/**
 * Extracts uninstalled catalog ids when `HostSurfaceItem.restore` failed solely with `catalog_not_installed`.
 * Validates structural consistency across components, bindings, and block statuses (which WASM skips after early-exiting
 * on an uninstalled catalog) so genuinely corrupt records still fail closed.
 */
function uninstalledCatalogIds(
  stored: ReportRecord,
  installedCatalogs: ReadonlyMap<string, unknown>,
  errors: readonly { readonly code: string }[],
): readonly string[] | null {
  if (errors.length === 0 || !errors.every(error => error.code === 'catalog_not_installed')) return null;
  const { components, bindings, hostBoundByComponentId, statusByComponentId, defaultCatalogId } = stored.record;
  const byId = new Map<string, { readonly component: string; readonly catalogId: string }>();
  const missing = new Set<string>();
  for (const raw of components) {
    if (!isPlainObject(raw)) return null;
    const id = raw.id;
    const component = raw.component;
    const rawCatalogId = raw['@catalogId'];
    if (typeof id !== 'string' || id === '' || byId.has(id)) return null;
    if (typeof component !== 'string' || component === '') return null;
    if (rawCatalogId !== undefined && (typeof rawCatalogId !== 'string' || rawCatalogId === '')) return null;
    const catalogId = rawCatalogId ?? defaultCatalogId;
    byId.set(id, { component, catalogId });
    if (!installedCatalogs.has(catalogId)) missing.add(catalogId);
  }
  if (missing.size === 0) return null;
  const boundEntries = Object.entries(hostBoundByComponentId);
  if (boundEntries.length !== Object.keys(statusByComponentId).length) return null;
  const referencedBindings = new Set<string>();
  for (const [componentId, identity] of boundEntries) {
    const drawn = byId.get(componentId);
    if (drawn === undefined || drawn.component !== identity.component || drawn.catalogId !== identity.catalogId) return null;
    if (!Object.hasOwn(statusByComponentId, componentId)) return null;
    const binding = Object.hasOwn(bindings, identity.bindingName) ? bindings[identity.bindingName] : undefined;
    if (binding === undefined || binding.catalogId !== identity.catalogId || binding.componentType !== identity.component) return null;
    referencedBindings.add(identity.bindingName);
  }
  if (referencedBindings.size !== Object.keys(bindings).length) return null;
  return [...missing].sort();
}

type ReadRestore =
  | { readonly ok: true; readonly item: HostSurfaceItem }
  | { readonly ok: false; readonly missingCatalogIds: readonly string[]; readonly blockCount: number };

/**
 * Restores a stored report for read paths (`thread.report`, `read_report` listing). Degrades to `upgrade_required`
 * when a custom catalog has been uninstalled, while failing closed on any corrupt or malformed record.
 */
function restoreForRead(stored: ReportRecord, runtime: GenUiRuntime): ReadRestore {
  const config = reportConfig(stored.id, new Map(), runtime, stored.spec.sources.length > 0);
  const restored = HostSurfaceItem.restore(config, stored.record);
  if (restored.ok) return { ok: true, item: restored.item };
  const missingCatalogIds = uninstalledCatalogIds(stored, config.catalogs, restored.errors);
  if (missingCatalogIds === null) {
    throw new Error(`Stored report ${stored.id} no longer restores: ${restored.errors[0]?.code}`);
  }
  return { ok: false, missingCatalogIds, blockCount: Object.keys(stored.record.hostBoundByComponentId).length };
}

/** What `read_report` tells the model of a source: its state, never its snapshot. `upgrade_required` has no binding. */
type ReportToolSourceStatus = BlockStatus | 'upgrade_required';

interface ReportToolDetail extends ReportWriteResult {
  spec: ReportLayoutSpec;
  sources: { sourceId: string; status: ReportToolSourceStatus; attempts: number }[];
}

function reportToolSummary(stored: ReportRecord, runtime: GenUiRuntime) {
  const restored = restoreForRead(stored, runtime);
  const { blockCount, readyBlockCount, degradedBlockCount } = restored.ok
    ? restored.item.summaryEnvelope()
    : { blockCount: restored.blockCount, readyBlockCount: 0, degradedBlockCount: restored.blockCount };
  return { id: stored.id, rev: stored.record.rev, ...reportHeader(stored, runtime), blockCount, readyBlockCount, degradedBlockCount };
}

export type ReportToolRead = ReportToolDetail | { reports: ReturnType<typeof reportToolSummary>[]; truncated: boolean };

export function readReport(
  args: unknown,
  caller: WidgetCaller,
  store: Pick<HostStore, 'visibleReport' | 'visibleReports'>,
  extensions?: Pick<ReportExtensions, 'genui'>,
): ReportToolOutcome<ReportToolRead> {
  const turn = caller.activeTurn();
  if (!turn) return widgetTaskInactive();
  const parsed = READ_REPORT_INPUT.safeParse(args);
  if (!parsed.success) return specInvalid('reportId', 'schema', 'Supply only a valid reportId or omit it to list visible reports');
  const { reportId } = parsed.data;
  const runtime = genUiRuntimeOf(extensions);
  if (reportId === undefined) {
    const { reports, truncated } = store.visibleReports(turn);
    return { ok: true, value: { reports: reports.map(stored => reportToolSummary(stored, runtime)), truncated } };
  }
  const stored = store.visibleReport(turn, reportId);
  if (!stored) return reportNotFound();
  const { id, spec, record } = stored;
  return {
    ok: true,
    value: {
      id,
      rev: record.rev,
      spec,
      sources: spec.sources.map(source => {
        const binding = record.bindings[source.sourceId];
        return binding === undefined
          ? { sourceId: source.sourceId, status: 'upgrade_required' as const, attempts: 0 }
          : { sourceId: source.sourceId, status: binding.status, attempts: binding.attempts.length };
      }),
    },
  };
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', `${name} must be a non-empty string`);
  return value;
};
const record = (params: unknown, method: string): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
};

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

const unknownReport = () => new BridgeError('invalid_params', 'Unknown report for this Bot');

/** The bridge answer to each refused retry (ADR-056 D7). `block_ready` is no refusal; the caller answers the current rev. */
const RETRY_REFUSALS = {
  unknown_block: ['invalid_params', 'The report has no such block'],
  binding_unavailable: ['invalid_params', 'This block cannot be fetched again'],
  attempt_limit: ['method_failed', 'This block has no retries left'],
  block_ready: null,
  block_replaced: ['method_failed', 'The report changed while the block was fetched again'],
  source_untrusted: ['method_failed', 'The block\'s data source is not trusted'],
  snapshot_invalid: ['method_failed', 'The block\'s new data is not valid'],
  limit_exceeded: ['method_failed', 'The report is over the payload limit'],
} as const satisfies Record<RetryErrorCode, readonly ['invalid_params' | 'method_failed', string] | null>;

function retryRefusal(code: string): Error {
  const refusal = Object.hasOwn(RETRY_REFUSALS, code) ? RETRY_REFUSALS[code as RetryErrorCode] : undefined;
  // A re-admission code: the Host's own rerun made a revision that gen-ui refuses.
  if (refusal === undefined || refusal === null) return new Error(`A block retry was refused: ${code}`);
  return new BridgeError(refusal[0], refusal[1]);
}

/** The largest read-only page a share sends (ADR-0090 D7): a report's page is tens of kilobytes. */
export const SHARE_HTML_MAX_BYTES = 4 * 1024 * 1024;

/** What `thread.shareOffer` answers: where a share goes and which menu items it offers; none in the public desktop. */
export interface ReportShareOffer {
  readonly destination: string | null;
  readonly targets: readonly ReportShareTarget[];
}

/**
 * `thread.report` and `thread.retryReportBlock`. A retry is the Host's own action: no model call, no K8 input, and no
 * widget of the Turn's quota. One retry of a source runs at a time; a second request for it waits for the same result.
 * Retries of one report run sequentially so each restores the rev the one before wrote.
 */
export class ReportService {
  readonly #store: Pick<HostStore, 'report'>;
  readonly #extensions: ReportExtensions;
  readonly #runtime: GenUiRuntime;
  readonly #changed: () => void;
  readonly #retries = new Map<string, Promise<{ rev: number }>>();
  /** The last queued retry of each report, settled either way. */
  readonly #reports = new Map<string, Promise<unknown>>();

  constructor(options: { store: Pick<HostStore, 'report'>; extensions: ReportExtensions; changed: () => void }) {
    this.#store = options.store;
    this.#extensions = options.extensions;
    this.#runtime = genUiRuntimeOf(options.extensions);
    this.#changed = options.changed;
  }

  read(params: unknown): ReportSurfaceRead {
    const value = record(params, 'thread.report');
    const stored = this.#store.report(text(value.botId, 'botId'), text(value.itemKey, 'itemKey'));
    if (!stored) throw unknownReport();
    const restored = restoreForRead(stored, this.#runtime);
    if (restored.ok) return reportRead(stored, restored.item, this.#runtime);
    return {
      rev: stored.record.rev,
      surface: {
        kind: 'upgrade_required',
        scope: 'envelope',
        reason: 'unknown_item_catalog',
        missingCatalogIds: restored.missingCatalogIds,
      },
      spec: stored.spec,
      summary: {
        blockCount: restored.blockCount,
        readyBlockCount: 0,
        degradedBlockCount: restored.blockCount,
        asOf: null,
      },
      items: [],
    };
  }

  /** `thread.shareOffer`: the fork's share destination and targets (ADR-0090 D7), or none. */
  shareOffer(): ReportShareOffer {
    const share = this.#extensions.share;
    const destination = share?.destination.trim() ?? '';
    if (share === undefined || destination === '') return { destination: null, targets: [] };
    const targets = REPORT_SHARE_TARGETS.filter(target => share.targets.includes(target));
    if (targets.length === 0) return { destination: null, targets: [] };
    return { destination, targets };
  }

  /**
   * `thread.share` (ADR-0090 D7): sends the report's read-only page to the fork's extension once the owner confirmed
   * it. `invalid_params`: no extension or no such target, an unknown report, a rev that is no longer the report's, or a
   * page over {@link SHARE_HTML_MAX_BYTES}. The extension's failure, or an address that is not `https:`, is
   * `method_failed`.
   */
  async share(params: unknown): Promise<{ url: string }> {
    const value = record(params, 'thread.share');
    const [botId, itemKey, title, html] = [text(value.botId, 'botId'), text(value.itemKey, 'itemKey'), text(value.title, 'title'), text(value.html, 'html')];
    const target = value.target;
    const share = this.#extensions.share;
    const offer = this.shareOffer();
    if (share === undefined || offer.destination === null || !offer.targets.includes(target as ReportShareTarget)) {
      throw new BridgeError('invalid_params', 'This app does not share reports there');
    }
    if (!Number.isSafeInteger(value.rev)) throw new BridgeError('invalid_params', 'rev must be an integer');
    const stored = this.#store.report(botId, itemKey);
    if (!stored) throw unknownReport();
    if (stored.record.rev !== value.rev) throw new BridgeError('invalid_params', 'The report changed; open it again to share it');
    if (Buffer.byteLength(html, 'utf8') > SHARE_HTML_MAX_BYTES) throw new BridgeError('invalid_params', 'The report page is too large to share');
    let url: unknown;
    try {
      ({ url } = await share.share({ target: target as ReportShareTarget, snapshot: { title, rev: stored.record.rev, html } }));
    } catch (error) {
      throw new BridgeError('method_failed', `The report was not shared: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof url !== 'string' || !isHttps(url)) throw new BridgeError('method_failed', 'The share did not answer an https address');
    return { url };
  }

  retryBlock(params: unknown): Promise<{ rev: number }> {
    let botId: string, itemKey: string, componentId: string;
    try {
      const value = record(params, 'thread.retryReportBlock');
      [botId, itemKey, componentId] = [text(value.botId, 'botId'), text(value.itemKey, 'itemKey'), text(value.componentId, 'componentId')];
    } catch (error) {
      return Promise.reject(error);
    }
    const key = JSON.stringify([botId, itemKey, componentId]);
    const running = this.#retries.get(key);
    if (running) return running;
    const report = JSON.stringify([botId, itemKey]);
    const run = () => this.#retry(botId, itemKey, componentId);
    const retry = (this.#reports.get(report) ?? Promise.resolve()).then(run, run).finally(() => this.#retries.delete(key));
    this.#retries.set(key, retry);
    const settled = retry.catch(() => {});
    this.#reports.set(report, settled);
    void settled.then(() => { if (this.#reports.get(report) === settled) this.#reports.delete(report); });
    return retry;
  }

  async #retry(botId: string, itemKey: string, componentId: string): Promise<{ rev: number }> {
    const stored = this.#store.report(botId, itemKey);
    if (!stored) throw unknownReport();
    const item = restore(stored, new Map(), this.#runtime);
    const outcome = await item.retryBlock(componentId, (block, attemptId) =>
      this.#extensions.registry.rerun(block, attemptId, { botId, turnId: stored.turnId, request: pinnedRequest(stored, block.bindingName) }));
    if (!outcome.ok) {
      if (outcome.code === 'block_ready') return { rev: stored.record.rev };
      throw retryRefusal(outcome.code);
    }
    const nextRecord = item.record();
    const element = stored.spec.elements.find(candidate => candidate.id === componentId);
    if (element?.type === 'table') {
      const binding = Object.hasOwn(nextRecord.bindings, element.props.sourceId)
        ? nextRecord.bindings[element.props.sourceId]
        : undefined;
      if (binding?.status === 'ready' && !verifyTableSnapshotColumns(binding.snapshotRoot, element.props.columns).ok) {
        throw retryRefusal('snapshot_invalid');
      }
    }
    const committed = this.#extensions.outlet.update(botId, itemKey, current => {
      if (current.record.rev !== stored.record.rev) return { ok: false, refusal: 'block_replaced' as const };
      return { ok: true, value: { spec: current.spec, record: nextRecord, requests: current.requests } };
    });
    if (!committed) throw unknownReport();
    if (!committed.ok) throw retryRefusal(committed.refusal);
    this.#changed();
    return { rev: committed.rev };
  }
}
