/**
 * The Host side of report tools and bridge methods (ADR-056, ADR-062 and ADR-068): a spec is checked for its structure,
 * its blocks resolve to the cited widgets' snapshots, and gen-ui admits the item translated from it.
 */
import { FINANCE_CATALOG_ID } from '@aimpact-inc/fin-ui-spec/adapters';
import { HostSurfaceItem, type BlockStatus, type HostItemRecord, type RetryErrorCode } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/core';
import {
  applyReportSpecPatch, parseReportPatch, REPORT_LIMITS, translateReportSpec, validateReportLayout,
  type ReportLayoutError, type ReportLayoutSpec, type ReportPatchError, type ReportPatchRule, type ReportSchemaIssue,
  type ReportSchemaProblem, type ReportSpecRule,
} from '@byok-sdk/protocol/report-layout';
import { BridgeError } from '../../bridge/protocol.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import type { ReportToolOutcome } from '../../widgets/types.ts';
import type { ReportSurfaceRead } from '../genui/wire.ts';
import { createGenUiRuntime, DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE, type GenUiRuntime } from '../genui/config.ts';
import { reportHeader, reportRead } from '../genui/project.ts';
import { reportRefusal } from '../genui/errors.ts';
import { refuseCall, reportNotFound, widgetTaskInactive, type HostStore } from '../store/store.ts';
import type { AdmittedReport, ReportRecord, ReportWriteResult, WidgetCaller } from '../store/types.ts';
import { READ_REPORT_INPUT } from '../widgets/protocol.ts';
import type { BlockRefRule, ReportExtensions, ReportScope, ResolvedReportBlock } from './extensions.ts';
import { keptUpgradeMounts, upgradeMountsOf, withUpgradeMounts, type StoredUpgradeMount } from './upgrade.ts';

