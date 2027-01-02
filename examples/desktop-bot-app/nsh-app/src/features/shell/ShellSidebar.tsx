import { formatNumber, t, tCount } from "../../i18n.ts";
import { UpdateReadyNotice } from "./UpdateReadyNotice.tsx";
import { UsageButton } from "./UsageButton.tsx";
import { colorScheme, effect, Image, List, Scroll, signal, Text, View, type ImageAsset, type InputRef, type JSX } from "nsh";
import type { MenuItem as DesktopMenuItem } from "nsh/desktop";
import brand from "../../../../brand.config.ts";
import brandUi, { type BrandMark } from "../../../brand/ui.ts";
import type { BotState, BotView } from "../../../../src/host/conversation/view.ts";
import { appMenuSections, drawsWindowBackdrop, shortcutLabel, showsInWindowAppMenu } from "../../desktop.ts";
import {
  botPreviewText,
  botPreviewTime,
  botQuery,
  boardShown,
  boardView,
  botSearchRequests,
  chooseBot,
  connectView,
  consumeBotSearchRequest,
  filteredBots,
  hostState,
  openBoard,
  openBotSheet,
  openBots,
  openSettings,
  previewHostState,
  route,
  centreBotId,
  setBotQuery,
  SETTINGS_NAV,
  type SettingsPage,
} from "../../store.ts";
import { ChannelList } from "../channels/ChannelList.tsx";
import { BrandPageRows } from "./BrandPages.tsx";
import { ColumnHeader } from "./ColumnHeader.tsx";
import { findSettings, type IndexedSetting } from "../settings/settingsIndex.ts";
import { Badge, Button, DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuItem, DropdownMenuSub, Icon, InputGroup, InputGroupAddon, InputGroupInput, Item, Kbd, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle, Separator, type IconName } from "../../ui/index.ts";
import { BotAvatar, HostStatus } from "../../components/index.ts";

type RowGlyph = { symbol: string; tone: string; label: string };

/**
 * Each Bot state's glyph (StatusGlyphs board): only the states that need the reader are coloured, and the label is
 * always read out, so the state never relies on color alone. Idle shows none.
 */
const STATE_GLYPHS: Readonly<Record<BotState, { symbol: string; tone: string } | null>> = {
  idle: null,
  working: { symbol: "◐", tone: "text-muted-foreground" },
  waiting: { symbol: "!", tone: "text-warning" },
  profile_updating: { symbol: "↻", tone: "text-muted-foreground" },
  brain_unavailable: { symbol: "▲", tone: "text-destructive" },
  archived: { symbol: "■", tone: "text-muted-foreground" },
};

/**
 * The glyph before a Bot row's preview (DESIGN.md §17): pending approvals show `!` in `warning` over any state but an
 * archived Bot or an unavailable brain, which keep theirs.
 */
function rowGlyph(bot: BotView): RowGlyph | null {
  if (bot.pendingApprovals > 0 && bot.state !== "archived" && bot.state !== "brain_unavailable") {
    return { symbol: "!", tone: "text-warning", label: tCount("shell.approvals", bot.pendingApprovals) };
  }
  const glyph = STATE_GLYPHS[bot.state];
  return glyph === null ? null : { ...glyph, label: t(`conversation.state.${bot.state}`) };
}

/** A Bot row's accessible label: name, role and state, then its pending approvals in words while it has any. */
function rowLabel(bot: BotView): string {
  const label = t("conversation.botLabel", { name: bot.name, role: bot.role, status: t(`conversation.state.${bot.state}`) });
  return bot.pendingApprovals > 0
    ? t("shell.botLabelWithApprovals", { label, approvals: tCount("shell.approvals", bot.pendingApprovals) })
    : label;
}

/** Resolves the brand mark asset for `scheme`: dark uses `dark` when supplied, else `light`. */
export function brandMarkSource(mark: BrandMark, scheme: "light" | "dark"): ImageAsset {
  return scheme === "dark" ? (mark.dark ?? mark.light) : mark.light;
}

/**
 * The sidebar of the window (DESIGN.md §16, §23): All, the Bot list and the Channels (ADR-0080) in Bots mode, the settings
 * pages in Settings mode.
 */
export function ShellSidebar(props: { appMenu: () => readonly DesktopMenuItem[] }) {
  // Over Mica (Windows) the sidebar shares the window's canvas; elsewhere it is its own `sidebar` surface (DESIGN.md §20).
  return (
    <View testID="shell-sidebar" class={drawsWindowBackdrop() ? "flex-1 border-r border-sidebar-border" : "flex-1 bg-sidebar border-r border-sidebar-border"}>
      <If when={route().mode === "settings"} else={<BotList appMenu={props.appMenu} />}>
        <SettingsNav />
      </If>
    </View>
  );
}

