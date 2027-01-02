import { batch, signal, untracked } from "nsh";
import type { ConversationItem, ThreadView } from "../../../src/host/conversation/view.ts";
import type { BotProfile } from "../../../src/host/store/types.ts";
import type { PanelTab } from "../features/conversation/genui/surface.ts";

export type InspectorTab = "threads" | "library" | "preview" | "settings" | "memory";
/** What the right panel's memory tab shows (owner 2026-12-08, board P-EditBotMemory): `MEMORY.md`, the notes, or one note. */
export type MemoryTabView = { readonly kind: "resident" } | { readonly kind: "notes" } | { readonly kind: "note"; readonly name: string };
/** The sections of a Bot's settings tab (owner 2026-12-07, board P-EditBot). */
export type BotSettingsSection = "profile" | "tools" | "memory" | "files";
/**
 * What the right panel shows (DESIGN.md §12, §23): one of its tabs, `thread`, a thread's own conversation in its
 * closable tab (owner 2026-12-08: "the right panel holds the thread's chat"), or `document`, an opened widget's or
 * report's detail panel in its own closable tab, or `page`, a web page of the in-app browser (ADR-0073, DESIGN.md §35).
 */
export type InspectorPane = InspectorTab | "document" | "page";
export type SettingsPage =
  | "general" | "agents" | "agents/pi" | "skills" | "connectors" | "abilities" | "updates"
  | "device" | "mcp" | "apps";
/**
 * The window's one route (DESIGN.md §16). `page` is a fork's own sidebar page from `brand/ui.ts` `pages` (ADR-0091 D2).
 * `gallery` exists in development builds only.
 */
export type Route =
  | { readonly mode: "bots" }
  | { readonly mode: "settings"; readonly page: SettingsPage }
  | { readonly mode: "page"; readonly page: string }
  | { readonly mode: "gallery" };

/**
 * The settings navigation (DESIGN.md §21, plain-app redesign 2026-12-07): groups split by a hairline, everyday pages
 * first, then what the app connects to, then updates; the last group, Advanced, holds what only a technical person
 * needs. `agents/pi` is reached from AI accounts. Connections holds the product account; Advanced › Use from other apps
 * holds the MCP server other apps use, shown only when the build has one.
 */
export const SETTINGS_NAV: readonly { readonly advanced: boolean; readonly pages: readonly SettingsPage[] }[] = [
  { advanced: false, pages: ["general", "agents"] },
  { advanced: false, pages: ["skills", "connectors", "abilities"] },
  { advanced: false, pages: ["updates"] },
  { advanced: true, pages: ["device", "mcp", "apps"] },
];
/** The settings pages in navigation order. */
export const SETTINGS_PAGES: readonly SettingsPage[] = SETTINGS_NAV.flatMap((group) => group.pages);
/** The right panel's tabs in `mod+alt+1..3` order (DESIGN.md §23). */
export const INSPECTOR_TABS: readonly Exclude<InspectorTab, "settings" | "memory">[] = ["threads", "library", "preview"];
/** Below this window width (points) the inspector closes by itself. */
export const INSPECTOR_MIN_WINDOW_WIDTH = 1100;

/**
 * The open New Bot sheet (#2699): a new, empty Bot under a UI-made id (one per sheet, so a retried Create is the same
 * command). An existing Bot's settings are a right-panel tab.
 */
export interface BotSheet {
  readonly profile: BotProfile;
}

/** What a New Bot entry asks the Bot sheet for: an existing Bot's settings are a right-panel tab (`openBotSettings`). */
export type BotSheetRequest = { readonly mode: "new" };

/** A transcript item that opens the detail panel: a widget (`w<n>`), a report (`r<n>`) or a Turn's brief (`b<turnId>`). */
export type DetailItem = Extract<ConversationItem, { kind: "widget" | "report" | "brief" }>;

export const isDetailItem = (item: ConversationItem): item is DetailItem =>
  item.kind === "widget" || item.kind === "report" || item.kind === "brief";

