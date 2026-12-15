import { cleanup, resource, Scroll, signal, Text, View, type JSX } from "nsh";
import { GenUiSurface } from "nsh-gen-ui";
import brand from "../../../../../brand.config.ts";
import type { ReportSurfaceRead } from "../../../../../src/host/genui/wire.ts";
import { appLocale, formatNumber, priceConventionOverride, t } from "../../../i18n.ts";
import {
  BOARD_MAX,
  closeWidgetDetail,
  isPinned,
  noteWidgetDetailFocus,
  pinReport,
  unpinReport,
  printReport,
  retryReportBlock,
  saveFile,
  setWidgetDetailTab,
  shareReport,
  widgetDetail,
  widgetDetailInInspector,
  type DetailItem,
} from "../../../store.ts";
import { Button, Icon, Sheet, SheetContent, SheetHeader, SheetTitle, Spinner, Tabs, TabsList, TabsTrigger, Tooltip } from "../../../ui/index.ts";
import { dataBlocks, type DataBlock } from "./data.ts";
import { DataView } from "./DataView.tsx";
import { reportCsv, reportFileName } from "./export.ts";
import {
  catalogRegistry,
  logSurfaceDiagnostic,
  openSurfaceLink,
  readerState,
  renderSurfaceFallback,
  standardStrings,
  UpgradeRequired,
} from "./renderer.tsx";
import { readerReportDocument, readReport, reportCard } from "./reports.ts";
import { SaveMenu, type SaveService } from "./SaveMenu.tsx";
import { ShareMenu } from "./ShareMenu.tsx";
import {
  contentOf,
  panelTabs,
  surfaceMessageOf,
  upgradeRequiredOf,
  type PanelTab,
  type ReportShape,
  type SurfaceContent,
  type WidgetShape,
} from "./surface.ts";
import { WidgetSurface, widgetTitle } from "./WidgetCard.tsx";
import { BriefDetails } from "./Brief.tsx";

const TAB_LABELS: Readonly<Record<PanelTab, string>> = { chart: "widget.chart", data: "widget.data", report: "report.tab.report" };

/** The report's tabs (ADR-056 D8). */
export const REPORT_TABS: readonly PanelTab[] = ["report", "data"];

/** The Data tab of a surface: each block's tables in reading order, hidden blocks too, or why a block has none. */
function DataTab(props: { blocks: () => readonly DataBlock[] }) {
  return (
    <View class="gap-4">
      <If when={props.blocks().length > 0} else={<Text class="text-sm text-muted-foreground">{t("widget.noData")}</Text>}>
        <Each of={props.blocks()} key={(block) => block.componentId}>
          {(block) => (
            <View testID={`data-block-${block().componentId}`} class="gap-1">
              <If
                when={"tables" in block() ? (block() as Extract<DataBlock, { tables: unknown }>) : null}
                else={<Text class="text-sm text-muted-foreground">{`${block().title}: ✕ ${(block() as Extract<DataBlock, { reason: string }>).reason}`}</Text>}
              >
                {(ready) => <DataView tables={() => ready().tables} />}
              </If>
            </View>
          )}
        </Each>
      </If>
    </View>
  );
}

function PanelTabs(props: { tabs: readonly PanelTab[]; tab: PanelTab; label: string; onTabChange: (tab: PanelTab) => void }) {
  return (
    <Tabs value={props.tab} onValueChange={(value) => props.onTabChange(value as PanelTab)}>
      <TabsList accessibilityLabel={props.label}>
        <Each of={props.tabs} key={(tab) => tab}>
          {(tab) => <TabsTrigger value={tab()}>{t(TAB_LABELS[tab()])}</TabsTrigger>}
        </Each>
      </TabsList>
    </Tabs>
  );
}

/**
 * A widget's detail panel: its title, a finance widget's chart (the surface again, in the panel's own renderer), and its
 * Data tables. A chart that fails to draw shows its tables in its place.
 */
