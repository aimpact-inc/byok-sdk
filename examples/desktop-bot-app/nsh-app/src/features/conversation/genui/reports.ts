import { effect, untracked } from "nsh";
import { filterSelection, selectVisibleIds, type FilterSelection } from "nsh-gen-ui/select";
import type { DrivePending, DriveSaveTarget } from "../../../../../src/bridge/domains/drive.ts";
import type { ReportSurfaceRead } from "../../../../../src/host/genui/wire.ts";
import { bridge } from "../../../bridge.ts";
import { appLocale, priceConventionOverride, t, tCount } from "../../../i18n.ts";
import { driveConnected, onedriveConnected, saveToDrive, saveToOneDrive, stateHintCount } from "../../../store.ts";
import { reportHeader, reportPrintHtml } from "./export.ts";
import { readerState } from "./renderer.tsx";
import { contentOf, type ReportShape, type SurfaceContent } from "./surface.ts";

/**
 * The last `thread.report` read of each report, by `(botId, itemKey)` at the rev it was asked for (ADR-056 D7): the
 * Report tab's renderer, the Data tab and print read one answer. A failed read is forgotten, so the next asks again.
 */
const reads = new Map<string, { readonly rev: number; readonly read: Promise<ReportSurfaceRead> }>();

export function readReport(botId: string, itemKey: string, rev: number): Promise<ReportSurfaceRead> {
  const key = JSON.stringify([botId, itemKey]);
  const cached = reads.get(key);
  if (cached !== undefined && cached.rev === rev) return cached.read;
  const read = bridge.call("thread.report", { botId, itemKey });
  reads.set(key, { rev, read });
  read.then(
    (report) => {
      // Do not pin a stale Host revision under a newer requested rev so a retry can refetch.
      if (report.rev < rev && reads.get(key)?.read === read) reads.delete(key);
    },
    () => {
      if (reads.get(key)?.read === read) reads.delete(key);
    },
  );
  return read;
}

/** What the card and the Library show of a report, from its summary envelope alone (ADR-056 D8). */
export interface ReportCardModel {
  /** `unavailable`: the Host placed the report but cannot restore it (envelope `null`); it cannot be opened. */
  readonly state: "ready" | "unavailable";
  readonly title: string;
  /** The report's layout and the codes of its subjects: `Report · HBLH`. */
  readonly subtitle: string;
  /** Each count with its symbol, as shown. */
  readonly counts: string;
  /** The same counts in words, as a screen reader reads them. */
  readonly countsLabel: string;
  readonly asOf: string;
  readonly hint: string;
}

export function reportCard(item: ReportShape): ReportCardModel {
  const title = item.title === "" ? t("report.untitled") : item.title;
  const envelope = item.envelope;
  if (envelope === null) return { state: "unavailable", title, subtitle: "", counts: "", countsLabel: "", asOf: "", hint: "" };
  const notLoaded = envelope.blockCount - envelope.readyBlockCount;
  const counts = [
    ["▤", tCount("report.count.blocks", envelope.blockCount)],
    ["✓", tCount("report.count.ready", envelope.readyBlockCount)],
    ...(notLoaded > 0 ? [["○", tCount("report.count.notLoaded", notLoaded)]] : []),
  ] as const;
  return {
    state: "ready",
    title,
    subtitle: [t(`report.layout.${item.layout}`), ...item.subjects].join(" · "),
    counts: counts.map(([symbol, text]) => `${symbol} ${text}`).join(" · "),
    countsLabel: counts.map(([, text]) => text).join(", "),
    asOf: envelope.asOf === null ? "" : t("report.dataAsOf", { date: envelope.asOf }),
    hint: notLoaded > 0 || envelope.degradedBlockCount > 0 ? t("report.notice.notLoaded") : "",
  };
}

/** The filter values the reader chose in this report, computed synchronously by Rust `gen-ui-nsh`. */
export const readerSelection = (botId: string, itemKey: string, content: SurfaceContent): FilterSelection =>
  filterSelection(readerState, botId, itemKey, content.components);