/**
 * The detail panel of a widget or a report (#2702 D11, ADR-056 D8): which item (its transcript key, `w<n>` or `r<n>`)
 * and tab, and the way back to the opener (Expand, Open report). A report's filters and tabs are gen-ui reader state. It
 * closes through `open`, so its `Sheet` leaves with its
 * opener still mounted; the transcript forgets it when the item leaves or the transcript unmounts.
 */
export interface WidgetDetail {
  readonly botId: string;
  /** The thread whose transcript holds the item: the centre's `main` or a right-panel thread. */
  readonly threadId: string;
  readonly itemKey: string;
  readonly tab: PanelTab;
  readonly open: boolean;
  readonly restoreFocus: () => void;
}

/**
 * The documents open in the right panel, as a browser's tabs (owner 2026-12-05, DESIGN.md §23): each a widget's or a
 * report's detail panel of the shown thread, with its own panel state, in the order they opened. `widgetDetail()` is
 * the one that shows; another keeps its state here until it shows again or its ✕ closes it.
 */
export type DocTab = Omit<WidgetDetail, "open">;

/** The right panel keeps at most this many documents; opening another closes the oldest. */
export const DOC_TABS_MAX = 8;

const routeSignal = signal<Route>({ mode: "bots" });
const inspectorSignal = signal<InspectorTab | "page" | null>(null);
/** The web page the right panel shows while `inspector()` is `page` (ADR-0073 D5): its Host tab id. */
const pageIdSignal = signal<string | null>(null);
const sidebarFoldedSignal = signal(false);
/** Preview is a closable tab: shown once opened (`mod+alt+3`, Show in Preview) until its ✕ closes it. */
const previewTabOpenSignal = signal(false);
/** The selected Bot's settings are a closable tab: shown once opened (Edit Bot…, `mod+e`) until its ✕ closes it. */
const botSettingsTabOpenSignal = signal(false);
const botSettingsSectionSignal = signal<BotSettingsSection>("profile");
/** The selected Bot's memory, a note list or a note, as a closable tab beside its settings, with the Bot it opened for; null while closed. */
const memoryTabSignal = signal<{ readonly botId: string | null; readonly view: MemoryTabView } | null>(null);
/** The toolset shown in Settings › MCP's detail pane; null shows the first one the registry lists. */
const settingsToolsetSignal = signal<string | null>(null);
/** The label of the setting the settings search opened, until its row has scrolled into view. */
const settingsTargetSignal = signal<string | null>(null);
const windowWidthSignal = signal(0);
const botQuerySignal = signal("");
const botSearchRequestsSignal = signal(0);
const newThreadOpenSignal = signal(false);
const botSheetSignal = signal<BotSheet | null>(null);
const archiveConfirmSignal = signal<string | null>(null);
const onboardingDismissedSignal = signal(false);
const onboardingHeldSignal = signal(false);
const selectedBotIdSignal = signal<string | null>(null);
/**
 * The thread the right panel's Threads tab shows (owner 2026-12-08, DESIGN.md §23, as Claude Projects' Threads panel):
 * null shows the list, a thread id shows its conversation there under ‹ Back. The centre always shows the Bot's `main`,
 * so both read side by side.
 */
const panelThreadIdSignal = signal<string | null>(null);
/** The panel thread's last read: undefined before the first one lands, null once the Bot no longer lists the thread. */
const panelThreadViewSignal = signal<ThreadView | null | undefined>(undefined);
/** The thread whose message field last had the focus (Stop Turn's thread); null is the Bot's `main`. */
const composerThreadSignal = signal<string | null>(null);
const composerFocusedSignal = signal(false);
/** The overview (All, the board) shows in the centre instead of a Bot. */
const boardShownSignal = signal(true);
/**
 * The Bot of the thread the right panel shows over the overview (owner 2026-12-10): a thread opens there while the centre
 * stays on the overview; null while the panel lists every Bot's threads.
 */
const overviewPanelBotSignal = signal<string | null>(null);
/** The overview's right panel shows one Bot's threads and artifacts; null shows every Bot's. */
const overviewBotFilterSignal = signal<string | null>(null);
/** The channel the centre shows, or null; a channel shows instead of All and of any Bot thread. */
const selectedChannelIdSignal = signal<string | null>(null);
/** The channel's topic the centre shows, or null for the channel's topic list. */
const selectedTopicIdSignal = signal<string | null>(null);
const widgetDetailSignal = signal<WidgetDetail | null>(null);
const docTabsSignal = signal<readonly DocTab[]>([]);

