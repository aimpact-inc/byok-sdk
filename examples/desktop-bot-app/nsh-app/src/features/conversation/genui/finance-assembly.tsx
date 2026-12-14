import { CATALOG_COMPONENTS, FINANCE_CATALOG_ID, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import { FINANCE_CATALOG } from "@aimpact-inc/fin-ui-spec/catalog";
import { ErrorBoundary, Text, View } from "nsh";
import {
  financeLabels,
  financeTables,
  renderChartSvg,
  type ChartPaletteInput,
  type FinanceItem,
  type PriceConvention,
} from "fin-ui";
import { financeCatalog } from "fin-ui/catalog";
import type { CatalogImplementation } from "nsh-gen-ui";
import { valueAt } from "nsh-gen-ui/standard";
import type { SelectComponent } from "nsh-gen-ui/select";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { t } from "../../../i18n.ts";
import { paperColor } from "../../../ui/index.ts";
import type { DataTableModel } from "./data.ts";
import { DataView } from "./DataView.tsx";
import {
  registerGenUiDomainPlugin,
  unregisterGenUiDomainPlugin,
  type GenUiDomainUiPlugin,
} from "./domain-plugin.ts";
import { standardStrings } from "./renderer.tsx";
import { boundSnapshot, type SurfaceContent } from "./surface.ts";

/**
 * Single optional NSH UI finance assembly (#3216): the ONLY module under `nsh-app/src/features/conversation/genui/`
 * that imports `fin-ui`, `fin-ui/catalog`, or `@aimpact-inc/fin-ui-spec`.
 *
 * A no-finance build never imports this file and therefore loads zero `fin-ui` / `@aimpact-inc/fin-ui-spec` modules.
 */

export { FINANCE_CATALOG_ID };

const FINANCE_HEIGHTS: Readonly<Record<string, string>> = {
  MetricCompare: "h-48",
  StatementChart: "h-72",
  PriceChart: "h-64",
  PriceTrend: "h-96",
  RelativeTrend: "h-72",
  FinancialTrend: "h-64",
  Shareholding: "h-56",
  PeerComparison: "h-80",
  MetricTable: "h-64",
  EventTimeline: "h-80",
  ChangeList: "h-64",
  KpiStrip: "h-80",
  ValuationSensitivity: "h-80",
};

const financeName = (component: SelectComponent): CatalogComponent | null =>
  component["@catalogId"] === FINANCE_CATALOG_ID && Object.hasOwn(CATALOG_COMPONENTS, component.component)
    ? (component.component as CatalogComponent)
    : null;

function financeDisplayProps(props: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { id: _id, component: _component, "@catalogId": _catalog, snapshot: _snapshot, visibleWhen: _visibleWhen, ...display } = props;
  return display;
}

function financeItemOf(component: SelectComponent, content: SurfaceContent): FinanceItem | null {
  const name = financeName(component);
  const snapshot = boundSnapshot(component, content);
  if (name === null || typeof snapshot !== "object" || snapshot === null) return null;
  return { component: CATALOG_COMPONENTS[name], props: financeDisplayProps(component), snapshot } as unknown as FinanceItem;
}

function financeBlockTables(
  name: CatalogComponent,
  props: Readonly<Record<string, unknown>>,
  locale: RoleLocale,
): readonly DataTableModel[] {
  const { snapshot } = props;
  if (typeof snapshot !== "object" || snapshot === null) return [];
  return financeTables(
    { component: CATALOG_COMPONENTS[name], props: financeDisplayProps(props), snapshot } as unknown as FinanceItem,
    locale,
  );
}

/**
 * fin-ui's components, each under an ErrorBoundary: a chart that fails to draw shows its Data tables in its place
 * (ADR-053 D7.8 `failed`).
 */
function withDataFallback(catalog: CatalogImplementation, locale: RoleLocale): CatalogImplementation {
  const components: CatalogImplementation["components"] = Object.fromEntries(
    Object.entries(catalog.components).map(([name, implementation]) => [
      name,
      {
        ...implementation,
        render: (ctx) => {
          const Drawn = () => implementation.render(ctx);
          return (
            <ErrorBoundary
              fallback={() => (
                <View testID={`${ctx.testID}-fallback`} class="gap-1">
                  <Text class="text-xs text-muted-foreground">{`✕ ${t("report.block.notDrawn")}`}</Text>
                  <DataView tables={() => financeBlockTables(name as CatalogComponent, ctx.props(), locale)} />
                </View>
              )}
            >
              <Drawn />
            </ErrorBoundary>
          );
        },
      },
    ]),
  );
  return { ...catalog, components };
}

/** The paper's light tokens as literal colors: fin-ui writes them into SVG attributes, which cannot read `var(--…)`. */
const palette = (): ChartPaletteInput => ({
  foreground: paperColor("foreground"),
  mutedForeground: paperColor("muted-foreground"),
  border: paperColor("border"),
  chart: ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"].map(paperColor),
  priceUp: paperColor("price-up"),
  priceDown: paperColor("price-down"),
});

export const FINANCE_UI_PLUGIN: GenUiDomainUiPlugin = {
  catalogId: FINANCE_CATALOG_ID,
  hasChartTab: true,
  createCatalog({ locale, convention, wrap }) {
    const base = financeCatalog({
      strings: standardStrings(),
      locale,
      ...(convention === undefined ? {} : { convention: convention as PriceConvention }),
      allowedOrigins: brand.externalOrigins,
    });
    return withDataFallback(wrap ? wrap(base) : base, locale);
  },
  matches: (component) => financeName(component) !== null,
  bodyHeight: (component) => FINANCE_HEIGHTS[component.component],
  componentLabel(component, locale) {
    const name = financeName(component);
    return name === null ? undefined : financeLabels(locale).components[CATALOG_COMPONENTS[name]];
  },
  tablesOf(component, content, locale) {
    const item = financeItemOf(component, content);
    return item === null ? null : financeTables(item, locale);
  },
  asOfDate(component, content) {
    const name = financeName(component);
    if (name === null) return undefined;
    const at = valueAt(boundSnapshot(component, content), FINANCE_CATALOG.components[name]!.metadata.extensions.com_aimpact_genui.asOf);
    return typeof at === "string" && at !== "" ? at : undefined;
  },
  renderChartSvg(component, content, options) {
    const item = financeItemOf(component, content);
    if (item === null) return undefined;
    return renderChartSvg(item, {
      locale: options.locale,
      palette: palette(),
      fontFamily: "inherit",
      label: options.label,
      ...(options.convention === undefined ? {} : { convention: options.convention as PriceConvention }),
    });
  },
};

/** Enables the optional `fin-ui` finance catalog in `nsh-app`'s gen-ui renderer, Data tab, and Print export. */
export function registerFinanceUiPlugin(): void {
  registerGenUiDomainPlugin(FINANCE_UI_PLUGIN);
}

/** Disables the optional `fin-ui` finance catalog (for testing pure non-finance builds). */
export function unregisterFinanceUiPlugin(): void {
  unregisterGenUiDomainPlugin(FINANCE_CATALOG_ID);
}