/** The live Host status line shared by both sidebars, with its trailing control. The Gallery's preview drives it in development builds only. */
function StatusFooter(props: { children?: JSX.Element }) {
  const shownState = () =>
    process.env.NODE_ENV !== "production" && route().mode === "gallery" ? (previewHostState() ?? hostState()) : hostState();
  return (
    <View class="h-12 shrink-0 flex-row items-center justify-between gap-2 pl-4 pr-3 border-t border-sidebar-border">
      <HostStatus testID="host-status" state={shownState()} />
      {props.children}
    </View>
  );
}

function NewBotButton() {
  return (
    <Button
      variant="ghost"
      testID="conv-new-bot"
      size="icon-sm"
      accessibilityLabel={t("shell.newBot")}
      accessibilityHint={shortcutLabel("mod+n")}
      onPress={() => openBotSheet({ mode: "new" })}
    >
      <Icon name="plus" />
    </Button>
  );
}

function BotList(props: { appMenu: () => readonly DesktopMenuItem[] }) {
  let search: InputRef | undefined;
  const bots = () => filteredBots();
  const needsYou = () => boardView()?.needsYou ?? 0;
  const emptyText = () => {
    const query = botQuery().trim();
    return query === "" ? t("shell.noBots") : t("shell.noMatch", { query });
  };
  const view = (
    <View role="navigation" accessibilityLabel={t("shell.bots")} class="flex-1">
      <ColumnHeader testID="sidebar-header" column="sidebar" class="h-13 flex-row items-center justify-between gap-2 px-3">
        <If
          when={brandUi.mark}
          else={
            <>
              <If when={showsInWindowAppMenu()} else={<View />}>
                <AppMenuButton items={props.appMenu} />
              </If>
              <NewBotButton />
            </>
          }
        >
          {(brandMark) => (
            <>
              <View testID="sidebar-brand" class="min-w-0 flex-1 flex-row items-center gap-2">
                <Image
                  testID="sidebar-brand-mark"
                  src={brandMarkSource(brandMark(), colorScheme())}
                  accessibilityElementsHidden
                  class="size-5 shrink-0"
                />
                <Text
                  testID="sidebar-brand-name"
                  class="min-w-0 flex-1 text-sm font-semibold text-sidebar-foreground line-clamp-1"
                >
                  {brand.productName}
                </Text>
              </View>
              <View class="shrink-0 flex-row items-center gap-1">
                <If when={showsInWindowAppMenu()}>
                  <AppMenuButton items={props.appMenu} />
                </If>
                <NewBotButton />
              </View>
            </>
          )}
        </If>
      </ColumnHeader>
      <View class="px-3 pb-2">
        <InputGroup class="h-8 flex-row items-center">
          <InputGroupAddon align="inline-start">
            <Icon name="search" class="size-4 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            ref={(node) => {
              search = node;
            }}
            testID="bot-search"
            placeholder={t("shell.search")}
            accessibilityLabel={t("shell.searchBots")}
            value={botQuery()}
            onChange={(e) => setBotQuery(e.value)}
          />
          <If when={botQuery() === ""}>
            <InputGroupAddon align="inline-end">
              <Kbd>{shortcutLabel("mod+f")}</Kbd>
            </InputGroupAddon>
          </If>
        </InputGroup>
      </View>
      <View class="px-2">
        <Item
          size="sm"
          testID="shell-all"
          selected={route().mode === "bots" && boardShown()}
          accessibilityLabel={needsYou() > 0 ? `${t("shell.all")}, ${tCount("shell.needYou", needsYou())}` : t("shell.all")}
          onPress={openBoard}
          class="px-3 py-1.5"
        >
          <ItemMedia><Icon name="layout-dashboard" class="size-4 text-muted-foreground" /></ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("shell.all")}</ItemTitle>
          </ItemContent>
          <ItemActions>
            <If when={needsYou() > 0}>
              <Badge
                testID="shell-all-need-you"
                variant="warning"
                accessibilityLabel={tCount("shell.needYou", needsYou())}
              >
                !
                {formatNumber(needsYou())}
              </Badge>
            </If>
          </ItemActions>
        </Item>
        <BrandPageRows />
      </View>
      <Text role="header" accessibilityLevel={2} class="text-xs px-4 pt-2 pb-1 font-medium text-muted-foreground">
        {t("shell.bots")}
      </Text>
      <List
        testID="bot-list"
        role="list"
        accessibilityLabel={t("shell.bots")}
        class="flex-1"
        contentClass="px-2 gap-0.5"
        each={bots()}
        keyExtractor={(bot) => bot.id}
        estimatedItemSize={52}
        empty={<Text class="text-xs px-2 py-1 text-muted-foreground">{emptyText()}</Text>}
      >
        {(bot) => (
          <Item
            size="sm"
            testID={`conv-bot-${bot().id}`}
            selected={route().mode === "bots" && bot().id === centreBotId()}
            accessibilityLabel={rowLabel(bot())}
            onPress={() => chooseBot(bot().id)}
            class="px-3 py-2"
          >
            <ItemMedia><BotAvatar bot={bot()} testID={`conv-bot-${bot().id}-avatar`} /></ItemMedia>
            <ItemContent class="gap-0.5">
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <ItemTitle>{bot().name}</ItemTitle>
                </View>
                <If when={botPreviewTime(bot())}>
                  {(time) => (
                    <Text testID={`conv-bot-${bot().id}-time`} class="shrink-0 text-xs text-muted-foreground">
                      {time()}
                    </Text>
                  )}
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <If when={botPreviewText(bot())}>
                    <ItemDescription class="line-clamp-1 text-xs">
                      <If when={rowGlyph(bot())}>
                        {(glyph) => (
                          <View testID={`conv-bot-${bot().id}-state`} accessible accessibilityLabel={glyph().label}>
                            <Text class={`text-xs font-semibold ${glyph().tone}`}>{glyph().symbol}</Text>
                          </View>
                        )}
                      </If>
                      {botPreviewText(bot())}
                    </ItemDescription>
                  </If>
                </View>
                <If when={bot().pendingApprovals > 0}>
                  <Badge
                    testID={`conv-bot-${bot().id}-approvals`}
                    variant="warning"
                    accessibilityLabel={tCount("shell.approvals", bot().pendingApprovals)}
                  >
                    !
                    {formatNumber(bot().pendingApprovals)}
                  </Badge>
                </If>
              </View>
            </ItemContent>
          </Item>
        )}
      </List>
      <ChannelList />
      <UpdateReadyNotice />
      <UsageButton />
      <StatusFooter>
        <Button
          variant="ghost"
          testID="open-settings"
          size="icon-sm"
          accessibilityLabel={t("shell.settings")}
          accessibilityHint={shortcutLabel("mod+,")}
          onPress={() => openSettings()}
        >
          <Icon name="settings" />
        </Button>
      </StatusFooter>
    </View>
  );
  // Find Bot (`mod+f`) focuses the field, also when it switched to Bots mode and so mounted this list.
  effect(() => {
    if (consumeBotSearchRequest(botSearchRequests())) search?.focus();
  });
  return view;
}

