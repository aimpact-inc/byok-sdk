import { appLocale, loadLanguagePreference, loadPriceConventionPreference, t } from "./src/i18n.ts";
import { cleanup, effect, mount, resource, Scroll, signal, Text, View, windowSize } from "nsh";
import { ResizablePanel, ResizablePanelGroup, ToastManager } from "nsh/base";
import { currentWindow, isAvailable } from "nsh/desktop";
import brand from "../brand.config.ts";
import {
  buildApplicationMenuItems,
  drawsOwnTitleBar,
  drawsWindowBackdrop,
  fitFirstWindow,
  installDesktopShell,
  syncAskNotifications,
  syncDoneNotices,
  syncDesktopChrome,
  type ApplicationMenuBuildOptions,
} from "./src/desktop.ts";
import { ConversationScreen } from "./src/features/conversation/ConversationScreen.tsx";
import { OnboardingScreen } from "./src/features/onboarding/OnboardingScreen.tsx";
import { SettingsScreen } from "./src/features/settings/SettingsScreen.tsx";
import { RunWithoutAskingQuestion } from "./src/features/settings/RunWithoutAsking.tsx";
import { pageWidth, SettingsTitle } from "./src/features/settings/SettingsLayout.tsx";
import { Inspector } from "./src/features/shell/Inspector.tsx";
import { HostStateScreen } from "./src/features/shell/HostStateScreen.tsx";
import { LIVE_RECOVERY } from "./src/features/shell/RecoveryPanel.tsx";
import { loadPaneWidths, PANE_LIMITS, paneWidths, setPaneWidths } from "./src/features/shell/paneWidths.ts";
import { loadSnoozes } from "./src/features/threads/snooze.ts";
import { loadBoardPins } from "./src/store/pins.ts";
import { askNotices, threadMarks } from "./src/features/threads/notices.ts";
import { loadNotifyPrefs } from "./src/notifyPrefs.ts";
import { ColumnHeader } from "./src/features/shell/ColumnHeader.tsx";
import { ShellSidebar } from "./src/features/shell/ShellSidebar.tsx";
import { BrandPageScreen, shownBrandPage } from "./src/features/shell/BrandPages.tsx";
import { BoardScreen } from "./src/features/threads/BoardScreen.tsx";
import { ChannelScreen } from "./src/features/channels/ChannelScreen.tsx";
import { errorText } from "./src/statusCopy.ts";
import {
  boardShown,
  boardView,
  chooseBot,
  clearSelectedContext,
  connectShell,
  startAutoUpdates,
  editSelectedBot,
  exportDiagnostics,
  filteredBots,
  hostGate,
  hostReady,
  hostState,
  inspector,
  inspectorShown,
  sidebarHidden,
  isQuitting,
  isRecoveryBusy,
  noteWindowWidth,
  onboardingPending,
  openBoard,
  openBotSheet,
  openGallery,
  openSettings,
  powerError,
  requestArchiveSelectedBot,
  requestBotSearch,
  requestNewThread,
  requestQuit,
  restartHost,
  route,
  selectedBot,
  selectedBotActionable,
  selectedBotEditable,
  centreBotId,
  selectedCancellable,
  shellStart,
  showInspectorTab,
  showMainWindow,
  showOnboarding,
  showPendingApprovals,
  startShell,
  stepThread,
  stopSelectedTurn,
  threadStep,
  channelList,
  selectedChannelId,
  toggleInspector,
  totalPendingApprovals,
  type Route,
} from "./src/store.ts";
import { toBridgeCallError } from "./src/bridge.ts";
import { cn, overlayOpen, setUiStrings, Spinner, Toaster, uiFont, type ToastData, type ToastNotify } from "./src/ui/index.ts";
import { WindowTitleBar } from "./src/components/index.ts";
import { autoSaveReports, DRIVE_AUTO_SAVE, ONEDRIVE_AUTO_SAVE } from "./src/features/conversation/genui/reports.ts";
import { registerDevUiPlugin } from "./src/features/conversation/genui/dev-assembly.tsx";
import { registerFinanceUiPlugin } from "./src/features/conversation/genui/finance-assembly.tsx";

// Optional product UI plugins matching `extensions/host.ts`. A non-finance fork omits the finance line to load zero
// `fin-ui`; a fork without dev-ui omits the dev-ui line to load zero `dev-ui`.
registerFinanceUiPlugin();
registerDevUiPlugin();

