import { visibleIds, type FilterSelection, type SelectComponent } from "nsh-gen-ui/select";
import brand from "../../../../../brand.config.ts";
import type { RoleLocale } from "../../../../../src/host/conversation/catalog.ts";
import { t } from "../../../i18n.ts";
import { AI_NARRATIVE_PRINT_CSS } from "../../../components/index.ts";
import type { PriceConvention } from "../../../components/price.ts";
import { paperTokensCss } from "../../../ui/index.ts";
import { blockTitle, dataBlocks, type DataBlock, type DataCell, type DataTableModel } from "./data.ts";
import { dataTableAsOfDate, isDataTableComponent } from "./data-catalog.tsx";
import { findGenUiDomainPlugin, type GenUiDomainPrintFigure } from "./domain-plugin.ts";
import { childIds, type SurfaceContent } from "./surface.ts";

/** A file name from the report title, for its CSV or its print document: the characters a file system refuses become `-`, at most 80 of them. */
export function reportFileName(title: string, extension: "csv" | "html"): string {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").replace(/^[.\s]+|[.\s]+$/g, "").slice(0, 80);
  return `${base === "" ? "report" : base}.${extension}`;
}

/**
 * A report's Data tab as one CSV file (ADR-056 D17, #3216): each block's tables in reading order, hidden blocks
 * included, each table its title row, its header and its rows (plus optional empty-state and provenance metadata rows
 * for Host-bound generic tables), with a blank line between tables. A block without tables is one row that says why.
 * A cell that shows one verified figure holds its unscaled number, so a spreadsheet can compute with it; any other
 * cell holds the text the Data tab shows. RFC 4180 quoting and CRLF line ends, with a byte order mark so that Excel
 * reads it as UTF-8.
 */
export function reportCsv(title: string, blocks: readonly DataBlock[]): string {
  const records: (readonly string[])[] = [[safe(title)]];
  for (const block of blocks) {
    records.push([]);
    if (!("tables" in block)) {
      records.push([safe(block.title), safe(block.reason)]);
      continue;
    }
    block.tables.forEach((table, index) => {
      if (index > 0) records.push([]);
      records.push(...tableRecords(table));
    });
  }
  return "﻿" + records.map((record) => record.map(field).join(",")).join("\r\n") + "\r\n";
}

function tableRecords(table: DataTableModel): (readonly string[])[] {
  const rows: (readonly string[])[] = [
    [safe(table.title)],
    table.header.map((cell) => safe(cell.text)),
    ...table.rows.map((row) => row.map(cellField)),
  ];
  if (table.rows.length === 0 && table.emptyMessage !== undefined && table.emptyMessage !== "") {
    rows.push([safe(table.emptyMessage)]);
  }
  if (table.provenance !== undefined && table.provenance !== "") {
    rows.push([safe(table.provenance)]);
  }
  return rows;
}

/** A number as JavaScript prints it in full, which every spreadsheet reads: no grouping, a dot for decimals. */
const cellField = (cell: DataCell) => (cell.value === undefined ? safe(cell.text) : String(cell.value));

/**
 * Text that a spreadsheet would run as a formula starts with an apostrophe instead (OWASP CSV injection): a model or a
 * data tool writes these texts, and opening the file must not run them. A number field is never text.
 */
const safe = (text: string) => (/^[=+\-@\t\r]/.test(text) ? `'${text}` : text);

/** A field is quoted when it holds a comma, a quote or a line break, and a quote inside is doubled (RFC 4180). */
const field = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text as HTML text or attribute value: nothing a model writes becomes markup. */
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);

/** What the print document shows above the report: its title and report-level Data as of. */
export interface PrintHeader {
  readonly title: string;
  /** The report-level "Data as of" line, or blank. */
  readonly asOf: string;
}

/**
 * The one script of the print document: it opens the browser's print dialog once the page has loaded, and the
 * screen-only Print button opens it again. The document's Content-Security-Policy allows only this script, by its hash.
 */
export const PRINT_SCRIPT =
  'addEventListener("load",()=>{document.getElementById("print").addEventListener("click",()=>print());print()});';

/** `sha256-` of `PRINT_SCRIPT` in base64; `genui.test.tsx` computes it again, so the two cannot drift. */
export const PRINT_SCRIPT_HASH = "sha256-xP95DFigFMw2VNxhwGhNsbPCBegBd1jig1xe76yZ8tY=";