export function WidgetDetails(props: { testID: string; botId: string; item: WidgetShape; tab: PanelTab; onTabChange: (tab: PanelTab) => void; trailing?: JSX.Element }) {
  const tabs = () => panelTabs(props.item);
  const tab = () => (tabs().includes(props.tab) ? props.tab : tabs()[0]!);
  const content = () => contentOf(props.item.surface);
  return (
    <View testID={props.testID} class="flex-1 gap-3">
      <View class="flex-row items-start gap-1">
        <View class="flex-1 min-w-0">
          <Text role="header" accessibilityLevel={3} class="text-base font-semibold text-foreground">
            {widgetTitle(props.item)}
          </Text>
        </View>
        {props.trailing}
      </View>
      <PanelTabs tabs={tabs()} tab={tab()} label={t("widget.panel")} onTabChange={props.onTabChange} />
      <Scroll class="flex-1" contentClass="gap-4">
        <If
          when={tab() === "chart"}
          else={<DataTab blocks={() => (content() === null ? [] : dataBlocks(content()!, appLocale()))} />}
        >
          <If
            when={props.item.surface !== null}
            else={<Text testID={`${props.testID}-unavailable`} class="text-sm text-muted-foreground">{t("widget.unavailable")}</Text>}
          >
            {/* The chart tab draws no action: only chart-bearing Host-bound domain widgets expose it, and they send none. */}
            <WidgetSurface botId={props.botId} item={() => props.item} testID={`${props.testID}-surface`} />
          </If>
        </If>
      </Scroll>
    </View>
  );
}

/** The result of the last export of the open report: where its file was written, or why it was not. */
type ExportResult = { readonly path: string } | { readonly error: string };

const exportText = (result: ExportResult) =>
  "path" in result ? t("report.exportedTo", { path: result.path }) : t("report.exportFailed", { reason: result.error });

const printText = (result: ExportResult) =>
  "path" in result ? t("report.printOpened") : t("report.printFailed", { reason: result.error });

const browserText = (result: ExportResult) =>
  "path" in result ? t("share.browserOpened") : t("share.browserFailed", { reason: result.error });