/** L1's `field` (`elements[5].props.markdown`) as a JSON Pointer into the arguments (`/elements/5/props/markdown`). */
export function fieldPointer(field: string): string {
  return field.replace(/\[(\d+)\]/g, '.$1').split('.').filter(token => token !== '')
    .map(token => `/${token.replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}

const BLOCK_REF_MESSAGES: Readonly<Record<BlockRefRule, string>> = {
  block_ref_unknown_kind: 'Not a block kind of this app',
  block_ref_model_filled: 'This kind shows numbers from the model; only a data widget can be a report block',
  block_ref_binding: 'The binding must be { widgetId } of a widget that render_widget returned',
  block_ref_not_found: 'This Bot has no widget with this id',
  block_ref_other_turn: 'The widget was rendered in another turn; render it again in this turn',
  block_ref_folded: 'The widget is above a context clear',
  block_ref_kind_mismatch: 'The kind must be the component of the cited widget',
  block_ref_duplicate: 'Another block already cites this widget',
};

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
  duplicate_block_id: 'Each blockId names one block, which one data_block element shows; this one is already taken',
  unknown_block: 'This is not a blockId of the blocks list',
  block_not_mounted: 'Every block must be shown by a data_block element',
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
  path_forbidden: 'This operation cannot edit the given path',
  root_remove_forbidden: 'The report_root cannot be removed',
  path_not_found: 'The target or its parent does not exist in the required form',
  index_out_of_bounds: 'The index is outside the list at this operation',
  block_id_reused: 'Use a new blockId for a new binding',
};

function patchFailure(error: ReportPatchError) {
  if (error.rule === 'schema') return schemaFailure(error.code, error.issues);
  return refuseCall(error.code, error.rule, error.rule === 'patch_bytes' ? '' : `/ops/${error.opIndex}/path`, PATCH_RULE_MESSAGES[error.rule]);
}

/** A block the stored report already holds: the record keeps its binding, and the data block draws what it drew. */
interface RetainedBlock { readonly retained: true; readonly catalogId: string; readonly component: string; readonly props: Readonly<Record<string, unknown>> }
type BlockDraw = ResolvedReportBlock | RetainedBlock;

/** What a data block does not take from a stored component: its identity, its binding and the spec's own placement. */
const DRAWN_ELSEWHERE = new Set(['id', 'component', '@catalogId', 'snapshot', 'layout', 'visibleWhen']);

/** The component and props that a stored report draws for each block it holds, upgrade-only blocks included. */
function retainedBlocks(record: HostItemRecord, mounts: ReadonlyMap<string, StoredUpgradeMount>): Map<string, RetainedBlock> {
  const held = new Map<string, RetainedBlock>();
  for (const [componentId, identity] of Object.entries(record.hostBoundByComponentId)) {
    const drawn = record.components.find(component => component.id === componentId)!;
    held.set(identity.bindingName, {
      retained: true, catalogId: identity.catalogId, component: identity.component,
      props: Object.fromEntries(Object.entries(drawn).filter(([key]) => !DRAWN_ELSEWHERE.has(key))),
    });
  }
  for (const mount of mounts.values()) {
    held.set(mount.blockId, { retained: true, catalogId: mount.missingCatalogId, component: mount.missingComponent, props: {} });
  }
  return held;
}

/** A stored report as a patch reads it, with its upgrade-only mounts. */
type StoredReport = ReportRecord & { readonly mounts: ReadonlyMap<string, StoredUpgradeMount> };

type Resolution =
  | { readonly ok: true; readonly blocks: ReadonlyMap<string, BlockDraw> }
  | { readonly ok: false; readonly index: number; readonly rule: BlockRefRule };

/**
 * Resolves every block in spec order; the first block that fails stops it. A block the stored report holds keeps what
 * it pinned, even if its widget has changed since.
 */
function resolveBlocks(spec: ReportLayoutSpec, scope: ReportScope, { registry }: ReportExtensions, stored?: StoredReport): Resolution {
  const held = stored === undefined ? new Map<string, RetainedBlock>() : retainedBlocks(stored.record, stored.mounts);
  const sources = new Set(stored?.spec.blocks.flatMap(block => {
    const source = held.has(block.blockId) ? registry.sourceOf(block) : undefined;
    return source === undefined ? [] : [source];
  }));
  const blocks = new Map<string, BlockDraw>();
  for (const [index, block] of spec.blocks.entries()) {
    const retained = held.get(block.blockId);
    if (retained !== undefined) {
      blocks.set(block.blockId, retained);
      continue;
    }
    const kind = registry.kindClass(block.kind);
    if (kind !== 'host_bound') return { ok: false, index, rule: kind === undefined ? 'block_ref_unknown_kind' : 'block_ref_model_filled' };
    const resolved = registry.resolve(block, scope);
    if (!resolved.ok) return { ok: false, index, rule: resolved.rule };
    if (sources.has(resolved.value.source)) return { ok: false, index, rule: 'block_ref_duplicate' };
    sources.add(resolved.value.source);
    blocks.set(block.blockId, resolved.value);
  }
  return { ok: true, blocks };
}

const KIND_RULES: ReadonlySet<BlockRefRule> = new Set(['block_ref_unknown_kind', 'block_ref_model_filled', 'block_ref_kind_mismatch']);

/** The structural check, then every block's reference, so a bad reference answers before gen-ui's admission. */
function checkSpec(args: unknown, scope: ReportScope, extensions: ReportExtensions, stored?: StoredReport):
  ReportToolOutcome<{ spec: ReportLayoutSpec; blocks: ReadonlyMap<string, BlockDraw> }> {
  const validated = validateReportLayout(args);
  if (!validated.ok) return layoutFailure(validated.error);
  const resolved = resolveBlocks(validated.value, scope, extensions, stored);
  if (!resolved.ok) {
    const at = `blocks[${resolved.index}].${KIND_RULES.has(resolved.rule) ? 'kind' : 'binding'}`;
    return specInvalid(at, resolved.rule, BLOCK_REF_MESSAGES[resolved.rule]);
  }
  return { ok: true, value: { spec: validated.value, blocks: resolved.blocks } };
}

const GENUI_CACHE = new WeakMap<ReportExtensions, GenUiRuntime>();

/** One cached gen-ui runtime per `ReportExtensions` instance (returns the default runtime when `genui` is omitted). */
export function genUiRuntimeOf(extensions?: Pick<ReportExtensions, 'genui'>): GenUiRuntime {
  if (extensions?.genui === undefined) return DEFAULT_GENUI_RUNTIME;
  const cached = GENUI_CACHE.get(extensions as ReportExtensions);
  if (cached !== undefined) return cached;
  const created = createGenUiRuntime(extensions.genui);
  GENUI_CACHE.set(extensions as ReportExtensions, created);
  return created;
}

/** The report item config: a new block's binding resolves to the snapshot its registry pinned. */
function reportConfig(id: string, blocks: ReadonlyMap<string, BlockDraw>, runtime: GenUiRuntime = DEFAULT_GENUI_RUNTIME) {
  return runtime.itemConfig(id, 'report', (_entry, bindingName) => {
    const block = blocks.get(bindingName);
    return block === undefined || 'retained' in block
      ? { ok: false, reason: 'block_ref_binding' }
      : { ok: true, snapshotRoot: block.snapshot, sourceId: TASK_OBSERVATION_SOURCE };
  });
}

/**
 * The spec drawn for gen-ui, with the stored report's upgrade-only mounts put back where the same element still mounts
 * the same block, and only new blocks' bindings.
 */
function surfaceOf(spec: ReportLayoutSpec, blocks: ReadonlyMap<string, BlockDraw>, stored?: StoredReport) {
  const translated = translateReportSpec(spec, block => {
    const draw = blocks.get(block.blockId)!;
    return { ok: true, catalogId: draw.catalogId ?? FINANCE_CATALOG_ID, component: draw.component, props: draw.props };
  });
  // Every block resolved above, so the translator has nothing to refuse.
  if (!translated.ok) throw new Error(`The report translator refused block ${translated.index}: ${translated.rule}`);
  const mounts = stored === undefined ? new Map() : keptUpgradeMounts(translated.value, stored.mounts);
  const { components, bindings, sources, fields } = withUpgradeMounts(translated.value, mounts);
  const fresh = Object.fromEntries(Object.entries(bindings).filter(([blockId]) => stored?.record.bindings[blockId] === undefined));
  return { submission: { components, bindings: fresh }, sources, fields };
}

/** The request a stored report's block pinned, if any. */
function pinnedRequest(stored: ReportRecord, blockId: string): JsonValue | undefined {
  return Object.hasOwn(stored.requests, blockId) ? stored.requests[blockId] : undefined;
}

/** Each block's request: a held block keeps the one it pinned, a new block takes its registry's. */
function requestsOf(spec: ReportLayoutSpec, blocks: ReadonlyMap<string, BlockDraw>, stored?: ReportRecord): Record<string, JsonValue> {
  const requests: Record<string, JsonValue> = {};
  for (const { blockId } of spec.blocks) {
    const draw = blocks.get(blockId)!;
    const request = 'retained' in draw ? stored && pinnedRequest(stored, blockId) : draw.request;
    if (request !== undefined && request !== null) requests[blockId] = request;
  }
  return requests;
}

function refusalContext(spec: ReportLayoutSpec, surface: ReturnType<typeof surfaceOf>) {
  return {
    components: surface.submission.components, pointers: surface.sources, fields: surface.fields,
    bindingPointer: (blockId: string) => `/blocks/${spec.blocks.findIndex(block => block.blockId === blockId)}/binding`,
  };
}

export function composeReport(args: unknown, caller: WidgetCaller, extensions: ReportExtensions): ReportToolOutcome<ReportWriteResult> {
  const turn = caller.activeTurn();
  if (!turn) return widgetTaskInactive();
  const runtime = genUiRuntimeOf(extensions);
  const checked = checkSpec(args, { botId: turn.botId, turnId: turn.id }, extensions);
  if (!checked.ok) return checked;
  const { spec, blocks } = checked.value;
  const surface = surfaceOf(spec, blocks);
  return extensions.outlet.write(caller, (id): ReportToolOutcome<AdmittedReport> => {
    const created = HostSurfaceItem.create(reportConfig(id, blocks, runtime), surface.submission);
    return created.ok
      ? { ok: true, value: { spec, record: created.item.record(), requests: requestsOf(spec, blocks) } }
      : reportRefusal(created.errors, refusalContext(spec, surface), 0);
  });
}

export function patchReport(args: unknown, caller: WidgetCaller, extensions: ReportExtensions): ReportToolOutcome<ReportWriteResult> {
  const parsed = parseReportPatch(args);
  if (!parsed.ok) return patchFailure(parsed.error);
  const runtime = genUiRuntimeOf(extensions);
  const { reportId, baseRev, ops } = parsed.value;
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
    const { spec, blocks } = checked.value;
    const surface = surfaceOf(spec, blocks, held);
    const item = restore(stored, blocks, runtime);
    const edited = item.edit({ baseRev, submission: surface.submission });
    return edited.ok
      ? { ok: true, value: { spec, record: item.record(), requests: requestsOf(spec, blocks, stored) } }
      : reportRefusal(edited.errors, refusalContext(spec, surface), edited.currentRev);
  });
}

/** A stored report as a live item. Its record was admitted by this build, so a refusal is a store defect. */
function restore(stored: ReportRecord, blocks: ReadonlyMap<string, BlockDraw> = new Map(), runtime: GenUiRuntime = DEFAULT_GENUI_RUNTIME): HostSurfaceItem {
  const restored = HostSurfaceItem.restore(reportConfig(stored.id, blocks, runtime), stored.record);
  if (!restored.ok) throw new Error(`Stored report ${stored.id} no longer restores: ${restored.errors[0]?.code}`);
  return restored.item;
}

/** What `read_report` tells the model of a block: its state, never its snapshot. `upgrade_required` has no binding. */
type ReportToolBlockStatus = BlockStatus | 'upgrade_required';

interface ReportToolDetail extends ReportWriteResult {
  spec: ReportLayoutSpec;
  blocks: { blockId: string; status: ReportToolBlockStatus; attempts: number }[];
}

function reportToolSummary(stored: ReportRecord, runtime: GenUiRuntime = DEFAULT_GENUI_RUNTIME) {
  const { blockCount, readyBlockCount, degradedBlockCount } = restore(stored, new Map(), runtime).summaryEnvelope();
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
  if (reportId === undefined) {
    const runtime = genUiRuntimeOf(extensions);
    const { reports, truncated } = store.visibleReports(turn);
    return { ok: true, value: { reports: reports.map(report => reportToolSummary(report, runtime)), truncated } };
  }
  const stored = store.visibleReport(turn, reportId);
  if (!stored) return reportNotFound();
  const { id, spec, record } = stored;
  return { ok: true, value: { id, rev: record.rev, spec, blocks: spec.blocks.map(block => {
    const binding = record.bindings[block.blockId];
    return binding === undefined
      ? { blockId: block.blockId, status: 'upgrade_required' as const, attempts: 0 }
      : { blockId: block.blockId, status: binding.status, attempts: binding.attempts.length };
  }) } };
}

const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', `${name} must be a non-empty string`);
  return value;
};
const record = (params: unknown, method: string): Record<string, unknown> => {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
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

/**
 * `thread.report` and `thread.retryReportBlock`. A retry is the Host's own action: no model call, no K8 input, and no widget of
 * the Turn's quota. One retry of a block runs at a time; a second request for it waits for the same result. Retries of
 * one report run one after the other: each restores the rev the one before wrote, so a retry of another block is not
 * refused as a concurrent change.
 */
export class ReportService {
  readonly #store: Pick<HostStore, 'report'>;
  readonly #extensions: ReportExtensions;
  readonly #changed: () => void;
  readonly #retries = new Map<string, Promise<{ rev: number }>>();
  /** The last queued retry of each report, settled either way. */
  readonly #reports = new Map<string, Promise<unknown>>();

  constructor(options: { store: Pick<HostStore, 'report'>; extensions: ReportExtensions; changed: () => void }) {
    this.#store = options.store;
    this.#extensions = options.extensions;
    this.#changed = options.changed;
  }

  read(params: unknown): ReportSurfaceRead {
    const value = record(params, 'thread.report');
    const stored = this.#store.report(text(value.botId, 'botId'), text(value.itemKey, 'itemKey'));
    if (!stored) throw unknownReport();
    const runtime = genUiRuntimeOf(this.#extensions);
    return reportRead(stored, restore(stored, new Map(), runtime), runtime);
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
    const item = restore(stored, new Map(), genUiRuntimeOf(this.#extensions));
    // Judged from the stored report alone, before anything reruns.
    const ineligible = item.canRetryBlock(componentId);
    if (ineligible === 'block_ready') return { rev: stored.record.rev };
    if (ineligible !== null) throw retryRefusal(ineligible);
    const scope = { botId, turnId: stored.turnId };
    const result = await item.retryBlock(componentId, (block, attemptId) => (
      this.#extensions.registry.rerun(block, attemptId, { ...scope, request: pinnedRequest(stored, block.bindingName) })
    ));
    if (!result.ok) {
      if (result.code === 'block_ready') return { rev: result.currentRev };
      throw retryRefusal(result.code);
    }
    // The retried record replaces the stored one only if no patch or other retry moved it meanwhile.
    const written = this.#extensions.outlet.update(botId, itemKey, latest => latest.record.rev === stored.record.rev
      ? { ok: true, value: { spec: latest.spec, record: item.record(), requests: latest.requests } }
      : { ok: false, refusal: 'block_replaced' as const });
    if (written === undefined) throw unknownReport();
    if (!written.ok) throw retryRefusal(written.refusal);
    this.#changed();
    return { rev: written.rev };
  }
}