/**
 * Windows and Linux show no global menu bar (Shortcuts board): the same application menu opens from this button, each
 * top-level menu as a submenu (as a menu bar's), so every item stays reachable with the keyboard alone and the menu
 * fits at any window height and display scale. Their shortcuts work either way.
 */
function AppMenuButton(props: { items: () => readonly DesktopMenuItem[] }) {
  const sections = () => appMenuSections(props.items());
  return (
    <DropdownMenu
      testID="app-menu"
      trigger={<Button variant="ghost" testID="app-menu-btn" size="icon-sm" accessibilityLabel={t("shell.appMenu")}><Icon name="ellipsis" /></Button>}
    >
      <Each of={sections()} key={(section) => section.label}>
        {(section) => (
          <DropdownMenuSub label={section().label}>
            <Each of={section().entries} key={(entry) => entry.label}>
              {(entry) => {
                const shortcut = () => (entry().shortcut === undefined ? undefined : shortcutLabel(entry().shortcut!));
                return (
                  <If
                    when={entry().checked !== undefined}
                    else={
                      <DropdownMenuItem disabled={entry().disabled} shortcut={shortcut()} onSelect={entry().onSelect}>
                        {entry().label}
                      </DropdownMenuItem>
                    }
                  >
                    <DropdownMenuCheckboxItem
                      checked={entry().checked === true}
                      disabled={entry().disabled}
                      shortcut={shortcut()}
                      onSelect={entry().onSelect}
                    >
                      {entry().label}
                    </DropdownMenuCheckboxItem>
                  </If>
                );
              }}
            </Each>
          </DropdownMenuSub>
        )}
      </Each>
    </DropdownMenu>
  );
}

const PAGE_TEST_IDS: Readonly<Record<SettingsPage, string>> = {
  general: "settings-nav-general",
  agents: "settings-nav-agents",
  "agents/pi": "settings-nav-agents",
  skills: "settings-nav-skills",
  connectors: "settings-nav-connectors",
  abilities: "settings-nav-abilities",
  updates: "settings-nav-updates",
  device: "settings-nav-device",
  mcp: "settings-nav-mcp",
  apps: "settings-nav-apps",
};