/**
 * The one script of the read-only page (ADR-0090 D7: 在浏览器里看, a shared link): the same page without the print dialog
 * on load; its Print button still opens it.
 */
export const VIEW_SCRIPT = 'addEventListener("load",()=>{document.getElementById("print").addEventListener("click",()=>print())});';

/** `sha256-` of `VIEW_SCRIPT` in base64; `genui.test.tsx` computes it again. */
export const VIEW_SCRIPT_HASH = "sha256-n4mtf4lWKFs1TM3H/IZD1kGLiaIctXwuOq0bE4+lgME=";

export interface PrintOptions {
  readonly locale: RoleLocale;
  /** `print` (default) opens the print dialog on load; `view` is the read-only page to read or share (ADR-0090 D7). */
  readonly mode?: "print" | "view";
  readonly convention?: PriceConvention;
  /** Precomputed visible component IDs from Rust `selectVisibleIds`; defaults to Rust `visibleIds(components, selection)`. */
  readonly visible?: ReadonlySet<string>;
  /** Optional override of a domain block's drawing (`GenUiDomainUiPlugin.printFigure`); throws when it fails to draw. */
  readonly figure?: (component: SelectComponent, content: SurfaceContent, label: string) => GenUiDomainPrintFigure | undefined;
}

/** A Host-bound block's data date, from `DataTable` or a registered optional domain plugin. */
function asOfDate(component: SelectComponent, content: SurfaceContent): string | undefined {
  if (content.dataModel.status[component.id] === "failed") return undefined;
  if (isDataTableComponent(component)) return dataTableAsOfDate(component, content);
  return findGenUiDomainPlugin(component)?.asOfDate(component, content);
}

const blockAsOf = (component: SelectComponent, content: SurfaceContent): string => {
  const date = asOfDate(component, content);
  return date === undefined ? "" : t("report.dataAsOf", { date });
};

/** A report's header from its surface: the root `Card`'s title, and its earliest block data date as "Data as of". */
export function reportHeader(content: SurfaceContent): PrintHeader {
  const root = content.components.find((component) => component.id === "root");
  const title = typeof root?.title === "string" && root.title !== "" ? root.title : t("report.untitled");
  const earliest = content.components.flatMap((component) => asOfDate(component, content) ?? []).sort()[0];
  return { title, asOf: earliest === undefined ? "" : t("report.dataAsOf", { date: earliest }) };
}

/**
 * A report as one self-contained HTML document to print (ADR-056 D18, #3216): what the Report tab shows at the
 * reader's current filters, which the document names; every tab of a `Tabs` is printed under its title, since paper
 * cannot switch tabs. Works identically for non-finance `DataTable` reports (zero `fin-ui`) and optional domain
 * plugins, whose blocks print as their static drawing (`printFigure`). Model text is escaped, Markdown keeps no HTML, images or links (ADR-053 D8), and the policy lets the page
 * load nothing and run only `PRINT_SCRIPT` (or `VIEW_SCRIPT` for the read-only page).
 */