type NavigateListener = (prev: Route, next: Route) => void;
const beforeNavigateListeners = new Set<NavigateListener>();
const afterNavigateListeners = new Set<NavigateListener>();

/** Registers a hook invoked inside `navigate`'s batch before `route()` updates. */
export function onBeforeNavigate(listener: NavigateListener): () => void {
  beforeNavigateListeners.add(listener);
  return () => {
    beforeNavigateListeners.delete(listener);
  };
}

/** Registers a hook invoked immediately after `navigate`'s batch completes. */
export function onAfterNavigate(listener: NavigateListener): () => void {
  afterNavigateListeners.add(listener);
  return () => {
    afterNavigateListeners.delete(listener);
  };
}

/** The window's route (no hidden mounted trees). */
export const route = () => routeSignal();

/**
 * The one route change. Leaving Bots mode closes the Bot sheet, as leaving the conversation always did: a Save that
 * lands later then changes nothing (`closeBotSheet`).
 */
export function navigate(next: Route): void {
  const prev = untracked(routeSignal);
  batch(() => {
    onboardingHeldSignal.set(false);
    onboardingDismissedSignal.set(true);
    if (next.mode !== "bots") {
      botSheetSignal.set(null);
      archiveConfirmSignal.set(null);
    }
    for (const listener of beforeNavigateListeners) listener(prev, next);
    routeSignal.set(next);
  });
  for (const listener of afterNavigateListeners) listener(prev, next);
}

/** Shows Bots mode (Back to Bots). */
export function openBots(): void {
  navigate({ mode: "bots" });
}

/** Shows the fork page `page` from `brand/ui.ts` `pages` in the centre (ADR-0091 D2). */
export function openBrandPage(page: string): void {
  navigate({ mode: "page", page });
}

/** Shows Settings in the same window, on `page`; `target` is the label of the setting there to scroll to. */
export function openSettings(page: SettingsPage = "general", target: string | null = null): void {
  batch(() => {
    settingsTargetSignal.set(target);
    navigate({ mode: "settings", page });
  });
}

/** The label of the setting to scroll to, or null. */
export const settingsTarget = () => settingsTargetSignal();

/** The setting has scrolled into view: a later read of its page stays where the owner scrolled. */
export function settingsTargetShown(): void {
  settingsTargetSignal.set(null);
}

/** The toolset Settings › MCP shows in its detail pane, or null for the first one listed. */
export const settingsToolset = () => settingsToolsetSignal();

/** Shows toolset `id` in Settings › MCP's detail pane. */
export function selectSettingsToolset(id: string | null): void {
  settingsToolsetSignal.set(id);
}

/** Settings › MCP, as the Bot sheet's Manage MCP link opens it. */
export function openMcpSettings(): void {
  openSettings("mcp");
}

/** The development-only Foundations Gallery (Debug menu). */
export function openGallery(): void {
  if (process.env.NODE_ENV !== "production") navigate({ mode: "gallery" });
}

/**
 * The right panel is about every Bot: the overview or a channel shows in the centre (ADR-0080). Its Threads and Library
 * list every Bot's, and a thread opens there under ‹ Back while the centre stays.
 */
export const allBotsPanel = () => boardShownSignal() || selectedChannelIdSignal() !== null;

/**
 * The Bot the centre and the right panel are about: the selected one; over the overview, the Bot of the thread the right
 * panel shows (null while it lists every Bot's); the same while a channel shows.
 */
export const selectedBotId = () => (allBotsPanel() ? overviewPanelBotSignal() : selectedBotIdSignal());

/** The Bot whose `main` the centre shows: the selected one, unless the overview or a channel shows. */
export const centreBotId = () => (allBotsPanel() ? null : selectedBotId());

/** The thread the right panel's Threads tab shows; null while it shows the list. */
export const panelThreadId = () => panelThreadIdSignal();

/** The panel thread's conversation, as last read: undefined before its first read lands, null once the Bot no longer lists it. */
export const panelThreadView = (): ThreadView | null | undefined => panelThreadViewSignal();

