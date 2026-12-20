/**
 * Host extension points for `dynamic_report.v2` (ADR-056 D12, #3214, #3216): the source registry, storage outlet,
 * optional domain gen-ui catalogs/adapters, optional widget domain assembly (e.g. `fin-ui`), and optional custom
 * Markdown source renderer. Zero `fin-ui` imports.
 */
import type {
  DomainComponentAdapter, JsonSchema, NumberCheckScope, NumberComparatorConfig, NumberExemptionPredicate,
  RerunBlockContext, RerunResult,
} from '@aimpact-inc/gen-ui-host';
import type { JsonValue } from '@byok-sdk/core';
import type { PluginGenUiValidator } from '@byok-sdk/client/plugin-profile';
import type { ReportSourceSpec } from '@byok-sdk/protocol/report-layout';
import type { ReportBlockMarkdownRenderer } from '../../widgets/report-markdown.ts';
import type { ReportToolOutcome } from '../../widgets/types.ts';
import type { WidgetDomainAssembly } from '../../widgets/spec.ts';
import type { HostStore } from '../store/store.ts';
import type { AdmittedReport, ReportItemId, ReportRecord, ReportWriteResult, WidgetCaller } from '../store/types.ts';

/**
 * The Host's own `REPORT_SPEC_INVALID.rule` values for the sources and table mounts of a spec, apart from L1's
 * `REPORT_SPEC_RULES`, in the order they are checked.
 */
export const SOURCE_REF_RULES = [
  /** The registry does not know the `kind`. */
  'source_ref_unknown_kind',
  /** The `kind` is model-filled: its numbers come from the model's arguments, so it cannot back a report source. */
  'source_ref_model_filled',
  /** The `binding` is not one this registry reads. */
  'source_ref_binding',
  /** Nothing the Bot owns answers the binding. */
  'source_ref_not_found',
  /** The binding names something from another Turn. */
  'source_ref_other_turn',
  /** A clear folded what the binding names. */
  'source_ref_folded',
  /** What the binding names does not match this `kind` or element type (`table` vs `data_block`). */
  'source_ref_kind_mismatch',
  /** Another source of the spec already cites what the binding names. */
  'source_ref_duplicate',
  /** A `table` element requested a column key absent from the Host-bound `DataTableSnapshot`. */
  'source_unknown_column',
] as const;
export type SourceRefRule = (typeof SOURCE_REF_RULES)[number];

/** Whether a kind's numbers are bound by the Host or filled in by the model (ADR-056 O11). */
export type ReportSourceKindClass = 'host_bound' | 'model_filled';

/** The Bot and Turn that compose a report, or that composed the report a retry acts on. */
export interface ReportScope {
  readonly botId: string;
  readonly turnId: string;
}

/** A source of a composing report as its registry resolved it: its explicit catalog id, component, display props, and pinned snapshot. */
export interface ResolvedReportSource {
  /** Deduplication key for the underlying data source (`source_ref_duplicate`). */
  readonly source: string;
  /** Explicit gen-ui catalog id that owns `component` (no implicit finance fallback). */
  readonly catalogId: string;
  /** The catalog component, such as `DataTable` or an optional domain component like `MetricCompare`. */
  readonly component: string;
  /** Display props without the snapshot (never figures). */
  readonly props: Readonly<Record<string, unknown>>;
  /** The snapshot the source pins. */
  readonly snapshot: unknown;
  /**
   * What `rerun` needs to fetch this source's data again, pinned beside the report; null when the binding cannot be
   * rerun. Only the registry reads it.
   */
  readonly request: JsonValue | null;
}

/** A retry's scope: the report's, and the request its source pinned (undefined when it pinned none). */
export interface ReportRerunScope extends ReportScope {
  readonly request: JsonValue | undefined;
}

