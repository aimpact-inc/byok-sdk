import { cleanup, signal, View } from "nsh";
import { createNavStack, NavPage, NavStack, type NavStackState } from "nsh/base";
import { TabBar, type TabBarItem } from "nsh/mobile";
import { Spinner, Toaster } from "nsh-design";
import { Text } from "nsh-design/typography";
import {
  observePlatformLifecycle,
  readSavedTab,
  writeSavedTab,
} from "../platform/lifecycle.ts";
import { defaultMobileQrScanner, type MobileQrScanner } from "../platform/qr.ts";
import { AsksScreen } from "../screens/AsksScreen.tsx";
import { AskDetailScreen } from "../screens/AskDetailScreen.tsx";
import { BotsScreen } from "../screens/BotsScreen.tsx";
import { HostScreen } from "../screens/HostScreen.tsx";
import { PairScreen } from "../screens/PairScreen.tsx";
import { ReportScreen } from "../screens/ReportScreen.tsx";
import { ThreadScreen } from "../screens/ThreadScreen.tsx";
import { createMobileAppStore, type MobileAppStore, type UnifiedAsk } from "../state/store.ts";
import { applyMobileBrandTheme } from "../theme/brand.ts";
import { createMobileTransport, type MobileTransport } from "../transport/client.ts";

type TabId = "asks" | "bots" | "host";
const TABS: readonly TabId[] = ["asks", "bots", "host"];

type AsksRoute =
  | { readonly name: "asks" }
  | { readonly name: "detail"; readonly askKey: string; readonly title: string };

type BotsRoute =
  | { readonly name: "bots" }
  | { readonly name: "thread"; readonly botId: string; readonly threadId: string; readonly title: string }
  | { readonly name: "report"; readonly botId: string; readonly itemKey: string; readonly title: string };

type HostRoute = { readonly name: "host" };

function DesktopFallbackHeader(props: { title: string; canBack: boolean; onBack: () => void }) {
  return (
    <View class="h-12 flex-row items-center gap-3 border-b border-border bg-background px-4">
      <If when={props.canBack}>
        <Text role="button" onPress={props.onBack} class="text-sm font-medium text-primary">
          Back
        </Text>
      </If>
      <Text class="text-base font-semibold text-foreground">{props.title}</Text>
    </View>
  );
}

export interface MobileRemoteAppProps {
  readonly transport?: MobileTransport;
  readonly qrScanner?: MobileQrScanner;
  readonly initialTab?: TabId;
  readonly onStoreReady?: (store: MobileAppStore) => void;
}

/**
 * Thin NSH 0.9 phone shell:
 * - Bottom navigation: `nsh/mobile` `TabBar`
 * - Push / swipe-back: `nsh/base` `NavStack` + `NavPage` (one stack per tab)
 * - Safe areas & pull-to-refresh handled by `NavPage`, `Scroll`, and `src/platform/safe-area.ts`
 * - Single brand theme applied once from `src/theme/brand.ts`
 */