/** Updates the panel thread's last read snapshot. */
export function setPanelThreadView(thread: ThreadView | null | undefined): void {
  panelThreadViewSignal.set(thread);
}

/** All (the board) shows in the centre (DESIGN.md §23). */
export const boardShown = () => boardShownSignal();

export function setBoardShown(shown: boolean): void {
  boardShownSignal.set(shown);
}

/** The channel the centre shows, or null. */
export const selectedChannelId = () => selectedChannelIdSignal();

export function setSelectedChannelId(channelId: string | null): void {
  selectedChannelIdSignal.set(channelId);
}

/** The topic the centre shows, or null while the channel's topic list shows. */
export const selectedTopicId = () => selectedTopicIdSignal();

export function setSelectedTopicId(topicId: string | null): void {
  selectedTopicIdSignal.set(topicId);
}

/** The Bot whose threads and artifacts the overview's right panel shows; null shows every Bot's. */
export const overviewBotFilter = () => overviewBotFilterSignal();

export function setOverviewBotFilter(botId: string | null): void {
  overviewBotFilterSignal.set(botId);
}

/** The thread whose message field last had the focus; null is the Bot's `main`. */
export const composerThread = () => composerThreadSignal();

export function setComposerThread(threadId: string | null): void {
  composerThreadSignal.set(threadId);
}

/** The message field has the keyboard focus: an arriving approval card then leaves the focus there. */
export const composerFocused = () => composerFocusedSignal();

export function setComposerFocusedFlag(focused: boolean): void {
  composerFocusedSignal.set(focused);
}

/** The right panel's thread goes: another Bot, All or a channel shows, so it and every document leave with it. */
export function leavePanelThread(): void {
  panelThreadIdSignal.set(null);
  panelThreadViewSignal.set(undefined);
  composerThreadSignal.set(null);
  widgetDetailSignal.set(null);
  docTabsSignal.set([]);
}

/**
 * Selects `botId` as the centre's Bot: a different Bot than the one the right panel showed takes the panel's thread with
 * it. Call it before the overview leaves, so the panel's Bot is still the one it showed.
 */
export function setSelectedBot(botId: string | null): void {
  if (untracked(selectedBotId) !== botId) leavePanelThread();
  selectedBotIdSignal.set(botId);
}

/** Makes `botId` the Bot of the overview's right panel: a thread of another Bot leaves it first. */
export function setOverviewPanelBot(botId: string | null): void {
  if (untracked(overviewPanelBotSignal) !== botId) leavePanelThread();
  overviewPanelBotSignal.set(botId);
}

/** Whether the right panel is about every Bot (the overview or a channel shows), read untracked. */
export const overviewShown = () => untracked(allBotsPanel);

/** A thread that leaves the panel: its documents go, and Stop Turn goes back to `main`. */
function forgetPanelThread(threadId: string): void {
  if (untracked(composerThreadSignal) === threadId) composerThreadSignal.set(null);
  const docs = untracked(docTabsSignal);
  if (docs.some((doc) => doc.threadId === threadId)) docTabsSignal.set(docs.filter((doc) => doc.threadId !== threadId));
  if (untracked(widgetDetailSignal)?.threadId === threadId) widgetDetailSignal.set(null);
}

/** Makes `threadId` the panel thread (read from now on) without showing the Threads tab; the one before leaves. */
export function setPanelThread(threadId: string | null): void {
  const current = untracked(panelThreadIdSignal);
  if (current === threadId) return;
  batch(() => {
    if (current !== null) forgetPanelThread(current);
    panelThreadIdSignal.set(threadId);
    panelThreadViewSignal.set(undefined);
  });
}

/** Selects the Bot whose `main` `boardView` reads. */
export function selectBot(id: string | null): void {
  batch(() => {
    setSelectedBot(id);
    selectedChannelIdSignal.set(null);
    boardShownSignal.set(false);
  });
}

/** Shows the overview: what every Bot does and what needs the owner (DESIGN.md §23). */
export function openBoard(): void {
  batch(() => {
    if (routeSignal().mode !== "bots") navigate({ mode: "bots" });
    botSheetSignal.set(null);
    selectedChannelIdSignal.set(null);
    boardShownSignal.set(true);
    leavePanelThread();
    overviewPanelBotSignal.set(null);
  });
}

