import { formatNumber, t, tCount } from "../../i18n.ts";
import { QuietEmpty } from "./EmptyStates.tsx";
import { cleanup, effect, type JSX, Scroll, signal, Text, untracked, View, type ViewRef } from "nsh";
import { shortcutLabel } from "../../desktop.ts";
import { briefBlocks, briefTitle } from "../conversation/genui/Brief.tsx";
import {
  allBotsPanel,
  boardPins,
  boardView,
  botSettingsTabOpen,
  claimInspectorTabFocus,
  closeBotSettings,
  closeDocTab,
  closeMemoryTab,
  closePreviewTab,
  docItem,
  docTabs,
  editSelectedBot,
  focusThread,
  inspector,
  memoryTab,
  openArtifact,
  overviewBotFilter,
  overviewBots,
  panelThreadId,
  previewTabOpen,
  reloadBotLibrary,
  reloadOverview,
  setOverviewBotFilter,
  selectedBot,
  selectedBotThreads,
  settlePendingArtifact,
  showDocTab,
  type DocTab,
  type InspectorTab,
  showInspectorTab,
  showPagePane,
  shownPageId,
  botById,
  widgetDetail,
  widgetDetailItem,
} from "../../store.ts";
import type { BotView } from "../../../../src/host/conversation/view.ts";
import type { ThreadGroup } from "../../../../src/host/threads/project.ts";
import { BotMemoryTab, memoryTabTitle, MemoryOverLimitAlert } from "../conversation/BotMemoryPanel.tsx";
import { BotSettingsPane } from "../conversation/BotSettingsPane.tsx";
import { ThreadPane } from "../conversation/ThreadChat.tsx";
import { WidgetDetailPane } from "../conversation/genui/Details.tsx";
import { EffectPreview } from "../effects/EffectPreview.tsx";
import { ArtifactCarousel, artifactTitle, botLibraryRead, LibrarySection, overviewLibraryRead } from "../threads/Artifacts.tsx";
import { RoutinesGroup } from "../threads/Routines.tsx";
import type { BrowserTabView } from "../../../../src/bridge/domains/browser.ts";
import { BrowserPane } from "../browser/BrowserPane.tsx";
import { browserShown, closePage, openPage, pageTabs, pageTitle, pollBrowserView } from "../browser/state.ts";
import { SuggestedGroup } from "../threads/Suggested.tsx";
import { ThreadList } from "../threads/ThreadList.tsx";
import { ColumnHeader } from "./ColumnHeader.tsx";
import { InspectorHideButton } from "./InspectorToggle.tsx";
import { inspectorWide, toggleInspectorWide } from "./paneWidths.ts";
import { fitClosables } from "./stripFit.ts";
import { WorkspaceContract } from "./WorkspaceContract.tsx";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  Icon,
  type IconName,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  cn,
} from "../../ui/index.ts";
import { BotAvatar } from "../../components/index.ts";

/**
 * The right panel (DESIGN.md §16, §23), a browser-like tab strip (owner 2026-12-05): Threads and Library of the selected
 * Bot always, then closable tabs: each document opened (a widget's or a report's detail panel, DESIGN.md §12, §22,
 * #2702 D11) and Preview (external operations, §26) once opened. Closed by default; the store closes it below 1100 pt
 * of window width. Threads holds what the Bot does: its routines, suggestions and thread groups; Library (owner
 * 2026-12-06, as the Grok app's Bot page) what it made, under its name. Edit Bot… opens the Bot's settings as a closable
 * tab of their own (owner 2026-12-07), and each thread opened (a Threads row, a thread card, the activity pill) its own
 * conversation in a closable tab, where the owner talks to that thread directly (owner 2026-12-08).
 */