export function reportPrintHtml(header: PrintHeader, content: SurfaceContent, selection: FilterSelection, options: PrintOptions): string {
  const byId = new Map(content.components.map((component) => [component.id, component]));
  const visible = options.visible ?? visibleIds(content.components, selection);
  const blocks = new Map(dataBlocks(content, options.locale).map((block) => [block.componentId, block]));
  const node = (id: string): string => {
    const component = byId.get(id);
    return component === undefined || !visible.has(id) ? "" : print(component);
  };
  const children = (component: SelectComponent) => childIds(component).map(node).join("");
  const title = (id: string) => {
    const component = byId.get(id);
    return component === undefined ? [] : [blockTitle(component, options.locale)];
  };
  const print = (component: SelectComponent): string => {
    const text = (prop: string) => (typeof component[prop] === "string" ? (component[prop] as string) : "");
    if (isDataTableComponent(component)) return dataTableBlock(component);
    const plugin = findGenUiDomainPlugin(component);
    if (plugin !== undefined) return domainBlock(component, plugin);
    switch (component.component) {
      case "Card":
        return component.id === "root"
          ? children(component)
          : `<section>${text("title") ? `<h2>${escapeHtml(text("title"))}</h2>` : ""}${children(component)}</section>`;
      case "Column":
      case "Row":
      case "List":
        return `<div class="stack">${children(component)}</div>`;
      case "Tabs":
        return (Array.isArray(component.tabs) ? (component.tabs as { title?: unknown; child?: unknown }[]) : [])
          .map((tab) => `<div class="panel"><h3>${escapeHtml(typeof tab.title === "string" ? tab.title : "")}</h3>${typeof tab.child === "string" ? node(tab.child) : ""}</div>`)
          .join("");
      case "Text":
        return markdownHtml(text("text"));
      case "Narrative":
      case "Callout": {
        const heading = text("title") ? `<h4>${escapeHtml(text("title"))}</h4>` : "";
        const cited = Array.isArray(component.citations) ? (component.citations as unknown[]).filter((id): id is string => typeof id === "string").flatMap(title) : [];
        return narrative(heading + markdownHtml(text("text")), cited);
      }
      case "FilterBar":
        return filterLine(component, selection);
      case "Table":
      case "KeyValue":
      case "MetricTile": {
        const block = blocks.get(component.id);
        return block !== undefined && "tables" in block ? `<div class="block">${block.tables.map(table).join("")}</div>` : "";
      }
      case "Badge":
      case "Status":
      case "Progress":
        return `<p class="muted">${escapeHtml(text("label"))}</p>`;
      case "Link":
        return `<p>${escapeHtml(text("label"))}</p>`;
      case "UpgradeRequired":
        return `<p class="muted">${escapeHtml(t("report.upgrade.block", { app: brand.productName }))}</p>`;
      default:
        return "";
    }
  };
  const dataTableBlock = (component: SelectComponent): string => {
    const block = blocks.get(component.id);
    const label = block?.title ?? blockTitle(component, options.locale);
    const heading = `<h4>${escapeHtml(label)}</h4>`;
    if (block === undefined || !("tables" in block)) {
      return `<div class="block">${heading}<p class="muted">✕ ${escapeHtml(block?.reason ?? t("report.block.unavailable"))}</p></div>`;
    }
    const asOf = blockAsOf(component, content);
    const hasProvenance = block.tables.some((entry) => entry.provenance !== undefined && entry.provenance !== "");
    return `<div class="block">${heading}${block.tables.map(table).join("")}${!hasProvenance && asOf ? `<p class="muted small">${escapeHtml(asOf)}</p>` : ""}</div>`;
  };
  const domainBlock = (component: SelectComponent, plugin: NonNullable<ReturnType<typeof findGenUiDomainPlugin>>): string => {
    const block = blocks.get(component.id);
    const label = blockTitle(component, options.locale);
    const heading = `<h4>${escapeHtml(label)}</h4>`;
    if (block === undefined || !("tables" in block)) {
      return `<div class="block">${heading}<p class="muted">✕ ${escapeHtml(block?.reason ?? t("report.block.unavailable"))}</p></div>`;
    }
    let figure: GenUiDomainPrintFigure | undefined;
    try {
      figure = options.figure !== undefined
        ? options.figure(component, content, label)
        : plugin.printFigure?.(component, content, {
            locale: options.locale,
            ...(options.convention === undefined ? {} : { convention: options.convention }),
            label,
          });
    } catch {
      figure = undefined;
    }
    const drawn = figure !== undefined && figure.svg !== "";
    const svg = drawn ? `<div class="chart">${figure!.svg}</div>` : "";
    const tables = drawn && !figure!.tables ? "" : block.tables.map(table).join("");
    const asOf = blockAsOf(component, content);
    return `<div class="block">${heading}${svg}${tables}${asOf ? `<p class="muted small">${escapeHtml(asOf)}</p>` : ""}</div>`;
  };
  const root = byId.get("root");
  const view = options.mode === "view";
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(options.locale)}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src '${view ? VIEW_SCRIPT_HASH : PRINT_SCRIPT_HASH}'">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(header.title)}</title><style>${PRINT_CSS}</style></head><body>`,
    `<div class="toolbar"><button id="print" type="button">${escapeHtml(t("report.print"))}</button></div>`,
    `<header><h1>${escapeHtml(header.title)}</h1>`,
    header.asOf !== "" ? `<p class="muted">${escapeHtml(header.asOf)}</p>` : "",
    "</header><main>",
    root === undefined || !visible.has("root") ? "" : print(root),
    `</main><footer>${escapeHtml(t(view ? "report.viewedFrom" : "report.printedFrom", { app: brand.productName }))}</footer>`,
    `<script>${view ? VIEW_SCRIPT : PRINT_SCRIPT}</script></body></html>`,
  ].join("");
}

