import { describe, expect, open, test, type App } from "nsh/test";
import { filterSelection, selectVisibleIds, type SelectComponent } from "nsh-gen-ui/select";
import { escapeHtml, markdownHtml, PRINT_SCRIPT, PRINT_SCRIPT_HASH, reportCsv, reportHeader, reportPrintHtml, VIEW_SCRIPT, VIEW_SCRIPT_HASH } from "./export.ts";
import { paperColor } from "../../../ui/index.ts";
import { blockTitle, dataBlocks } from "./data.ts";
import { FINANCE_CATALOG_ID, registerFinanceUiPlugin } from "./finance-assembly.tsx";
import { READY, REPORT_COMPONENTS, REVISED, TEXT, readOf, surfaceOf } from "./fixtures.ts";
import { readerState } from "./renderer.tsx";
import { readerReportDocument, reportPdfTarget } from "./reports.ts";
import { bridge, createBridge } from "../../../bridge.ts";
import { resetShareOffer, shareOffer, utf8Length } from "../../../store/share.ts";
import { DATA_CATALOG_ID, DATA_TABLE_COMPONENT } from "./data-catalog.tsx";
import type { GenUiDomainPrintFigure } from "./domain-plugin.ts";
import { contentOf, type SurfaceContent } from "./surface.ts";
import { naturalHeight } from "./WidgetCard.tsx";

registerFinanceUiPlugin();

type Call = { readonly method: string; readonly params: Readonly<Record<string, unknown>> };

type Offer = { destination: string | null; targets: readonly ("link" | "phone")[] };

function shell(
  calls: Call[],
  report: (itemKey: string) => unknown = readOf,
  offer: Offer | (() => Offer) = { destination: null, targets: [] },
  share: (params: Readonly<Record<string, unknown>>) => unknown = () => ({ url: "https://share.example/r/abc123" }),
) {
  return {
    "byok-nsh-adapter": {
      "ByokShell.call": (method: string, params: Readonly<Record<string, unknown>>) => {
        calls.push({ method, params });
        if (method === "thread.report") return report(String(params.itemKey));
        if (method === "thread.retryReportBlock") return { rev: 2 };
        if (method === "shell.saveFile") return { path: `/Users/reader/Downloads/${String(params.name)}` };
        if (method === "shell.print") return { path: `/Users/reader/print/${String(params.name)}` };
        if (method === "thread.act") return { turnId: "t1" };
        if (method === "thread.shareOffer") return typeof offer === "function" ? offer() : offer;
        if (method === "thread.share") return share(params);
        return null;
      },
    },
  };
}