export function Inspector() {
  // A Library artifact of another thread opens once that thread shows (DESIGN.md §29).
  effect(settlePendingArtifact);
  // A shown web page's title, address and driver change without the renderer asking (ADR-0073).
  effect(() => pollBrowserView(inspector() === "page"));
  cleanup(() => pollBrowserView(false));
  return (
    <View
      testID="inspector"
      role="region"
      accessibilityLabel={t("shell.inspector")}
      class="flex-1 border-l border-border"
    >
      {/* A browser-like strip in the window's title bar row: the tabs, then Widen and Hide (DESIGN.md §23). */}
      <ColumnHeader testID="inspector-header" column="inspector" class="h-13 flex-row items-center gap-1 pl-2 pr-2" frameClass="border-b border-border">
        <View class="min-w-0 flex-1" onLayout={(event) => stripWidth.set(event.bounds.size.width)}>
          <Tabs value={stripValue()} onValueChange={chooseStripTab} class="flex-1">
            <TabsList variant="chips" testID="inspector-tabs" accessibilityLabel={t("shell.inspectorTabs")} class="flex-1 overflow-hidden">
              <InspectorTabButton tab="threads" index={0} />
              <InspectorTabButton tab="library" index={1} />
              <Each of={shownClosables()} key={(tab) => tab.value}>
                {(tab) => <ClosableStripTab tab={tab()} compact={stripFit().compact} />}
              </Each>
            </TabsList>
          </Tabs>
        </View>
        <If when={browserShown()}>
          <Tooltip content={t("browser.newTab")} placement="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              testID="inspector-new-page"
              accessibilityLabel={t("browser.newTab")}
              class="shrink-0"
              onPress={() => void openPage()}
            >
              <Icon name="plus" />
            </Button>
          </Tooltip>
        </If>
        <If when={hiddenClosables().length > 0}>
          <DropdownMenu
            testID="inspector-tabs-more-menu"
            align="end"
            trigger={
              <Button
                variant="ghost"
                size="sm"
                testID="inspector-tabs-more"
                accessibilityLabel={tCount("shell.moreTabs", hiddenClosables().length)}
                class="shrink-0 gap-0.5 px-1.5"
              >
                <Icon name="chevron-down" class="size-3.5" />
                {formatNumber(hiddenClosables().length)}
              </Button>
            }
          >
            <Each of={closables()} key={(tab) => tab.value}>
              {(tab) => (
                <DropdownMenuCheckboxItem
                  testID={`${tab().testID}-menu`}
                  checked={stripValue() === tab().value}
                  onSelect={() => chooseStripTab(tab().value)}
                >
                  {closableTitle(tab())}
                </DropdownMenuCheckboxItem>
              )}
            </Each>
          </DropdownMenu>
        </If>
        <Button
          variant="ghost"
          testID="inspector-widen"
          size="icon-sm"
          accessibilityLabel={t(inspectorWide() ? "shell.narrowInspector" : "shell.widenInspector")}
          onPress={toggleInspectorWide}
        >
          <Icon name={inspectorWide() ? "minimize-2" : "maximize-2"} />
        </Button>
        <InspectorHideButton />
      </ColumnHeader>
      <If when={inspector() === "document"}>
        <If when={widgetDetailItem()}>{(item) => <WidgetDetailPane item={item()} />}</If>
      </If>
      <If when={inspector() === "threads" ? panelThreadId() : null}>
        {(id) => (
          // One pane per thread: each gets its own transcript and a fresh composer, so a draft never carries over.
          <Each of={[id()]} key={(each) => each}>
            {() => <ThreadPane />}
          </Each>
        )}
      </If>
      <If when={inspector() === "preview"}>
        <EffectPreview emptyText={t("preview.empty")} />
      </If>
      <If when={inspector() === "page"}>
        <BrowserPane />
      </If>
      <If when={inspector() === "settings"}>
        <If when={settingsBot()} else={<QuietEmpty icon="panel-right" title={t("shell.noBot")} />}>
          {(bot) => (
            // One pane per Bot: switching Bots saves the last one's typing and reads the next one's settings.
            <Each of={[bot().id]} key={(id) => id}>
              {() => <BotSettingsPane bot={bot()} models={boardView()?.models ?? []} />}
            </Each>
          )}
        </If>
      </If>
      <If when={inspector() === "memory"}>
        <If when={settingsBot()} else={<QuietEmpty icon="panel-right" title={t("shell.noBot")} />}>
          {(bot) => (
            <If when={memoryTab()}>{(view) => <BotMemoryTab bot={bot()} view={view()} />}</If>
          )}
        </If>
      </If>
      <If when={(inspector() === "threads" && panelThreadId() === null) || inspector() === "library"}>
        <Scroll testID="inspector-scroll" class="flex-1" contentClass="p-4 gap-4">
          <If when={!allBotsPanel()} else={<OverviewPanel />}>
            <If when={selectedBot()} else={<QuietEmpty icon="panel-right" title={t("shell.noBot")} />}>
              {(bot) => (
                <View class="gap-4">
                  <If when={inspector() === "threads"}>
                    <ThreadsTab botId={bot().id} />
                  </If>
                  <If when={inspector() === "library"}>
                    <LibraryTab bot={bot()} />
                  </If>
                </View>
              )}
            </If>
          </If>
        </Scroll>
      </If>
    </View>
  );
}

