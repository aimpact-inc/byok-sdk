/**
 * The optional dev-ui assembly's NSH tests (#3405, leaf catalog proposal §3.3, §4), against the same shared fixtures as
 * the Host pre-check (`src/widgets/dev-leaf.fixtures.ts`).
 */
import { DEV_CATALOG_ID as PACKAGE_CATALOG_ID } from "dev-ui/catalog";
import { describe, expect, open, test, type App } from "nsh/test";
import pinned from "../../../../../src/host/genui/dev-ui.catalog.json";
import { CODE_SAMPLE_CAP, type DevLeafFixture } from "../../../../../src/widgets/dev-leaf.fixtures.ts";
import { CODE_SAMPLE_EXCERPT_CHARACTERS, CODE_SAMPLE_SUMMARY_TOTAL_KEY, codeSampleLimit, readDevLeaf } from "../../../../../src/widgets/dev-leaf.ts";
import { dataBlocks, type DataBlock } from "./data.ts";
import { DEV_CATALOG_ID, DEV_UI_PLUGIN, registerDevUiPlugin, unregisterDevUiPlugin } from "./dev-assembly.tsx";
import { DRAWN, devWidget } from "./dev-assembly.fixture.tsx";
import { genUiDomainPlugins } from "./domain-plugin.ts";
import { reportCsv, reportHeader, reportPrintHtml } from "./export.ts";
import { registryOf } from "./renderer.tsx";
import { contentOf, type SurfaceContent } from "./surface.ts";
import { bodyHeight } from "./WidgetCard.tsx";

registerDevUiPlugin();

const NOT_DRAWN = "✕ This block could not be drawn.";

async function launch(): Promise<App> {
  return open("./dev-assembly.fixture.tsx", {
    platform: "macos",
    width: 1200,
    height: 900,
    locale: "en-US",
    modules: { "byok-nsh-adapter": { "ByokShell.call": () => null } },
  });
}

const named = (name: string): DevLeafFixture => {
  const fixture = DRAWN.find((each) => each.name === name);
  if (fixture === undefined) throw new Error(`No drawn dev-ui fixture is named ${name}`);
  return fixture;
};

const contentOfFixture = (fixture: DevLeafFixture): SurfaceContent => {
  const content = contentOf(devWidget("w1", fixture).surface);
  if (content === null) throw new Error("The fixture card has no surface");
  return content;
};

const tablesOf = (blocks: readonly DataBlock[]) => blocks.flatMap((block) => ("tables" in block ? block.tables : []));

describe("dev-ui catalog (#3405)", () => {
  test("the installed dev-ui catalog is the one the Host pins, with its CodeSample cap", () => {
    const catalog = DEV_UI_PLUGIN.createCatalog({ locale: "en" });
    expect(PACKAGE_CATALOG_ID).toBe(DEV_CATALOG_ID);
    expect(catalog.definition).toEqual(pinned);
    expect(codeSampleLimit(catalog.definition)).toBe(CODE_SAMPLE_CAP);
    expect(Object.keys(catalog.components).sort()).toEqual(Object.keys(pinned.components).sort());
  });

  test("registers beside the app's catalogs once, and unregisters cleanly", () => {
    registerDevUiPlugin();
    expect(genUiDomainPlugins().filter((plugin) => plugin.catalogId === DEV_CATALOG_ID)).toHaveLength(1);
    expect(registryOf("en").supportedCatalogIds()).toContain(DEV_CATALOG_ID);
    unregisterDevUiPlugin();
    expect(genUiDomainPlugins().some((plugin) => plugin.catalogId === DEV_CATALOG_ID)).toBe(false);
    expect(registryOf("en").supportedCatalogIds()).not.toContain(DEV_CATALOG_ID);
    registerDevUiPlugin();
  });

  test("names its blocks in the app's language, bounds their card height, and shows no verified figure", () => {
    const metrics = contentOfFixture(named("metric cards, minimum")).components.find((component) => component.id === "leaf");
    expect(metrics).toBeDefined();
    if (metrics === undefined) return;
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "en")).toBe("Metrics");
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "zh-Hans")).toBe("指标");
    expect(DEV_UI_PLUGIN.componentLabel(metrics, "zh-Hant")).toBe("指標");
    expect(bodyHeight(devWidget("w1", named("code sample, minimum")))).toBe("h-64");
    expect(bodyHeight(devWidget("w1", named("metric cards, minimum")))).toBe("h-48");
    expect(bodyHeight(devWidget("w1", named("structured details, minimum")))).toBe("h-72");
    expect(DEV_UI_PLUGIN.renderFigure).toBeUndefined();
    expect(DEV_UI_PLUGIN.asOfDate(metrics, contentOfFixture(named("metric cards, minimum")))).toBeUndefined();
  });

  test("reads a Host-restored CodeSample summary with the same rule as a raw over-cap sample (#3425)", () => {
    const excerpt = "x".repeat(CODE_SAMPLE_EXCERPT_CHARACTERS);
    expect(
      readDevLeaf("CodeSample", { sourceCode: excerpt, codeLanguage: "text", [CODE_SAMPLE_SUMMARY_TOTAL_KEY]: CODE_SAMPLE_CAP + 1 }, CODE_SAMPLE_CAP, {
        allowProjected: true,
      }),
    ).toEqual({ kind: "summary", excerpt, characters: CODE_SAMPLE_CAP + 1 });
  });
});