/** Shows the thread `threadId` of the selected Bot in the right panel's Threads tab, opening the panel on that tab. */
export function showPanelThread(threadId: string): void {
  batch(() => {
    if (routeSignal().mode !== "bots") navigate({ mode: "bots" });
    setPanelThread(threadId);
    leaveWidgetDetailInInspector({ tab: "threads" });
    inspectorSignal.set("threads");
  });
}

/** ‹ Back: the Threads tab shows its list again (over the overview, every Bot's), and the thread's documents leave with it. */
export function backToThreadList(): void {
  batch(() => {
    setPanelThread(null);
    if (untracked(boardShownSignal)) overviewPanelBotSignal.set(null);
  });
}

/**
 * What the inspector shows, or null while it is closed: a widget's detail panel while one is open in a window at least
 * {@link INSPECTOR_MIN_WINDOW_WIDTH} wide, else its open tab. The tab stays underneath the panel, so closing the panel
 * returns to it, or closes an inspector that the panel opened.
 */
export const inspector = (): InspectorPane | null => (widgetDetailInInspector() ? "document" : inspectorSignal());

/** The underlying inspector tab underneath any shown document detail. */
export const inspectorTab = () => inspectorSignal();

/**
 * The left sidebar is folded away (owner 2026-12-11): the page header's button folds it on a Bots page; Settings keeps
 * its navigation, so the sidebar always shows there.
 */
export const sidebarHidden = () => route().mode === "bots" && sidebarFoldedSignal();

/** Folds the left sidebar away, or brings it back (the page header's sidebar button). */
export function toggleSidebar(): void {
  sidebarFoldedSignal.set(!untracked(sidebarHidden));
}

export function setSidebarFolded(folded: boolean): void {
  sidebarFoldedSignal.set(folded);
}

/** The inspector column shows: it is open on a Bots page (DESIGN.md §16). */
export const inspectorShown = () => route().mode === "bots" && inspector() !== null;

/** Whether the right panel lists its Preview tab. */
export const previewTabOpen = () => previewTabOpenSignal();

/** Whether the right panel lists the selected Bot's settings tab. */
export const botSettingsTabOpen = () => botSettingsTabOpenSignal();

/** The section the Bot settings tab shows. */
export const botSettingsSection = () => botSettingsSectionSignal();

export function setBotSettingsSection(section: BotSettingsSection): void {
  botSettingsSectionSignal.set(section);
}

/**
 * What the memory tab shows for the selected Bot; null while it is closed. A note belongs to the Bot it opened for, so
 * once another Bot is selected the tab lists that Bot's notes instead.
 */
export function memoryTab(): MemoryTabView | null {
  const state = memoryTabSignal();
  if (state === null) return null;
  return state.view.kind === "note" && state.botId !== selectedBotId() ? { kind: "notes" } : state.view;
}

/** Opens the memory tab on `view` beside the Bot's settings (查看, a note in the list), and shows it. */
export function openMemoryTab(view: MemoryTabView): void {
  batch(() => {
    memoryTabSignal.set({ botId: untracked(selectedBotId), view });
    showInspectorTab("memory");
  });
}

/** The memory tab's ✕: takes the tab away; while it showed, the settings tab shows if open, else Threads. */
export function closeMemoryTab(): void {
  batch(() => {
    memoryTabSignal.set(null);
    if (untracked(inspectorSignal) === "memory") inspectorSignal.set(untracked(botSettingsTabOpenSignal) ? "settings" : "threads");
  });
}

/** Opens or closes the right panel (Show inspector, `mod+alt+i`); it opens on its Threads tab. */
export function toggleInspector(): void {
  batch(() => {
    if (routeSignal().mode !== "bots") {
      navigate({ mode: "bots" });
      inspectorSignal.set("threads");
      return;
    }
    const open = untracked(inspector) !== null;
    leaveWidgetDetailInInspector("hide");
    inspectorSignal.set(open ? null : "threads");
  });
}

/**
 * A settled card's Show in Preview: the thread's external operations (DESIGN.md §26) in the Preview tab. A shown
 * document steps back to its tab (the focus goes to Preview as from another inspector tab).
 */