export function MobileRemoteApp(props: MobileRemoteAppProps = {}) {
  applyMobileBrandTheme();

  const transport = props.transport ?? createMobileTransport();
  const qrScanner = props.qrScanner ?? defaultMobileQrScanner;
  const store = createMobileAppStore(transport);
  props.onStoreReady?.(store);

  const selectedTab = signal<TabId>(props.initialTab ?? "asks");
  if (props.initialTab === undefined) {
    void readSavedTab(TABS, "asks").then((saved) => selectedTab.set(saved));
  }
  const asksNav: NavStackState<AsksRoute> = createNavStack<AsksRoute>([{ name: "asks" }]);
  const botsNav: NavStackState<BotsRoute> = createNavStack<BotsRoute>([{ name: "bots" }]);
  const hostNav: NavStackState<HostRoute> = createNavStack<HostRoute>([{ name: "host" }]);

  observePlatformLifecycle({
    onBackground: () => store.onBackground(),
    onResume: () => void store.onForeground(),
    onOnlineRestored: () => {
      if (store.connectionState() === "disconnected") {
        void store.reconnect();
      }
    },
  });

  void store.start();
  cleanup(() => store.dispose());

  const selectTabIndex = (index: number) => {
    const next = TABS[index];
    if (!next) return;
    selectedTab.set(next);
    writeSavedTab(next);
  };

  const tabBarItems = (): TabBarItem[] => {
    const pending = store.pendingAskCount();
    return [
      {
        title: "Asks",
        icon: "bell",
        selectedIcon: "bell.fill",
        ...(pending > 0 ? { badge: String(pending) } : {}),
      },
      {
        title: "Bots",
        icon: "cpu",
        selectedIcon: "cpu.fill",
      },
      {
        title: "Host",
        icon: "lock.shield",
        selectedIcon: "lock.shield.fill",
      },
    ];
  };

  const isPushed = (): boolean => {
    const tab = selectedTab();
    if (tab === "asks") return asksNav.routes().length > 1;
    if (tab === "bots") return botsNav.routes().length > 1;
    return hostNav.routes().length > 1;
  };

  const openAskDetail = (ask: UnifiedAsk) => {
    const title = ask.kind === "approval" ? "Approval" : ask.kind === "card" ? "Confirm" : "Question";
    if (ask.kind === "card" || (ask.kind === "question" && ask.question === undefined)) {
      void store.selectThread(ask.botId, ask.threadId);
    }
    asksNav.push({ name: "detail", askKey: ask.key, title });
  };

  const isUnpaired = () => {
    const state = store.connectionState();
    return state === "unpaired" || state === "revoked";
  };

  return (
    <View testID="mobile-remote-root" class="flex-1 bg-background">
      <If when={store.connectionState() === "loading"}>
        <View testID="loading-screen" class="flex-1 items-center justify-center bg-background">
          <Spinner />
        </View>
      </If>

      <If when={isUnpaired()}>
        <PairScreen store={store} qrScanner={qrScanner} />
      </If>

      <If when={store.connectionState() !== "loading" && !isUnpaired()}>
        <View class="flex-1">
          <View style={{ flex: 1, display: selectedTab() === "asks" ? "flex" : "none" }}>
            <NavStack state={asksNav} style={{ flex: 1 }}>
              {(route) =>
                route.name === "asks" ? (
                  <NavPage
                    title="Asks"
                    headerClass="bg-background text-foreground tint-primary"
                    header={<DesktopFallbackHeader title="Asks" canBack={false} onBack={() => {}} />}
                  >
                    <AsksScreen store={store} onOpenAsk={openAskDetail} />
                  </NavPage>
                ) : (
                  <NavPage
                    title={route.title}
                    headerClass="bg-background text-foreground tint-primary"
                    header={
                      <DesktopFallbackHeader
                        title={route.title}
                        canBack
                        onBack={() => asksNav.pop()}
                      />
                    }
                  >
                    <AskDetailScreen store={store} askKey={route.askKey} />
                  </NavPage>
                )}
            </NavStack>
          </View>

          <View style={{ flex: 1, display: selectedTab() === "bots" ? "flex" : "none" }}>
            <NavStack state={botsNav} style={{ flex: 1 }}>
              {(route) => {
                if (route.name === "bots") {
                  return (
                    <NavPage
                      title="Bots"
                      headerClass="bg-background text-foreground tint-primary"
                      header={<DesktopFallbackHeader title="Bots" canBack={false} onBack={() => {}} />}
                    >
                      <BotsScreen
                        store={store}
                        onOpenThread={(botId, threadId, title) =>
                          botsNav.push({ name: "thread", botId, threadId, title })}
                      />
                    </NavPage>
                  );
                }
                if (route.name === "thread") {
                  return (
                    <NavPage
                      title={route.title}
                      headerClass="bg-background text-foreground tint-primary"
                      header={
                        <DesktopFallbackHeader
                          title={route.title}
                          canBack
                          onBack={() => botsNav.pop()}
                        />
                      }
                    >
                      <ThreadScreen
                        store={store}
                        botId={route.botId}
                        threadId={route.threadId}
                        onOpenReport={(botId, itemKey, title) =>
                          botsNav.push({ name: "report", botId, itemKey, title })}
                      />
                    </NavPage>
                  );
                }
                return (
                  <NavPage
                    title={route.title}
                    headerClass="bg-background text-foreground tint-primary"
                    header={
                      <DesktopFallbackHeader
                        title={route.title}
                        canBack
                        onBack={() => botsNav.pop()}
                      />
                    }
                  >
                    <ReportScreen
                      store={store}
                      botId={route.botId}
                      itemKey={route.itemKey}
                      title={route.title}
                    />
                  </NavPage>
                );
              }}
            </NavStack>
          </View>

          <View style={{ flex: 1, display: selectedTab() === "host" ? "flex" : "none" }}>
            <NavStack state={hostNav} style={{ flex: 1 }}>
              {() => (
                <NavPage
                  title="Host"
                  headerClass="bg-background text-foreground tint-primary"
                  header={<DesktopFallbackHeader title="Host" canBack={false} onBack={() => {}} />}
                >
                  <HostScreen store={store} />
                </NavPage>
              )}
            </NavStack>
          </View>

          <If when={!isPushed()}>
            <TabBar
              testID="mobile-tab-bar"
              items={tabBarItems()}
              selectedIndex={TABS.indexOf(selectedTab())}
              onChange={({ index }) => selectTabIndex(index)}
              class="absolute bottom-0 left-0 right-0"
            />
          </If>
        </View>
      </If>

      <Toaster
        toasts={store.toasts()}
        onDismiss={store.dismissToast}
        onClearAll={store.clearToasts}
      />
    </View>
  );
}
