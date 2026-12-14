import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { t } from "../../../i18n.ts";
import { dataTableBlockOf, isDataTableComponent } from "./data-catalog.tsx";
import { findGenUiDomainPlugin } from "./domain-plugin.ts";
import { childIds, treeOrder, type SurfaceContent } from "./surface.ts";

/** A cell carries its column's layout, so a row never looks up a column that a newer rev removed. */
export interface DataCell {
  readonly text: string;
  readonly numeric?: boolean;
  /** Holds sentences or URLs. */
  readonly wide?: boolean;
  /**
   * The number the text shows, for CSV export: unscaled (an amount in ones of its currency) and a percent as a
   * percentage. Only a verified figure from a bound snapshot has it; model-written text stays text.
   */
  readonly value?: number;
}

export interface DataTableModel {
  readonly title: string;
  readonly header: readonly DataCell[];
  readonly rows: readonly (readonly DataCell[])[];
  /** Optional source provenance + `asOf` line for Host-bound generic tables. */
  readonly provenance?: string;
  /** Optional explicit empty-state message when a verified Host-bound table has zero rows. */
  readonly emptyMessage?: string;
}

/** One block of the Data view: its tables, or why it has none. */
export type DataBlock =
  | { readonly componentId: string; readonly title: string; readonly tables: readonly DataTableModel[] }
  | { readonly componentId: string; readonly title: string; readonly reason: string };

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null) : [];

function tableOf(component: SelectComponent, above: string): DataTableModel {
  const columns = list(component.columns);
  const numeric = columns.map((column) => column.align === "end");
  return {
    title: text(component.title) || above || t("widget.component.table"),
    header: columns.map((column, index) => ({ text: text(column.label), numeric: numeric[index] })),
    rows: (Array.isArray(component.rows) ? (component.rows as unknown[]) : []).map((row) =>
      list(row).map((cell, index) => ({ text: text(cell.valueText), numeric: numeric[index] })),
    ),
  };
}

function keyValueOf(component: SelectComponent, above: string): DataTableModel {
  return {
    title: text(component.title) || above || t("widget.component.key_value"),
    header: [{ text: t("widget.column.label") }, { text: t("widget.column.value") }],
    rows: list(component.entries).map((entry) => [{ text: text(entry.label) }, { text: text(entry.valueText) }]),
  };
}

const tileRow = (tile: SelectComponent): readonly DataCell[] => [
  { text: text(tile.label) },
  { text: text(tile.valueText) },
  { text: text(tile.caption) },
];

/** A block's title: the one the Bot gave it, else its catalog/plugin label, else a generic one. */
export function blockTitle(component: SelectComponent, locale: RoleLocale): string {
  if (text(component.title) !== "") return text(component.title);
  if (isDataTableComponent(component)) return t("widget.component.table");
  const plugin = findGenUiDomainPlugin(component);
  return plugin?.componentLabel(component, locale) ?? t("report.block.unknown");
}

/**
 * The Data view of a surface (ADR-053 D1, ADR-056 D17, #3216): every block in reading order, also the ones a filter
 * or a tab hides now, so the Data tab and the CSV hold all the data. Host-bound `DataTable` and optional domain
 * plugin blocks build tables from their bound snapshot, keeping verified figures as numbers.
 */
export function dataBlocks(content: SurfaceContent, locale: RoleLocale): readonly DataBlock[] {
  const byId = new Map(content.components.map((component) => [component.id, component]));
  const parents = new Map<string, string>();
  for (const component of content.components) for (const child of childIds(component)) parents.set(child, component.id);
  // A table names itself after the nearest titled container (a widget's card, a report's section).
  const titleAbove = (id: string): string => {
    for (let at = parents.get(id); at !== undefined; at = parents.get(at)) {
      const title = text(byId.get(at)?.title);
      if (title !== "") return title;
    }
    return "";
  };
  const blocks: DataBlock[] = [];
  const tiles = new Map<string, { componentId: string; rows: (readonly DataCell[])[] }>();
  for (const component of treeOrder(content)) {
    if (isDataTableComponent(component)) {
      const above = titleAbove(component.id);
      const fallbackTitle = text(component.title) || above || t("widget.component.table");
      const status = content.dataModel.status[component.id];
      const model = status === "failed" ? null : dataTableBlockOf(component, content, fallbackTitle);
      blocks.push(
        model === null
          ? { componentId: component.id, title: fallbackTitle, reason: t(status === "failed" ? "report.block.failed" : "report.block.unavailable") }
          : { componentId: component.id, title: model.title, tables: [model] },
      );
      continue;
    }
    const plugin = findGenUiDomainPlugin(component);
    if (plugin !== undefined) {
      const title = blockTitle(component, locale);
      const status = content.dataModel.status[component.id];
      const tables = status === "failed" ? null : plugin.tablesOf(component, content, locale);
      blocks.push(
        tables === null
          ? { componentId: component.id, title, reason: t(status === "failed" ? "report.block.failed" : "report.block.unavailable") }
          : { componentId: component.id, title, tables },
      );
      continue;
    }
    switch (component.component) {
      case "Table": {
        const table = tableOf(component, titleAbove(component.id));
        blocks.push({ componentId: component.id, title: table.title, tables: [table] });
        break;
      }
      case "KeyValue": {
        const table = keyValueOf(component, titleAbove(component.id));
        blocks.push({ componentId: component.id, title: table.title, tables: [table] });
        break;
      }
      case "MetricTile": {
        const parent = parents.get(component.id) ?? component.id;
        const group = tiles.get(parent);
        if (group !== undefined) {
          group.rows.push(tileRow(component));
          break;
        }
        const rows = [tileRow(component)];
        tiles.set(parent, { componentId: component.id, rows });
        const title = t("widget.component.metric_tiles");
        blocks.push({
          componentId: component.id,
          title,
          tables: [{ title, header: [{ text: t("widget.column.label") }, { text: t("widget.column.value") }, { text: t("widget.column.detail") }], rows }],
        });
        break;
      }
    }
  }
  return blocks;
}