/** Model-written text, set apart and labelled as on screen (ADR-056 D8 invariant 1), with the titles it cites. */
function narrative(body: string, sources: readonly string[]): string {
  const cited = sources.length > 0 ? `<p class="sources">${escapeHtml(t("report.sources", { blocks: sources.join(t("report.listSeparator")) }))}</p>` : "";
  return `<aside class="ai"><p class="ai-label"><span class="ai-mark">✦</span> ${escapeHtml(t("report.aiLabel"))}</p>${body}${cited}</aside>`;
}

/** A filter at the value this print shows, so the paper says what it leaves out. */
function filterLine(component: SelectComponent, selection: FilterSelection): string {
  const filterId = typeof component.filterId === "string" ? component.filterId : "";
  const options = Array.isArray(component.options) ? (component.options as { value?: unknown; label?: unknown }[]) : [];
  const value = Object.hasOwn(selection, filterId) ? selection[filterId] : undefined;
  const chosen = options.find((option) => option.value === value);
  const label = typeof chosen?.label === "string" ? chosen.label : (value ?? "");
  const name = typeof component.label === "string" ? component.label : filterId;
  return `<p class="filters"><strong>${escapeHtml(t("report.filters"))}</strong> ${escapeHtml(`${name}: ${label}`)}</p>`;
}

const cellHtml = (tag: "th" | "td", cell: DataCell) => `<${tag}${cell.numeric ? ' class="num"' : ""}>${escapeHtml(cell.text)}</${tag}>`;

function table(model: DataTableModel): string {
  const parts = [
    "<table>",
    model.title === "" ? "" : `<caption>${escapeHtml(model.title)}</caption>`,
    `<thead><tr>${model.header.map((cell) => cellHtml("th", cell)).join("")}</tr></thead>`,
    `<tbody>${model.rows.map((row) => `<tr>${row.map((cell) => cellHtml("td", cell)).join("")}</tr>`).join("")}</tbody>`,
    "</table>",
  ];
  if (model.rows.length === 0 && model.emptyMessage !== undefined && model.emptyMessage !== "") {
    parts.push(`<p class="muted small">${escapeHtml(model.emptyMessage)}</p>`);
  }
  if (model.provenance !== undefined && model.provenance !== "") {
    parts.push(`<p class="muted small">${escapeHtml(model.provenance)}</p>`);
  }
  return parts.join("");
}

/**
 * The model's Markdown as HTML on paper, with the limits gen-ui's text parser keeps on screen (ADR-053 D8 `text`): no
 * HTML (it shows as text), no images (their alt text stays) and no links (their text stays). Paragraphs, headings,
 * lists, quotes, tables, code, bold and italic.
 */
export function markdownHtml(markdown: string): string {
  const blocks: string[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let at = 0;
  const take = (test: (line: string) => boolean): string[] => {
    const taken: string[] = [];
    while (at < lines.length && test(lines[at]!)) taken.push(lines[at++]!);
    return taken;
  };
  while (at < lines.length) {
    const line = lines[at]!;
    if (line.trim() === "") {
      at++;
    } else if (/^\s*```/.test(line)) {
      at++;
      const code = take((each) => !/^\s*```/.test(each));
      at++;
      blocks.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
    } else if (/^#{1,6}\s/.test(line)) {
      at++;
      blocks.push(`<p class="md-heading">${inline(line.replace(/^#{1,6}\s+/, "").replace(/\s+#+\s*$/, ""))}</p>`);
    } else if (/^\s*[-*+]\s/.test(line)) {
      const items = take((each) => /^\s*[-*+]\s/.test(each));
      blocks.push(`<ul>${items.map((item) => `<li>${inline(item.replace(/^\s*[-*+]\s+/, ""))}</li>`).join("")}</ul>`);
    } else if (/^\s*\d+[.)]\s/.test(line)) {
      const items = take((each) => /^\s*\d+[.)]\s/.test(each));
      blocks.push(`<ol>${items.map((item) => `<li>${inline(item.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`);
    } else if (/^\s*>/.test(line)) {
      const quoted = take((each) => /^\s*>/.test(each)).map((each) => each.replace(/^\s*>\s?/, ""));
      blocks.push(`<blockquote>${markdownHtml(quoted.join("\n"))}</blockquote>`);
    } else if (/^\s*\|/.test(line)) {
      blocks.push(markdownTable(take((each) => /^\s*\|/.test(each))));
    } else {
      const paragraph = take((each) => each.trim() !== "" && !/^(\s*([-*+>|]|\d+[.)])\s|#{1,6}\s|\s*```)/.test(each));
      blocks.push(`<p>${(paragraph.length > 0 ? paragraph : [lines[at++]!]).map(inline).join("<br>")}</p>`);
    }
  }
  return blocks.join("");
}

