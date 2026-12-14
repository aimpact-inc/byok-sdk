import { ErrorBoundary, Scroll, Text, View } from "nsh";
import { t } from "../../../i18n.ts";
import { noValueLabel } from "../noValue.ts";
import type { DataCell, DataTableModel } from "./data.ts";
import { cn } from "../../../ui/index.ts";

const cellClass = (cell: DataCell) =>
  cn(cell.wide ? "w-80" : "w-32", "text-xs", "shrink-0", cell.numeric && "text-right tabular-nums");

/** A real table for screen readers. Fixed column widths keep the cells aligned; a wide table scrolls sideways. */
export function DataTable(props: { table: DataTableModel }) {
  return (
    <Scroll horizontal>
      <View role="table" accessibilityLabel={props.table.title} class="gap-1">
        <View role="row" class="flex-row gap-2 border-b border-border pb-1">
          <Each of={props.table.header} key="index">
            {(cell) => (
              <Text role="columnheader" class={cn(cellClass(cell()), "font-medium text-muted-foreground")}>
                {cell().text}
              </Text>
            )}
          </Each>
        </View>
        <Each of={props.table.rows} key="index">
          {(row) => (
            <View role="row" class="flex-row gap-2">
              <Each of={row()} key="index">
                {(cell) => (
                  <Text role="cell" accessibilityLabel={noValueLabel(cell().text)} class={cn(cellClass(cell()), "text-foreground")}>
                    {cell().text}
                  </Text>
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

/** Builds and draws the tables under their own boundary. When that fails too, only a message is left. */
export function DataView(props: { tables: () => readonly DataTableModel[] }) {
  return (
    <ErrorBoundary fallback={<Text class="text-sm text-muted-foreground">{t("widget.noData")}</Text>}>
      <Each of={props.tables()} key="index">
        {(table) => (
          <View class="gap-1">
            <Text role="header" accessibilityLevel={3} class="text-xs font-semibold text-foreground">{table().title}</Text>
            <DataTable table={table()} />
            <If when={table().rows.length === 0 && Boolean(table().emptyMessage)}>
              <Text class="text-xs text-muted-foreground">{table().emptyMessage ?? ""}</Text>
            </If>
            <If when={Boolean(table().provenance)}>
              <Text class="text-xs text-muted-foreground">{table().provenance ?? ""}</Text>
            </If>
          </View>
        )}
      </Each>
    </ErrorBoundary>
  );
}