/** The strip's width, as laid out: how many closable tabs fit beside the pinned ones, and how. */
const stripWidth = signal(0);
/**
 * A tab of the strip after Threads and Library: a report pinned to the board (it does not close), the Bot's settings or
 * memory, an opened document, or Preview.
 */
interface ClosableTabEntry {
  readonly value: string;
  readonly testID: string;
  readonly doc: DocTab | null;
  /** A report pinned to the board (ADR-0090 D6): first in the strip, without ✕; unpinned from its panel. */
  readonly pinned?: true;
  /** A web page of the in-app browser (ADR-0073 D5). */
  readonly page: BrowserTabView | null;
}

/** The Bot whose settings the settings tab shows: the selected one, unless it is archived or the overview shows. */
const settingsBot = (): BotView | undefined => {
  if (allBotsPanel()) return undefined;
  const bot = selectedBot();
  return bot === undefined || bot.archived ? undefined : bot;
};

/**
 * Every closable tab in the strip's order: the Bot's settings and memory once opened, the documents as opened,
 * Preview, then the web pages, oldest first (ADR-0073 D5).
 */
function closables(): ClosableTabEntry[] {
  const bot = allBotsPanel() ? undefined : selectedBot();
  const pins = bot === undefined ? [] : boardPins(bot.id);
  const pinnedKeys = new Set(pins.map((pin) => pin.itemKey));
  const board = pins.map((pin): ClosableTabEntry => ({
    value: docValue(pin), testID: `inspector-board-${pin.itemKey}`, page: null, pinned: true,
    doc: docTabs().find((doc) => doc.botId === bot!.id && doc.itemKey === pin.itemKey)
      ?? { botId: bot!.id, threadId: pin.threadId, itemKey: pin.itemKey, tab: "report", restoreFocus: () => {} },
  }));
  const docs = docTabs()
    .filter((doc) => !(doc.botId === bot?.id && pinnedKeys.has(doc.itemKey)))
    .map((doc) => ({ value: docValue(doc), testID: `inspector-doc-${doc.itemKey}`, doc, page: null }));
  const settings = botSettingsTabOpen() && settingsBot() !== undefined
    ? [{ value: "settings", testID: "inspector-tab-settings", doc: null, page: null }] : [];
  const memory = memoryTab() !== null && settingsBot() !== undefined
    ? [{ value: "memory", testID: "inspector-tab-memory", doc: null, page: null }] : [];
  const preview = previewTabOpen() ? [{ value: "preview", testID: "inspector-tab-preview", doc: null, page: null }] : [];
  const pages = pageTabs().map((page) => ({ value: pageValue(page.id), testID: `inspector-page-${page.id}`, doc: null, page }));
  return [...board, ...settings, ...memory, ...docs, ...preview, ...pages];
}

/** A web page's value in the strip. */
const pageValue = (id: string) => `page:${id}`;

/** The closable tabs as the strip's width lets them show (DESIGN.md §23). */
function stripFit(): { shown: ClosableTabEntry[]; compact: boolean } {
  const all = closables();
  const fit = fitClosables({
    width: stripWidth(),
    count: all.length,
    selected: all.findIndex((tab) => tab.value === stripValue()),
    pinnedCount: threadsWaiting() > 0,
    plus: browserShown(),
  });
  return { shown: all.slice(fit.from, fit.to), compact: fit.compact };
}

const shownClosables = () => stripFit().shown;

function hiddenClosables(): ClosableTabEntry[] {
  const shown = new Set(shownClosables().map((tab) => tab.value));
  return closables().filter((tab) => !shown.has(tab.value));
}

/** A closable tab's name: the Bot's settings, the document's title (as its tile says it), Preview, or the page's title. */
function closableTitle(tab: ClosableTabEntry): string {
  if (tab.page !== null) return tab.page.clean ? t("browser.cleanTitle", { title: pageTitle(tab.page, t("browser.newTab")) }) : pageTitle(tab.page, t("browser.newTab"));
  if (tab.value === "settings") return t("botSettings.tab", { name: settingsBot()?.name ?? "" });
  if (tab.value === "memory") return memoryTabTitle(memoryTab());
  if (tab.doc === null) return t("shell.tab.preview");
  const item = docItem(tab.doc);
  // A pinned report whose thread is not read yet is named by the board alone until it is.
  if (tab.pinned) return item?.kind === "report" ? t("board.tab", { title: artifactTitle(item) }) : t("board.name");
  if (item === null) return "";
  return item.kind === "brief" ? briefTitle(briefBlocks(tab.doc.botId, tab.doc.threadId, item)) : artifactTitle(item);
}

