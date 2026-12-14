/**
 * The two Host extension points of a report (ADR-056 D12): the block registry and the storage outlet. `compose.ts`
 * assembles them; a custom build replaces their implementations and changes no caller. The number evidence and the
 * text check are gen-ui's item config (`genui/config.ts`: fin-ui's adapters and `checkText`). The spec, the check
 * order of `compose_report` (D3), the renderer and the bridge are not extension points.
 */
import type { DomainComponentAdapter, NumberComparatorConfig, RerunBlockContext, RerunResult } from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/core';
import type { ReportBlockSpec } from '@byok-sdk/protocol/report-layout';
import type { ReportBlockMarkdownRenderer } from '../../widgets/report-markdown.ts';
import type { ReportToolOutcome } from '../../widgets/types.ts';
import type { HostStore } from '../store/store.ts';
import type { AdmittedReport, ReportItemId, ReportRecord, ReportWriteResult, WidgetCaller } from '../store/types.ts';

/**
 * The Host's own `REPORT_SPEC_INVALID.rule` values for the blocks of a spec, apart from L1's `REPORT_SPEC_RULES`, in
 * the order they are checked for one block.
 */
export const BLOCK_REF_RULES = [
  /** The registry does not know the `kind`. */
  'block_ref_unknown_kind',
  /** The `kind` is model-filled: its numbers come from the model's arguments, so it is no data block (O11). */
  'block_ref_model_filled',
  /** The `binding` is not one this registry reads. */
  'block_ref_binding',
  /** Nothing the Bot owns answers the binding. */
  'block_ref_not_found',
  /** The binding names something of another Turn. */
  'block_ref_other_turn',
  /** A clear folded what the binding names. */
  'block_ref_folded',
  /** What the binding names is not of this `kind`. */
  'block_ref_kind_mismatch',
  /** Another block of the spec already cites what the binding names. */
  'block_ref_duplicate',
] as const;
export type BlockRefRule = (typeof BLOCK_REF_RULES)[number];

/** Whether a kind's numbers are bound by the Host or filled in by the model (ADR-056 O11). */
export type ReportBlockKindClass = 'host_bound' | 'model_filled';

/** The Bot and Turn that compose a report, or that composed the report a retry acts on. */
export interface ReportScope {
  readonly botId: string;
  readonly turnId: string;
}

/** A block of a composing report as its registry resolved it: the catalog component its data block draws, and the data. */
export interface ResolvedReportBlock {
  /** What the binding names; no two blocks of a report may name the same (`block_ref_duplicate`). */
  readonly source: string;
  /** The gen-ui catalog id that owns `component`. Omitted: defaults to the desktop finance catalog. */
  readonly catalogId?: string;
  /** The catalog component, such as `MetricCompare` or a custom domain block component. */
  readonly component: string;
  /** Its props without the snapshot, as the cited widget drew them. */
  readonly props: Readonly<Record<string, unknown>>;
  /** The snapshot the block pins. */
  readonly snapshot: unknown;
  /**
   * What `rerun` needs to fetch this block's data again, pinned with the snapshot and kept by the Host beside the
   * report; null when the binding cannot be rerun. Only the registry reads it.
   */
  readonly request: JsonValue | null;
}

/** A retry's scope: the report's, and the request its block pinned (undefined when it pinned none). */
export interface ReportRerunScope extends ReportScope {
  readonly request: JsonValue | undefined;
}

/** The block registry: the one place that decides what a block is and where its data comes from (ADR-056 §3). */
export interface ReportBlockRegistry {
  /** The class of a kind, or undefined for a kind this registry does not know. Only `host_bound` kinds may be data blocks. */
  kindClass(kind: string): ReportBlockKindClass | undefined;
  /** The binding's deduplication key, without resolving its data. */
  sourceOf(block: ReportBlockSpec): string | undefined;
  /**
   * Resolves a block of a host-bound kind. It runs in the synchronous step of `compose_report` and `patch_report`, so
   * it reads Host state and never waits. It may refuse with any rule from `block_ref_binding` on, except
   * `block_ref_duplicate`, which the caller checks across blocks.
   */
  resolve(block: ReportBlockSpec, scope: ReportScope): { ok: true; value: ResolvedReportBlock } | { ok: false; rule: Exclude<BlockRefRule, 'block_ref_unknown_kind' | 'block_ref_model_filled' | 'block_ref_duplicate'> };
  /** Reruns a block's binding for a single-block retry (gen-ui's `RerunHandler`, with the report's scope and the block's request). */
  rerun(block: RerunBlockContext, attemptId: string, scope: ReportRerunScope): Promise<RerunResult>;
}

/**
 * Where an accepted report goes. The Host store stays the one source that the transcript, `thread.report` and retries read:
 * a custom outlet writes through the default one first, then publishes elsewhere after the commit, keyed by the report
 * id.
 */
export interface ReportOutlet {
  /** Writes an accepted report in the transaction of `compose_report` (`HostStore.writeReport`). */
  write(caller: WidgetCaller, admit: (id: ReportItemId, turnId: string) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult>;
  /** Writes one accepted patch and counts it against the calling Turn. */
  patch(caller: WidgetCaller, key: string, admit: (stored: ReportRecord, turnId: string) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult>;
  /** Writes one retried block (`HostStore.updateReport`). */
  update<R>(botId: string, key: string, stage: (record: ReportRecord) => { ok: true; value: AdmittedReport } | { ok: false; refusal: R }):
    { ok: true; rev: number } | { ok: false; refusal: R } | undefined;
}

/** Host-bound domain component adapter for a custom report catalog, with optional subject-code extraction. */
export interface ReportBlockAdapter extends DomainComponentAdapter {
  readonly subjectCodes?: (snapshot: unknown) => readonly string[];
}

/** A domain-owned A2UI catalog and its Host-bound component adapters registered alongside the built-in catalogs. */
export interface ReportDomainCatalog {
  /** A2UI catalog JSON document registered via `registerCatalog(catalog, { profileEnabled: true })`. */
  readonly catalog: unknown;
  /** Host-bound adapters keyed by component name declared in `catalog`. */
  readonly adapters: Readonly<Record<string, ReportBlockAdapter>>;
  /** Expose this catalog directly in renderer surface projections (`readForRenderer`); defaults to `false`. */
  readonly rendererSupported?: boolean;
}

/** Optional gen-ui report configuration supplied by a product extension (custom catalogs, number rules, policy). */
export interface ReportGenUiConfig {
  readonly catalogs?: readonly ReportDomainCatalog[];
  readonly numberComparator?: NumberComparatorConfig;
  readonly requireReadyBlock?: boolean;
}

export interface ReportExtensions {
  readonly registry: ReportBlockRegistry;
  readonly outlet: ReportOutlet;
  /** Optional custom domain report catalogs, adapters, and number comparator settings. */
  readonly genui?: ReportGenUiConfig;
  /** Optional custom Markdown renderer for Host-bound data blocks (Notion, Feishu, DingTalk exports). */
  readonly renderBlockMarkdown?: ReportBlockMarkdownRenderer;
}

/** How `compose.ts` makes the extension points once the k8 domain has opened the Host store. */
export type ReportExtensionsFactory = (store: HostStore) => ReportExtensions;
