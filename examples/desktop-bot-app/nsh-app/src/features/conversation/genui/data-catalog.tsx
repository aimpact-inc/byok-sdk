import { Text, View } from "nsh";
import type { CatalogDefinition, TsxLeafCatalogImplementation, TsxLeafComponentContext } from "nsh-gen-ui";
import { MODEL_TEXT, MUTED_TEXT, type StandardStringsInput } from "nsh-gen-ui/standard";
import type { SelectComponent } from "nsh-gen-ui/select";
import {
  DATA_CATALOG,
  DATA_CATALOG_ID,
  DATA_TABLE_COMPONENT,
  formatDataTableProvenance,
  projectDataTable,
  type ProjectedDataTable,
} from "../../../../../src/widgets/data-table.ts";
import { t } from "../../../i18n.ts";
import type { DataTableModel } from "./data.ts";
import { DataTable } from "./DataView.tsx";
import { boundSnapshot, type SurfaceContent } from "./surface.ts";

export { DATA_CATALOG_ID, DATA_TABLE_COMPONENT };

/** True when `component` is a Host-bound `aimpact-inc/byok/data/v1#DataTable`. */
export const isDataTableComponent = (component: SelectComponent): boolean =>
  component["@catalogId"] === DATA_CATALOG_ID && component.component === DATA_TABLE_COMPONENT;

const stringArray = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string") ? value : undefined;

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function toDataTableModel(projected: ProjectedDataTable, fallbackTitle: string): DataTableModel {
  const provenance = formatDataTableProvenance(projected.source, projected.asOf);
  return {
    title: projected.title || fallbackTitle || t("widget.component.table"),
    header: projected.header.map((cell) => ({
      text: cell.text,
      ...(cell.numeric ? { numeric: true } : {}),
    })),
    rows: projected.rows.map((row) =>
      row.map((cell) => ({
        text: cell.text,
        ...(cell.numeric ? { numeric: true } : {}),
        ...(cell.wide ? { wide: true } : {}),
        ...(cell.value === undefined ? {} : { value: cell.value }),
      })),
    ),
    ...(provenance !== "" ? { provenance } : {}),
    ...(projected.rows.length === 0 ? { emptyMessage: t("genui.status.empty") } : {}),
  };
}

/**
 * Projects one `aimpact-inc/byok/data/v1#DataTable` component from a surface revision for the Data tab, CSV, and Print.
 * Returns `null` when the bound snapshot is missing/invalid or any requested column key is unknown (never blank success).
 */
export function dataTableBlockOf(
  component: SelectComponent,
  content: SurfaceContent,
  fallbackTitle: string,
): DataTableModel | null {
  const snapshot = boundSnapshot(component, content);
  const columns = stringArray(component.columns);
  const projected = projectDataTable(snapshot, columns, optionalString(component.title));
  if (!projected.ok) return null;
  return toDataTableModel(projected.table, fallbackTitle);
}

/** Extracts `asOf` from a ready `DataTable` component's bound snapshot. */
export function dataTableAsOfDate(component: SelectComponent, content: SurfaceContent): string | undefined {
  const snapshot = boundSnapshot(component, content);
  const projected = projectDataTable(snapshot, stringArray(component.columns));
  if (!projected.ok || projected.table.asOf === "") return undefined;
  return projected.table.asOf;
}

function DataTableBlock(props: { ctx: TsxLeafComponentContext; strings: StandardStringsInput }) {
  const { ctx, strings } = props;
  const resolved = () => {
    const raw = ctx.props;
    const columns = stringArray(raw.columns);
    const title = optionalString(raw.title);
    const projected = projectDataTable(raw.snapshot, columns, title);
    if (!projected.ok) return null;
    const model = toDataTableModel(projected.table, "");
    const sourceLabel = projected.table.source
      ? projected.table.source.ref
        ? `${projected.table.source.label} (${projected.table.source.ref})`
        : projected.table.source.label
      : "";
    const asOfLine =
      projected.table.asOf !== "" && strings.dataAsOf !== undefined
        ? strings.dataAsOf(projected.table.asOf)
        : "";
    const footer = [sourceLabel, asOfLine].filter((part) => part !== "").join(" · ");
    return {
      title: projected.table.title,
      model,
      empty: projected.table.rows.length === 0,
      footer,
    };
  };

  return (
    <View testID={ctx.testID} class="gap-2 rounded-xl border border-border bg-card p-4">
      <If
        when={resolved()}
        else={
          <View testID={`${ctx.testID}-error`} class="gap-1">
            <Text class={`text-xs ${MUTED_TEXT}`}>{`✕ ${t("report.block.unavailable")}`}</Text>
          </View>
        }
      >
        {(ready) => (
          <View class="gap-2">
            <If when={ready().title !== ""}>
              <Text testID={`${ctx.testID}-title`} class={`text-sm font-semibold ${MODEL_TEXT}`}>
                {ready().title}
              </Text>
            </If>
            <DataTable table={ready().model} />
            <If when={ready().empty}>
              <Text testID={`${ctx.testID}-empty`} class={`text-xs ${MUTED_TEXT}`}>
                {strings.status?.empty ?? t("genui.status.empty")}
              </Text>
            </If>
            <If when={ready().footer !== ""}>
              <Text testID={`${ctx.testID}-provenance`} class={`text-xs ${MUTED_TEXT}`}>
                {ready().footer}
              </Text>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * Built-in Host-bound generic table leaf catalog (`aimpact-inc/byok/data/v1`, #3216) for `gen-ui-nsh`'s
 * `HybridCatalogRegistry`. Reuses `DataView.tsx` without modifying `nsh-gen-ui` or `@aimpact-inc/gen-ui-host`.
 * Zero `fin-ui` imports.
 */
export function dataTableCatalog(options: { readonly strings: StandardStringsInput }): TsxLeafCatalogImplementation {
  return {
    definition: DATA_CATALOG as unknown as CatalogDefinition,
    components: {
      [DATA_TABLE_COMPONENT]: (ctx) => <DataTableBlock ctx={ctx} strings={options.strings} />,
    },
  };
}