function markdownTable(rows: readonly string[]): string {
  const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => inline(cell.trim()));
  const body = rows.filter((row) => !/^\s*\|?\s*:?-{2,}/.test(row));
  const [head, ...rest] = body;
  if (head === undefined) return "";
  return `<table><thead><tr>${cells(head).map((cell) => `<th>${cell}</th>`).join("")}</tr></thead><tbody>${rest
    .map((row) => `<tr>${cells(row).map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table>`;
}

/** Inline Markdown on escaped text: code spans first, so that what they hold stays literal. */
function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part, index) =>
      index % 2 === 1
        ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
        : escapeHtml(part)
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
            .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "<strong>$2</strong>")
            .replace(/(^|[^*\w])\*(?=\S)(.+?)(?<=\S)\*(?!\*)/g, "$1<em>$2</em>"),
    )
    .join("");
}

/** A report on paper, A4 or Letter: the theme's light tokens (`paperTokensCss`), whatever the app's theme. */
const PRINT_CSS = [
  paperTokensCss(),
  AI_NARRATIVE_PRINT_CSS,
  "*{box-sizing:border-box}",
  'body{margin:0 auto;max-width:760px;padding:32px 24px;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Noto Sans CJK SC",sans-serif;color:var(--foreground);background:var(--background)}',
  "h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 4px;padding-top:12px;border-top:1px solid var(--border)}",
  "section:first-child>h2{border-top:0;padding-top:0}h3{font-size:14px;margin:16px 0 6px}h4{font-size:13px;margin:0 0 6px}",
  "h1,h2,h3,h4{break-after:avoid}p{margin:0 0 6px}.muted{color:var(--muted-foreground)}.small{font-size:11px}header{margin-bottom:16px}",
  ".filters{font-size:12px;margin:0 0 12px}.block{margin:12px 0}.stack>*+*{margin-top:12px}",
  ".ai .sources{font-size:11px;margin:6px 0 0}.md-heading{font-weight:600}",
  ".ai ul,.ai ol{margin:0 0 6px;padding-left:20px}blockquote{margin:0 0 6px;padding-left:10px;border-left:2px solid var(--border)}",
  "code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}pre{white-space:pre-wrap;margin:0 0 6px}",
  "table{width:100%;border-collapse:collapse;margin:0 0 8px;font-size:12px;font-variant-numeric:tabular-nums;break-inside:auto}",
  "caption{text-align:left;color:var(--muted-foreground);font-size:11px;padding:0 0 4px}th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--border);vertical-align:top}",
  "th{color:var(--muted-foreground);font-weight:500}.num{text-align:right;white-space:nowrap}tr{break-inside:avoid}thead{display:table-header-group}",
  "footer{margin-top:24px;padding-top:8px;border-top:1px solid var(--border);color:var(--muted-foreground);font-size:11px}",
  ".chart{margin:0 0 8px;break-inside:avoid}.chart svg[role=img]{display:block;width:100%;height:auto;overflow:visible}",
  ".toolbar{display:flex;justify-content:flex-end;margin-bottom:8px}",
  "button{font:inherit;font-weight:500;padding:6px 12px;border:1px solid var(--border);border-radius:8px;background:var(--background);color:var(--foreground);cursor:pointer}",
  "@page{margin:16mm}@media print{body{max-width:none;padding:0}.toolbar{display:none}}",
].join("");
