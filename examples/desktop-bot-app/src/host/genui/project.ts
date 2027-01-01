import { HostSurfaceItem } from '@aimpact-inc/gen-ui-host';
import type { ReportRecord, WidgetRecord } from '../store/types.ts';
import { DEFAULT_GENUI_BRAIN, type GenUiBrain } from './config.ts';
import { type ReportHeader, type ReportSurfaceRead, type ReportViewItem, type WidgetViewItem } from './wire.ts';

/** A read needs no binding: every bound source of a stored record keeps its pinned snapshot. */
const reader = (
  itemId: string,
  presentation: 'card' | 'report',
  brain: GenUiBrain = DEFAULT_GENUI_BRAIN,
  options?: { readonly requireReadyBlock?: boolean },
) => brain.itemConfig(itemId, presentation, () => ({ ok: false, reason: 'unresolved' }), options);

/**
 * A stored widget as the renderer reads it. A record that no longer restores is a store defect: it is shown without a
 * surface, so the rest of the conversation still is; `onRefused` reports it.
 */
export function widgetView(
  widget: WidgetRecord,
  onRefused: (code: string) => void,
  brain: GenUiBrain = DEFAULT_GENUI_BRAIN,
): Omit<WidgetViewItem, 'folded'> {
  const restored = HostSurfaceItem.restore(reader(widget.id, 'card', brain), widget.record);
  if (!restored.ok) onRefused(restored.errors[0]?.code ?? 'rejected');
  const figure = restored.ok ? widgetFigure(widget, brain) : undefined;
  return {
    kind: 'widget', key: widget.id, rev: widget.record.rev, component: widget.component,
    surface: restored.ok ? restored.item.readForRenderer(brain.rendererCatalogIds) : null, actions: widget.actions,
    ...(widget.acceptedActions.length === 0 ? {} : { acceptedActions: widget.acceptedActions }),
    ...(figure === undefined ? {} : { figure }),
  };
}

/**
 * A widget's one verified figure (ADR-0090 D5): the headline of its single bound snapshot, for a widget that sends no
 * action. Its numbers come only from that snapshot.
 */
function widgetFigure(widget: WidgetRecord, brain: GenUiBrain): object | undefined {
  if (Object.keys(widget.actions).length > 0) return undefined;
  const bindings = Object.values(widget.record.bindings);
  if (bindings.length !== 1) return undefined;
  const [binding] = bindings;
  return brain.headline(binding!.catalogId, binding!.componentType, binding!.snapshotRoot);
}

/** The one derivation of a report's header, for the thread view and the model's `read_report` list. */
export function reportHeader(report: ReportRecord, brain: GenUiBrain = DEFAULT_GENUI_BRAIN): ReportHeader {
  const root = report.spec.elements.find(element => element.id === report.spec.root);
  if (root?.type !== 'report_root') throw new Error(`Stored report ${report.id} has no report_root`);
  const subjects = new Set(
    Object.values(report.record.bindings).flatMap(binding => brain.subjectCodes(binding.catalogId, binding.componentType, binding.snapshotRoot)),
  );
  return { title: root.props.title, layout: root.props.layout, subjects: [...subjects].slice(0, 8) };
}

/** The one derivation of `thread.report`'s answer from a stored report and its restored item. */
export function reportRead(report: ReportRecord, item: HostSurfaceItem, brain: GenUiBrain = DEFAULT_GENUI_BRAIN): ReportSurfaceRead {
  const { blockCount, readyBlockCount, degradedBlockCount, asOf } = item.summaryEnvelope();
  const names = [...new Set(Object.values(report.record.hostBoundByComponentId).map(bound => bound.bindingName))].sort();
  const items = names.flatMap(name => {
    const latest = report.record.bindings[name]?.attempts.at(-1);
    return latest?.status === 'ready' && latest.digest !== undefined ? [{ ref: `${name}@${latest.digest}` }] : [];
  });
  return {
    rev: report.record.rev, surface: item.readForRenderer(brain.rendererCatalogIds), spec: report.spec,
    summary: { blockCount, readyBlockCount, degradedBlockCount, asOf }, items,
  };
}

/**
 * A stored report as a thread lists it: its header and summary envelope. A record that no longer restores is shown
 * without an envelope, so the rest of the conversation still is; `onRefused` reports it.
 */
export function reportView(
  report: ReportRecord,
  onRefused: (code: string) => void,
  brain: GenUiBrain = DEFAULT_GENUI_BRAIN,
): Omit<ReportViewItem, 'folded'> {
  const header = reportHeader(report, brain);
  const restored = HostSurfaceItem.restore(
    reader(report.id, 'report', brain, { requireReadyBlock: report.spec.sources.length > 0 }),
    report.record,
  );
  if (!restored.ok) onRefused(restored.errors[0]?.code ?? 'rejected');
  return { kind: 'report', key: report.id, rev: report.record.rev, ...header, envelope: restored.ok ? restored.item.summaryEnvelope() : null };
}