export function showEffectsPreview(): void {
  showInspectorTab("preview");
}

/** Opens the right panel on `tab` (`mod+alt+1..3`, and its tabs); Preview joins the strip. A shown document or thread steps back. */
export function showInspectorTab(tab: InspectorTab): void {
  batch(() => {
    if (routeSignal().mode !== "bots") navigate({ mode: "bots" });
    leaveWidgetDetailInInspector({ tab });
    if (tab === "preview") previewTabOpenSignal.set(true);
    if (tab === "settings") botSettingsTabOpenSignal.set(true);
    inspectorSignal.set(tab);
  });
}

/** The settings tab's ✕ (and Archive): takes the tab away; while it showed, Threads shows. */
export function closeBotSettings(): void {
  batch(() => {
    botSettingsTabOpenSignal.set(false);
    if (untracked(inspectorSignal) === "settings") inspectorSignal.set("threads");
  });
}

/** Shows the web page `tabId` in the right panel (ADR-0073 D5): a page tab pressed, opened by `+`, or by a chat link. */
export function showPagePane(tabId: string): void {
  batch(() => {
    if (routeSignal().mode !== "bots") navigate({ mode: "bots" });
    leaveWidgetDetailInInspector("hide");
    pageIdSignal.set(tabId);
    inspectorSignal.set("page");
  });
}

/** The web page the right panel shows, or null while it shows something else. */
export const shownPageId = (): string | null => (inspector() === "page" ? pageIdSignal() : null);

/** A page tab closed or gone: while it showed, Threads shows. */
export function leavePagePane(tabId: string): void {
  batch(() => {
    if (untracked(inspectorSignal) === "page" && untracked(pageIdSignal) === tabId) inspectorSignal.set("threads");
  });
}

/** Preview's ✕: takes the tab away; while it showed, Threads shows. */
export function closePreviewTab(): void {
  batch(() => {
    previewTabOpenSignal.set(false);
    if (untracked(inspectorSignal) === "preview") inspectorSignal.set("threads");
  });
}

/**
 * Follows the window width: the inspector closes once the window becomes narrower than
 * {@link INSPECTOR_MIN_WINDOW_WIDTH}, and a widget's detail panel moves between the inspector and a `Sheet` (#2702 D11).
 */
export function noteWindowWidth(width: number): void {
  batch(() => {
    windowWidthSignal.set(width);
    if (width < INSPECTOR_MIN_WINDOW_WIDTH) inspectorSignal.set(null);
  });
}

/** The window's width in points, as last noted (0 before the first layout). */
export const windowWidth = () => windowWidthSignal();

export const docTabs = () => docTabsSignal();

export const widgetDetail = () => widgetDetailSignal();

const sameDoc = (a: Pick<DocTab, "botId" | "itemKey">, b: Pick<DocTab, "botId" | "itemKey">) =>
  a.botId === b.botId && a.itemKey === b.itemKey;

function withoutOpen(detail: WidgetDetail): DocTab {
  const { open: _open, ...doc } = detail;
  return doc;
}

/** Changes the shown document's state, and its tab's copy of it. */
function updateShownDoc(change: (current: WidgetDetail) => WidgetDetail): void {
  const current = untracked(widgetDetailSignal);
  if (current === null) return;
  const next = change(current);
  batch(() => {
    widgetDetailSignal.set(next);
    docTabsSignal.update((docs) => docs.map((doc) => (sameDoc(doc, next) ? { ...doc, ...withoutOpen(next) } : doc)));
  });
}

/** True while the open detail panel shows in the inspector column: Bots mode, and a window at least 1100 pt wide. */
export const widgetDetailInInspector = () =>
  widgetDetailSignal()?.open === true &&
  routeSignal().mode === "bots" &&
  windowWidthSignal() >= INSPECTOR_MIN_WINDOW_WIDTH;

/**
 * Expand or Open report: opens the detail panel of the item `itemKey` on `tab`; `restoreFocus` gives the focus back to
 * its opener on close.
 */