function ClosableStripTab(props: { tab: ClosableTabEntry; compact: boolean }) {
  const doc = () => props.tab.doc;
  const page = () => props.tab.page;
  const icon = (): IconName => {
    if (page() !== null) return "globe";
    if (props.tab.value === "settings" || props.tab.value === "memory") return PINNED_ICONS[props.tab.value];
    if (doc() === null) return PINNED_ICONS.preview;
    if (props.tab.pinned) return "square-kanban";
    return docItem(doc()!)?.kind === "report" ? "file-text" : "layout-dashboard";
  };
  return (
    <ClosableTab
      value={props.tab.value}
      testID={props.tab.testID}
      icon={icon()}
      lead={page() === null ? undefined : <PageLead page={page()!} />}
      title={closableTitle(props.tab)}
      compact={props.compact}
      closable={props.tab.pinned !== true}
      accessibilityLabel={props.tab.value === "preview" ? `${t("shell.tab.preview")} (${shortcutLabel("mod+alt+3")})` : closableTitle(props.tab)}
      onClose={() => {
        const current = doc();
        const shownPage = page();
        if (shownPage !== null) void closePage(shownPage.id);
        else if (props.tab.value === "settings") closeBotSettings();
        else if (props.tab.value === "memory") closeMemoryTab();
        else if (current === null) closePreviewTab();
        else closeDocTab(current.botId, current.itemKey);
      }}
    />
  );
}

/** A web page tab's lead: the avatar of the Bot that opened it, else a globe (the person opened it). */
function PageLead(props: { page: BrowserTabView }) {
  const bot = () => (props.page.opener.kind === "bot" ? botById(props.page.opener.botId) : undefined);
  return (
    <If when={bot()} else={<Icon name="globe" class="size-3.5 shrink-0" />}>
      {(each) => <BotAvatar bot={each()} size="xs" class="size-4 shrink-0" />}
    </If>
  );
}

/** A document tab's value in the strip. */
const docValue = (doc: Pick<DocTab, "itemKey">) => `doc:${doc.itemKey}`;

/** The strip's selected tab: the shown document's, else the tab under it. */
function stripValue(): string | undefined {
  const pane = inspector();
  if (pane === "page") {
    const id = shownPageId();
    return id === null ? undefined : pageValue(id);
  }
  if (pane !== "document") return pane ?? undefined;
  const detail = widgetDetail();
  return detail === null ? undefined : docValue(detail);
}

function chooseStripTab(value: string): void {
  const pinned = closables().find((tab) => tab.pinned && tab.value === value)?.doc;
  if (pinned != null && !docTabs().some((each) => docValue(each) === value && each.botId === pinned.botId)) {
    // A pinned report opens like a Library tile: its thread is read first when it is not at hand.
    openArtifact({ botId: pinned.botId, threadId: pinned.threadId, key: pinned.itemKey, tab: "report" }, "library");
    return;
  }
  const doc = docTabs().find((each) => docValue(each) === value);
  if (value.startsWith("page:")) showPagePane(value.slice("page:".length));
  else if (doc !== undefined) showDocTab(doc.botId, doc.itemKey);
  else showInspectorTab(value as InspectorTab);
}

/**
 * A closable tab, as a browser's: the tab, then its ✕ over its trailing end (a button of its own, so a press on it never
 * selects the tab). ✕ shows on the selected tab and under the pointer only, so the others keep the room (ADR-0073 D5).
 * Widths follow `stripFit.ts`. Screen readers hear the tab and "Close …" as two elements.
 */