describe("dev-ui blocks on screen (#3405)", () => {
  test("each shared fixture draws as the rules both sides share read it, with its source and never a verified mark", async () => {
    const app = await launch();
    for (const [index, fixture] of DRAWN.entries()) {
      // The Host test asserts the same reading of the same fixture.
      expect(readDevLeaf(fixture.component, fixture.props, CODE_SAMPLE_CAP).kind).toBe(fixture.drawn);
      const leaf = `id:a2ui-w${500 + index}-leaf`;
      await app.press(`id:show-${index}`);
      if (fixture.drawn === "notice") {
        await app.waitFor(`${leaf}-fallback`);
        const title = typeof fixture.props.title === "string" ? fixture.props.title : DEV_UI_PLUGIN.componentLabel(
          { id: "leaf", component: fixture.component, "@catalogId": DEV_CATALOG_ID },
          "en",
        );
        expect(app.shows(`${leaf}-fallback >> text:${NOT_DRAWN}`)).toBe(true);
        expect(app.shows(`${leaf}-fallback >> text:${title ?? ""}`)).toBe(true);
        expect(app.shows(`${leaf}-source`)).toBe(false);
        continue;
      }
      await app.waitFor(`${leaf}-source`);
      expect(app.shows("id:dev-cards >> text:Source: plugin")).toBe(true);
      expect(app.shows(`${leaf}-fallback`)).toBe(false);
      expect(app.shows(`${leaf}-summary`)).toBe(fixture.drawn === "summary");
    }
  });

  test("a stored CodeSample over the cap reads as a summary with its length", async () => {
    const index = DRAWN.findIndex((fixture) => fixture.drawn === "summary");
    const app = await launch();
    await app.press(`id:show-${index}`);
    await app.waitFor(`id:a2ui-w${500 + index}-leaf-length`);
    expect(app.shows("text:Showing the first 2,000 of 65,537 characters. The rest is too long to show here.")).toBe(true);
  });

  test("a refused block leaves the cards around it and the Inspector as they were", async () => {
    const app = await launch();
    await app.press("id:show-neighbours");
    await app.waitFor("id:a2ui-w602-leaf-fallback");
    expect(app.shows("id:a2ui-w601-leaf-source")).toBe(true);
    expect(app.shows("id:a2ui-w603-leaf-source")).toBe(true);
    await app.press("id:widget-w602-expand");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    // The Inspector opens on the refused card's Data, which keeps its notice and its source.
    expect(app.shows(`id:inspector >> text:${NOT_DRAWN}`)).toBe(true);
    expect(app.shows("id:inspector >> text:Source: plugin")).toBe(true);
    expect(app.shows("id:a2ui-w601-leaf-source")).toBe(true);
    expect(app.shows("id:a2ui-w603-leaf-source")).toBe(true);
  });
});

describe("dev-ui Data, CSV and print (#3405)", () => {
  test("MetricCards keep their text, units and source, and never become verified numbers", () => {
    const content = contentOfFixture(named("metric cards at every bound"));
    const blocks = dataBlocks(content, "en");
    const [table] = tablesOf(blocks);
    expect(table).toBeDefined();
    if (table === undefined) return;
    expect(table.title).toBe(`Metrics · ${"c".repeat(128)}`);
    expect(table.header.map((cell) => cell.text)).toEqual(["Metric", "Value", "Change", "Detail"]);
    expect(table.rows[0]?.map((cell) => cell.text)).toEqual(["Build time", "4m 12s", "-18s", "Median of the last 20 builds"]);
    expect(table.rows[1]?.map((cell) => cell.text)).toEqual(["Tests passing", "98.4%", "+0.6 pts", ""]);
    expect(table.provenance).toBe("Source: plugin");
    expect(table.rows.flat().every((cell) => cell.value === undefined)).toBe(true);
    const csv = reportCsv("Metrics", blocks);
    // A plugin's text stays text: a leading sign is escaped as for any text a spreadsheet could read as a formula.
    expect(csv).toContain("Tests passing,98.4%,'+0.6 pts,\r\n");
    expect(csv).toContain("Source: plugin");
    const html = reportPrintHtml(reportHeader(content), content, {}, { locale: "en" });
    expect(html).toContain("98.4%");
    expect(html).toContain("Source: plugin");
  });

  test("a refused block keeps its notice and source in the Data tab, the CSV and print", () => {
    const content = contentOfFixture(named("metric cards repeating a metric id"));
    const blocks = dataBlocks(content, "en");
    const [table] = tablesOf(blocks);
    expect(table).toMatchObject({ rows: [], emptyMessage: NOT_DRAWN, provenance: "Source: plugin" });
    expect(reportCsv("Metrics", blocks)).toContain(NOT_DRAWN);
    const html = reportPrintHtml(reportHeader(content), content, {}, { locale: "en" });
    expect(html).toContain(NOT_DRAWN);
    expect(html).toContain("Source: plugin");
  });

  test("StructuredDetails list each row under its section; a code sample has no table", () => {
    const [table] = tablesOf(dataBlocks(contentOfFixture(named("structured details of a contract renewal")), "en"));
    expect(table?.title).toBe("Northwind support renewal");
    expect(table?.header.map((cell) => cell.text)).toEqual(["Section", "Item", "Value", "Detail", "Tags"]);
    expect(table?.rows.map((row) => row.map((cell) => cell.text))).toEqual([
      ["Terms", "Term", "12 months", "Starts 1 March", ""],
      ["Terms", "Notice period", "60 days", "", "auto-renews"],
      ["Open questions", "Price increase cap", "", "Not stated in the draft", "ask legal, blocking"],
    ]);
    expect(tablesOf(dataBlocks(contentOfFixture(named("code sample, minimum")), "en"))).toEqual([]);
  });
});