export function openWidgetDetail(botId: string, threadId: string, itemKey: string, tab: PanelTab, restoreFocus: () => void): void {
  const docs = untracked(docTabsSignal);
  const kept = docs.find((doc) => sameDoc(doc, { botId, itemKey }));
  const doc: DocTab = kept === undefined
    ? { botId, threadId, itemKey, tab, restoreFocus }
    : { ...kept, tab, restoreFocus };
  batch(() => {
    docTabsSignal.set(kept === undefined ? [...docs, doc].slice(-DOC_TABS_MAX) : docs.map((each) => (each === kept ? doc : each)));
    widgetDetailSignal.set({ ...doc, open: true });
  });
}

/** A document's tab: shows that document in the right panel. */
export function showDocTab(botId: string, itemKey: string): void {
  const doc = untracked(docTabsSignal).find((each) => sameDoc(each, { botId, itemKey }));
  if (doc === undefined) return;
  batch(() => {
    if (routeSignal().mode !== "bots") navigate({ mode: "bots" });
    widgetDetailSignal.set({ ...doc, open: true });
  });
}

/**
 * Whether the keyboard focus is inside the detail panel in the inspector column (the pane's `onFocusIn` / `onFocusOut`,
 * false again once the pane unmounts). Not a signal: nothing draws from it; only the panel's closing reads it.
 */
let widgetDetailFocused = false;

export function noteWidgetDetailFocus(inside: boolean): void {
  widgetDetailFocused = inside;
}

/**
 * What closed the detail panel: its own Close button or the `Sheet`'s dismissal (`"close"`), closing the inspector it
 * showed in (`"hide"`), or another inspector tab that replaced it (`{ tab }`).
 */
type WidgetDetailEnd = "close" | "hide" | { readonly tab: InspectorTab };

/**
 * A request for the keyboard focus on an inspector tab: the tab that replaced the detail panel while the focus was
 * inside it. The tab claims it once it mounts (`claimInspectorTabFocus`); a new request is a new object.
 */
const inspectorTabFocusSignal = signal<{ readonly tab: InspectorTab } | null>(null);
let inspectorTabFocusClaimed: { readonly tab: InspectorTab } | null = null;

/**
 * True once per focus request for `tab`: the inspector tab that sees it (tracked, so a tab mounted after the request
 * sees it too) takes the focus.
 */
export function claimInspectorTabFocus(tab: InspectorTab): boolean {
  const request = inspectorTabFocusSignal();
  if (request === null || request === inspectorTabFocusClaimed || request.tab !== tab) return false;
  inspectorTabFocusClaimed = request;
  return true;
}

/**
 * The one way the detail panel closes (DESIGN.md §12, §22, #2702 D11). Its own Close gives the focus back to its
 * card's opener (Expand, Open report: `RestoreFocus`, if that is still mounted). A close the user started elsewhere
 * moves the focus only when it was inside the panel, whose focused control unmounts with it: closing the inspector
 * gives it back to the opener, and another inspector tab takes it itself, as a tab list does (ARIA tabs pattern).
 * Otherwise the focus stays where it is.
 */
function endWidgetDetail(end: WidgetDetailEnd): void {
  const current = untracked(() => widgetDetailSignal());
  if (current === null || !current.open) return;
  const focused = widgetDetailFocused;
  widgetDetailFocused = false;
  widgetDetailSignal.set({ ...current, open: false });
  if (end === "close" || (focused && end === "hide")) current.restoreFocus();
  else if (focused && typeof end === "object") inspectorTabFocusSignal.set({ tab: end.tab });
}

/**
 * Another inspector tab (`mod+alt+1..3`, the inspector's tabs), or closing the inspector (`mod+alt+i`, Hide
 * Inspector), replaces a detail panel that shows there; with the focus inside it, the focus goes to that tab, or back
 * to Expand as from its Close button when the inspector closes.
 */
function leaveWidgetDetailInInspector(end: Exclude<WidgetDetailEnd, "close">): void {
  if (!untracked(widgetDetailInInspector)) return;
  endWidgetDetail(end);
}

/**
 * A document tab's ✕, and the shown document's own Close: forgets the document. Closing the one that shows in the
 * right panel shows its neighbour (the next, else the previous), as a browser does; without one, the tab under the
 * documents shows again and the focus goes back to the document's opener, as before. In a `Sheet` (a narrow window) it
 * only closes the sheet.
 */
