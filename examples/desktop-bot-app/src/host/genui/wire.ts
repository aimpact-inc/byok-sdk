import type { RendererReadEnvelope, SurfaceSummaryEnvelope } from '@aimpact-inc/gen-ui-host';
import type { ReportLayoutElement, ReportLayoutSpec } from '../../reports/layout/report-layout.ts';
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { WidgetActionTable } from '../../widgets/translate.ts';

/**
 * What the bridge carries of a gen-ui item (ADR-068 D2, D4; #3214, #3216). Types only, so the NSH renderer imports
 * them with `import type`. The renderer reads a surface only through `RendererReadEnvelope`: an envelope that its
 * catalogs cannot draw is `upgrade_required`, and an unknown domain block arrives already replaced by
 * `UpgradeRequired`.
 */

/**
 * Core catalogs every desktop build (including no-finance builds) draws: gen-ui standard layout plus the built-in
 * Host-bound generic data table catalog (`aimpact-inc/byok/data/v1`). Optional domain assemblies (such as `fin-ui`)
 * extend the active renderer catalog set at assembly time without coupling core to `fin-ui`.
 */
export const CORE_RENDERER_CATALOG_IDS = [
  'aimpact-inc/gen-ui/standard/v1',
  'aimpact-inc/byok/data/v1',
] as const;

export const RENDERER_CATALOG_IDS = CORE_RENDERER_CATALOG_IDS;

/** One widget in a thread view. The key is its id; it stays when a `replaces` writes a new rev. */
export interface WidgetViewItem {
  readonly kind: 'widget';
  readonly key: WidgetItemId;
  readonly rev: number;
  /** The `render_widget` component the model asked for, as stored. */
  readonly component: string;
  /** Null when the stored widget no longer restores; the rest of the conversation is still shown. */
  readonly surface: RendererReadEnvelope | null;
  /** The app's facts of each action the surface sends: its label, whether it is destructive and its confirm. */
  readonly actions: WidgetActionTable;
  /** The action ids whose first submission the Host committed, at this rev. */
  readonly acceptedActions?: readonly string[];
  /** Its one verified figure snapshot from the domain adapter (ADR-0090 D5; e.g. fin-ui's `FigureChipSnapshot`). */
  readonly figure?: object;
  readonly folded: boolean;
}

/** One report in a thread view: its header and summary envelope. `thread.report` reads the surface. */
export interface ReportViewItem extends ReportHeader {
  readonly kind: 'report';
  readonly key: `r${number}`;
  readonly rev: number;
  /** Null when the stored report no longer restores; the rest of the conversation is still shown. */
  readonly envelope: SurfaceSummaryEnvelope | null;
  readonly folded: boolean;
}

/** A report's title and layout from its spec, and its subject codes from its bound snapshots only (at most 8). */
export interface ReportHeader {
  readonly title: string;
  readonly layout: Extract<ReportLayoutElement, { type: 'report_root' }>['props']['layout'];
  readonly subjects: readonly string[];
}

/**
 * What `thread.report` answers: the current committed rev projected for the renderer's catalogs, the stored spec it
 * was translated from (Markdown exports read it), its block counts, and one `<bindingName>@<digest>` reference per
 * Host-bound source whose latest attempt is ready, by binding name.
 */
export interface ReportSurfaceRead {
  readonly rev: number;
  readonly surface: RendererReadEnvelope;
  readonly spec: ReportLayoutSpec;
  readonly summary: Pick<SurfaceSummaryEnvelope, 'blockCount' | 'readyBlockCount' | 'degradedBlockCount' | 'asOf'>;
  readonly items: readonly { readonly ref: string }[];
}