/** The source registry: the one place that decides what a report source is and where its data comes from. */
export interface ReportSourceRegistry {
  /** Optional list of active Host-bound source kinds, surfaced in validation errors when a caller passes an unknown kind. */
  readonly hostBoundKinds?: readonly string[];
  /** The class of a kind, or undefined for a kind this registry does not know. Only `host_bound` kinds may back sources. */
  kindClass(kind: string): ReportSourceKindClass | undefined;
  /** The binding's deduplication key, without resolving its data. */
  sourceOf(source: ReportSourceSpec): string | undefined;
  /**
   * Resolves a source of a host-bound kind synchronously against Host state. May refuse with any rule from
   * `source_ref_binding` through `source_ref_kind_mismatch`.
   */
  resolve(source: ReportSourceSpec, scope: ReportScope):
    | { ok: true; value: ResolvedReportSource }
    | { ok: false; rule: Exclude<SourceRefRule, 'source_ref_unknown_kind' | 'source_ref_model_filled' | 'source_ref_duplicate' | 'source_unknown_column'> };
  /** Reruns a source's binding for a single-block retry (gen-ui's `RerunHandler`, with the report's scope and pinned request). */
  rerun(block: RerunBlockContext, attemptId: string, scope: ReportRerunScope): Promise<RerunResult>;
}

/**
 * Where an accepted report goes. The Host store stays the one source that the transcript, `thread.report`, and retries
 * read; a custom outlet writes through the default one first, then publishes elsewhere after the commit.
 */
