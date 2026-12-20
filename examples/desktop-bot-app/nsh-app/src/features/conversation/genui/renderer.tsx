import { Text, View, type JSX } from "nsh";
import {
  HybridCatalogRegistry,
  ReaderStateStore,
  type ComponentFallbackProps,
  type StandardStringsInput,
  type SurfaceDiagnosticEvent,
  type TsxLeafCatalogImplementation,
} from "nsh-gen-ui";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import type { CORE_RENDERER_CATALOG_IDS } from "../../../../../src/host/genui/wire.ts";
import type { PriceConvention } from "../../../components/price.ts";
import { t } from "../../../i18n.ts";
import { openAllowedExternalUrl } from "../../../links.ts";
import { openSettings } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { DATA_CATALOG_ID, dataTableCatalog } from "./data-catalog.tsx";
import { findGenUiDomainPluginByCatalogId, genUiDomainPlugins, onDomainPluginsChanged } from "./domain-plugin.ts";
import { loadWidgetTranslations } from "./translations.ts";

loadWidgetTranslations();

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

/** The core catalogs always registered by the desktop renderer (zero `fin-ui`). */
const CORE_REGISTERED = [STANDARD_CATALOG_ID, DATA_CATALOG_ID] as const satisfies typeof CORE_RENDERER_CATALOG_IDS;

/** gen-ui's own words, in the app's language (normalized to Rust-safe strings by `<GenUiSurface>`). */
export function standardStrings(): StandardStringsInput {
  return {
    noValue: t("data.noValue"),
    aiInterpretation: t("report.aiLabel"),
    dataAsOf: (asOf) => t("report.dataAsOf", { date: asOf }),
    status: {
      ready: t("genui.status.ready"),
      partial: t("genui.status.partial"),
      empty: t("genui.status.empty"),
      degraded: t("genui.status.degraded"),
      failed: t("genui.status.failed"),
    },
    blockFailed: t("report.block.failed"),
    blockDegraded: t("genui.blockDegraded"),
    retry: t("common.retry"),
    cancel: t("common.cancel"),
    upgradeRequired: t("widget.notice.upgradeRequired"),
  };
}

/**
 * The hybrid catalogs of one language and price convention: built-in native Rust standard catalog plus TSX leaf domain
 * catalogs. A change of language, convention, or registered optional domain plugins builds another registry; external
 * Rust `readerState` lives apart and stays.
 */
const registries = new Map<string, HybridCatalogRegistry>();
onDomainPluginsChanged(() => registries.clear());

export function catalogRegistry(locale: RoleLocale, convention: PriceConvention | undefined): HybridCatalogRegistry {
  const key = `${locale}:${convention ?? ""}`;
  const known = registries.get(key);
  if (known !== undefined) return known;
  const registry = registryOf(locale, undefined, convention);
  registries.set(key, registry);
  return registry;
}

/**
 * The app's catalogs (native Rust `standard` + TSX leaf `aimpact-inc/byok/data/v1` + any registered optional domain UI
 * plugins). Optional `wrapDomainCatalog` lets a test wrap the registered domain catalogs (e.g. a failing chart in
 * `genui.fixture.tsx`); it sees each one, so it returns the ones it does not change as they are.
 */
export function registryOf(
  locale: RoleLocale,
  wrapDomainCatalog?: (catalog: TsxLeafCatalogImplementation) => TsxLeafCatalogImplementation,
  convention?: PriceConvention,
): HybridCatalogRegistry {
  const strings = standardStrings();
  const registry = new HybridCatalogRegistry();
  registry.setPolicyProfile("host_bound_genui");
  registry.registerLeafCatalog(dataTableCatalog({ strings }));
  const plugins = genUiDomainPlugins();
  for (const plugin of plugins) {
    registry.registerLeafCatalog(
      plugin.createCatalog({
        locale,
        ...(convention === undefined ? {} : { convention }),
        ...(wrapDomainCatalog === undefined ? {} : { wrap: wrapDomainCatalog }),
      }),
    );
  }
  const expected = [...CORE_REGISTERED, ...plugins.map((plugin) => plugin.catalogId)];
  if (registry.supportedCatalogIds().join() !== expected.join()) {
    throw new Error("The registered catalogs drifted from the bridge contract");
  }
  return registry;
}

/**
 * Filters, tabs, confirmations and same-rev `/ui` drafts the reader made, backed by Rust `gen-ui-nsh`'s external
 * `ReaderStateStore`: survives `List` recycling and language/convention switches; never sent to the Host.
 */
export const readerState = new ReaderStateStore();

/**
 * External link activation for `<GenUiSurface onOpenLink={...} />`: opens only an `https:` URL of the app's
 * allow-listed origins (`links.ts`); `openAllowedExternalUrl` reaches `openUrl` before its first await so the press
 * keeps user activation.
 */
export function openSurfaceLink(url: string): void {
  void openAllowedExternalUrl(url);
}

/** Renderer and A2UI diagnostics stay local to the console: they never reach the Host or the model. */
export function logSurfaceDiagnostic(diagnostic: SurfaceDiagnosticEvent): void {
  console.warn("gen-ui:", JSON.stringify(diagnostic));
}

/** What a reader sees of an item this app cannot draw yet: what to do, and Settings › Updates (#2694 D12). */
export function UpgradeRequired(props: { testID?: string }): JSX.Element {
  return (
    <View testID={props.testID} class="gap-2 items-start">
      <Text class="text-sm text-foreground">{t("widget.upgrade.body", { app: brand.productName })}</Text>
      <Button variant="secondary" size="sm" onPress={() => openSettings("updates")}>
        {t("widget.upgrade.check")}
      </Button>
    </View>
  );
}

/**
 * Component-level fallback slot (`<GenUiSurface renderFallback={...} />`, ADR-0089 D4): delegates domain components
 * (such as a `fin-ui` chart that throws while drawing) to their plugin's `<DataView>` fallback.
 */
export function renderSurfaceFallback(locale: RoleLocale): (payload: ComponentFallbackProps) => JSX.Element {
  return (payload) => {
    const custom = findGenUiDomainPluginByCatalogId(payload.catalogId)?.renderFallback?.(payload, locale);
    if (custom !== undefined) return custom;
    return (
      <View testID={`${payload.testId}-fallback`} class="gap-1">
        <Text class="text-xs text-muted-foreground">{`✕ ${t("report.block.notDrawn")}`}</Text>
      </View>
    );
  };
}
