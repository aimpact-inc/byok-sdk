import type { ReportLayoutElement, ReportLayoutSpec, ReportSourceSpec, ReportVisibleWhen } from "./report-layout.js";

/**
 * The one translation of a valid `dynamic_report.v2` layout spec into an A2UI v1.0 report surface submission (ADR-068
 * D2, #3214, #3216): the spec has passed `validateReportLayout`, so every reference resolves and each element sits
 * where its type may.
 *
 * - The report root is the surface `root`: a `Card` titled with the report title. Every other element keeps its id.
 *   A component the translation adds has an id with an upper-case letter, which no element id has.
 * - A section is a titled `Card`; a grid a `Row`; tabs a `Tabs` whose default tab comes first; a tab panel a `Column`.
 * - Narrative and callout text become `Narrative` and `Callout`; optional `citations` map each cited `sourceId` to the
 *   `data_block` or `table` element that mounts it. A subtitle or a section description is an uncited `Narrative`.
 * - A `data_block` or `table` is the Host-bound component the host draws its source with, bound to `/bindings/<sourceId>`,
 *   with the host's display props; a `table` also forwards its ordered `columns` keys and optional `title`.
 * - Each filter of the filter bar is one `FilterBar`, in order, where the bar was.
 */

export type ReportSourceElement = Extract<ReportLayoutElement, { type: "data_block" | "table" }>;

/** How the host draws one source: its catalog component and display props, or the host's own refusal rule. */
export type ReportSourceComponent =
  | {
    readonly ok: true;
    readonly catalogId: string;
    readonly component: string;
    /** Display props of the component, such as `title` or `metrics`; never a figure. */
    readonly props?: Readonly<Record<string, unknown>>;
  }
  | { readonly ok: false; readonly rule: string };

export interface ReportSurfaceSubmission {
  readonly components: Record<string, unknown>[];
  readonly bindings: Record<string, Readonly<Record<string, unknown>>>;
  /** Each component id to the JSON Pointer of the spec member it draws, so a host's refusal points into the spec. */
  readonly sources: Record<string, string>;
  /**
   * Each component id to the spec member of each model text it shows, keyed by the member's path in the component
   * (`title`, `text`, `tabs/0/title`), so a refusal of that text names the field the model wrote.
   */
  readonly fields: Record<string, Record<string, string>>;
}

export type ReportSurfaceResult =
  | { ok: true; value: ReportSurfaceSubmission }
  /** The host refused `sources[index]` with its own `rule`. */
  | { ok: false; index: number; rule: string };

