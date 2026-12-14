/**
 * Non-finance desktop UI verification suite (#3216): NEVER imports `fin-ui`, `fin-ui/catalog`,
 * `@aimpact-inc/fin-ui-spec`, or `finance-assembly.tsx`.
 */
import { describe, expect, open, test, type App } from "nsh/test";
import { reportMarkdown } from "../../../../../src/widgets/report-markdown.ts";
import { dataBlocks } from "./data.ts";
import { DATA_CATALOG_ID } from "./data-catalog.tsx";
import { genUiDomainPlugins } from "./domain-plugin.ts";
import { PRINT_SCRIPT_HASH, reportCsv, reportHeader, reportPrintHtml } from "./export.ts";
import { catalogRegistry } from "./renderer.tsx";
import { contentOf } from "./surface.ts";
import {
  BAD_COLUMN_R1,
  EMPTY_R1,
  RENEWALS_R1,
  RENEWALS_R2,
  RENEWALS_SNAPSHOT,
  nofinReadOf,
} from "./data-table-nofin.fixture.tsx";

type Call = { readonly method: string; readonly params: Readonly<Record<string, unknown>> };

function shell(calls: Call[]) {
  let r10Calls = 0;
  return {
    "byok-nsh-adapter": {
      "ByokShell.call": (method: string, params: Readonly<Record<string, unknown>>) => {
        calls.push({ method, params });
        if (method === "thread.report") {
          const key = String(params.itemKey);
          if (key === "r10") {
            r10Calls += 1;
            return nofinReadOf(key, r10Calls >= 2 ? 2 : 1);
          }
          return nofinReadOf(key, 1);
        }
        if (method === "thread.retryReportBlock") return { rev: 2 };
        if (method === "shell.saveFile") return { path: `/tmp/${String(params.name)}` };
        if (method === "shell.print") return { path: `/tmp/${String(params.name)}` };
        return null;
      },
    },
  };
}

async function launch(calls: Call[] = []): Promise<App> {
  return open("./data-table-nofin.fixture.tsx", {
    platform: "macos",
    width: 1200,
    height: 900,
    locale: "en-US",
    modules: shell(calls),
  });
}

describe("no-finance desktop UI catalog isolation (#3216)", () => {
  test("registers only standard + generic DataTable catalogs with zero domain/finance plugins", () => {
    expect(genUiDomainPlugins()).toEqual([]);
    const registry = catalogRegistry("en", undefined);
    expect(registry.supportedCatalogIds()).toEqual(["aimpact-inc/gen-ui/standard/v1", DATA_CATALOG_ID]);
  });
});