export interface ReportOutlet {
  /** Writes an accepted report in the transaction of `compose_report` (`HostStore.writeReport`). */
  write(caller: WidgetCaller, admit: (id: ReportItemId, turnId: string) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult>;
  /** Writes one accepted patch and counts it against the calling Turn. */
  patch(caller: WidgetCaller, key: string, admit: (stored: ReportRecord, turnId: string) => ReportToolOutcome<AdmittedReport>): ReportToolOutcome<ReportWriteResult>;
  /** Writes one retried source (`HostStore.updateReport`). */
  update<R>(botId: string, key: string, stage: (record: ReportRecord) => { ok: true; value: AdmittedReport } | { ok: false; refusal: R }):
    { ok: true; rev: number } | { ok: false; refusal: R } | undefined;
}

/** Host-bound domain component adapter for a custom or optional report catalog, with optional subject/identifier extraction. */
export interface ReportDomainAdapter extends DomainComponentAdapter {
  /** Optional subject codes (e.g. ticker symbols) extracted from the bound snapshot for report headers and exemption. */
  readonly subjectCodes?: (snapshot: unknown) => readonly string[];
  /** Optional exact bound record identifiers (e.g. `CTR-1001`) extracted strictly from Host-typed identifier fields. */
  readonly boundIdentifiers?: (snapshot: unknown) => readonly string[];
  /**
   * Optional: the snapshot's one headline figure, when the whole block answers with one number (a quote's last price),
   * so a Turn can show it as a figure chip (ADR-0090 D5). Undefined for a block that is not one figure.
   */
  readonly headline?: (snapshot: unknown) => object | undefined;
}

/** A domain-owned A2UI catalog and its Host-bound component adapters registered alongside the core desktop catalogs. */
export interface ReportDomainCatalog {
  /** A2UI catalog JSON document registered via `registerCatalog(catalog, { profileEnabled: true })`. */
  readonly catalog: unknown;
  /** Host-bound adapters keyed by component name declared in `catalog`. */
  readonly adapters: Readonly<Record<string, ReportDomainAdapter>>;
  /** Expose this catalog directly in renderer surface projections (`readForRenderer`); defaults to `false`. */
  readonly rendererSupported?: boolean;
  /** Also admit this catalog's components in single-widget `card` presentation; defaults to `false`. */
  readonly cardSupported?: boolean;
  /** Optional subject-code exemption builder (e.g. `fin-ui`'s `subjectCodeExemption`) scoped to cited blocks' subjects. */
  readonly subjectExemption?: (subjects: readonly string[]) => NumberExemptionPredicate;
  /** Optional per-scope exemption hook (e.g. `#3148` bound finance series period count in own_binding titles). */
  readonly scopeExemption?: (scope: NumberCheckScope) => NumberExemptionPredicate | undefined;
  /**
   * Optional: the components of this catalog a plugin may show from its own tool result (passive leaves that bind no
   * snapshot), with the check their props must pass. A catalog without it offers plugins no leaf.
   */
  readonly pluginLeaves?: PluginLeafCatalog;
}

/** One plugin leaf component as Creator introspection describes it: a self-contained JSON Schema of its props. */
export interface PluginLeafDescription {
  readonly catalogId: string;
  readonly component: string;
  /** The release the schema comes from. */
  readonly version: string;
  /** The component's schema with the root `$defs` it references, so its `$ref`s resolve inside it. */
  readonly schema: JsonSchema;
}

/** The plugin leaves of one catalog: their descriptions and the one check of their props. */
export interface PluginLeafCatalog {
  readonly descriptions: readonly PluginLeafDescription[];
  /** `undefined` when the props are valid, otherwise where and why, completing "result for <component> …". */
  readonly checkLeafProps: PluginGenUiValidator['checkLeafProps'];
}

/** Optional gen-ui report configuration supplied by a product assembly (optional finance or custom domain catalogs). */
export interface ReportGenUiConfig {
  readonly catalogs?: readonly ReportDomainCatalog[];
  readonly numberComparator?: NumberComparatorConfig;
  readonly requireReadyBlock?: boolean;
}

export interface ReportExtensions {
  readonly registry: ReportSourceRegistry;
  readonly outlet: ReportOutlet;
  /** Optional domain report catalogs, adapters, and number comparator settings (e.g. optional `fin-ui` assembly). */
  readonly genui?: ReportGenUiConfig;
  /** Optional domain widget assembly (e.g. `fin-ui` finance widgets) for `render_widget`. */
  readonly widgetAssembly?: WidgetDomainAssembly;
  /** Optional custom Markdown renderer for Host-bound report sources (Notion, Feishu, DingTalk exports). */
  readonly renderBlockMarkdown?: ReportBlockMarkdownRenderer;
  /** Optional place a report's read-only snapshot can go (ADR-0090 D7); the public desktop has none. */
  readonly share?: ReportShareExtension;
}

/** What a shared report is for: a read-only link to send, or the same page to open on the owner's phone. */
export type ReportShareTarget = 'link' | 'phone';
export const REPORT_SHARE_TARGETS = ['link', 'phone'] as const satisfies readonly ReportShareTarget[];

/**
 * One report as it leaves the device (ADR-0090 D7): its title, its rev, and its self-contained read-only HTML page (the
 * page Print opens, without the print dialog). Nothing else goes: no Bot, thread, conversation, key or other report.
 */
export interface ReportShareSnapshot {
  readonly title: string;
  readonly rev: number;
  readonly html: string;
}

/**
 * Where a fork sends a report's snapshot to get a page others can open (ADR-0090 D7), such as its own Worker. The
 * renderer names `destination` before anything is sent, with the snapshot's size, and the owner confirms each send.
 */
export interface ReportShareExtension {
  /** Where the snapshot goes, as the owner reads it before confirming (e.g. `aiphabee.com`). */
  readonly destination: string;
  /** The menu items to show; an empty list shows none. */
  readonly targets: readonly ReportShareTarget[];
  /** Stores the snapshot and answers the `https:` address where it opens read-only. */
  share(request: { readonly target: ReportShareTarget; readonly snapshot: ReportShareSnapshot }): Promise<{ readonly url: string }>;
}

/** How `compose.ts` makes the extension points once the Host store is open, with optional widget MCP assembly metadata. */
export type ReportExtensionsFactory = ((store: HostStore) => ReportExtensions) & {
  readonly widgetAssembly?: WidgetDomainAssembly;
};