/** Each page's icon in the navigation (Lucide, as the Claude app's settings list draws one per item). */
const PAGE_ICONS: Readonly<Record<SettingsPage, IconName>> = {
  general: "settings",
  agents: "sparkles",
  "agents/pi": "sparkles",
  skills: "blocks",
  connectors: "plug",
  abilities: "shield",
  updates: "circle-arrow-up",
  device: "activity",
  mcp: "wrench",
  apps: "monitor",
};

/** A page this build has: Use from other apps only when it serves an MCP server to other apps (ADR-065 D2). */
const builtPage = (page: SettingsPage) => page !== "apps" || connectView()?.inboundMcp != null;

/**
 * The pages whose name holds `query` (case-folded) or that have a setting whose name does, in their groups, each with those
 * settings; an empty query lists every page and no setting.
 */
export function settingsNavGroups(query: string): { advanced: boolean; pages: SettingsPage[]; settings: IndexedSetting[] }[] {
  const needle = query.trim().toLocaleLowerCase();
  const found = findSettings(query);
  return SETTINGS_NAV.map((group) => {
    const pages = group.pages.filter(
      (page) =>
        builtPage(page) &&
        (needle === "" || t(`settings.page.${page}`).toLocaleLowerCase().includes(needle) || found.some((setting) => setting.page === page)),
    );
    return { advanced: group.advanced, pages, settings: found.filter((setting) => pages.includes(setting.page)) };
  }).filter((group) => group.pages.length > 0);
}

function SettingsNav() {
  const query = signal("");
  const current = () => {
    const now = route();
    return now.mode === "settings" ? (now.page === "agents/pi" ? "agents" : now.page) : null;
  };
  return (
    <View role="navigation" accessibilityLabel={t("shell.settingsPages")} class="flex-1">
      <ColumnHeader testID="settings-nav-header" column="sidebar" class="h-13 flex-row items-center px-2">
        <Item
          size="sm"
          testID="settings-back"
          onPress={openBots}
          accessibilityLabel={t("shell.backToBots")}
          class="px-3 py-2"
        >
          <ItemMedia><Icon name="chevron-left" class="text-link" /></ItemMedia>
          <ItemContent class="gap-0.5">
            <ItemTitle>{t("shell.back")}</ItemTitle>
          </ItemContent>
        </Item>
      </ColumnHeader>
      <View class="px-3 pb-2">
        <InputGroup class="h-8 flex-row items-center">
          <InputGroupAddon align="inline-start">
            <Icon name="search" class="size-4 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            testID="settings-search"
            placeholder={t("shell.search")}
            accessibilityLabel={t("settings.search")}
            value={query()}
            onChange={(e) => query.set(e.value)}
          />
        </InputGroup>
      </View>
      <Scroll testID="settings-nav-scroll" class="flex-1" contentClass="px-2 gap-0.5">
        <Each of={settingsNavGroups(query())} key={(group) => group.pages.join(" ")}>
          {(group) => (
            <View class="gap-0.5">
              <If when={group().advanced}>
                <Text testID="settings-nav-advanced" role="header" accessibilityLevel={3} class="px-3 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                  {t("settings.advanced")}
                </Text>
              </If>
              <Each of={group().pages} key={(page) => page}>
                {(page) => (
                  <>
                    <Item
                      size="sm"
                      testID={PAGE_TEST_IDS[page()]}
                      selected={current() === page()}
                      onPress={() => openSettings(page())}
                      accessibilityLabel={t(`settings.page.${page()}`)}
                      class="px-3 py-2"
                    >
                      <ItemMedia><Icon name={PAGE_ICONS[page()]} class="text-muted-foreground" /></ItemMedia>
                      <ItemContent class="gap-0.5">
                        <ItemTitle>{t(`settings.page.${page()}`)}</ItemTitle>
                      </ItemContent>
                    </Item>
                    <Each of={group().settings.filter((setting) => setting.page === page())} key={(setting) => setting.label}>
                      {(setting) => (
                        <Item
                          size="sm"
                          testID={`settings-found-${setting().label}`}
                          onPress={() => openSettings(setting().page, setting().label)}
                          accessibilityLabel={setting().label}
                          class="py-1.5 pl-10 pr-3"
                        >
                          <ItemContent class="gap-0.5">
                            <ItemDescription>{setting().label}</ItemDescription>
                          </ItemContent>
                        </Item>
                      )}
                    </Each>
                  </>
                )}
              </Each>
              <Separator class="my-1.5 mx-3" />
            </View>
          )}
        </Each>
        <If when={settingsNavGroups(query()).length === 0}>
          <Text testID="settings-search-empty" class="px-3 py-2 text-xs text-muted-foreground">{t("settings.searchEmpty")}</Text>
        </If>
      </Scroll>
      <StatusFooter />
    </View>
  );
}