function ClosableTab(props: {
  value: string;
  testID: string;
  icon: IconName;
  /** Drawn in place of the icon: a web page's Bot avatar. */
  lead?: JSX.Element;
  title: string;
  /** The others show only their icon (a crowded strip); the selected one keeps its title. */
  compact: boolean;
  /** False for a report pinned to the board: it has no ✕. */
  closable?: boolean;
  accessibilityLabel: string;
  onClose: () => void;
}) {
  const hovered = signal(false);
  const selected = () => stripValue() === props.value;
  const closable = () => props.closable !== false && (selected() || (hovered() && !props.compact));
  const titled = () => !props.compact || selected();
  const size = () => {
    if (selected()) return "relative min-w-28 max-w-40 flex-1";
    return props.compact ? "relative w-9 shrink-0" : "relative min-w-20 max-w-30 flex-1";
  };
  return (
    <View class={size()} onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
      <Tooltip content={props.title} placement="bottom">
        <TabsTrigger
          testID={props.testID}
          value={props.value}
          accessibilityLabel={props.accessibilityLabel}
          class={titled() ? cn("justify-start", closable() && "pr-7") : "justify-center px-0"}
        >
          {props.lead ?? <Icon name={props.icon} class="size-3.5 shrink-0" />}
          {titled() ? props.title : null}
        </TabsTrigger>
      </Tooltip>
      <If when={closable()}>
        <View class="absolute right-1 top-1">
          <Button
            variant="ghost"
            size="icon-xs"
            testID={`${props.testID}-close`}
            accessibilityLabel={t("shell.closeTab", { title: props.title })}
            onPress={props.onClose}
          >
            <Icon name="x" class="size-3.5" />
          </Button>
        </View>
      </If>
    </View>
  );
}

/**
 * Threads: task status only (DESIGN.md §23). A memory alert while MEMORY.md is over its limit, the Bot's routines (as
 * the Grok app lists them) and its suggestions while it observes, the artifacts of the centre's `main` (§29), then the
 * Bot's groups as on All, without the Bot's name, `main`'s row selected. A row opens its thread here in the list's place,
 * under ‹ Back (owner 2026-12-08). New thread lives in the conversation header.
 */
function ThreadsTab(props: { botId: string }) {
  const groups = () => selectedBotThreads()?.groups ?? [];
  const current = () => selectedBot()?.mainThreadId ?? null;
  return (
    <View class="gap-4">
      <MemoryOverLimitAlert botId={props.botId} />
      <RoutinesGroup />
      <SuggestedGroup />
      <If when={focusThread()}>{(thread) => <ArtifactCarousel thread={thread()} />}</If>
      <ThreadList
        testID="inspector-threads"
        groups={groups()}
        listKey={props.botId}
        withBot={false}
        selectedThreadId={current()}
      />
    </View>
  );
}


/**
 * The right panel over the overview (DESIGN.md §23, owner 2026-12-10): the Threads and Library tabs for every Bot, with
 * one chip per Bot to show only its threads and artifacts. A thread row opens that thread here under ‹ Back, and the
 * centre stays on the overview.
 */
function OverviewPanel() {
  const filter = () => {
    const chosen = overviewBotFilter();
    return chosen !== null && overviewBots().some((bot) => bot.id === chosen) ? chosen : null;
  };
  return (
    <View testID="inspector-overview" class="gap-4">
      <If when={overviewBots().length > 1}>
        <View testID="inspector-bot-filter" role="group" accessibilityLabel={t("overview.botFilter")} class="flex-row flex-wrap items-center gap-1.5">
          <BotChip value={null} label={t("overview.allBots")} selected={filter() === null} />
          <Each of={overviewBots()} key={(bot) => bot.id}>
            {(bot) => <BotChip value={bot().id} label={bot().name} selected={filter() === bot().id} />}
          </Each>
        </View>
      </If>
      <If when={inspector() === "threads"}>
        <If
          when={filteredGroups(filter()).length > 0}
          else={<QuietEmpty testID="inspector-overview-empty" icon="circle-check" title={t("overview.noThreads")} class="py-10" />}
        >
          <ThreadList testID="inspector-threads" groups={filteredGroups(filter())} listKey="board" withBot />
        </If>
      </If>
      <If when={inspector() === "library"}>
        <LibrarySection read={() => overviewLibraryRead(filter())} withBot onRetry={reloadOverview} />
      </If>
    </View>
  );
}

/** One Bot chip of the overview's right panel; null is every Bot. */
function BotChip(props: { value: string | null; label: string; selected: boolean }) {
  return (
    <Button
      testID={`inspector-bot-filter-${props.value ?? "all"}`}
      size="xs"
      variant={props.selected ? "default" : "secondary"}
      selected={props.selected}
      onPress={() => setOverviewBotFilter(props.value)}
      class={cn("rounded-full px-3", props.selected && "selected:bg-primary")}
    >
      {props.label}
    </Button>
  );
}

