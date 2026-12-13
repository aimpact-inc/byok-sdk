import { CATALOG_COMPONENTS, FINANCE_CATALOG_ID, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import type { FinanceItem } from "fin-ui";
import type { AcceptedAction, BlockStatus } from "nsh-gen-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RendererReadEnvelope } from "@aimpact-inc/gen-ui-host";
import type { ReportViewItem, WidgetViewItem } from "../../../../../src/host/genui/wire.ts";

/** A widget or a report as the renderer reads it, without the transcript's fold state (the Library lists them too). */
export type WidgetShape = Omit<WidgetViewItem, "folded">;
export type ReportShape = Omit<ReportViewItem, "folded">;

/** The detail panel's tabs: a finance widget's chart and every widget's Data; a report's Report and Data. */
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

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []);

/**
 * The child ids of a component, by the slots of the installed catalogs: standard containers hold `children`, `Card`
 * its `child` and `Tabs` each tab's `child`; fin-ui's components hold none. The desktop policy admits no template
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

/** A fin-ui component of the finance catalog, by its `@catalogId`. */
export const financeName = (component: SelectComponent): CatalogComponent | null =>
  component["@catalogId"] === FINANCE_CATALOG_ID && Object.hasOwn(CATALOG_COMPONENTS, component.component)
    ? (component.component as CatalogComponent)
    : null;

/** The `/bindings/<name>` a Host-bound component reads its snapshot from. */
export function boundSnapshot(component: SelectComponent, content: SurfaceContent): unknown {
  const path = (component.snapshot as { "@path"?: unknown } | undefined)?.["@path"];
  if (typeof path !== "string" || !path.startsWith("/bindings/")) return undefined;
  const name = path.slice("/bindings/".length);
  return Object.hasOwn(content.dataModel.bindings, name) ? content.dataModel.bindings[name] : undefined;
}

/**
 * A fin-ui component's display props: its surface props without what gen-ui reads (its identity, its catalog, the
 * `snapshot` binding and the `visibleWhen` filter rule). fin-ui's finance items refuse any field but their own.
 */
export function financeDisplayProps(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { id: _id, component: _component, "@catalogId": _catalog, snapshot: _snapshot, visibleWhen: _visibleWhen, ...display } = props;
  return display;
}

/**
 * A fin-ui component as fin-ui's own exports take it (`financeTables`, `renderChartSvg`): the finance widget component
 * it draws, its display props and its bound snapshot. Null for another component, or a block with no snapshot.
 */
export function financeItemOf(component: SelectComponent, content: SurfaceContent): FinanceItem | null {
  const name = financeName(component);
  const snapshot = boundSnapshot(component, content);
  if (name === null || typeof snapshot !== "object" || snapshot === null) return null;
  return { component: CATALOG_COMPONENTS[name], props: financeDisplayProps(component), snapshot } as unknown as FinanceItem;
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

/** True when the surface draws a fin-ui component, so a widget's detail panel has a Chart tab. */
export const hasFinance = (content: SurfaceContent | null): boolean =>
  content !== null && content.components.some((component) => financeName(component) !== null);

export const panelTabs = (item: WidgetShape): readonly PanelTab[] => (hasFinance(contentOf(item.surface)) ? ["chart", "data"] : ["data"]);