const TONE = { info: "neutral", caution: "warning", neutral: "neutral" } as const;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function translateReportSpec(
  spec: ReportLayoutSpec,
  sourceComponent: (source: ReportSourceSpec, element: ReportSourceElement) => ReportSourceComponent,
): ReportSurfaceResult {
  const byId = new Map(spec.elements.map((element) => [element.id, element]));
  // The element (`data_block` or `table`) that mounts each source: a citation names it.
  const mountElementOf = new Map<string, ReportSourceElement>();
  for (const element of spec.elements) {
    if (element.type === "data_block" || element.type === "table") {
      mountElementOf.set(element.props.sourceId, element);
    }
  }

  const bindings: Record<string, Readonly<Record<string, unknown>>> = {};
  const drawn = new Map<string, Extract<ReportSourceComponent, { ok: true }>>();
  for (const [index, source] of spec.sources.entries()) {
    const component = sourceComponent(source, mountElementOf.get(source.sourceId)!);
    if (!component.ok) return { ok: false, index, rule: component.rule };
    drawn.set(source.sourceId, component);
    // A host that draws the source has read its binding; anything else is not a binding entry.
    bindings[source.sourceId] = isRecord(source.binding) ? source.binding : {};
  }

  const components: Record<string, unknown>[] = [];
  const sources: Record<string, string> = {};
  const fields: Record<string, Record<string, string>> = {};
  const indexOf = new Map(spec.elements.map((element, index) => [element.id, index]));
  let added = 0;
  const add = (component: Record<string, unknown>, source: string): string => {
    const id = `T${++added}`;
    components.push({ id, ...component });
    sources[id] = source;
    return id;
  };
  const idOf = (elementId: string) => (elementId === spec.root ? "root" : elementId === "root" ? "Root" : elementId);
  const shown = (element: ReportLayoutElement): { visibleWhen?: ReportVisibleWhen } => {
    const condition = (element as { readonly visibleWhen?: ReportVisibleWhen }).visibleWhen;
    return condition === undefined ? {} : { visibleWhen: condition };
  };
  /** A list of element children, with each filter bar opened into its `FilterBar`s. */
  const childrenOf = (ids: readonly string[]): string[] => ids.flatMap((id) => {
    const child = byId.get(id)!;
    return child.type === "filter_bar" ? child.props.filters.map((filter, index) => add({
      component: "FilterBar", filterId: filter.id, label: filter.label, options: filter.options, defaultValue: filter.defaultValue,
    }, `/elements/${indexOf.get(id)!}/props/filters/${index}`)) : [idOf(id)];
  });
  const narrative = (text: string, source: string): string => {
    const id = add({ component: "Narrative", text }, source);
    fields[id] = { text: source };
    return id;
  };

  for (const [index, element] of spec.elements.entries()) {
    const id = idOf(element.id);
    const at = `/elements/${index}`;
    sources[id] = at;
    switch (element.type) {
      case "report_root": {
        const body = [...(element.props.subtitle === undefined ? [] : [narrative(element.props.subtitle, `${at}/props/subtitle`)]), ...childrenOf(element.children)];
        components.push({ id, component: "Card", title: element.props.title, child: add({ component: "Column", children: body }, at) });
        fields[id] = { title: `${at}/props/title` };
        break;
      }
      case "section": {
        const body = [...(element.props.description === undefined ? [] : [narrative(element.props.description, `${at}/props/description`)]), ...childrenOf(element.children)];
        components.push({ id, component: "Card", title: element.props.heading, child: add({ component: "Column", children: body }, at), ...shown(element) });
        fields[id] = { title: `${at}/props/heading` };
        break;
      }
      case "grid":
        components.push({ id, component: "Row", children: childrenOf(element.children), ...shown(element) });
        break;
      case "tabs": {
        const order = [element.props.defaultTabId, ...element.children.filter((child) => child !== element.props.defaultTabId)];
        const tabs = order.map((panelId) => {
          const panel = byId.get(panelId) as Extract<ReportLayoutElement, { type: "tab_panel" }>;
          return { title: panel.props.label, child: idOf(panelId) };
        });
        components.push({ id, component: "Tabs", tabs, ...shown(element) });
        fields[id] = Object.fromEntries(order.map((panelId, tab) => [`tabs/${tab}/title`, `/elements/${indexOf.get(panelId)!}/props/label`]));
        break;
      }
      case "tab_panel":
        components.push({ id, component: "Column", children: childrenOf(element.children) });
        break;
      case "narrative":
        components.push({
          id,
          component: "Narrative",
          text: element.props.markdown,
          ...(element.props.citations === undefined ? {} : { citations: element.props.citations.map((sourceId) => idOf(mountElementOf.get(sourceId)!.id)) }),
          ...shown(element),
        });
        fields[id] = { text: `${at}/props/markdown` };
        break;
      case "callout":
        components.push({
          id,
          component: "Callout",
          title: element.props.title,
          text: element.props.body,
          tone: TONE[element.props.tone],
          ...(element.props.citations === undefined ? {} : { citations: element.props.citations.map((sourceId) => idOf(mountElementOf.get(sourceId)!.id)) }),
          ...shown(element),
        });
        fields[id] = { title: `${at}/props/title`, text: `${at}/props/body` };
        break;
      case "data_block": {
        const { catalogId, component, props } = drawn.get(element.props.sourceId)!;
        components.push({
          ...props,
          id,
          component,
          "@catalogId": catalogId,
          snapshot: { "@path": `/bindings/${element.props.sourceId}` },
          layout: element.props.emphasis === "primary" ? "full" : "compact",
          ...shown(element),
        });
        break;
      }
      case "table": {
        const { catalogId, component, props } = drawn.get(element.props.sourceId)!;
        components.push({
          ...props,
          id,
          component,
          "@catalogId": catalogId,
          snapshot: { "@path": `/bindings/${element.props.sourceId}` },
          columns: [...element.props.columns],
          ...(element.props.title === undefined ? {} : { title: element.props.title }),
          layout: (element.props.emphasis ?? "primary") === "primary" ? "full" : "compact",
          ...shown(element),
        });
        if (element.props.title !== undefined) {
          fields[id] = { title: `${at}/props/title` };
        }
        break;
      }
      case "filter_bar":
        // Opened where its parent lists it.
        delete sources[id];
        break;
    }
  }
  return { ok: true, value: { components, bindings, sources, fields } };
}