/** The overview's groups, only `botId`'s threads while a chip picks one Bot (a filtered group counts what it lists). */
function filteredGroups(botId: string | null): readonly ThreadGroup[] {
  const groups = boardView()?.groups ?? [];
  if (botId === null) return groups;
  return groups.flatMap((group) => {
    const threads = group.threads.filter((thread) => thread.botId === botId);
    return threads.length === 0 ? [] : [{ ...group, threads, total: threads.length }];
  });
}

/** The threads that wait on the owner (the selected Bot's, or every Bot's over the overview): they need you, or are ready for review. */
function threadsWaiting(): number {
  return ((allBotsPanel() ? boardView()?.groups : selectedBotThreads()?.groups) ?? [])
    .filter((group) => group.status === "needs_you" || group.status === "ready_for_review")
    .reduce((sum, group) => sum + group.total, 0);
}

/** The pinned tabs' icons: they show no words, as a browser's pinned tabs, so the documents get the strip's width. */
const PINNED_ICONS = { threads: "list-checks", library: "library-big", preview: "eye", settings: "settings", memory: "file-text" } as const satisfies Record<InspectorTab, IconName>;

/**
 * One pinned tab of the right panel (Threads, Library): its icon, its name in a tooltip and its label. When it replaced a detail panel that had the focus (`mod+alt+1..2`, a press on it), it
 * takes the focus once it mounts, as the newly selected tab of a tab list does (DESIGN.md §12, §22).
 */
function InspectorTabButton(props: { tab: InspectorTab; index: number }) {
  let node: ViewRef | undefined;
  const tabLabel = () => {
    const name = `${t(`shell.tab.${props.tab}`)} (${shortcutLabel(`mod+alt+${props.index + 1}`)})`;
    const waiting = props.tab === "threads" ? threadsWaiting() : 0;
    return waiting > 0 ? `${name}, ${tCount("shell.threadsWaiting", waiting)}` : name;
  };
  cleanup(() => {
    node = undefined;
  });
  const view = (
    <Tooltip content={t(`shell.tab.${props.tab}`)} placement="bottom">
      <TabsTrigger
        testID={`inspector-tab-${props.tab}`}
        value={props.tab}
        accessibilityLabel={tabLabel()}
        class="shrink-0"
        ref={(next) => {
          node = next;
        }}
      >
        <Icon name={PINNED_ICONS[props.tab]} />
        <If when={props.tab === "threads" && threadsWaiting() > 0}>
          <Badge variant="secondary" class="self-center">{String(threadsWaiting())}</Badge>
        </If>
      </TabsTrigger>
    </Tooltip>
  );
  effect(() => {
    if (claimInspectorTabFocus(props.tab)) untracked(() => node?.focus());
  });
  return view;
}

/**
 * Library (owner 2026-12-06, the Grok app's Bot page): the Bot's avatar, name and role with Edit Bot… (the Bot's one
 * settings place), then its artifacts (§29). What the Bot does is the Threads tab's.
 */
function LibraryTab(props: { bot: BotView }) {
  return (
    <View testID="inspector-library-tab" class="gap-4">
      <View class="relative items-center gap-1 pt-1">
        <BotAvatar bot={props.bot} testID="inspector-library-avatar" class="size-12" />
        <Text role="header" accessibilityLevel={2} class="text-base font-semibold text-foreground text-center line-clamp-1">
          {props.bot.name}
        </Text>
        <Text testID="inspector-library-role" class="text-xs text-muted-foreground text-center line-clamp-1">{props.bot.role}</Text>
        <If when={!props.bot.archived}>
          <View class="absolute right-0 top-0">
            <Tooltip content={t("menu.editBot")} placement="bottom">
              <Button
                testID="inspector-edit-bot"
                variant="ghost"
                size="icon-sm"
                accessibilityLabel={t("menu.editBot")}
                accessibilityHint={shortcutLabel("mod+e")}
                onPress={editSelectedBot}
              >
                <Icon name="settings" />
              </Button>
            </Tooltip>
          </View>
        </If>
      </View>
      <WorkspaceContract bot={props.bot}>
        <Each of={[props.bot.id]} key={(id) => id}>
          {(id) => <LibrarySection read={() => botLibraryRead(id())} withBot={false} onRetry={reloadBotLibrary} />}
        </Each>
      </WorkspaceContract>
    </View>
  );
}
