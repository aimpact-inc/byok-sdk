import type { AcceptedAction, BlockStatus, CreateSurfaceMessage, UpgradeRequiredInfo } from "nsh-gen-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RendererReadEnvelope } from "@aimpact-inc/gen-ui-host";
import type { ReportViewItem, WidgetViewItem } from "../../../../../src/host/genui/wire.ts";
import { findGenUiDomainPlugin } from "./domain-plugin.ts";

/** A widget or a report as the renderer reads it, without the transcript's fold state (the Library lists them too). */
export type WidgetShape = Omit<WidgetViewItem, "folded">;
export type ReportShape = Omit<ReportViewItem, "folded">;

/** What a mounted surface reads of its item: a widget, or a plugin tool result's card (#3406). */
export type SurfaceShape = Pick<WidgetShape, "rev" | "surface" | "acceptedActions"> & { readonly key: string };

/** The detail panel's tabs: a chart-bearing domain widget's chart and every widget's Data; a report's Report and Data. */
export type PanelTab = "chart" | "data" | "report";

/** What the export, print and Data views read of one committed revision: its admitted components and data model. */
export interface SurfaceContent {
  readonly components: readonly SelectComponent[];
  readonly dataModel: {
    readonly bindings: Readonly<Record<string, unknown>>;
    readonly status: Readonly<Record<string, BlockStatus>>;
  };
}

export const contentOf = (envelope: RendererReadEnvelope | null): SurfaceContent | null =>
  envelope?.kind === "surface" ? (envelope.createSurface.createSurface as unknown as SurfaceContent) : null;

/** The committed A2UI v1.0 `createSurface` message passed into `<GenUiSurface surface={...} />`, or null when unavailable/upgrade-required. */
export const surfaceMessageOf = (envelope: RendererReadEnvelope | null): CreateSurfaceMessage | null =>
  envelope?.kind === "surface" ? (envelope.createSurface as unknown as CreateSurfaceMessage) : null;

/** Item-level upgrade notice info passed into `<GenUiSurface upgradeRequired={...} />` when the Host returns `upgrade_required`. */
export const upgradeRequiredOf = (envelope: RendererReadEnvelope | null): UpgradeRequiredInfo | null =>
  envelope?.kind === "upgrade_required"
    ? {
        reason: envelope.reason,
        ...(envelope.missingCatalogIds[0] === undefined ? {} : { missingCatalogId: envelope.missingCatalogIds[0] }),
      }
    : null;

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/**
 * The child ids of a component, by the slots of the installed catalogs: standard containers hold `children`, `Card`
 * its `child` and `Tabs` each tab's `child`; Host-bound leaf blocks hold none. The desktop policy admits no template
 * children, so a `children` that is not a list holds nothing.
 */
export function childIds(component: SelectComponent): readonly string[] {
  switch (component.component) {
    case "Column":
    case "Row":
    case "List":
    case "Form":
      return ids(component.children);
    case "Card":
      return typeof component.child === "string" ? [component.child] : [];
    case "Tabs":
      return Array.isArray(component.tabs) ? ids((component.tabs as { child?: unknown }[]).map((tab) => tab.child)) : [];
    default:
      return [];
  }
}

/** Every component reachable from `root`, in reading order, whatever a filter or a tab shows. */
export function treeOrder(content: SurfaceContent): readonly SelectComponent[] {
  const byId = new Map(content.components.map((component) => [component.id, component]));
  const order: SelectComponent[] = [];
  const seen = new Set<string>();
  const visit = (id: string) => {
    const component = byId.get(id);
    if (component === undefined || seen.has(id)) return;
    seen.add(id);
    order.push(component);
    for (const child of childIds(component)) visit(child);
  };
  visit("root");
  return order;
}

/** The `/bindings/<name>` a Host-bound component reads its snapshot from. */
export function boundSnapshot(component: SelectComponent, content: SurfaceContent): unknown {
  const path = (component.snapshot as { "@path"?: unknown } | undefined)?.["@path"];
  if (typeof path !== "string" || !path.startsWith("/bindings/")) return undefined;
  const name = path.slice("/bindings/".length);
  return Object.hasOwn(content.dataModel.bindings, name) ? content.dataModel.bindings[name] : undefined;
}

/**
 * The bridge names a widget's accepted actions by action id; gen-ui's `Form` and `Confirm` read them by the component
 * that sends them. Each component whose `action` event carries an accepted id accepted it.
 */
export function acceptedActionsOf(content: SurfaceContent | null, accepted: readonly string[] | undefined): readonly AcceptedAction[] {
  if (content === null || accepted === undefined || accepted.length === 0) return [];
  return content.components.flatMap((component) => {
    const name = (component.action as { event?: { name?: unknown } } | undefined)?.event?.name;
    return typeof name === "string" && accepted.includes(name) ? [{ sourceComponentId: component.id, name }] : [];
  });
}

/** True when the surface draws a registered domain component that exposes a Chart tab (e.g. optional `fin-ui`). */
export const hasChartTab = (content: SurfaceContent | null): boolean =>
  content !== null && content.components.some((component) => findGenUiDomainPlugin(component)?.hasChartTab === true);

export const panelTabs = (item: WidgetShape): readonly PanelTab[] => (hasChartTab(contentOf(item.surface)) ? ["chart", "data"] : ["data"]);
