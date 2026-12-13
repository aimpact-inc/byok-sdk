import { FINANCE_CATALOG_ID, type CatalogComponent } from "@aimpact-inc/fin-ui-spec/adapters";
import { ErrorBoundary, Text, View, type JSX } from "nsh";
import type { PriceConvention } from "fin-ui";
import { CatalogRegistry, GenUiRenderer, ReaderStateStore, type CatalogImplementation, type ItemAppearance, type RendererSource } from "nsh-gen-ui";
import { standardBlockAppearance, standardCatalog, type StandardStrings } from "nsh-gen-ui/standard";
import { financeCatalog } from "fin-ui/catalog";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import type { RENDERER_CATALOG_IDS } from "../../../../../src/host/genui/wire.ts";
import { t } from "../../../i18n.ts";
import { openAllowedExternalUrl } from "../../../links.ts";
import { openSettings } from "../../../store.ts";
import { Button } from "../../../ui/index.ts";
import { financeBlockTables } from "./data.ts";
import { DataView } from "./DataView.tsx";
import { loadWidgetTranslations } from "./translations.ts";

loadWidgetTranslations();

const STANDARD_CATALOG_ID = "aimpact-inc/gen-ui/standard/v1";

/** The catalogs this renderer registers are exactly the ones the bridge contract names. */
const REGISTERED = [STANDARD_CATALOG_ID, FINANCE_CATALOG_ID] as const satisfies typeof RENDERER_CATALOG_IDS;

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
 * fin-ui's components, each under a boundary: a chart that fails to draw shows its Data tables in its place (ADR-053
 * D7.8 `failed`).
 */
function withDataFallback(catalog: CatalogImplementation, locale: RoleLocale): CatalogImplementation {
  const components: CatalogImplementation["components"] = Object.fromEntries(
    Object.entries(catalog.components).map(([name, implementation]) => [
      name,
      {
        ...implementation,
        render: (ctx) => {
          // Drawn as a child component, so that a throw while drawing lands inside the boundary.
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

/**
 * The catalogs of one language and price convention. Both catalogs take their strings, locale and convention when
 * they register, so a change of either builds another registry; reader state lives apart (`readerState`) and stays.
 */
const registries = new Map<string, CatalogRegistry>();

export function catalogRegistry(locale: RoleLocale, convention: PriceConvention | undefined): CatalogRegistry {
  const key = `${locale}:${convention ?? ""}`;
  const known = registries.get(key);
  if (known !== undefined) return known;
  const registry = registryOf(locale, (finance) => finance, convention);
  registries.set(key, registry);
  return registry;
}

/** The app's catalogs, with `finance` able to stand in for one of fin-ui's components (a screen test's failing chart). */
export function registryOf(
  locale: RoleLocale,
  finance: (catalog: CatalogImplementation) => CatalogImplementation,
  convention?: PriceConvention,
): CatalogRegistry {
  const strings = standardStrings();
  const registry = new CatalogRegistry();
  // A pressed Link opens only an `https:` URL of the app's allow-listed origins (`links.ts`); any other opens nothing.
  // `openAllowedExternalUrl` reaches `openUrl` before its first await, so the press still counts as the user's.
  registry.register(standardCatalog({ strings, openLink: (url) => void openAllowedExternalUrl(url) }));
  registry.register(
    withDataFallback(
      finance(financeCatalog({ strings, locale, ...(convention === undefined ? {} : { convention }), allowedOrigins: brand.externalOrigins })),
      locale,
    ),
  );
  if (registry.supportedCatalogIds().join() !== REGISTERED.join()) throw new Error("The registered catalogs drifted from the bridge contract");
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
