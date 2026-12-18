import { validateSnapshot } from "@aimpact-inc/fin-ui-spec";
import { CATALOG_COMPONENTS, FINANCE_CATALOG_ID, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import { FINANCE_CATALOG } from "@aimpact-inc/fin-ui-spec/catalog";
import { Text, View, type JSX } from "nsh";
import {
  ChangeListCard,
  EventTimelineCard,
  FigureChip as FinanceFigureChip,
  FinancialTrendChart,
  KpiStrip,
  MetricCompareCard,
  MetricTableCard,
  PeerComparisonChart,
  PriceChart,
  PriceTrendChart,
  RelativeTrendChart,
  SectorMapChart,
  SecuritySummaryCard,
  ShareholdingCard,
  SourceLine,
  StatementChart,
  StatementSankeyChart,
  ValuationSensitivityCard,
  financeLabels,
  financeTables,
  renderChartSvg,
  securityName,
  type ChartPaletteInput,
  type FinanceItem,
  type Locale,
  type PeerComparisonSnapshot,
  type PriceConvention,
  type PriceIndicator,
  type PriceOverlay,
  type SecuritySummarySnapshot,
} from "fin-ui";
import type {
  CatalogDefinition,
  ComponentFallbackProps,
  TsxLeafCatalogImplementation,
  TsxLeafComponentContext,
  TsxLeafRenderer,
} from "nsh-gen-ui";
import { DataAsOf, MODEL_TEXT, MUTED_TEXT, valueAt, type StandardStringsInput } from "nsh-gen-ui/standard";
import type { SelectComponent } from "nsh-gen-ui/select";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { t } from "../../../i18n.ts";
import { focusRing, paperColor } from "../../../ui/index.ts";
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
 * Single optional NSH UI finance assembly (#3216, ADR-0089 D4): the ONLY module under
 * `nsh-app/src/features/conversation/genui/` that imports `fin-ui` or `@aimpact-inc/fin-ui-spec`.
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
  SecuritySummary: "h-56",
  StatementSankey: "h-72",
  SectorMap: "h-80",
};

/**
 * The finance cards: fin-ui's projection prints every figure the card shows on screen, so their Data tables stay off
 * paper (and in the Data tab and the CSV). The charts print their tables under the drawing.
 */
const FINANCE_CARDS: ReadonlySet<CatalogComponent> = new Set<CatalogComponent>([
  "MetricCompare",
  "Shareholding",
  "ChangeList",
  "EventTimeline",
  "KpiStrip",
  "ValuationSensitivity",
  "FigureChip",
  "SecuritySummary",
]);

const FRAMELESS_FINANCE_COMPONENTS: ReadonlySet<CatalogComponent> = new Set<CatalogComponent>(["FigureChip"]);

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

interface FinanceLeafOptions {
  readonly strings: StandardStringsInput;
  readonly locale: Locale;
  readonly convention?: PriceConvention;
  readonly allowedOrigins?: readonly string[];
}

type Snapshot = Record<string, any>;
type Subject = { readonly code: string; readonly name: string };

const snapshotOf = (ctx: TsxLeafComponentContext): Snapshot | undefined => {
  const value = ctx.props.snapshot;
  return typeof value === "object" && value !== null ? (value as Snapshot) : undefined;
};

const propString = (ctx: TsxLeafComponentContext, prop: string): string | undefined => {
  const value = ctx.props[prop];
  return typeof value === "string" ? value : undefined;
};

const cardDisplayProps = (ctx: TsxLeafComponentContext) => {
  const props = ctx.props;
  return {
    ...(typeof props.title === "string" ? { title: props.title } : {}),
    ...(typeof props.size === "string" ? { size: props.size as "sm" | "md" | "lg" } : {}),
    ...(typeof props.layout === "string" ? { layout: props.layout as "compact" | "full" } : {}),
  };
};

function subjectOf(name: CatalogComponent, snapshot: Snapshot, locale: Locale): Subject | undefined {
  if (name === "PeerComparison") {
    const peers = snapshot as PeerComparisonSnapshot;
    return peers.companies.find((company) => company.code === peers.subject);
  }
  if (name === "SecuritySummary") {
    const profile = snapshot as SecuritySummarySnapshot;
    return { code: profile.symbol, name: securityName(profile.names, locale) };
  }
  return snapshot.subject as Subject | undefined;
}

type LeafBody = (ctx: TsxLeafComponentContext, snapshot: Snapshot, options: FinanceLeafOptions) => JSX.Element;

const FINANCE_BODIES: Readonly<Record<CatalogComponent, LeafBody>> = {
  MetricCompare: (ctx, s, o) => (
    <MetricCompareCard
      snapshot={s as any}
      props={{ ...cardDisplayProps(ctx), metrics: (ctx.props.metrics ?? []) as string[] }}
      locale={o.locale}
      convention={o.convention ?? null}
    />
  ),
  StatementChart: (_ctx, s, o) => <StatementChart snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  PriceChart: (_ctx, s, o) => <PriceChart snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  PriceTrend: (ctx, s, o) => (
    <PriceTrendChart
      snapshot={s as any}
      overlay={(propString(ctx, "overlay") as PriceOverlay | undefined) ?? null}
      indicator={(propString(ctx, "indicator") as PriceIndicator | undefined) ?? null}
      locale={o.locale}
      convention={o.convention ?? null}
    />
  ),
  RelativeTrend: (_ctx, s, o) => <RelativeTrendChart snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  FinancialTrend: (_ctx, s, o) => <FinancialTrendChart snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  Shareholding: (_ctx, s, o) => <ShareholdingCard snapshot={s as any} locale={o.locale} />,
  PeerComparison: (_ctx, s, o) => <PeerComparisonChart snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  MetricTable: (ctx, s, o) => <MetricTableCard snapshot={s as any} props={cardDisplayProps(ctx)} locale={o.locale} />,
  EventTimeline: (_ctx, s, o) => (
    <EventTimelineCard snapshot={s as any} locale={o.locale} allowedOrigins={[...(o.allowedOrigins ?? [])]} />
  ),
  ChangeList: (_ctx, s, o) => <ChangeListCard snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  KpiStrip: (_ctx, s, o) => <KpiStrip snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  ValuationSensitivity: (_ctx, s, o) => (
    <ValuationSensitivityCard snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />
  ),
  FigureChip: (_ctx, s, o) => <FinanceFigureChip snapshot={s as any} locale={o.locale} convention={o.convention ?? null} />,
  SecuritySummary: (_ctx, s, o) => <SecuritySummaryCard snapshot={s as any} locale={o.locale} />,
  StatementSankey: (_ctx, s, o) => <StatementSankeyChart snapshot={s as any} locale={o.locale} />,
  SectorMap: (_ctx, s, o) => <SectorMapChart snapshot={s as any} locale={o.locale} />,
};

function FinanceLeafBlock(props: { name: CatalogComponent; ctx: TsxLeafComponentContext; options: FinanceLeafOptions }): JSX.Element {
  const { ctx, name, options } = props;
  const snapshot = snapshotOf(ctx);
  if (FRAMELESS_FINANCE_COMPONENTS.has(name)) {
    return (
      <View testID={ctx.testID} class="items-start gap-1">
        <If when={snapshot !== undefined}>{FINANCE_BODIES[name](ctx, snapshot ?? {}, options)}</If>
        <If when={typeof snapshot?.source === "string"}>
          <View testID={`${ctx.testID}-source`}>
            <SourceLine source={snapshot!.source as string} locale={options.locale} />
          </View>
        </If>
      </View>
    );
  }
  const title = propString(ctx, "title");
  const subject = snapshot === undefined ? undefined : subjectOf(name, snapshot, options.locale);
  const asOf = FINANCE_CATALOG.components[name]!.metadata.extensions.com_aimpact_genui.asOf;
  return (
    <View testID={ctx.testID} class="gap-2 rounded-xl border border-border bg-card p-4">
      <If when={title !== undefined}>
        <Text testID={`${ctx.testID}-title`} class={`text-sm font-semibold ${MODEL_TEXT}`}>
          {title ?? ""}
        </Text>
      </If>
      <If when={subject !== undefined}>
        <Text testID={`${ctx.testID}-subject`} class={`text-xs ${MUTED_TEXT}`}>
          {`${subject?.name ?? ""} · ${subject?.code ?? ""}`}
        </Text>
      </If>
      <If when={snapshot !== undefined}>{FINANCE_BODIES[name](ctx, snapshot ?? {}, options)}</If>
      <DataAsOf testID={`${ctx.testID}-as-of`} snapshot={snapshot} asOf={asOf} strings={options.strings} />
      <If when={typeof snapshot?.source === "string"}>
        <View testID={`${ctx.testID}-source`}>
          <SourceLine source={snapshot!.source as string} locale={options.locale} />
        </View>
      </If>
    </View>
  );
}

/**
 * Thin 13-component TSX leaf adapter over standalone `fin-ui` for `gen-ui-nsh`'s `HybridCatalogRegistry` (ADR-0089 D4).
 *
 * TODO(aimpact-inc/fin-ui#89): Remove this TSX leaf wrapper once `fin-ui` publishes native Rust `finance_catalog`
 * registration for `gen-ui-nsh`.
 */
function financeLeafCatalog(options: FinanceLeafOptions): TsxLeafCatalogImplementation {
  const components: Record<string, TsxLeafRenderer> = {};
  for (const name of Object.keys(FINANCE_CATALOG.components) as CatalogComponent[]) {
    components[name] = (ctx) => <FinanceLeafBlock name={name} ctx={ctx} options={options} />;
  }
  return { definition: FINANCE_CATALOG as unknown as CatalogDefinition, components };
}

/** Component-level `<DataView>` fallback for a `fin-ui` chart that fails during rendering (ADR-053 D7.8, ADR-0089 D4). */
function financeFallback(payload: ComponentFallbackProps, locale: RoleLocale): JSX.Element | undefined {
  if (!Object.hasOwn(CATALOG_COMPONENTS, payload.componentType)) return undefined;
  const name = payload.componentType as CatalogComponent;
  return (
    <View testID={`${payload.testId}-fallback`} class="gap-1">
      <Text class="text-xs text-muted-foreground">{`✕ ${t("report.block.notDrawn")}`}</Text>
      <DataView tables={() => financeBlockTables(name, payload.props, locale)} />
    </View>
  );
}

/** The paper's light tokens as literal colors: fin-ui writes them into SVG attributes, which cannot read `var(--…)`. */
const palette = (): ChartPaletteInput => ({
  background: paperColor("background"),
  foreground: paperColor("foreground"),
  mutedForeground: paperColor("muted-foreground"),
  border: paperColor("border"),
  muted: paperColor("muted"),
  chart: ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"].map(paperColor),
  priceUp: paperColor("price-up"),
  priceDown: paperColor("price-down"),
});

export const FINANCE_UI_PLUGIN: GenUiDomainUiPlugin = {
  catalogId: FINANCE_CATALOG_ID,
  hasChartTab: true,
  createCatalog({ locale, convention, wrap }) {
    const base = financeLeafCatalog({
      strings: standardStrings(),
      locale,
      ...(convention === undefined ? {} : { convention: convention as PriceConvention }),
      allowedOrigins: brand.externalOrigins,
    });
    return wrap ? wrap(base) : base;
  },
  renderFallback: (payload, locale) => financeFallback(payload, locale),
  matches: (component) => financeName(component) !== null,
  bodyHeight: (component) => FINANCE_HEIGHTS[component.component],
  inlineHeight(component) {
    const name = financeName(component);
    if (name === null || name === "MetricTable" || FINANCE_CARDS.has(name)) return undefined;
    return FINANCE_HEIGHTS[name];
  },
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
  printFigure(component, content, options) {
    const name = financeName(component);
    // A `MetricTable` is a table: fin-ui projects it as its `financeTables` alone.
    if (name === null || name === "MetricTable") return undefined;
    const item = financeItemOf(component, content);
    if (item === null) return undefined;
    const svg = renderChartSvg(item, {
      locale: options.locale,
      palette: palette(),
      fontFamily: "inherit",
      label: options.label,
      ...(options.convention === undefined ? {} : { convention: options.convention as PriceConvention }),
    });
    return { svg, tables: !FINANCE_CARDS.has(name) };
  },
  renderFigure({ id, figure, locale, convention, onPress, onRef }) {
    const parsed = validateSnapshot("figure_chip", figure);
    if (!parsed.ok) return undefined;
    const snapshot = parsed.value;
    return (
      <View class="max-w-full items-start gap-1">
        <FinanceFigureChip
          testID={`${id}-open`}
          ref={onRef}
          class={focusRing}
          snapshot={snapshot}
          locale={locale}
          convention={(convention as PriceConvention | undefined) ?? null}
          pressable
          onPress={onPress}
        />
        <If when={snapshot.source}>
          {(source) => (
            <View testID={`${id}-source`}>
              <SourceLine source={source()} locale={locale} />
            </View>
          )}
        </If>
      </View>
    );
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
