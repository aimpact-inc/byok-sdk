/** NSH tests for the optional dev-ui assembly (#3405). */
import { DEV_CATALOG_ID as PACKAGE_CATALOG_ID } from "dev-ui/catalog";
import { describe, expect, open, test, type App } from "nsh/test";
import pinned from "../../../../../src/host/genui/dev-ui.catalog.json";
import { dataBlocks, type DataBlock } from "./data.ts";
import { DEV_CATALOG_ID, DEV_UI_PLUGIN, registerDevUiPlugin, unregisterDevUiPlugin } from "./dev-assembly.tsx";
import { CODE, DETAILS, METRICS } from "./dev-assembly.fixture.tsx";
import { genUiDomainPlugins } from "./domain-plugin.ts";
import { reportCsv, reportHeader, reportPrintHtml } from "./export.ts";
import { registryOf } from "./renderer.tsx";
import { contentOf, type SurfaceContent } from "./surface.ts";
import { bodyHeight } from "./WidgetCard.tsx";

registerDevUiPlugin();

const launch = (): Promise<App> =>
  open("./dev-assembly.fixture.tsx", {
    platform: "macos", width: 1200, height: 900, locale: "en-US",
    modules: { "byok-nsh-adapter": { "ByokShell.call": () => null } },
  });

const contentOfWidget = (widget: typeof METRICS): SurfaceContent => {
  const content = contentOf(widget.surface);
  if (content === null) throw new Error("The fixture card has no surface");
  return content;
};

const tablesOf = (blocks: readonly DataBlock[]) => blocks.flatMap((block) => ("tables" in block ? block.tables : []));

describe("dev-ui catalog (#3405)", () => {
  test("matches the Host-pinned catalog, registers/unregisters cleanly, and localizes labels and heights", () => {
    const catalog = DEV_UI_PLUGIN.createCatalog({ locale: "en" });
    expect(PACKAGE_CATALOG_ID).toBe(DEV_CATALOG_ID);
    expect(catalog.definition).toEqual(pinned);
    expect(Object.keys(catalog.components).sort()).toEqual(Object.keys(pinned.components).sort());

    registerDevUiPlugin();
    expect(genUiDomainPlugins().filter((plugin) => plugin.catalogId === DEV_CATALOG_ID)).toHaveLength(1);
    expect(registryOf("en").supportedCatalogIds()).toContain(DEV_CATALOG_ID);
    unregisterDevUiPlugin();
    expect(registryOf("en").supportedCatalogIds()).not.toContain(DEV_CATALOG_ID);
    registerDevUiPlugin();

    const metrics = contentOfWidget(METRICS).components.find((component) => component.id === "leaf")!;
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "en")).toBe("Metrics");
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "zh-Hans")).toBe("指标");
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "zh-Hant")).toBe("指標");
    expect(bodyHeight(CODE)).toBe("h-64");
    expect(bodyHeight(METRICS)).toBe("h-48");
    expect(bodyHeight(DETAILS)).toBe("h-72");
    expect(DEV_UI_PLUGIN.renderFigure).toBeUndefined();
    expect(DEV_UI_PLUGIN.asOfDate(metrics, contentOfWidget(METRICS))).toBeUndefined();
  });

  test("draws each valid leaf with its source note and isolates a failed leaf beside neighbours and Inspector", async () => {
    const app = await launch();
    for (const [name, key] of [["code", "w501"], ["metrics", "w502"], ["details", "w503"]] as const) {
      await app.press(`id:show-${name}`);
      await app.waitFor(`id:a2ui-${key}-leaf-source`);
      expect(app.shows("id:dev-cards >> text:Source: plugin")).toBe(true);
      expect(app.shows(`id:a2ui-${key}-leaf-fallback`)).toBe(false);
    }

    await app.press("id:show-neighbours");
    await app.waitFor("id:a2ui-w602-leaf-fallback");
    expect(app.shows("id:a2ui-w602-leaf-fallback >> text:✕ This block could not be drawn.")).toBe(true);
    expect(app.shows("id:a2ui-w602-leaf-source")).toBe(false);
    expect(app.shows("id:a2ui-w601-leaf-source")).toBe(true);
    expect(app.shows("id:a2ui-w603-leaf-source")).toBe(true);
    await app.press("id:widget-w601-expand");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    expect(app.shows("id:inspector >> text:Source: plugin")).toBe(true);
  });

  test("exports MetricCards and StructuredDetails as text tables with source provenance and no verified numbers", () => {
    const metricsContent = contentOfWidget(METRICS);
    const blocks = dataBlocks(metricsContent, "en");
    const [metricsTable] = tablesOf(blocks);
    expect(metricsTable?.title).toBe("Metrics · Last 20 builds");
    expect(metricsTable?.provenance).toBe("Source: plugin");
    expect(metricsTable?.rows.flat().every((cell) => cell.value === undefined)).toBe(true);
    expect(reportCsv("Metrics", blocks)).toContain("Tests passing,98.4%,'+0.6 pts,\r\n");
    expect(reportPrintHtml(reportHeader(metricsContent), metricsContent, {}, { locale: "en" })).toContain("Source: plugin");

    const [detailsTable] = tablesOf(dataBlocks(contentOfWidget(DETAILS), "en"));
    expect(detailsTable?.title).toBe("Northwind support renewal");
    expect(detailsTable?.rows.map((row) => row.map((cell) => cell.text))).toEqual([
      ["Terms", "Term", "12 months", "Starts 1 March", "auto-renews"],
      ["Open questions", "Price cap", "", "Not stated", "legal, blocking"],
    ]);
    expect(tablesOf(dataBlocks(contentOfWidget(CODE), "en"))).toEqual([]);
  });
});