function routeTitle(current: Route): string {
  if (current.mode === "settings") return t(`settings.page.${current.page}`);
  if (current.mode === "gallery") return process.env.NODE_ENV !== "production" ? t("gallery.title") : "";
  if (current.mode === "page") {
    const page = shownBrandPage();
    return page === null ? "" : t(page.label);
  }
  if (boardShown()) return t("shell.all");
  const channelId = selectedChannelId();
  if (channelId !== null) return channelList()?.find((channel) => channel.id === channelId)?.name ?? t("channels.title");
  return selectedBot()?.name ?? t("shell.bots");
}

const windowTitle = () => t("app.title", { product: brand.productName, section: routeTitle(route()) });

const TOAST_TIMEOUT_MS = 5000;
const TOAST_TICK_MS = 50;
const MAX_VISIBLE_TOASTS = 4;

export function App() {
  // Dev-only dynamic import keeps NSH 0.10's module-level static JSX templates in GalleryScreen out of release builds.
  const galleryModule =
    process.env.NODE_ENV !== "production"
      ? resource(
          () => route().mode === "gallery",
          async (active) => {
            if (!active) return null;
            const mod = await import("./src/features/gallery/GalleryScreen.tsx");
            mod.loadGalleryTranslations();
            return mod;
          },
        )
      : null;
  // The kit's own words (src/ui/README.md), read through `t` so a language change follows.
  setUiStrings(() => ({
    close: t("common.close"),
    loading: t("common.loading"),
    select: t("common.select"),
    dismiss: (title) => t("toast.dismiss", { title }),
  }));
  const language = resource(() => true, loadLanguagePreference);
  const prices = resource(() => true, loadPriceConventionPreference);
  void loadPaneWidths();
  void loadSnoozes();
  void loadBoardPins();
  void loadNotifyPrefs();
  autoSaveReports(DRIVE_AUTO_SAVE);
  autoSaveReports(ONEDRIVE_AUTO_SAVE);
  /** The shell (sidebar, page, inspector) shows: the Host runs and onboarding is done. */
  const shellShown = () => hostGate() === null && !onboardingPending() && !showOnboarding();
  const win = isAvailable ? currentWindow() : null;
  if (win) {
    fitFirstWindow(win);
  }

  effect(() => {
    if (process.env.NODE_ENV !== "production") galleryModule?.();
    if (win) {
      win.set({
        title: windowTitle(),
      });
    }
  });

  effect(() => {
    const disconnect = connectShell();
    cleanup(disconnect);
    void startShell();
  });

  effect(() => {
    cleanup(startAutoUpdates());
  });

  effect(() => {
    const stopDesktop = installDesktopShell(win);
    cleanup(stopDesktop);
  });

  // The inspector closes by itself once the window narrows below 1100 pt (DESIGN.md §16).
  effect(() => {
    noteWindowWidth(windowSize().width);
  });

  const notices = signal<ToastData[]>([]);
  const toastsExpanded = signal(false);
  const toastManager = new ToastManager();
  const noticeMap = new Map<string, ToastData>();
  const activeToastIds: string[] = [];
  let nextToastSeq = 0;
  let toastTimer: ReturnType<typeof setInterval> | undefined;

  const stopToastTimer = () => {
    if (toastTimer !== undefined) {
      clearInterval(toastTimer);
      toastTimer = undefined;
    }
  };

  const removeActiveToastId = (id: string) => {
    const idx = activeToastIds.indexOf(id);
    if (idx !== -1) activeToastIds.splice(idx, 1);
  };

  const resetIfEmpty = () => {
    if (!toastManager.isEmpty()) return;
    noticeMap.clear();
    activeToastIds.length = 0;
    toastsExpanded.set(false);
    stopToastTimer();
  };

  const syncToasts = () => {
    const visible: ToastData[] = [];
    for (const entry of toastManager.visible(MAX_VISIBLE_TOASTS)) {
      const notice = noticeMap.get(entry.id);
      if (notice) visible.push({ ...notice, status: entry.status });
    }
    notices.set(visible);
  };

  const startToastTimer = () => {
    if (toastTimer !== undefined || toastManager.isEmpty()) return;
    toastTimer = setInterval(() => {
      const result = toastManager.advance(toastsExpanded());
      for (const id of result.ending) {
        removeActiveToastId(id);
      }
      for (const entry of result.removed) {
        removeActiveToastId(entry.id);
        noticeMap.delete(entry.id);
      }
      if (result.changed) {
        syncToasts();
      }
      resetIfEmpty();
    }, TOAST_TICK_MS);
  };

  const pushToast: ToastNotify = (type, title, description) => {
    const id = `${Date.now()}-${nextToastSeq++}`;
    noticeMap.set(id, { id, type, title, description });
    activeToastIds.push(id);
    toastManager.push(id, null, { timeout: TOAST_TIMEOUT_MS });
    while (activeToastIds.length > MAX_VISIBLE_TOASTS) {
      const evictedId = activeToastIds.shift();
      if (evictedId !== undefined) toastManager.dismiss(evictedId);
    }
    syncToasts();
    startToastTimer();
  };

  const dismissToast = (id: string) => {
    removeActiveToastId(id);
    toastManager.dismiss(id);
    syncToasts();
    resetIfEmpty();
  };

  const clearToasts = () => {
    activeToastIds.length = 0;
    toastManager.dismissAll();
    syncToasts();
    resetIfEmpty();
  };

  const exportDiagnosticsFromMenu = async () => {
    try {
      const { path } = await exportDiagnostics();
      pushToast("success", t("recovery.exported", { path }));
    } catch (error) {
      pushToast("error", t("recovery.exportError", { error: errorText(toBridgeCallError(error).code) }));
    }
  };

  /** What the inbox asks of the owner across every Bot (DESIGN.md §30), or null before the first board read. */
  const inboxAsks = () => {
    const view = boardView();
    return view === undefined ? null : askNotices(view.groups.flatMap((group) => group.threads));
  };
  effect(() => {
    syncAskNotifications(inboxAsks());
  });
  effect(() => {
    const view = boardView();
    syncDoneNotices(view === undefined ? null : threadMarks(view.groups.flatMap((group) => group.threads)));
  });

  /** The one source of the application menu, the tray and the in-window `…` menu (Shortcuts board, D15). */
  const menuOptions = (): ApplicationMenuBuildOptions => ({
    host: hostState(),
    start: shellStart(),
    quitting: isQuitting(),
    recoveryBusy: isRecoveryBusy(),
    productName: brand.productName,
    pendingApprovals: totalPendingApprovals(),
    asks: inboxAsks()?.length ?? 0,
    onShowAsks: () => {
      showMainWindow();
      openBoard();
    },
    bots: filteredBots().map(({ id, name }) => ({ id, name })),
    selectedBotId: centreBotId(),
    inspector: route().mode === "bots" ? inspector() : null,
    botEditable: selectedBotEditable(),
    botActionable: selectedBotActionable(),
    canStopTurn: hostReady() && selectedCancellable().length > 0 && !overlayOpen(),
    boardShown: route().mode === "bots" && boardShown(),
    canPreviousThread: route().mode === "bots" && threadStep(-1) !== null,
    canNextThread: route().mode === "bots" && threadStep(1) !== null,
    onShow: showMainWindow,
    onShowApprovals: showPendingApprovals,
    onOpenSettings: (page) => openSettings(page),
    onQuit: requestQuit,
    onRestartHost: () => void restartHost(),
    onNewBot: () => openBotSheet({ mode: "new" }),
    onNewThread: requestNewThread,
    onFindBot: requestBotSearch,
    onEditBot: editSelectedBot,
    onClearContext: () => void clearSelectedContext(),
    onStopTurn: () => void stopSelectedTurn(),
    onArchiveBot: requestArchiveSelectedBot,
    onToggleInspector: toggleInspector,
    onShowInspectorTab: showInspectorTab,
    onShowAll: openBoard,
    onPreviousThread: () => stepThread(-1),
    onNextThread: () => stepThread(1),
    onSelectBot: chooseBot,
    onOpenGallery: openGallery,
    onExportDiagnostics: () => void exportDiagnosticsFromMenu(),
  });

  effect(() => {
    syncDesktopChrome(menuOptions());
  });

  cleanup(() => {
    stopToastTimer();
    noticeMap.clear();
    activeToastIds.length = 0;
    toastsExpanded.set(false);
    toastManager.dispose();
  });

  const settingsPage = () => {
    const current = route();
    return current.mode === "settings" ? current.page : null;
  };
  return (
    <View testID="app-root" class={cn("flex-1", drawsWindowBackdrop() ? "bg-background/50" : "bg-background", uiFont(appLocale()))}>
      {/*
        The app draws the window's title bar (macOS, Windows; DESIGN.md §20): over the shell its column tops are that bar
        (`ColumnHeader`); a whole-window screen (Host state, onboarding) keeps one title row of its own.
      */}
      <If when={drawsOwnTitleBar() && !shellShown()}>
        <WindowTitleBar title={windowTitle()} />
      </If>

      {/* While the Host does not run, its state takes the whole window (#2701); route and selection wait in the store. */}
      <If when={hostGate()}>{(gate) => <HostStateScreen gate={gate()} host={hostState()} recovery={LIVE_RECOVERY} />}</If>

      <If when={onboardingPending()}>
        <View testID="onboarding-pending" class="flex-1 items-center justify-center">
          <Spinner label={t("common.loading")} />
        </View>
      </If>

      <If when={showOnboarding()}>
        <Scroll testID="onboarding-scroll" class="flex-1" contentClass="grow items-center justify-center px-8 py-10">
          <OnboardingScreen />
        </Scroll>
      </If>

      <If when={shellShown()}>
        {/* The side columns take a drag of their inner edge (DESIGN.md §16); their widths are kept on the device. */}
        <ResizablePanelGroup
          testID="shell-columns"
          class="flex-1"
          handleClass="w-0.5 bg-transparent group-hover:bg-ring group-active:bg-ring"
          handleAccessibilityLabel={t("shell.resizeColumns")}
          onResize={({ sizes }) => {
            // `sizes` lists the shown columns only: a folded sidebar and a closed inspector have none.
            const [sidebar, , inspector] = sidebarHidden() ? [undefined, ...sizes] : sizes;
            setPaneWidths({ sidebar, inspector: inspectorShown() ? inspector : undefined });
          }}
        >
          <ResizablePanel
            testID="shell-sidebar-column"
            size={paneWidths().sidebar}
            minSize={PANE_LIMITS.sidebar.min}
            maxSize={PANE_LIMITS.sidebar.max}
            fixed
            visible={!sidebarHidden()}
          >
            <ShellSidebar appMenu={() => buildApplicationMenuItems(menuOptions())} />
          </ResizablePanel>
          <ResizablePanel testID="main-pane" minSize={PANE_LIMITS.main.min} class="min-w-0">
            <If when={Boolean(powerError())}>
              <View role="alert" testID="power-notice" class="px-6 pt-4">
                <Text class="text-xs text-warning">{t("host.powerNotice")}</Text>
              </View>
            </If>

            <If when={route().mode === "bots" && boardShown()}>
              <BoardScreen />
            </If>
            <If when={route().mode === "bots" && !boardShown() && selectedChannelId() === null}>
              <ConversationScreen />
            </If>
            <If when={route().mode === "bots" && !boardShown() && selectedChannelId() !== null}>
              <ChannelScreen />
            </If>

            <If when={shownBrandPage()}>
              {(page) => (
                // Keyed by page: each page mounts fresh and its scroll starts at the top.
                <Each of={[page()]} key={(current) => current.id}>
                  {(current) => <BrandPageScreen page={current()} />}
                </Each>
              )}
            </If>

            <If when={settingsPage()}>
              {(page) => (
                // Keyed by page: each page mounts fresh and its scroll starts at the top.
                <Each of={[page()]} key={(current) => current}>
                  {(current) => (
                    <View class="flex-1">
                      <ColumnHeader column="page" class="h-13" />
                      <Scroll testID="settings-scroll" class="flex-1" contentClass="pl-16 pr-8 pb-12">
                        <View class={cn("w-full gap-6", pageWidth(current()))}>
                          <SettingsTitle page={current()} />
                          <SettingsScreen
                            page={current()}
                            languageLoadFailed={language.error() !== undefined}
                            priceConventionLoadFailed={prices.error() !== undefined}
                            onNotify={pushToast}
                          />
                        </View>
                      </Scroll>
                    </View>
                  )}
                </Each>
              )}
            </If>

            {process.env.NODE_ENV !== "production" && galleryModule ? (
              <If when={route().mode === "gallery"}>
                <If when={galleryModule()}>
                  {(mod) => {
                    const LoadedGallery = mod().GalleryScreen;
                    return (
                      <View class="flex-1">
                        <ColumnHeader column="page" class="h-13 flex-row items-center px-8">
                          <Text role="header" accessibilityLevel={1} class="text-sm font-semibold text-foreground">
                            {t("gallery.title")}
                          </Text>
                        </ColumnHeader>
                        <Scroll testID="gallery-scroll" class="flex-1" contentClass="p-6 gap-6 max-w-5xl w-full self-center">
                          <LoadedGallery onNotify={pushToast} />
                        </Scroll>
                      </View>
                    );
                  }}
                </If>
              </If>
            ) : null}
          </ResizablePanel>
          <ResizablePanel
            size={paneWidths().inspector}
            minSize={PANE_LIMITS.inspector.min}
            maxSize={PANE_LIMITS.inspector.max}
            fixed
            visible={inspectorShown()}
          >
            <If when={inspectorShown()}>
              <Inspector />
            </If>
          </ResizablePanel>
        </ResizablePanelGroup>
      </If>

      <RunWithoutAskingQuestion shellShown={shellShown()} />

      <Toaster
        toasts={notices()}
        onDismiss={dismissToast}
        onClearAll={clearToasts}
        onExpandedChange={(expanded) => toastsExpanded.set(expanded)}
      />
    </View>
  );
}

mount(() => <App />);