async function launch(options: {
  width?: number;
  calls?: Call[];
  report?: (itemKey: string) => unknown;
  locale?: string;
  clock?: {};
  offer?: Offer | (() => Offer);
  share?: (params: Readonly<Record<string, unknown>>) => unknown;
} = {}): Promise<App> {
  return open("./genui.fixture.tsx", {
    platform: "macos",
    width: options.width ?? 1200,
    height: 900,
    locale: options.locale ?? "en-US",
    modules: shell(options.calls ?? [], options.report, options.offer, options.share),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}

const content = contentOf(READY.read.surface)!;
const html = (
  selection: Readonly<Record<string, string>>,
  figure?: (component: SelectComponent, surface: SurfaceContent, label: string) => GenUiDomainPrintFigure | undefined,
) =>
  reportPrintHtml(reportHeader(content), content, selection, { locale: "en", ...(figure === undefined ? {} : { figure }) });
/** Block `id` of a print page: from its `<div class="block">` up to the next block. */
const blockOf = (page: string, id: string) => {
  const heading = `<div class="block"><h4>${escapeHtml(blockTitle(content.components.find((component) => component.id === id)!, "en"))}</h4>`;
  expect(page.includes(heading)).toBe(true);
  return page.slice(page.indexOf(heading)).split('<div class="block">')[1]!;
};

describe("the report chip (ADR-0090, ADR-056 D8)", () => {
  test("it shows the title, then the kind, subjects, block count and the report's Data as of on one line, and no narrative", async () => {
    const app = await launch();
    await app.press("id:show-report");
    await app.waitFor("id:report-r1");
    expect(app.shows(`id:report-r1-open >> text:${TEXT.title}`)).toBe(true);
    expect(app.shows(`id:report-r1-open >> text:Report · HBLH · 3 blocks · Data as of ${READY.item.envelope!.asOf}`)).toBe(true);
    expect(app.shows(`text:${TEXT.reading}`)).toBe(false);
    expect(app.count("id:report-r1 >> role:image")).toBe(0);
    expect(app.shows("role:button[Open report Harbourline results review]")).toBe(true);
  });
});

describe("Data and CSV (ADR-056 D17)", () => {
  test("every block is in the Data view and the CSV, also one a filter or a tab hides, with numbers kept and formulas guarded", () => {
    const blocks = dataBlocks(content, "en");
    // `statement` shows only for the full year and `notes` is on the second tab: both are in.
    expect(blocks.map((block) => block.componentId)).toEqual(["compare", "statement", "notes"]);
    const csv = reportCsv(TEXT.title, blocks);
    expect(csv.startsWith(`﻿${TEXT.title}\r\n`)).toBe(true);
    expect(csv.endsWith("\r\n")).toBe(true);
    // A verified figure is its unscaled number, whatever text the table shows.
    const figures = blocks.flatMap((block) => ("tables" in block ? block.tables : [])).flatMap((table) => table.rows.flat()).filter((cell) => cell.value !== undefined);
    expect(figures.length > 0).toBe(true);
    for (const cell of figures) expect(csv.split(/[,\r\n]/)).toContain(String(cell.value));
    // Text that a spreadsheet would run starts with an apostrophe, and stays one quoted field.
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"")"`);
    expect(/(^|[,"])=HYPERLINK/m.test(csv)).toBe(false);
  });
});

describe("Print (ADR-056 D18)", () => {
  test("print follows the reader's filter, names it, and prints every tab under its title", () => {
    const full = html({ period: "fy" });
    expect(full).toContain("<strong>Report filters</strong> Period: Full year");
    expect(full).toContain("<h3>Summary</h3>");
    expect(full).toContain("<h3>Notes</h3>");
    expect(full).not.toContain(TEXT.interim);
    const interim = html({ period: "interim" });
    expect(interim).toContain("<strong>Report filters</strong> Period: Interim");
    expect(interim).toContain(TEXT.interim);
    // The statement block is hidden under the interim filter: one finance block is left.
    expect(full.match(/<div class="block"><h4>/g)!.length - interim.match(/<div class="block"><h4>/g)!.length).toBe(1);
  });

  test("a chart that fails to draw leaves its Data tables on paper", () => {
    const drawn = html({ period: "fy" }, () => ({ svg: "<svg role=\"img\"></svg>", tables: true }));
    const failed = html({ period: "fy" }, () => {
      throw new Error("chart failed");
    });
    expect(drawn).toContain('<div class="chart"><svg role="img"></svg></div>');
    expect(failed).not.toContain('<div class="chart">');
    expect(failed.match(/<table>/g)!.length).toBe(drawn.match(/<table>/g)!.length);
  });

  test("a card prints as its drawing alone, and as its tables when it fails to draw", () => {
    const cards = html({ period: "fy" }, () => ({ svg: "<svg role=\"img\"></svg>", tables: false }));
    const failed = html({ period: "fy" }, () => {
      throw new Error("card failed");
    });
    // Every finance block on the page is drawn, and none prints a table.
    expect(cards.match(/<div class="chart">/g)!.length).toBe(cards.match(/<div class="block"><h4>/g)!.length);
    expect(cards).not.toContain("<table>");
    expect(failed.match(/<table>/g)!.length > 0).toBe(true);
  });

  test("fin-ui draws the card and the chart: the card without its tables, the chart above them, in paper colors", () => {
    const page = html({ period: "fy" });
    const compare = blockOf(page, "compare");
    const statement = blockOf(page, "statement");
    expect(compare).toContain('<div class="chart"><svg');
    expect(compare).not.toContain("<table>");
    expect(statement).toContain('<div class="chart"><svg');
    expect(statement).toContain("<table>");
    // Literal light tokens: the SVG cannot read `var(--…)`.
    expect(compare).not.toContain("var(--");
    expect(compare).toContain(`fill="${paperColor("muted")}"`);
  });

  test("the page loads nothing and runs only its print script, whose policy hash is the script's", async () => {
    const page = html({ period: "fy" });
    expect(page).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; script-src '${PRINT_SCRIPT_HASH}'"`);
    expect(page.match(/<script>/g)!.length).toBe(1);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(PRINT_SCRIPT));
    expect(PRINT_SCRIPT_HASH).toBe(`sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`);
    const view = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VIEW_SCRIPT));
    expect(VIEW_SCRIPT_HASH).toBe(`sha256-${btoa(String.fromCharCode(...new Uint8Array(view)))}`);
  });

  test("a failed refresh hides the previous report data and export until retry succeeds", async () => {
    let reads = 0;
    const app = await launch({ report: () => {
      reads += 1;
      if (reads === 2) throw new Error("refresh failed");
      return reads === 1 ? READY.read : REVISED.read;
    } });
    await app.press("id:show-report-rev");
    await app.waitFor("id:report-export-csv");
    expect(app.count("id:data-block-compare")).toBe(1);
    await app.press("id:report-next-rev");
    await app.waitFor("id:report-reload");
    expect(app.count("id:data-block-compare")).toBe(0);
    expect(app.count("id:report-export-csv")).toBe(0);
    await app.press("id:report-reload");
    await app.waitFor("id:report-export-csv");
    expect(app.count("id:data-block-compare")).toBe(1);
    expect(reads).toBe(3);
  });

  test("Print in the panel prints at the filter the reader chose", async () => {
    const calls: Call[] = [];
    const app = await launch({ calls });
    await app.press("id:show-report");
    await app.press("id:report-r1-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.press("id:a2ui-r1-T1-option-interim");
    await app.press("id:report-print");
    await app.waitFor("id:report-print-status");
    const printed = calls.find((call) => call.method === "shell.print")!;
    expect(printed.params.name).toBe(`${TEXT.title}.html`);
    expect(String(printed.params.html)).toContain("<strong>Report filters</strong> Period: Interim");
    expect(String(printed.params.html)).toContain(TEXT.interim);
  });

  test("the ↗ menu opens the read-only page in the browser, with no print dialog and no upload, and offers no share by default", async () => {
    const calls: Call[] = [];
    const app = await launch({ calls });
    await app.press("id:show-report");
    await app.press("id:report-r1-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.press("id:a2ui-r1-T1-option-interim");
    await app.press("id:report-share");
    await app.waitFor("id:report-share-browser");
    expect(app.count("id:report-share-link")).toBe(0);
    expect(app.count("id:report-share-phone")).toBe(0);
    await app.press("id:report-share-browser");
    await app.waitFor("text:Opened in your browser. Nothing was uploaded.");
    const opened = calls.find((call) => call.method === "shell.print")!;
    expect(opened.params.name).toBe(`${TEXT.title}.html`);
    const page = String(opened.params.html);
    expect(page).toContain(`<script>${VIEW_SCRIPT}</script>`);
    expect(page).toContain(`script-src '${VIEW_SCRIPT_HASH}'`);
    expect(page).not.toContain(PRINT_SCRIPT);
    expect(page).toContain(TEXT.interim);
    expect(calls.some((call) => call.method === "thread.share")).toBe(false);
  });

  test("a fork's share says what goes where and how big before Upload, and sends only after it", async () => {
    const calls: Call[] = [];
    const app = await launch({ calls, offer: { destination: "share.example", targets: ["link", "phone"] } });
    await app.press("id:show-report");
    await app.press("id:report-r1-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.press("id:report-share");
    await app.waitFor("id:report-share-link");
    await app.press("id:report-share-link");
    await app.waitFor("id:report-share-dialog");
    expect(app.shows("text:Share a read-only link?")).toBe(true);
    expect(calls.some((call) => call.method === "thread.share")).toBe(false);
    await app.press("id:report-share-cancel");
    expect(calls.some((call) => call.method === "thread.share")).toBe(false);
    await app.press("id:report-share");
    await app.press("id:report-share-link");
    await app.press("id:report-share-send");
    await app.waitFor("id:report-share-url");
    expect(app.shows("text:https://share.example/r/abc123")).toBe(true);
    const sent = calls.find((call) => call.method === "thread.share")!;
    expect(Object.keys(sent.params).sort()).toEqual(["botId", "html", "itemKey", "rev", "target", "title"]);
    expect(sent.params).toMatchObject({ itemKey: "r1", target: "link", title: TEXT.title, rev: READY.read.rev });
    expect(String(sent.params.html)).toContain(`<script>${VIEW_SCRIPT}</script>`);
    await app.press("id:report-share-done");
    await app.press("id:report-share");
    await app.press("id:report-share-phone");
    await app.waitFor("id:report-share-dialog");
    const kilobytes = Math.max(1, Math.round(utf8Length(String(sent.params.html)) / 1024));
    expect(app.shows(`text:This report, about ${kilobytes} KB, goes to share.example. The conversation, keys and other reports are not uploaded.`)).toBe(true);
    await app.press("id:report-share-send");
    await app.waitFor("id:report-share-qr");
    expect(app.shows("text:Scan with your phone’s camera to open this report.")).toBe(true);
  });

  test("naturalHeight sizes DataTable and finance cards/tables to content while keeping explicit chart heights (ADR-0090 D4)", () => {
    const widgetOf = (catalogId: string, component: string) => ({
      kind: "widget" as const,
      key: "w1" as const,
      rev: 1,
      component,
      surface: surfaceOf("w1", 1, [
        { id: "root", component: "Card", child: "body" },
        { id: "body", component, "@catalogId": catalogId },
      ]),
      actions: {},
      folded: false,
    });
    expect(naturalHeight(widgetOf(DATA_CATALOG_ID, DATA_TABLE_COMPONENT))).toBe("");
    for (const card of ["MetricCompare", "Shareholding", "MetricTable", "EventTimeline", "ChangeList", "KpiStrip", "ValuationSensitivity"]) {
      expect(naturalHeight(widgetOf(FINANCE_CATALOG_ID, card))).toBe("");
    }
    for (const chart of ["StatementChart", "PriceChart", "PriceTrend", "RelativeTrend", "FinancialTrend", "PeerComparison"]) {
      expect(naturalHeight(widgetOf(FINANCE_CATALOG_ID, chart))).toMatch(/^h-\d+$/);
    }
  });

  test("a transient shareOffer failure does not latch permanently, and a failed share stays in the dialog as an alert", async () => {
    const calls: Call[] = [];
    let offerCalls = 0;
    const app = await launch({
      calls,
      offer: () => {
        offerCalls += 1;
        if (offerCalls === 1) throw Object.assign(new Error("Host exited"), { code: "host_exited" });
        return { destination: "share.example", targets: ["link"] };
      },
      share: () => {
        throw new Error("upload rejected");
      },
    });
    await app.press("id:show-report");
    await app.press("id:report-r1-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.press("id:report-share");
    await app.waitFor("id:report-share-browser");
    expect(app.count("id:report-share-link")).toBe(0);
    // Close and reopen the report: ShareMenu retries the failed offer read instead of staying stuck at NONE.
    await app.press("id:widget-inspector-close");
    await app.press("id:report-r1-open");
    await app.waitFor("id:inspector >> id:widget-inspector-details");
    await app.press("id:report-share");
    await app.waitFor("id:report-share-link");
    await app.press("id:report-share-link");
    await app.waitFor("id:report-share-dialog");
    await app.press("id:report-share-send");
    await app.waitFor("id:report-share-error");
    expect(app.shows("text:Not shared: upload rejected")).toBe(true);
    expect(app.shows("id:report-share-dialog")).toBe(true);
  });

  test("a stale in-flight thread.shareOffer promise cannot clobber a newer reconnect offer", async () => {
    const originalCall = bridge.call;
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (offer: Offer) => void;
    let calls = 0;
    bridge.call = createBridge((method) => {
      if (method !== "thread.shareOffer") return Promise.resolve(null);
      calls += 1;
      if (calls === 1) {
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
      }
      return new Promise((resolve) => {
        resolveSecond = resolve;
      });
    }).call;

    try {
      resetShareOffer();
      expect(shareOffer()).toEqual({ destination: null, targets: [] });
      expect(calls).toBe(1);

      // Host reconnects while Request 1 is still pending, starting Request 2.
      resetShareOffer();
      expect(shareOffer()).toEqual({ destination: null, targets: [] });
      expect(calls).toBe(2);

      resolveSecond({ destination: "share.example", targets: ["link", "phone"] });
      await Promise.resolve();
      await Promise.resolve();
      expect(shareOffer()).toEqual({ destination: "share.example", targets: ["link", "phone"] });

      // Request 1 rejects late: the generation guard drops it without wiping Request 2's offer or state.
      rejectFirst(new Error("Host exited"));
      await Promise.resolve();
      await Promise.resolve();
      expect(shareOffer()).toEqual({ destination: "share.example", targets: ["link", "phone"] });
      expect(calls).toBe(2);
    } finally {
      bridge.call = originalCall;
      resetShareOffer();
    }
  });

  test("auto-save PDF uses default filters via Rust visibleWhen even while ReaderStateStore holds an active reader filter", () => {
    const botId = "pdf-parity-bot";
    const itemKey = READY.item.key;
    readerState.set(botId, itemKey, "T1", "interim");
    expect(filterSelection(readerState, botId, itemKey, content.components)).toEqual({ period: "interim" });
    expect(filterSelection(null, "", "", content.components)).toEqual({ period: "fy" });
    const readerVisible = selectVisibleIds(readerState, botId, itemKey, content.components);
    const defaultVisible = selectVisibleIds(null, "", "", content.components);
    expect(readerVisible).toContain("interim_note");
    expect(readerVisible).not.toContain("statement");
    expect(defaultVisible).toContain("statement");
    expect(defaultVisible).not.toContain("interim_note");

    const manual = readerReportDocument(botId, itemKey, content);
    expect(manual.html).toContain("<strong>Report filters</strong> Period: Interim");
    expect(manual.html).toContain(TEXT.interim);

    const autoPdf = reportPdfTarget(itemKey, READY.read);
    expect(autoPdf.kind).toBe("report_pdf");
    if (autoPdf.kind !== "report_pdf") throw new Error("expected report_pdf target");
    expect(autoPdf.html).toContain("<strong>Report filters</strong> Period: Full year");
    expect(autoPdf.html).not.toContain(TEXT.interim);
  });

  test("late rev-1 response arriving after rev-2 mounted is discarded and never overwrites rev-2", async () => {
    let resolveRev1!: (value: typeof READY.read) => void;
    let calls = 0;
    const rev2Text = "Rev 2 verified summary.";
    const rev2Surface = surfaceOf(
      "r1",
      2,
      REPORT_COMPONENTS.map((component) => (component.id === "reading" ? { ...component, text: rev2Text } : component)),
      { bindings: content.dataModel.bindings, status: content.dataModel.status },
    );
    const rev2Read = { ...REVISED.read, rev: 2, surface: rev2Surface };
    let app!: App;
    app = await launch({
      report: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<typeof READY.read>((resolve) => {
            resolveRev1 = resolve;
            // `press` waits until pending bridge calls settle; advance to rev 2 while rev 1 is still in flight.
            setTimeout(() => void app.press("id:report-surface-next-rev"), 20);
          });
        }
        // Rev 2 finishes first; settle the older rev-1 promise late so it would overwrite if not discarded.
        setTimeout(() => resolveRev1(READY.read), 20);
        return rev2Read;
      },
    });
    await app.press("id:show-report-surface-rev");
    await app.waitUntil(() => app.texts().some((line) => line.includes(rev2Text)));
    expect(calls).toBe(2);
    expect(app.texts().some((line) => line.includes(rev2Text))).toBe(true);
    expect(app.texts().some((line) => line.includes(TEXT.reading))).toBe(false);
  });

  test("switching locale across all three languages and priceConvention preserves the reader's active report filter", async () => {
    const app = await launch();
    await app.press("id:show-report-surface-rev");
    await app.waitFor("id:a2ui-r1-T1-option-interim");
    await app.press("id:a2ui-r1-T1-option-interim");
    await app.waitFor("id:a2ui-r1-interim_note");
    expect(app.shows("id:a2ui-r1-statement")).toBe(false);

    await app.press("id:locale-zh-hans");
    await app.waitFor("text:AI 解读");
    expect(app.shows("id:a2ui-r1-interim_note")).toBe(true);
    expect(app.shows("id:a2ui-r1-statement")).toBe(false);
    expect(app.accessibility("id:a2ui-r1-T1-option-interim")?.selected).toBe(true);

    await app.press("id:convention-red-up");
    await app.waitFor("id:a2ui-r1-interim_note");
    expect(app.shows("id:a2ui-r1-statement")).toBe(false);
    expect(app.accessibility("id:a2ui-r1-T1-option-interim")?.selected).toBe(true);

    await app.press("id:locale-zh-hant");
    await app.waitFor("text:AI 解讀");
    expect(app.shows("id:a2ui-r1-interim_note")).toBe(true);
    expect(app.shows("id:a2ui-r1-statement")).toBe(false);
    expect(app.accessibility("id:a2ui-r1-T1-option-interim")?.selected).toBe(true);

    await app.press("id:convention-green-up");
    await app.press("id:locale-en");
    await app.waitFor("text:AI interpretation");
    expect(app.shows("id:a2ui-r1-interim_note")).toBe(true);
    expect(app.shows("id:a2ui-r1-statement")).toBe(false);
    expect(app.accessibility("id:a2ui-r1-T1-option-interim")?.selected).toBe(true);
  });
});

describe("model text and links (ADR-053 D8)", () => {
  test("Markdown on paper keeps no HTML, images or links", () => {
    expect(escapeHtml(`<b a="x">&'`)).toBe("&lt;b a=&quot;x&quot;&gt;&amp;&#39;");
    expect(markdownHtml("<script>alert(1)</script>")).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    expect(markdownHtml("See [the filing](https://example.com) and ![chart](https://example.com/c.png).")).toBe("<p>See the filing and chart.</p>");
  });

  test("a link outside the allow-list is refused, and Markdown on screen opens nothing", async () => {
    const app = await launch();
    await app.press("id:show-links");
    await app.waitFor("id:a2ui-w40-c1-link");
    await app.press("id:a2ui-w40-c1-link");
    // gen-ui's model text has no links: the Markdown link stays literal text, with nothing to press.
    const literal = "text:See [the filing](https://evil.example/filing) for details.";
    expect(app.shows(literal)).toBe(true);
    await expect(app.press(literal)).rejects.toThrow(/no pressable view matches/);
    expect(app.shows("role:link[the filing]")).toBe(false);
    expect(app.openedUrls()).toEqual([]);
  });
});

describe("a chart that fails on screen (ADR-053 D7.8)", () => {
  test("a fin-ui chart that throws while it draws shows its Data table in its place", async () => {
    const app = await launch();
    await app.press("id:show-failing chart");
    await app.waitFor("id:a2ui-w2-f1-fallback");
    expect(app.shows("id:a2ui-w2-f1-fallback >> text:✕ This block could not be drawn.")).toBe(true);
    expect(app.count("id:a2ui-w2-f1-fallback >> role:table")).toBeGreaterThan(0);
    expect(app.shows("id:a2ui-w2-f1-fallback >> text:Revenue")).toBe(true);
  });
});

describe("a failed block (ADR-056 D4)", () => {
  test("Retry asks the Host to run the block again by its component id", async () => {
    const calls: Call[] = [];
    const app = await launch({ calls });
    await app.press("id:show-failed");
    await app.press("id:report-r2-open");
    await app.waitFor("id:block-failed-statement");
    await app.press("id:block-failed-statement >> role:button");
    await app.waitUntil(() => calls.some((call) => call.method === "thread.retryReportBlock"));
    expect(calls.find((call) => call.method === "thread.retryReportBlock")!.params).toEqual({ botId: "fixture", itemKey: "r2", componentId: "statement" });
  });
});

describe("the detail panel (#2702 D11)", () => {
  test("at 1100 pt Expand opens the inspector, and Close gives the focus back to Expand", async () => {
    const app = await launch({ width: 1100 });
    await app.press("id:show-connection");
    await app.press("id:widget-w17-expand");
    await app.waitFor("id:inspector >> role:table[Data connection]");
    expect(app.shows("id:widget-sheet-details")).toBe(false);
    await app.press("id:widget-inspector-close");
    await app.waitFor("id:inspector", { state: "gone" });
    await app.keyboard.press("enter");
    await app.waitFor("id:inspector >> role:table[Data connection]");
  });

  test("at 1099 pt Expand opens a Sheet, and Escape gives the focus back to Expand", async () => {
    const app = await launch({ width: 1099 });
    await app.press("id:show-connection");
    await app.press("id:widget-w17-expand");
    await app.waitFor("id:widget-sheet-details >> role:table[Data connection]");
    expect(app.shows("id:inspector")).toBe(false);
    await app.keyboard.press("escape");
    await app.waitFor("id:widget-sheet-details", { state: "gone" });
    await app.keyboard.press("enter");
    await app.waitFor("id:widget-sheet-details >> role:table[Data connection]");
  });
});

describe("a real NSH List (ADR-053 D2)", () => {
  test("a new rev keeps each card's height and the next row's Y, and keeps a reader's tab while the rev still has it", async () => {
    const app = await launch();
    await app.press("id:show-list");
    await app.waitFor("text:35% done");
    await app.press("id:a2ui-w30-c5-tab-1");
    await app.waitFor("text:Detail text, rev 1");
    const progress = app.layout("id:widget-w22");
    const tabs = app.layout("id:widget-w30");
    const next = app.layout("id:rev-next");
    await app.press("id:rev-2");
    await app.waitFor("text:60% done");
    // The reader's tab is still one of rev 2's tabs, so it stays.
    await app.waitFor("text:Detail text, rev 2");
    expect(app.accessibility("id:a2ui-w30-c5-tab-1")?.selected).toBe(true);
    expect(app.layout("id:widget-w22")?.height).toBe(progress!.height);
    expect(app.layout("id:widget-w30")?.height).toBe(tabs!.height);
    expect(app.layout("id:rev-next")?.y).toBe(next!.y);
    // Rev 3 has one tab: the reader's choice is gone, and the first tab shows.
    await app.press("id:rev-3");
    await app.waitFor("text:Overview text, rev 3");
    expect(app.layout("id:widget-w30")?.height).toBe(tabs!.height);
    expect(app.layout("id:rev-next")?.y).toBe(next!.y);
  });
});

describe("a choice in a recycled List row", () => {
  // gen-ui keeps a surface's `/ui` with the reader state of its item and rev, so the row's next mount reads it back.
  test("a choice in progress survives its row scrolling out of the List and back", async () => {
    const MONTHLY = "id:a2ui-w20-c1-option-monthly";
    // A scroll moves 10 pt per display frame; on the real clock each frame waits for wall time, and the macOS runner
    // took 28-33 s for these two scrolls. The manual clock advances frames without waiting.
    const app = await launch({ clock: {} });
    await app.press("id:show-choice list");
    await app.waitFor(MONTHLY);
    await app.press(MONTHLY);
    expect(app.accessibility(MONTHLY)?.selected).toBe(true);
    await app.scroll("id:choice-list", 4000);
    // The row is gone, not only scrolled away: the List let go of it.
    await app.waitFor("text:unmounted 1");
    await app.scroll("id:choice-list", -4000);
    await app.waitFor(MONTHLY);
    expect(app.accessibility(MONTHLY)?.selected).toBe(true);
  });

  test("acceptedActions locks Form submit at the same rev without remounting, and rev 2 resets /ui draft", async () => {
    const MONTHLY = "id:a2ui-w21-c1-option-monthly";
    const SUBMIT = "id:a2ui-w21-c2-submit";
    const app = await launch();
    await app.press("id:show-choice-projection");
    await app.waitFor(MONTHLY);
    await app.press(MONTHLY);
    expect(app.accessibility(MONTHLY)?.selected).toBe(true);
    expect(app.enabled(SUBMIT)).toBe(true);

    // Updating acceptedActions at the same rev locks Submit and keeps the selection intact.
    await app.press("id:accept-choice");
    await app.waitUntil(() => !app.enabled(SUBMIT));
    expect(app.accessibility(MONTHLY)?.selected).toBe(true);
    expect(app.shows("id:widget-w21-notice >> text:✓ Submitted")).toBe(true);

    // Advancing to rev 2 resets the /ui draft and re-enables Submit.
    await app.press("id:choice-rev-2");
    await app.waitUntil(() => app.enabled(SUBMIT));
    expect(app.accessibility(MONTHLY)?.selected).toBe(false);
  });
});

describe("keyboard and screen reader, in three languages", () => {
  for (const [locale, expand, data] of [
    ["en-US", "Expand Data connection", "Data"],
    ["zh-Hans-CN", "展开Data connection", "数据"],
    ["zh-Hant-TW", "展開Data connection", "資料"],
  ] as const) {
    test(`${locale}: the keyboard opens a widget's panel, every control is named, and Escape returns the focus`, async () => {
      const app = await launch({ width: 1024, locale });
      await app.press("id:show-connection");
      const button = app.accessibility("id:widget-w17-expand");
      expect(button?.role).toBe("button");
      expect(button?.name).toBe(expand);
      // A press gives no control the focus: Shift-Tab reaches the window's last stop, Expand.
      await app.keyboard.press("shift+tab");
      await app.keyboard.press("enter");
      await app.waitFor("id:widget-sheet-details >> role:table");
      const table = app.accessibility("id:widget-sheet-details >> role:table");
      expect(table?.name).toBe("Data connection");
      expect(app.accessibility("id:widget-sheet-details >> role:tab")?.name).toBe(data);
      await app.keyboard.press("escape");
      await app.waitFor("id:widget-sheet-details", { state: "gone" });
      await app.keyboard.press("enter");
      await app.waitFor("id:widget-sheet-details >> role:table");
    });
  }
});
