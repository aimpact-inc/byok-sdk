import type { ReportBlockSpec, ReportLayoutElement, ReportLayoutSpec, ReportVisibleWhen } from "./report-layout.js";

/**
 * The one translation of a valid report layout spec into an A2UI v1.0 report surface submission (ADR-068 D2, #2975 O1
 * (b)): `compose_report` and `patch_report` keep their argument shape, and the host admits what this returns. The
 * spec has passed `validateReportLayout`, so every reference resolves and each element sits where its type may.
 *
 * - The report root is the surface `root`: a `Card` titled with the report title. Every other element keeps its id.
 *   A component the translation adds has an id with an upper-case letter, which no element id has.
 * - A section is a titled `Card`; a grid a `Row`; tabs a `Tabs` whose default tab comes first; a tab panel a `Column`.
 * - Narrative and callout text become `Narrative` and `Callout`; a citation names the `data_block` that mounts the block.
 *   A subtitle or a section description is an uncited `Narrative`.
 * - A data block is the component the host draws its block with, bound to `/bindings/<blockId>`, with the display props
 *   the host gives it; `binding` is the binding entry.
 * - Each filter of the filter bar is one `FilterBar`, in order, where the bar was.
 */

/** How the host draws one block: its catalog component and display props, or the host's own refusal rule. */
export type ReportBlockComponent =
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
  /** The host refused `blocks[index]` with its own `rule`. */
  | { ok: false; index: number; rule: string };

const TONE = { info: "neutral", caution: "warning", neutral: "neutral" } as const;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function translateReportSpec(
  spec: ReportLayoutSpec,
  blockComponent: (block: ReportBlockSpec) => ReportBlockComponent,
): ReportSurfaceResult {
  const bindings: Record<string, Readonly<Record<string, unknown>>> = {};
  const drawn = new Map<string, Extract<ReportBlockComponent, { ok: true }>>();
  for (const [index, block] of spec.blocks.entries()) {
    const component = blockComponent(block);
    if (!component.ok) return { ok: false, index, rule: component.rule };
    drawn.set(block.blockId, component);
    // A host that draws the block has read its binding; anything else is not a binding entry.
    bindings[block.blockId] = isRecord(block.binding) ? block.binding : {};
  }

  const byId = new Map(spec.elements.map((element) => [element.id, element]));
  // The element that mounts each block: a citation names it.
  const mountOf = new Map<string, string>();
  for (const element of spec.elements) if (element.type === "data_block") mountOf.set(element.props.blockId, element.id);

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
          id, component: "Narrative", text: element.props.markdown,
          citations: element.props.citations.map((blockId) => idOf(mountOf.get(blockId)!)), ...shown(element),
        });
        fields[id] = { text: `${at}/props/markdown` };
        break;
      case "callout":
        components.push({
          id, component: "Callout", title: element.props.title, text: element.props.body, tone: TONE[element.props.tone],
          citations: element.props.citations.map((blockId) => idOf(mountOf.get(blockId)!)), ...shown(element),
        });
        fields[id] = { title: `${at}/props/title`, text: `${at}/props/body` };
        break;
      case "data_block": {
        const { catalogId, component, props } = drawn.get(element.props.blockId)!;
        components.push({
          ...props, id, component, "@catalogId": catalogId, snapshot: { "@path": `/bindings/${element.props.blockId}` },
          layout: element.props.emphasis === "primary" ? "full" : "compact", ...shown(element),
        });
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