export function closeDocTab(botId: string, itemKey: string): void {
  const docs = untracked(docTabsSignal);
  const at = docs.findIndex((doc) => sameDoc(doc, { botId, itemKey }));
  if (at === -1) return;
  const rest = docs.filter((_, index) => index !== at);
  const current = untracked(widgetDetailSignal);
  const shown = current !== null && current.open && sameDoc(current, { botId, itemKey });
  const neighbour = rest[at] ?? rest[at - 1];
  batch(() => {
    docTabsSignal.set(rest);
    if (!shown) return;
    if (neighbour !== undefined && untracked(widgetDetailInInspector)) widgetDetailSignal.set({ ...neighbour, open: true });
    else endWidgetDetail("close");
  });
}

/** Forgets the documents of a thread whose item its transcript no longer holds (a clear folded it, the Host dropped it). */
export function pruneDocTabs(botId: string, threadId: string, holds: (itemKey: string) => boolean): void {
  const docs = untracked(docTabsSignal);
  const gone = docs.filter((doc) => doc.botId === botId && doc.threadId === threadId && !holds(doc.itemKey));
  if (gone.length === 0) return;
  const current = untracked(widgetDetailSignal);
  batch(() => {
    docTabsSignal.set(docs.filter((doc) => !gone.includes(doc)));
    if (current !== null && gone.some((doc) => sameDoc(doc, current))) widgetDetailSignal.set(null);
  });
}

export function setWidgetDetailTab(tab: PanelTab): void {
  updateShownDoc((current) => ({ ...current, tab }));
}


/** The panel's Close button and the `Sheet`'s dismissal: closes the shown document (`closeDocTab`). */
export function closeWidgetDetail(): void {
  const current = untracked(widgetDetailSignal);
  if (current !== null) closeDocTab(current.botId, current.itemKey);
}

/** Forgets every document (a fixture's fresh start). */
export function dropWidgetDetail(): void {
  batch(() => {
    widgetDetailSignal.set(null);
    docTabsSignal.set([]);
  });
}

/** Keeps first run mounted across a multi-Bot save batch (and any retry or account step) even after the first Bot saves. */
export function setOnboardingHeld(held: boolean): void {
  onboardingHeldSignal.set(held);
}

/** Dismisses the first-run agent picker for the rest of the current session. */
export function dismissOnboarding(): void {
  batch(() => {
    onboardingHeldSignal.set(false);
    onboardingDismissedSignal.set(true);
  });
}

export const onboardingDismissed = () => onboardingDismissedSignal();
export const onboardingHeld = () => onboardingHeldSignal();

/** The Bot list's search text. */
export const botQuery = () => botQuerySignal();

export function setBotQuery(query: string): void {
  botQuerySignal.set(query);
}

let botSearchRequestsHandled = 0;

/** The number of Find Bot requests so far. */
export const botSearchRequests = () => botSearchRequestsSignal();

export function bumpBotSearchRequests(): void {
  botSearchRequestsSignal.update((n) => n + 1);
}

/** True once per Find Bot request: the sidebar that sees it first focuses its field, also one mounted after it. */
export function consumeBotSearchRequest(request: number): boolean {
  if (request <= botSearchRequestsHandled) return false;
  botSearchRequestsHandled = request;
  return true;
}

/** Whether the New thread dialog shows. */
export const newThreadOpen = () => newThreadOpenSignal();

export function setNewThreadOpen(open: boolean): void {
  newThreadOpenSignal.set(open);
}

export function closeNewThread(): void {
  newThreadOpenSignal.set(false);
}

/** The open Bot sheet, or null. Bots mode shows it over the conversation. */
export const botSheet = () => botSheetSignal();

export function setBotSheet(sheet: BotSheet | null): void {
  botSheetSignal.set(sheet);
}

/** The Bot the Archive confirmation asks about, or null while it is closed. */
export const archiveConfirm = () => archiveConfirmSignal();

export function setArchiveConfirm(botId: string | null): void {
  archiveConfirmSignal.set(botId);
}

export function closeArchiveConfirm(): void {
  archiveConfirmSignal.set(null);
}
