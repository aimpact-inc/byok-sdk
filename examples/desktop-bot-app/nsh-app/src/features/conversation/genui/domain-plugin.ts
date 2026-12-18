import type { JSX, ViewRef } from "nsh";
import type { ComponentFallbackProps, TsxLeafCatalogImplementation } from "nsh-gen-ui";
import type { SelectComponent } from "nsh-gen-ui/select";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import type { PriceConvention } from "../../../components/price.ts";
import type { DataTableModel } from "./data.ts";
import type { SurfaceContent } from "./surface.ts";

export interface GenUiDomainPrintOptions {
  readonly locale: RoleLocale;
  readonly convention?: PriceConvention;
  readonly label: string;
}

/** A domain block on paper: its static drawing, and whether its Data tables print under it. */
export interface GenUiDomainPrintFigure {
  /** Self-contained inline SVG: literal colors, nothing to load. */
  readonly svg: string;
  /**
   * `true` for a chart, whose tables give the numbers behind its shape; `false` when the drawing already prints every
   * figure the block shows on screen (a card), so its tables would repeat it.
   */
  readonly tables: boolean;
}

/**
 * Optional domain UI plugin for `nsh-app`'s gen-ui surface layer (#3216).
 *
 * Core `nsh-app/src/features/conversation/genui/**` registers zero domain plugins by default (`standard` +
 * `aimpact-inc/byok/data/v1` only) so a no-finance desktop UI build loads zero `fin-ui` / `@aimpact-inc/fin-ui-spec`.
 * Finance-enabled products opt in via `finance-assembly.tsx`.
 */
export interface GenUiDomainUiPlugin {
  readonly catalogId: string;
  /** Builds the `nsh-gen-ui` TSX leaf catalog implementation for `locale` and optional `convention`. */
  createCatalog(options: {
    readonly locale: RoleLocale;
    readonly convention?: PriceConvention;
    readonly wrap?: (catalog: TsxLeafCatalogImplementation) => TsxLeafCatalogImplementation;
  }): TsxLeafCatalogImplementation;
  /** Optional component-level fallback view rendered inside `<GenUiSurface renderFallback={...} />`. */
  renderFallback?(payload: ComponentFallbackProps, locale: RoleLocale): JSX.Element | undefined;
  /** True when `component` belongs to this plugin's catalog and is recognized. */
  matches(component: SelectComponent): boolean;
  /** True when a widget drawing this component exposes a Chart tab in `WidgetDetails`. */
  readonly hasChartTab?: boolean;
  /** Fixed transcript card body height class (e.g. `"h-64"`) for `component` inside a scrollable action card. */
  bodyHeight?(component: SelectComponent): string | undefined;
  /** Explicit drawing height class when shown at natural height (ADR-0090), e.g. for chart canvases; omitted for cards and tables. */
  inlineHeight?(component: SelectComponent): string | undefined;
  /** Localized display label when `component.title` is omitted. */
  componentLabel(component: SelectComponent, locale: RoleLocale): string | undefined;
  /** Extracts `DataTableModel[]` for the Data tab, CSV export, and print fallback. */
  tablesOf(component: SelectComponent, content: SurfaceContent, locale: RoleLocale): readonly DataTableModel[] | null;
  /** Extracts the block's `asOf` date string from its bound snapshot, if ready. */
  asOfDate(component: SelectComponent, content: SurfaceContent): string | undefined;
  /**
   * The block's static drawing for the print and read-only pages, or `undefined` when it prints as its tables alone.
   * Throws when it fails to draw; the page then prints the block's tables.
   */
  printFigure?(component: SelectComponent, content: SurfaceContent, options: GenUiDomainPrintOptions): GenUiDomainPrintFigure | undefined;
  /** Draws a verified domain figure chip (and its optional source line) for `FigureChip.tsx` (ADR-0090 D5, #3292). */
  renderFigure?(props: {
    readonly id: string;
    readonly figure: object;
    readonly locale: RoleLocale;
    readonly convention?: PriceConvention;
    readonly onPress: () => void;
    readonly onRef?: (node: ViewRef) => void;
  }): JSX.Element | undefined;
}

const plugins: GenUiDomainUiPlugin[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to domain plugin registration changes (used by `renderer.tsx` to invalidate cached registries). */
export function onDomainPluginsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Registers an optional domain UI plugin (idempotent by `catalogId`). */
export function registerGenUiDomainPlugin(plugin: GenUiDomainUiPlugin): void {
  const index = plugins.findIndex((existing) => existing.catalogId === plugin.catalogId);
  if (index >= 0) {
    if (plugins[index] === plugin) return;
    plugins[index] = plugin;
  } else {
    plugins.push(plugin);
  }
  notify();
}

/** Unregisters a previously registered domain UI plugin by `catalogId`. */
export function unregisterGenUiDomainPlugin(catalogId: string): void {
  const index = plugins.findIndex((existing) => existing.catalogId === catalogId);
  if (index < 0) return;
  plugins.splice(index, 1);
  notify();
}

/** Snapshot of all currently registered optional domain UI plugins, in registration order. */
export function genUiDomainPlugins(): readonly GenUiDomainUiPlugin[] {
  return plugins;
}

/** Returns the registered domain UI plugin owning `component`, if any. */
export function findGenUiDomainPlugin(component: SelectComponent): GenUiDomainUiPlugin | undefined {
  for (const plugin of plugins) {
    if (plugin.matches(component)) return plugin;
  }
  return undefined;
}

/** Returns the registered domain UI plugin matching `catalogId`, if any. */
export function findGenUiDomainPluginByCatalogId(catalogId: string): GenUiDomainUiPlugin | undefined {
  for (const plugin of plugins) {
    if (plugin.catalogId === catalogId) return plugin;
  }
  return undefined;
}
