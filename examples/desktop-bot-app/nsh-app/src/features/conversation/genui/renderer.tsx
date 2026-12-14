import { Text, View, type JSX } from "nsh";
import { CatalogRegistry, GenUiRenderer, ReaderStateStore, type CatalogImplementation, type ItemAppearance, type RendererSource } from "nsh-gen-ui";
import { standardBlockAppearance, standardCatalog, type StandardStrings } from "nsh-gen-ui/standard";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import type { CORE_RENDERER_CATALOG_IDS } from "../../../../../src/host/genui/wire.ts";
import type { PriceConvention } from "../../../components/price.ts";
import { t } from "../../../i18n.ts";
import { openAllowedExternalUrl } from "../../../links.ts";
import { openSettings } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { DATA_CATALOG_ID, dataTableCatalog } from "./data-catalog.tsx";
import { genUiDomainPlugins, onDomainPluginsChanged } from "./domain-plugin.ts";
import { loadWidgetTranslations } from "./translations.ts";

loadWidgetTranslations();

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

/** The core catalogs always registered by the desktop renderer (zero `fin-ui`). */
const CORE_REGISTERED = [STANDARD_CATALOG_ID, DATA_CATALOG_ID] as const satisfies typeof CORE_RENDERER_CATALOG_IDS;

/** gen-ui's own words, in the app's language (gen-ui has no defaults). */
export function standardStrings(): StandardStrings {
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
 * The catalogs of one language and price convention. A change of language, convention, or registered optional domain
 * plugins builds another registry; reader state lives apart (`readerState`) and stays.
 */
const registries = new Map<string, CatalogRegistry>();
onDomainPluginsChanged(() => registries.clear());

export function catalogRegistry(locale: RoleLocale, convention: PriceConvention | undefined): CatalogRegistry {
  const key = `${locale}:${convention ?? ""}`;
  const known = registries.get(key);
  if (known !== undefined) return known;
  const registry = registryOf(locale, undefined, convention);
  registries.set(key, registry);
  return registry;
}

/**
 * The app's catalogs (`standard` + `aimpact-inc/byok/data/v1` + any registered optional domain UI plugins).
 * Optional `wrapDomainCatalog` lets a test wrap a registered domain catalog (e.g. a failing chart in `genui.fixture.tsx`).
 */
export function registryOf(
  locale: RoleLocale,
  wrapDomainCatalog?: (catalog: CatalogImplementation) => CatalogImplementation,
  convention?: PriceConvention,
): CatalogRegistry {
  const strings = standardStrings();
  const registry = new CatalogRegistry();
  // A pressed Link opens only an `https:` URL of the app's allow-listed origins (`links.ts`); any other opens nothing.
  // `openAllowedExternalUrl` reaches `openUrl` before its first await, so the press still counts as the user's.
  registry.register(standardCatalog({ strings, openLink: (url) => void openAllowedExternalUrl(url) }));
  registry.register(dataTableCatalog({ strings }));
  const plugins = genUiDomainPlugins();
  for (const plugin of plugins) {
    registry.register(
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

/** Filters, tabs and choices the reader made, by `(botId, itemKey, componentId)`: never sent to the Host. */
export const readerState = new ReaderStateStore();

/**
 * One renderer for each mounted item view (a transcript card, a detail panel): its own surface runtime, so the same
 * item shown twice never shares a `surfaceId`, and the app's shared reader state. Renderer and A2UI errors are
 * diagnostics only: they never reach the Host or the model.
 */
export function itemRenderer(registry: CatalogRegistry, source: RendererSource): GenUiRenderer {
  return new GenUiRenderer({
    registry,
    source,
    profile: true,
    readerState,
    diagnostics: (diagnostic) => console.warn("gen-ui:", JSON.stringify(diagnostic)),
  });
}

/** What a reader sees of an item this app cannot draw yet: what to do, and Settings › Updates (#2694 D12). */
function UpgradeRequired(props: { testID?: string }) {
  return (
    <View testID={props.testID} class="gap-2 items-start">
      <Text class="text-sm text-foreground">{t("widget.upgrade.body", { app: brand.productName })}</Text>
      <Button variant="secondary" size="sm" onPress={() => openSettings("updates")}>
        {t("widget.upgrade.check")}
      </Button>
    </View>
  );
}

/** Block states as gen-ui draws them (with Retry on a failed block), and the app's upgrade notice. */
export function itemAppearance(testID: string): ItemAppearance {
  return { ...standardBlockAppearance(standardStrings()), upgradeRequired: (): JSX.Element => <UpgradeRequired testID={`${testID}-upgrade`} /> };
}