/** The print document of a report at `selection`, in the reader's language and price convention. */
export function reportDocument(
  content: SurfaceContent,
  selection: FilterSelection,
  visible?: ReadonlySet<string>,
  mode: "print" | "view" = "print",
): { title: string; html: string } {
  const header = reportHeader(content);
  const convention = priceConventionOverride();
  return {
    title: header.title,
    html: reportPrintHtml(header, content, selection, {
      locale: appLocale(),
      mode,
      ...(convention === undefined ? {} : { convention }),
      ...(visible === undefined ? {} : { visible }),
    }),
  };
}

/**
 * The report at the reader's current `ReaderStateStore` filter, using Rust `filterSelection` + `selectVisibleIds`: the
 * print document, or (`view`) the read-only page that 在浏览器里看 opens and a share sends (ADR-0090 D7).
 */
export function readerReportDocument(
  botId: string,
  itemKey: string,
  content: SurfaceContent,
  mode: "print" | "view" = "print",
): { title: string; html: string } {
  const selection = filterSelection(readerState, botId, itemKey, content.components);
  const visible = new Set(selectVisibleIds(readerState, botId, itemKey, content.components));
  return reportDocument(content, selection, visible, mode);
}

/** A report as its print document at its default filters: what a Bot's switch saves to Drive/OneDrive by itself. */
export function reportPdfTarget(key: string, read: ReportSurfaceRead): DriveSaveTarget {
  const content = contentOf(read.surface);
  if (content === null) throw new Error(`Report ${key} needs a newer version of the app to print`);
  const selection = filterSelection(null, "", "", content.components);
  const visible = new Set(selectVisibleIds(null, "", "", content.components));
  const document = reportDocument(content, selection, visible);
  return { kind: "report_pdf", key, rev: read.rev, title: document.title, html: document.html };
}

/**
 * A Bot's Google Drive or OneDrive switch (owner 2026-12-11, ADR-0087): on, each report it makes is saved there as a PDF
 * by itself, and saved again into the same file when it changes. Only the renderer builds the print document, so the app
 * saves what the Host lists as pending (`drive.pending`, `onedrive.pending`) while that service is connected, re-reading
 * the list on every Host state hint. A report that fails to save is left until the app starts again, so a broken one is
 * not retried on every hint.
 */
export interface ReportAutoSaveDeps {
  /** The service's name in the console when a save fails. */
  readonly service: string;
  readonly tick: () => number;
  readonly connected: () => boolean;
  readonly pending: () => Promise<readonly DrivePending[]>;
  readonly saveReport: (botId: string, key: string) => Promise<unknown>;
}

const readStored = (botId: string, key: string) => bridge.call("thread.report", { botId, itemKey: key });

/** Google Drive's auto-save. */
export const DRIVE_AUTO_SAVE: ReportAutoSaveDeps = {
  service: "Google Drive",
  tick: stateHintCount,
  connected: driveConnected,
  pending: () => bridge.call("drive.pending", undefined),
  saveReport: async (botId, key) => void await saveToDrive(botId, reportPdfTarget(key, await readStored(botId, key))),
};

/** OneDrive's auto-save. */
export const ONEDRIVE_AUTO_SAVE: ReportAutoSaveDeps = {
  service: "OneDrive",
  tick: stateHintCount,
  connected: onedriveConnected,
  pending: () => bridge.call("onedrive.pending", undefined),
  saveReport: async (botId, key) => void await saveToOneDrive(botId, reportPdfTarget(key, await readStored(botId, key))),
};

export function autoSaveReports(deps: ReportAutoSaveDeps): void {
  let running = false;
  let rerun = false;
  const failed = new Set<string>();
  const run = async () => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        if (!untracked(deps.connected)) break;
        let pending: readonly DrivePending[];
        try {
          pending = await deps.pending();
        } catch (error) {
          console.error(`Reading the reports to save to ${deps.service} failed:`, error);
          continue;
        }
        for (const report of pending) {
          const id = `${report.botId}/${report.key}`;
          if (failed.has(id)) continue;
          try {
            await deps.saveReport(report.botId, report.key);
          } catch (error) {
            failed.add(id);
            console.error(`Saving report ${id} to ${deps.service} failed:`, error);
          }
        }
      } while (rerun);
    } finally {
      running = false;
    }
  };
  effect(() => {
    deps.tick();
    if (deps.connected()) untracked(() => void run());
  });
}
