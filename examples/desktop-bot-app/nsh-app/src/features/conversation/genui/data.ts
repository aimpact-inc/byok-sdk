import { CATALOG_COMPONENTS, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import { financeLabels, financeTables, type FinanceItem } from "fin-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { t } from "../../../i18n.ts";
import { childIds, financeDisplayProps, financeItemOf, financeName, treeOrder, type SurfaceContent } from "./surface.ts";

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

/** A block's title: the one the Bot gave it, else the name fin-ui gives a finance component, else a generic one. */
export function blockTitle(component: SelectComponent, locale: RoleLocale): string {
  const name = financeName(component);
  if (text(component.title) !== "") return text(component.title);
  return name === null ? t("report.block.unknown") : financeLabels(locale).components[CATALOG_COMPONENTS[name]];
}

/**
 * The Data view of a surface (ADR-053 D1, ADR-056 D17): every block in reading order, also the ones a filter or a tab
 * hides now, so the Data tab and the CSV hold all the data. A finance block's tables are fin-ui's, built from its
 * bound snapshot, so they keep the figures as numbers. The tiles of one container are one table.
 */
export function dataBlocks(content: SurfaceContent, locale: RoleLocale): readonly DataBlock[] {
  const byId = new Map(content.components.map((component) => [component.id, component]));
  const parents = new Map<string, string>();
  for (const component of content.components) for (const child of childIds(component)) parents.set(child, component.id);
  // A standard table names itself after the nearest titled container (a widget's card, a report's section).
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
    if (financeName(component) !== null) {
      const title = blockTitle(component, locale);
      const status = content.dataModel.status[component.id];
      const item = status === "failed" ? null : financeItemOf(component, content);
      blocks.push(
        item === null
          ? { componentId: component.id, title, reason: t(status === "failed" ? "report.block.failed" : "report.block.unavailable") }
          : { componentId: component.id, title, tables: financeTables(item, locale) },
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

/**
 * The tables of a fin-ui component from its resolved props (`snapshot` already holds the bound snapshot), for the
 * on-screen fallback of a chart that fails to draw. Empty while the block has no snapshot.
 */
export function financeBlockTables(name: CatalogComponent, props: Readonly<Record<string, unknown>>, locale: RoleLocale): readonly DataTableModel[] {
  const { snapshot } = props;
  if (typeof snapshot !== "object" || snapshot === null) return [];
  return financeTables({ component: CATALOG_COMPONENTS[name], props: financeDisplayProps(props), snapshot } as unknown as FinanceItem, locale);
}