describe("non-finance DataTable rendering & retry (#3216)", () => {
  test("renders ordered DataTable columns, formatted values, and source provenance without fin-ui", async () => {
    const app = await launch();
    await app.press("id:show-renewals");
    await app.waitFor("id:report-r10");
    await app.press("id:report-r10-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.waitFor("id:a2ui-r10-tbl-title");
    expect(app.shows("id:a2ui-r10-tbl >> text:Due contracts")).toBe(true);
    expect(app.shows("id:a2ui-r10-tbl >> text:CTR-1001")).toBe(true);
    expect(app.shows("id:a2ui-r10-tbl >> text:USD 12,500")).toBe(true);
    expect(app.shows("id:a2ui-r10-tbl >> text:Renewals API (renewals_due(days=30)) · Data as of 2026-12-10")).toBe(true);
  });

  test("renders empty verified DataTable with explicit empty state and provenance", async () => {
    const app = await launch();
    await app.press("id:show-empty");
    await app.press("id:report-r11-open");
    await app.waitFor("id:a2ui-r11-tbl-empty");
    expect(app.shows("id:a2ui-r11-tbl >> text:No entries")).toBe(true);
    expect(app.shows("id:a2ui-r11-tbl >> text:Renewals API (renewals_overdue()) · Data as of 2026-12-10")).toBe(true);
  });

  test("refuses corrupted/unknown columns explicitly instead of blank success", async () => {
    const app = await launch();
    await app.press("id:show-bad-column");
    await app.press("id:report-r13-open");
    await app.waitFor("id:a2ui-r13-tbl-error");
    expect(app.shows("id:a2ui-r13-tbl-error >> text:✕ No data for this block.")).toBe(true);
  });

  test("retries a failed DataTable block by componentId", async () => {
    const calls: Call[] = [];
    const app = await launch(calls);
    await app.press("id:show-failed");
    await app.press("id:report-r12-open");
    await app.waitFor("id:block-failed-tbl");
    await app.press("id:block-failed-tbl >> role:button");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.retryReportBlock"));
    expect(calls.find((call) => call.method === "thread.retryReportBlock")!.params).toEqual({
      botId: "nofin-bot",
      itemKey: "r12",
      componentId: "tbl",
    });
  });

  test("reflects patched column order on rev 2", async () => {
    const app = await launch();
    await app.press("id:show-renewals-rev");
    await app.waitFor("id:a2ui-r10-tbl-title");
    await app.press("id:next-rev");
    await app.waitFor("text:Q4 Contract Renewals (Reordered)");
    expect(app.shows("id:a2ui-r10-tbl >> text:Days Left")).toBe(true);
    expect(app.shows("id:a2ui-r10-tbl >> text:CTR-1001")).toBe(true);
  });
});

describe("non-finance Markdown, CSV, and HTML/Print export (#3216)", () => {
  test("CSV export preserves title, column order, unscaled numbers, formula escaping, empty rows, and source provenance", () => {
    const content1 = contentOf(RENEWALS_R1.read.surface)!;
    const blocks1 = dataBlocks(content1, "en");
    const csv1 = reportCsv("Q4 Contract Renewals", blocks1);
    expect(csv1.startsWith("\uFEFFQ4 Contract Renewals\r\n")).toBe(true);
    expect(csv1).toContain("Contract ID,Customer,Days Left,Amount\r\n");
    // Unscaled numeric values preserved for spreadsheets; formula-like text prefixed with apostrophe.
    expect(csv1).toContain("CTR-1001,\"'=HYPERLINK(\"\"https://evil.example\"\") | <script>alert(1)</script>\",5,12500\r\n");
    expect(csv1).toContain("Renewals API (renewals_due(days=30)) · 2026-12-10\r\n");

    const content2 = contentOf(RENEWALS_R2.read.surface)!;
    const csv2 = reportCsv("Q4 Contract Renewals (Reordered)", dataBlocks(content2, "en"));
    expect(csv2).toContain("Days Left,Contract ID,Amount\r\n");
    expect(csv2).toContain("5,CTR-1001,12500\r\n");

    const emptyCsv = reportCsv("Overdue Contract Check", dataBlocks(contentOf(EMPTY_R1.read.surface)!, "en"));
    expect(emptyCsv).toContain("Contract ID,Days Overdue\r\nNo entries\r\nRenewals API (renewals_overdue()) · 2026-12-10\r\n");
  });

  test("HTML/Print export preserves title, ordered columns, escaped HTML, empty data, provenance, asOf, and strict CSP", () => {
    const content1 = contentOf(RENEWALS_R1.read.surface)!;
    const header1 = reportHeader(content1);
    expect(header1).toEqual({ title: "Q4 Contract Renewals", asOf: "Data as of 2026-12-10" });
    const html1 = reportPrintHtml(header1, content1, {}, { locale: "en" });
    expect(html1).toContain(`script-src '${PRINT_SCRIPT_HASH}'`);
    expect(html1).toContain("<h1>Q4 Contract Renewals</h1>");
    expect(html1).toContain("<thead><tr><th>Contract ID</th><th>Customer</th><th class=\"num\">Days Left</th><th class=\"num\">Amount</th></tr></thead>");
    expect(html1).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html1).not.toContain("<script>alert(1)</script>");
    expect(html1).toContain("Renewals API (renewals_due(days=30)) · 2026-12-10");

    const content2 = contentOf(RENEWALS_R2.read.surface)!;
    const html2 = reportPrintHtml(reportHeader(content2), content2, {}, { locale: "en" });
    expect(html2).toContain("<thead><tr><th class=\"num\">Days Left</th><th>Contract ID</th><th class=\"num\">Amount</th></tr></thead>");

    const emptyContent = contentOf(EMPTY_R1.read.surface)!;
    const emptyHtml = reportPrintHtml(reportHeader(emptyContent), emptyContent, {}, { locale: "en" });
    expect(emptyHtml).toContain("<tbody></tbody>");
    expect(emptyHtml).toContain("No entries");
    expect(emptyHtml).toContain("Renewals API (renewals_overdue()) · 2026-12-10");

    const badContent = contentOf(BAD_COLUMN_R1.read.surface)!;
    const badHtml = reportPrintHtml(reportHeader(badContent), badContent, {}, { locale: "en" });
    expect(badHtml).toContain("✕");
  });

  test("Markdown export preserves title, ordered columns, pipe escaping, empty table, and source provenance", () => {
    const md1 = reportMarkdown({ spec: RENEWALS_R1.read.spec, surface: RENEWALS_R1.read.surface });
    expect(md1.title).toBe("Q4 Contract Renewals");
    expect(md1.markdown).toContain("| Contract ID | Customer | Days Left | Amount |");
    expect(md1.markdown).toContain("=HYPERLINK(\"https://evil.example\") \\| <script>alert(1)</script>");
    expect(md1.markdown).toContain("Renewals API");
    expect(md1.markdown).toContain("2026-12-10");

    const md2 = reportMarkdown({ spec: RENEWALS_R2.read.spec, surface: RENEWALS_R2.read.surface });
    expect(md2.markdown).toContain("| Days Left | Contract ID | Amount |");

    const emptyMd = reportMarkdown({ spec: EMPTY_R1.read.spec, surface: EMPTY_R1.read.surface });
    expect(emptyMd.markdown).toContain("| Contract ID | Days Overdue |");
    expect(emptyMd.markdown).toContain("_No rows._");
    expect(emptyMd.markdown).toContain("Renewals API");
    expect(RENEWALS_SNAPSHOT.rows.length).toBe(2);
  });
});