/** Runs one export at a time and keeps its result: `run` gives the written file, or null when the reader cancelled. */
function exporter(run: () => Promise<{ path: string } | null>) {
  const result = signal<ExportResult | null>(null);
  const running = signal(false);
  const start = async () => {
    running.set(true);
    try {
      result.set(await run());
    } catch (error) {
      result.set({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      running.set(false);
    }
  };
  return { result, running, start };
}

/**
 * The header's actions for the shown tab, as icons: Print (the Report tab, ADR-056 D18: the print document in the
 * default browser at the filters the reader set now) or Export CSV (the Data tab: every block), then 存到… (Google Drive,
 * OneDrive, Notion, 飞书, 钉钉; #3062), then on the Report tab the ↗ menu (ADR-0090 D7: 在浏览器里看, and a fork's share). What an action did, or why it failed, shows under the header row's end.
 */
function ReportActions(props: { botId: string; itemKey: string; read: ReportSurfaceRead; content: SurfaceContent; tab: PanelTab }) {
  const document = () => readerReportDocument(props.botId, props.itemKey, props.content);
  const csv = () => reportCsv(document().title, dataBlocks(props.content, appLocale()));
  const printing = exporter(() => printReport(reportFileName(document().title, "html"), document().html));
  const page = () => readerReportDocument(props.botId, props.itemKey, props.content, "view");
  const opening = exporter(() => {
    const shown = page();
    return printReport(reportFileName(shown.title, "html"), shown.html);
  });
  /** Which of Print and 在浏览器里看 ran last, so the line under the header says what that one did. */
  const lastOpen = signal<"print" | "browser">("print");
  const exporting = exporter(() => saveFile(reportFileName(document().title, "csv"), csv()));
  const saveFailed = signal<{ service: SaveService; reason: string } | null>(null);
  const status = (): { testID: string; text: string } | null => {
    const failed = saveFailed();
    if (failed !== null) {
      return { testID: "report-save-error", text: t("save.failed", { service: t(`connectors.${failed.service}Title`), reason: failed.reason }) };
    }
    const opened = props.tab === "report" && lastOpen() === "browser" ? opening.result() : null;
    if (opened !== null) return { testID: "report-share-status", text: browserText(opened) };
    const printed = props.tab === "report" && lastOpen() === "print" ? printing.result() : null;
    if (printed !== null) return { testID: "report-print-status", text: printText(printed) };
    const exported = props.tab === "data" ? exporting.result() : null;
    return exported === null ? null : { testID: "report-export-status", text: exportText(exported) };
  };
  return (
    <View class="items-end gap-1">
      <View class="flex-row items-center">
        <If
          when={props.tab === "report"}
          else={
            <Tooltip content={t("report.exportCsv")}>
              <Button testID="report-export-csv" variant="ghost" size="icon-sm" accessibilityLabel={t("report.exportCsv")} loading={exporting.running()} onPress={() => void exporting.start()}>
                <Icon name="download" />
              </Button>
            </Tooltip>
          }
        >
          <Tooltip content={t("report.print")}>
            <Button testID="report-print" variant="ghost" size="icon-sm" accessibilityLabel={t("report.print")} loading={printing.running()} onPress={() => { lastOpen.set("print"); void printing.start(); }}>
              <Icon name="printer" />
            </Button>
          </Tooltip>
        </If>
        <SaveMenu
          testID="report-save"
          botId={props.botId}
          itemKey={props.itemKey}
          read={props.read}
          tab={props.tab === "report" ? "report" : "data"}
          target={() =>
            props.tab === "report"
              ? { kind: "report_pdf", key: props.itemKey, rev: props.read.rev, title: document().title, html: document().html }
              : { kind: "report_table", key: props.itemKey, rev: props.read.rev, title: document().title, csv: csv() }
          }
          onFailed={(failure) => saveFailed.set(failure)}
        />
        <If when={props.tab === "report"}>
          <ShareMenu
            testID="report-share"
            rev={props.read.rev}
            page={page}
            opening={opening.running()}
            onOpenInBrowser={() => {
              lastOpen.set("browser");
              void opening.start();
            }}
            share={(request) => shareReport({ botId: props.botId, itemKey: props.itemKey, ...request })}
          />
        </If>
      </View>
      <If when={status()}>
        {(shown) => <Text testID={shown().testID} class="max-w-60 text-right text-xs text-muted-foreground">{shown().text}</Text>}
      </If>
    </View>
  );
}

/**
 * A report's full view (ADR-056 D8, DESIGN.md §22): one header row with the title and Data as of, and the tab's actions;
 * then the Report tab (the surface through gen-ui, in the panel's renderer) and the Data tab. `thread.report` answers
 * the committed rev; a surface of a catalog this app lacks is the upgrade notice. A failed block's Retry asks the Host to
 * run that block again (`thread.retryReportBlock`); its refusal stays a renderer diagnostic.
 */
/**
 * Pin to board (ADR-0090 D6, DESIGN.md §43): a pinned report stays a tab of the right panel, first in the strip, and a
 * Turn that updates it leaves only an update line in the conversation. A full board says so where the button is.
 */
function PinButton(props: { botId: string; threadId: string; itemKey: string }) {
  const full = signal(false);
  const pinned = () => isPinned(props.botId, props.itemKey);
  const label = () => t(pinned() ? "board.unpin" : "board.pin");
  return (
    <View class="items-end gap-1">
      <Tooltip content={label()}>
        <Button
          testID="report-pin"
          variant={pinned() ? "secondary" : "ghost"}
          size="icon-sm"
          accessibilityLabel={label()}
          onPress={() => {
            if (pinned()) {
              unpinReport(props.botId, props.itemKey);
              full.set(false);
            } else {
              full.set(!pinReport(props.botId, props.threadId, props.itemKey));
            }
          }}
        >
          <Icon name="square-kanban" />
        </Button>
      </Tooltip>
      <If when={full()}>
        <Text testID="report-pin-full" role="alert" class="text-xs text-muted-foreground">{t("board.full", { count: formatNumber(BOARD_MAX) })}</Text>
      </If>
    </View>
  );
}

export function ReportDetails(props: {
  testID: string;
  botId: string;
  /** The thread whose transcript holds the report; with it, the report can be pinned to the board. */
  threadId?: string;
  item: ReportShape;
  tab: PanelTab;
  onTabChange: (tab: PanelTab) => void;
  trailing?: JSX.Element;
}) {
  const requestKey = () => JSON.stringify([props.botId, props.item.key, props.item.rev]);
  const read = resource(requestKey, async (key) => {
    const requestedRev = props.item.rev;
    const report = await readReport(props.botId, props.item.key, requestedRev);
    // Discard stale Host responses older than the requested revision so an older rev never overwrites a newer rev.
    if (report.rev < requestedRev) return { key, report: undefined };
    return { key, report };
  });
  // A resource keeps its last success during a refresh and after a failure. Only expose this request's data.
  const currentRead = () => {
    const value = read();
    return value?.key === requestKey() ? value.report : undefined;
  };
  const content = () => {
    const current = currentRead();
    return current === undefined ? null : contentOf(current.surface);
  };
  const loaded = () => {
    const current = currentRead();
    const drawn = content();
    return current === undefined || drawn === null ? null : { read: current, content: drawn };
  };
  const tab = () => (REPORT_TABS.includes(props.tab) ? props.tab : REPORT_TABS[0]!);
  const card = () => reportCard(props.item);
  return (
    <View testID={props.testID} class="flex-1 gap-3">
      <View class="flex-row items-start gap-1">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text role="header" accessibilityLevel={3} class="text-base font-semibold text-foreground">
            {card().title}
          </Text>
          <If when={card().asOf !== ""}>
            <Text testID="report-as-of" class="text-xs text-muted-foreground">{card().asOf}</Text>
          </If>
        </View>
        <If when={loaded()}>
          {(current) => <ReportActions botId={props.botId} itemKey={props.item.key} read={current().read} content={current().content} tab={tab()} />}
        </If>
        <If when={props.threadId}>
          {(threadId) => <PinButton botId={props.botId} threadId={threadId()} itemKey={props.item.key} />}
        </If>
        {props.trailing}
      </View>
      <PanelTabs tabs={REPORT_TABS} tab={tab()} label={t("report.panel")} onTabChange={props.onTabChange} />
      <Scroll class="flex-1" contentClass="gap-4">
        <If when={tab() === "report"} else={
          <If when={currentRead() !== undefined} else={<Loading read={read} />}>
            <If when={content()} else={<Text testID="report-upgrade" class="text-sm text-foreground">{t("report.upgrade.body", { app: brand.productName })}</Text>}>
              {(current) => <DataTab blocks={() => dataBlocks(current(), appLocale())} />}
            </If>
          </If>
        }>
          <If when={currentRead()} else={<Loading read={read} />}>
            {(current) => (
              <Each of={[{ locale: appLocale(), convention: priceConventionOverride() }]} key={(each) => `${each.locale}:${each.convention ?? ""}`}>
                {(each) => (
                  <GenUiSurface
                    botId={props.botId}
                    itemKey={props.item.key}
                    surface={surfaceMessageOf(current().surface)}
                    upgradeRequired={upgradeRequiredOf(current().surface)}
                    projection={{ rev: current().rev, acceptedActions: [] }}
                    readerState={readerState}
                    catalogRegistry={catalogRegistry(each().locale, each().convention)}
                    profile
                    strings={standardStrings()}
                    renderFallback={renderSurfaceFallback(each().locale)}
                    renderUpgradeRequired={() => <UpgradeRequired testID="report-upgrade" />}
                    onRetry={(event) => {
                      void retryReportBlock(props.botId, event.itemKey, event.componentId).catch((error) =>
                        console.warn("gen-ui retry failed:", error),
                      );
                    }}
                    onDiagnostic={logSurfaceDiagnostic}
                    onOpenLink={(event) => openSurfaceLink(event.url)}
                  />
                )}
              </Each>
            )}
          </If>
        </If>
      </Scroll>
    </View>
  );
}

/** While the surface loads, or after its read failed: then the reader can read it again. */
function Loading(props: { read: { error(): unknown; loading(): boolean; refetch(): void } }) {
  return (
    <If when={props.read.error() !== undefined && !props.read.loading()} else={<Spinner label={t("report.loading")} />}>
      <View class="gap-2 items-start">
        <View role="alert">
          <Text class="text-sm text-muted-foreground">{`✕ ${t("report.loadFailed")}`}</Text>
        </View>
        <Button testID="report-reload" variant="secondary" size="sm" onPress={() => props.read.refetch()}>
          {t("common.retry")}
        </Button>
      </View>
    </If>
  );
}

const isReport = (item: DetailItem): item is Extract<DetailItem, { kind: "report" }> => item.kind === "report";

/** The panel's heading and its Close button's label. */
const panelTitle = (item: DetailItem) => t(isReport(item) ? "report.panel" : item.kind === "brief" ? "brief.panel" : "widget.panel");
const closeLabel = (item: DetailItem) => t(isReport(item) ? "report.closePanel" : item.kind === "brief" ? "brief.closePanel" : "widget.closePanel");

/** The detail panel bound to the store's one `widgetDetail()` (#2702 D11), for a widget, a report or a Turn's brief. */
function StoredDetails(props: { testID: string; item: DetailItem; trailing?: JSX.Element }) {
  return (
    // A widget, a report and a brief have their own view: switching between them mounts the other.
    <Each of={[props.item]} key={(item) => `${item.kind}:${item.key}`}>
      {(item) => {
        const current = item();
        if (current.kind === "brief") {
          return (
            <BriefDetails
              testID={props.testID}
              botId={widgetDetail()?.botId ?? ""}
              threadId={widgetDetail()?.threadId ?? ""}
              item={current}
              trailing={props.trailing}
            />
          );
        }
        return isReport(current) ? (
          <ReportDetails
            testID={props.testID}
            botId={widgetDetail()?.botId ?? ""}
            threadId={widgetDetail()?.threadId}
            item={item() as ReportShape}
            tab={widgetDetail()?.tab ?? REPORT_TABS[0]!}
            onTabChange={setWidgetDetailTab}
            trailing={props.trailing}
          />
        ) : (
          <WidgetDetails
            testID={props.testID}
            botId={widgetDetail()?.botId ?? ""}
            item={item() as WidgetShape}
            tab={widgetDetail()?.tab ?? panelTabs(item() as WidgetShape)[0]!}
            onTabChange={setWidgetDetailTab}
            trailing={props.trailing}
          />
        );
      }}
    </Each>
  );
}

/**
 * The detail panel as a `Sheet`, while the window is narrower than 1100 pt (#2702 D11). The owner mounts it outside the
 * List, which unmounts the row that scrolls away, for as long as the store keeps the item's detail.
 */
export function WidgetDetailSheet(props: { item: DetailItem }) {
  return (
    <Sheet
      open={widgetDetail()?.open === true && !widgetDetailInInspector()}
      accessibilityLabel={panelTitle(props.item)}
      class="w-96"
      onOpenChange={(open) => {
        // The Sheet also closes when the panel moves to the inspector; only a dismissal closes the panel.
        if (!open && !widgetDetailInInspector()) closeWidgetDetail();
      }}
    >
      <SheetHeader>
        <SheetTitle>{panelTitle(props.item)}</SheetTitle>
      </SheetHeader>
      <SheetContent class="pb-4">
        <If when={!widgetDetailInInspector()}>
          <StoredDetails testID="widget-sheet-details" item={props.item} />
        </If>
      </SheetContent>
    </Sheet>
  );
}

/**
 * The detail panel in the inspector column, at a window width of 1100 pt and more (#2702 D11). It tells the store
 * where the keyboard focus is, so an inspector shortcut that replaces it gives the focus back to its opener (DESIGN.md
 * §12, §22).
 */
export function WidgetDetailPane(props: { item: DetailItem }) {
  // A view removed with the focus inside it hears no `onFocusOut`.
  cleanup(() => noteWidgetDetailFocus(false));
  return (
    <View
      testID="widget-inspector-panel"
      class="flex-1 p-4 gap-3"
      onFocusIn={() => noteWidgetDetailFocus(true)}
      onFocusOut={() => noteWidgetDetailFocus(false)}
    >
      <StoredDetails
        testID="widget-inspector-details"
        item={props.item}
        trailing={
          <Button variant="ghost" testID="widget-inspector-close" size="icon-sm" accessibilityLabel={closeLabel(props.item)} onPress={closeWidgetDetail}>
            <Icon name="x" />
          </Button>
        }
      />
    </View>
  );
}
