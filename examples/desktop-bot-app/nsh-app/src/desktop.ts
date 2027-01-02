import { t, tCount } from "./i18n.ts";
import { effect, Notifications, platform, type Bounds } from "nsh";
import {
  Application,
  focusedWindow,
  isAvailable,
  Menu,
  Tray,
  type MenuItem,
  type WindowAttributes,
  type WindowRef,
} from "nsh/desktop";
import trayIcon from "../assets/tray/tray.png";
// An SVG tray icon is an AppKit template on macOS: drawn in the menu bar's text color, so it stays visible on a dark bar.
import trayTemplateIcon from "../assets/tray/trayTemplate.svg";
import brand from "../../brand.config.ts";
import type { SupervisedHostState } from "../../src/bridge/protocol.ts";
import { inQuietHours, nextDigestAt, noticeOptions, notifyPrefs, type NotifyPrefs, type PhoneChannel } from "./notifyPrefs.ts";
import { bridge } from "./bridge.ts";
import {
  activeImPushChannel,
  bindMainWindow,
  boardView,
  phoneChannelConnected,
  reloadImPushView,
  hideMainWindow,
  onThreadPrepared,
  openThread,
  requestMainWindowAttention,
  INSPECTOR_TABS,
  showMainWindow,
  trayStatusLabel,
  type InspectorPane,
  type InspectorTab,
  type SettingsPage,
  type ShellStart,
} from "./store.ts";
import { HOST_STATE_META } from "./components/index.ts";

/**
 * The system material behind the window: Mica on Windows (NSH maps `"window"` to `DWMSBT_MAINWINDOW`, Windows 11 22H2+),
 * none elsewhere.
 */
function windowBackdrop(): "window" | "none" {
  return platform.os === "windows" ? "window" : "none";
}

export interface TrayMenuBuildOptions {
  readonly host: SupervisedHostState | null;
  readonly start: ShellStart;
  readonly quitting: boolean;
  readonly recoveryBusy: boolean;
  readonly productName: string;
  /** Every listed Bot's pending approvals (`totalPendingApprovals`): the Bot list badges' total. */
  readonly pendingApprovals: number;
  /** What Summaries' inbox asks of the owner (DESIGN.md §30): the menu bar shows the count beside the icon on macOS. */
  readonly asks: number;
  /** Shows the window on Summaries, where the inbox is. */
  readonly onShowAsks: () => void;
  readonly onShow: () => void;
  /** The approvals line: shows the window on the first Bot with a pending approval. */
  readonly onShowApprovals: () => void;
  readonly onOpenSettings: (page?: SettingsPage) => void;
  readonly onQuit: () => void;
}

/** A Bot the View menu lists under `mod+1..9`, in the sidebar's (filtered) order. */
export interface MenuBot {
  readonly id: string;
  readonly name: string;
}

export interface ApplicationMenuBuildOptions extends TrayMenuBuildOptions {
  /** The sidebar's Bots, filtered, in order: the first nine get `mod+1..9`. */
  readonly bots: readonly MenuBot[];
  readonly selectedBotId: string | null;
  /** The inspector's open tab, or null while it is closed. */
  readonly inspector: InspectorPane | null;
  /** A listed, not archived Bot is selected: Edit Bot… can open its profile. */
  readonly botEditable: boolean;
  /** That Bot can take commands too (the Host runs): Clear Context and Archive Bot… can act. */
  readonly botActionable: boolean;
  /** The selected Bot has a running Turn and no overlay is open, so Escape may stop it (DESIGN.md §16). */
  readonly canStopTurn: boolean;
  /** All (the board) shows in the centre. */
  readonly boardShown: boolean;
  /** A thread other than the selected Bot's `main` shows: Back to Main can act (DESIGN.md §25). */
  /** The Threads tab lists a thread before / after the one shown: Previous Thread / Next Thread can act. */
  readonly canPreviousThread: boolean;
  readonly canNextThread: boolean;
  readonly onRestartHost: () => void;
  readonly onNewBot: () => void;
  readonly onNewThread: () => void;
  readonly onFindBot: () => void;
  readonly onEditBot: () => void;
  readonly onClearContext: () => void;
  readonly onStopTurn: () => void;
  readonly onArchiveBot: () => void;
  readonly onToggleInspector: () => void;
  readonly onShowInspectorTab: (tab: InspectorTab) => void;
  readonly onShowAll: () => void;
  readonly onPreviousThread: () => void;
  readonly onNextThread: () => void;
  readonly onSelectBot: (id: string) => void;
  /** Debug menu (development builds only). */
  readonly onOpenGallery: () => void;
  readonly onExportDiagnostics: () => void;
}

// No Host state means no supervisor yet (start pending) or none at all (start failed): a restart could only refuse
// with host_exited, so the menu disables it.
function canRestartFromMenu(options: TrayMenuBuildOptions): boolean {
  return !options.quitting && !options.recoveryBusy && options.host !== null && options.host.state !== "starting";
}

const INSPECTOR_TAB_LABELS: Readonly<Record<(typeof INSPECTOR_TABS)[number], string>> = {
  threads: "menu.threadsTab",
  library: "menu.libraryTab",
  preview: "menu.previewTab",
};

/**
 * The tray menu (Shortcuts board): the status line, the pending approvals line while any Bot has one (#2698), then
 * Open, Settings… and Quit. Restart Host lives in the application menu and the recovery card.
 */
export function buildTrayMenuItems(options: TrayMenuBuildOptions): MenuItem[] {
  return [
    { label: `${HOST_STATE_META[options.host?.state ?? (options.start.status === "failed" ? "stopped" : "starting")].symbol} ${trayStatusLabel(options.host, options.start)}`, disabled: true },
    ...(options.asks > 0 ? [{ label: tCount("menu.asks", options.asks), onSelect: options.onShowAsks }] : []),
    ...(options.pendingApprovals > 0
      ? [{ label: tCount("menu.approvalsNeeded", options.pendingApprovals), onSelect: options.onShowApprovals }]
      : []),
    { type: "separator" },
    { label: t("menu.openProduct", { product: options.productName }), onSelect: options.onShow },
    { label: t("menu.settings"), onSelect: () => options.onOpenSettings() },
    { label: t("app.quit"), onSelect: options.onQuit },
  ];
}

/**
 * The application menu (Shortcuts board, D15). `mod` is Command on macOS and Ctrl elsewhere; `alt` is Option. A
 * disabled item's shortcut chooses nothing, so each key follows its item's predicate.
 */
export function buildApplicationMenuItems(options: ApplicationMenuBuildOptions): MenuItem[] {
  const canRestart = canRestartFromMenu(options);
  const macos = platform.os === "macos";
  return [
    {
      label: options.productName,
      submenu: [
        ...(macos
          ? [{ role: "about" as const, label: t("menu.about", { product: options.productName }) }, { type: "separator" as const }]
          : []),
        { label: t("menu.settings"), shortcut: "mod+,", onSelect: () => options.onOpenSettings() },
        { label: t("menu.checkUpdates"), onSelect: () => options.onOpenSettings("updates") },
        { type: "separator" },
        {
          label: t("host.restart", { product: options.productName }),
          shortcut: "mod+shift+r",
          disabled: !canRestart,
          onSelect: options.onRestartHost,
        },
        { type: "separator" },
        ...(macos ? [{ role: "hide" as const, label: t("menu.hide", { product: options.productName }) }] : []),
        macos
          ? { role: "quit", label: t("menu.quitProduct", { product: options.productName }) }
          : { label: t("menu.quitProduct", { product: options.productName }), shortcut: "mod+q", onSelect: options.onQuit },
      ],
    },
    {
      label: t("menu.file"),
      submenu: [
        { label: t("menu.newBot"), shortcut: "mod+n", when: "auto", onSelect: options.onNewBot },
        {
          label: t("menu.newThread"),
          shortcut: "mod+t",
          when: "auto",
          disabled: !options.botActionable,
          onSelect: options.onNewThread,
        },
        { label: t("menu.findBot"), shortcut: "mod+f", when: "auto", onSelect: options.onFindBot },
        { type: "separator" },
        { role: "close", label: t("menu.closeWindow") },
      ],
    },
    {
      label: t("menu.edit"),
      submenu: [
        { role: "undo", label: t("menu.undo") },
        { role: "redo", label: t("menu.redo") },
        { type: "separator" },
        { role: "cut", label: t("menu.cut") },
        { role: "copy", label: t("menu.copy") },
        { role: "paste", label: t("menu.paste") },
        { role: "selectAll", label: t("menu.selectAll") },
      ],
    },
    {
      label: t("menu.bot"),
      submenu: [
        { label: t("menu.editBot"), shortcut: "mod+e", when: "auto", disabled: !options.botEditable, onSelect: options.onEditBot },
        {
          label: t("menu.clearContext"),
          shortcut: "mod+shift+k",
          when: "auto",
          disabled: !options.botActionable,
          onSelect: options.onClearContext,
        },
        { label: t("menu.stopTurn"), shortcut: "escape", disabled: !options.canStopTurn, onSelect: options.onStopTurn },
        { type: "separator" },
        { label: t("menu.archiveBot"), disabled: !options.botActionable, onSelect: options.onArchiveBot },
      ],
    },
    {
      label: t("menu.view"),
      submenu: [
        {
          label: t(options.inspector === null ? "menu.showInspector" : "menu.hideInspector"),
          shortcut: "mod+alt+i",
          when: "auto",
          onSelect: options.onToggleInspector,
        },
        ...INSPECTOR_TABS.map((tab, index) => ({
          label: t(INSPECTOR_TAB_LABELS[tab]),
          shortcut: `mod+alt+${index + 1}`,
          when: "auto" as const,
          checked: options.inspector === tab,
          onSelect: () => options.onShowInspectorTab(tab),
        })),
        { type: "separator" },
        // Board > Bot > Thread (DESIGN.md §25): All, then the selected Bot's threads in its Threads tab's order.
        { label: t("menu.showAll"), shortcut: "mod+0", when: "auto", checked: options.boardShown, onSelect: options.onShowAll },
        {
          label: t("menu.previousThread"),
          shortcut: "mod+shift+[",
          when: "auto",
          disabled: !options.canPreviousThread,
          onSelect: options.onPreviousThread,
        },
        {
          label: t("menu.nextThread"),
          shortcut: "mod+shift+]",
          when: "auto",
          disabled: !options.canNextThread,
          onSelect: options.onNextThread,
        },
        ...(options.bots.length > 0 ? [{ type: "separator" as const }] : []),
        ...options.bots.slice(0, 9).map((bot, index) => ({
          label: bot.name,
          shortcut: `mod+${index + 1}`,
          when: "auto" as const,
          checked: options.selectedBotId === bot.id,
          onSelect: () => options.onSelectBot(bot.id),
        })),
      ],
    },
    {
      label: t("menu.window"),
      submenu: [
        { role: "minimize", label: t("menu.minimize") },
        ...(macos ? [{ role: "zoom" as const, label: t("menu.zoom") }] : []),
      ],
    },
    ...(process.env.NODE_ENV !== "production"
      ? [
          {
            label: t("menu.debug"),
            submenu: [
              // Development builds only: a shortcut lets the headless tests reach the Gallery as a person does.
              { label: t("menu.gallery"), shortcut: "mod+alt+shift+g", onSelect: options.onOpenGallery },
              { label: t("recovery.export"), onSelect: options.onExportDiagnostics },
            ],
          },
        ]
      : []),
  ];
}

/** One item of the in-window application menu: what the `…` button lists where no global menu bar shows. */
export interface AppMenuEntry {
  readonly label: string;
  readonly shortcut?: string;
  readonly checked?: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}

/** One top-level menu of the in-window application menu: its title (File, Bot, View…) and its own items. */
export interface AppMenuSection {
  readonly label: string;
  readonly entries: readonly AppMenuEntry[];
}

/**
 * The application menu for the in-window `…` menu on Windows and Linux, which show no global menu bar (Shortcuts
 * board): one section per top-level menu, which the `…` menu shows as a submenu, as a menu bar would, so it stays a
 * handful of rows at any window height and scale. Each section holds its menu's own items. Role items (Undo, Minimize,
 * Close Window…) are the platform's and keep their own keys, so they are left out.
 */
export function appMenuSections(items: readonly MenuItem[]): AppMenuSection[] {
  const sections: AppMenuSection[] = [];
  for (const item of items) {
    if ("type" in item || item.submenu === undefined || item.label === undefined) continue;
    const entries: AppMenuEntry[] = [];
    for (const entry of item.submenu) {
      if (!entry || "type" in entry || entry.role !== undefined || entry.onSelect === undefined || entry.label === undefined) {
        continue;
      }
      entries.push({
        label: entry.label,
        ...(entry.shortcut === undefined ? {} : { shortcut: entry.shortcut }),
        ...(entry.checked === undefined ? {} : { checked: entry.checked }),
        disabled: entry.disabled === true,
        onSelect: entry.onSelect,
      });
    }
    if (entries.length > 0) sections.push({ label: item.label, entries });
  }
  return sections;
}

/** How one platform writes a keystroke: modifier names in their order, key names, and the joiner between them. */
interface Keycaps {
  readonly modifiers: Readonly<Record<string, string>>;
  readonly order: readonly string[];
  readonly keys: Readonly<Record<string, string>>;
  readonly join: string;
}

/**
 * The one platform mapping of the Shortcuts board (DESIGN.md §16, §20): macOS writes `⇧⌘K`; Windows and Linux replace
 * ⌘ with Ctrl and ⌥ with Alt and write `Ctrl+Shift+K`. NSH reads `mod` the same way (Command on macOS, Ctrl elsewhere).
 */
const KEYCAPS: Readonly<Record<"macos" | "other", Keycaps>> = {
  macos: {
    modifiers: { mod: "⌘", cmd: "⌘", alt: "⌥", shift: "⇧", ctrl: "⌃" },
    order: ["ctrl", "alt", "shift", "mod", "cmd"],
    keys: { escape: "Esc", enter: "Return", space: "Space", tab: "Tab", up: "↑", down: "↓", right: "→" },
    join: "",
  },
  other: {
    modifiers: { mod: "Ctrl", cmd: "Win", alt: "Alt", shift: "Shift", ctrl: "Ctrl" },
    order: ["mod", "ctrl", "cmd", "alt", "shift"],
    keys: { escape: "Esc", enter: "Enter", space: "Space", tab: "Tab", up: "Up", down: "Down", right: "Right" },
    join: "+",
  },
};

/**
 * Whether the window carries its own `…` application menu button: macOS shows the global menu bar; Windows and Linux
 * have none (Shortcuts board), so the sidebar's `…` lists the same items. On Linux NSH `2964346` also attaches the
 * application menu to the window as a GTK bar; on Windows the window draws its own title bar row
 * (`mainWindowChrome`), so no Win32 menu bar duplicates the `…`. The shortcuts match either way. Components ask this
 * and never read `platform` themselves.
 */
export const showsInWindowAppMenu = (): boolean => platform.os !== "macos";

/** The height of the window's title bar where the app draws it on macOS: the column tops' 52 pt (`h-13`). */
/** Which system's settings page voice input sends the person to when a permission is off (ADR-0074). */
export const voiceSettingsSystem = (): "macos" | "windows" => (platform.os === "windows" ? "windows" : "macos");

export const MAC_TITLE_BAR_HEIGHT = 52;

/**
 * The main window's title bar attributes (#2704 Owner decision 4; unified title bar, owner 2026-12-05). On macOS and
 * Windows the title bar is hidden and the column tops are the window's title bar (`ColumnHeader`): on macOS the traffic
 * lights sit inline at the sidebar's top, centered in its 52 pt row; on Windows NSH's caption buttons sit at the top
 * right and NSH `2964346` attaches no Win32 menu bar to a window whose caption is the app's (nsh-platform-windows
 * `chrome.rs` `show_menu_bar`), yet still matches every application menu shortcut against the menu it keeps
 * (`chrome.rs` `shortcut`), Ctrl+Q and Ctrl+W included (docs/researches/2026-12-04-nsh-windows-menu-bar.md). Linux
 * keeps the system title bar.
 */
export function mainWindowChrome(os: string = platform.os): Partial<WindowAttributes> {
  if (os === "macos") return { titleBar: { style: "hidden", height: MAC_TITLE_BAR_HEIGHT } };
  return os === "windows" ? { titleBar: { style: "hidden" } } : {};
}

/** Whether the app draws the main window's title bar itself (macOS, Windows). Components ask this, never `platform`. */
export const drawsOwnTitleBar = (): boolean => mainWindowChrome().titleBar?.style === "hidden";

/** Whether asking for attention bounces a Dock icon (macOS) rather than flashing a taskbar button. */
export const asksWithDock = (): boolean => platform.os === "macos";

/**
 * Whether the system material (Mica) shows behind the window (Windows; DESIGN.md §20). The app root is then a
 * translucent `bg-background/50` canvas over it and the sidebar draws no fill of its own. NSH keeps a window opaque where
 * Windows draws no backdrop (before 11 22H2), so the app needs no OS-version check. Components ask this, never `platform`.
 */
export const drawsWindowBackdrop = (): boolean => windowBackdrop() !== "none";

/** A keystroke as the platform writes it: `⇧⌘K` on macOS, `Ctrl+Shift+K` elsewhere. */
export function shortcutLabel(shortcut: string, os: string = platform.os): string {
  const caps = KEYCAPS[os === "macos" ? "macos" : "other"];
  const parts = shortcut.split("+");
  const key = parts.pop() ?? "";
  const modifiers = [...parts].sort((a, b) => caps.order.indexOf(a) - caps.order.indexOf(b));
  return [...modifiers.map((part) => caps.modifiers[part] ?? part), caps.keys[key] ?? key.toUpperCase()].join(caps.join);
}

/** The count the app icon shows now, so a resync that does not change the total leaves the badge alone. */
let badgeShown: number | null = null;

/**
 * The app-icon badge (Dock on macOS, taskbar button on Windows; ADR-055 D2): the pending approvals total that the Bot
 * list badges and the tray line show, cleared at 0. The badge only repeats that number, so a platform that refuses it
 * or has none is ignored without a message.
 */
export function syncAppBadge(pendingApprovals: number): void {
  if (badgeShown === pendingApprovals) {
    return;
  }
  badgeShown = pendingApprovals;
  try {
    void Notifications.setBadge(pendingApprovals).catch(() => undefined);
  } catch {
    // A brain without the badge: the Bot list and the tray carry the count.
  }
}

/** One system notification (ADR-0069 D2): who and which thread as the title, what kind of ask as the body. */
export interface AskNotice {
  readonly key: string;
  readonly botId: string;
  readonly threadId: string;
  readonly title: string;
  readonly body: string;
  /** Holds up two threads or more, or expires: shown at once. The rest wait for the digest (ADR-0069 D6). */
  readonly urgent: boolean;
}

/** One finished-or-not mark per thread, for "做完了也通知我" and "做完了也推" (#3062): Bot · thread, and whether it is ready for review or resolved. */
export interface ThreadMark {
  readonly id: string;
  readonly botId: string;
  readonly title: string;
  readonly finished: boolean;
  /** Deterministic per-completion sequence (`reviewSeq ?? at`) so repeated completions get distinct `deliveryId`s. */
  readonly seq: number;
}

/** Deterministic logical delivery id for an ask push notification (#3223 Stage A). */
export const askDeliveryId = (notice: Pick<AskNotice, "key">): string => `ask:${notice.key}`;

/** Deterministic logical delivery id for a thread completion push notification (#3223 Stage A). */
export const doneDeliveryId = (mark: Pick<ThreadMark, "id" | "seq">): string => `done:${mark.id}:${mark.seq}`;

/** Whether a notification may go out now: notifications on, not quiet hours, and the app's windows behind others. */
const away = (prefs: NotifyPrefs) => prefs.enabled && !inQuietHours(prefs, new Date()) && focusedWindow() === null;

/** One line to the owner's phone: Bot · thread and the fixed phrase, never what the Bot wrote (ADR-0069 D2). */
const phoneLine = (notice: { readonly title: string; readonly body: string }) => t("notify.phoneLine", { title: notice.title, body: notice.body });

/**
 * Sends final notification lines to the owner's phone channel (#3062, #3223 Stage A).
 * For Feishu and DingTalk enterprise robot, the Host `imPushView().activeRoute` is the single authority (R1);
 * WeChat trial push remains governed by `prefs.phone`. Non-`accepted` outcomes are logged and `unknown` reloads
 * `imPushView` so Settings surfaces the R3 manual resend control.
 */
function pushToPhone(prefs: NotifyPrefs, items: readonly { readonly deliveryId: string; readonly text: string }[]): void {
  const activeIm = activeImPushChannel();
  const channel: PhoneChannel | null = activeIm !== null
    ? activeIm
    : prefs.phone.on && prefs.phone.channel === "wechat"
      ? "wechat"
      : null;
  if (channel === null || !phoneChannelConnected(channel)) return;
  for (const { deliveryId, text } of items) {
    if (channel === "wechat") {
      void bridge.call("wechat.sendToSelf", { text })
        .catch((error: unknown) => console.error("Phone push to wechat failed:", error));
      continue;
    }
    const call = channel === "dingtalk"
      ? bridge.call("dingtalkRobot.sendToSelf", { deliveryId, text })
      : channel === "wecom"
        ? bridge.call("wecomRobot.sendToSelf", { deliveryId, text })
        : bridge.call("feishu.sendToSelf", { deliveryId, text });
    void call.then(
      (result) => {
        if (result.state !== "accepted") {
          console.warn(`Phone push to ${channel} settled as ${result.state}`, {
            deliveryId: result.deliveryId,
            code: result.code,
            attempts: result.attempts,
          });
        }
        if (result.state === "unknown") reloadImPushView();
      },
      (error: unknown) => console.error(`Phone push to ${channel} failed:`, error),
    );
  }
}

const DIGEST_ID = "digest";
/** The asks waiting for the next digest, by key. */
const digestKeys = new Set<string>();
let digestTimer: ReturnType<typeof setTimeout> | undefined;
/** What pressing the digest opens: the overview's inbox. */
let showAsks: (() => void) | null = null;

function scheduleDigest(): void {
  clearTimeout(digestTimer);
  const now = new Date();
  digestTimer = setTimeout(sendDigest, nextDigestAt(now).getTime() - now.getTime());
}

/** At a digest hour: one notification counting what still waits, unless the owner is here, it is quiet hours or nothing waits. */
function sendDigest(): void {
  scheduleDigest();
  const count = digestKeys.size;
  const prefs = notifyPrefs();
  const now = new Date();
  if (count === 0 || !prefs.enabled || inQuietHours(prefs, now)) return;
  digestKeys.clear();
  if (focusedWindow() !== null) return;
  const digest = { key: DIGEST_ID, title: brand.productName, body: tCount("notify.digest", count) };
  const digestDeliveryId = `${DIGEST_ID}:${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${now.getHours()}`;
  pushToPhone(prefs, [{ deliveryId: digestDeliveryId, text: phoneLine(digest) }]);
  permission ??= Notifications.requestPermission().then((state) => state === "granted", () => false);
  void permission.then((granted) => {
    if (granted) void Notifications.show(noticeOptions(digest, prefs)).catch(() => undefined);
  });
}

/** The asks already known; null until the first board read, whose asks stay quiet (they were waiting before). */
let asksSeen: ReadonlySet<string> | null = null;
/** Where each shown notification leads when pressed. */
const noticeTargets = new Map<string, { readonly botId: string; readonly threadId: string }>();
let permission: Promise<boolean> | null = null;
/** How long the window may take to come forward after `thread.prepared` before a notification leads to it instead. */
const PREPARED_FOCUS_WAIT_MS = 500;

/**
 * Shows a system notification for each new ask (ADR-0069, DESIGN.md §32) while the app's windows are behind others, the
 * owner left notifications on and it is not their quiet hours. The permission is asked for the first time one is due.
 * `notices` is null until the Host's first board read.
 */
export function syncAskNotifications(notices: readonly AskNotice[] | null): void {
  if (!isAvailable || notices === null) return;
  const seen = asksSeen;
  asksSeen = new Set(notices.map((notice) => notice.key));
  if (seen === null) return;
  // An ask answered meanwhile leaves the digest.
  for (const key of digestKeys) if (!asksSeen.has(key)) digestKeys.delete(key);
  const fresh = notices.filter((notice) => !seen.has(notice.key));
  for (const notice of fresh) if (!notice.urgent) digestKeys.add(notice.key);
  if (digestTimer === undefined) scheduleDigest();
  const urgent = fresh.filter((notice) => notice.urgent);
  const prefs = notifyPrefs();
  if (urgent.length === 0 || !away(prefs)) return;
  pushToPhone(prefs, urgent.map((notice) => ({ deliveryId: askDeliveryId(notice), text: phoneLine(notice) })));
  // Keeps asking (the Dock icon bounces, the taskbar button flashes) until the owner brings the app forward.
  if (prefs.insist) requestMainWindowAttention();
  permission ??= Notifications.requestPermission().then((state) => state === "granted", () => false);
  void permission.then((granted) => {
    if (!granted) return;
    for (const notice of urgent) {
      noticeTargets.set(notice.key, { botId: notice.botId, threadId: notice.threadId });
      void Notifications.show(noticeOptions(notice, prefs)).catch(() => undefined);
    }
  });
}

/** Whether each thread was finished at the last board read; null until the first read, whose finished threads stay quiet. */
let finishedSeen: ReadonlyMap<string, boolean> | null = null;

/**
 * "做完了也通知我" and "做完了也推" (#3062): one system notification, and one phone line, for each thread that finished
 * since the last board read (it was known and not finished; now ready for review or resolved), when the owner is away. `marks` is null until the Host's first board read.
 */
export function syncDoneNotices(marks: readonly ThreadMark[] | null): void {
  if (!isAvailable || marks === null) return;
  const seen = finishedSeen;
  finishedSeen = new Map(marks.map((mark) => [mark.id, mark.finished]));
  if (seen === null) return;
  const done = marks.filter((mark) => mark.finished && seen.get(mark.id) === false);
  const prefs = notifyPrefs();
  if (done.length === 0 || !away(prefs)) return;
  const body = t("notify.body.done");
  if (prefs.phone.done) {
    pushToPhone(prefs, done.map((mark) => ({ deliveryId: doneDeliveryId(mark), text: phoneLine({ title: mark.title, body }) })));
  }
  if (!prefs.done) return;
  permission ??= Notifications.requestPermission().then((state) => state === "granted", () => false);
  void permission.then((granted) => {
    if (!granted) return;
    for (const mark of done) {
      const key = doneDeliveryId(mark);
      noticeTargets.set(key, { botId: mark.botId, threadId: mark.id });
      void Notifications.show(noticeOptions({ key, title: mark.title, body }, prefs)).catch(() => undefined);
    }
  });
}

/** Synchronizes the desktop system tray, application menu and app-icon badge from reactive store state. */
export function syncDesktopChrome(options: Omit<ApplicationMenuBuildOptions, "productName">): void {
  if (!isAvailable) {
    return;
  }
  showAsks = options.onShowAsks;
  const fullOptions: ApplicationMenuBuildOptions = {
    ...options,
    productName: brand.productName,
  };
  Tray.set({
    icon: platform.os === "macos" ? trayTemplateIcon : trayIcon,
    tooltip: brand.productName,
    // macOS keeps the count in sight in the menu bar (DESIGN.md §32); a click opens Summaries while anything waits.
    ...(fullOptions.asks > 0 ? { title: [{ text: tCount("tray.asks", fullOptions.asks) }] } : {}),
    menu: buildTrayMenuItems(fullOptions),
    onClick: fullOptions.asks > 0 ? options.onShowAsks : options.onShow,
  });
  Menu.setApplicationMenu(buildApplicationMenuItems(fullOptions));
  syncAppBadge(fullOptions.pendingApprovals);
}

/**
 * The window bounds moved and shrunk into the display's work area (`visibleBounds`), or null when they already fit.
 * Both are in screen points.
 */
export function fitIntoWorkArea(bounds: Bounds, area: Bounds): Bounds | null {
  const width = Math.min(bounds.size.width, area.size.width);
  const height = Math.min(bounds.size.height, area.size.height);
  const x = Math.min(Math.max(bounds.origin.x, area.origin.x), area.origin.x + area.size.width - width);
  const y = Math.min(Math.max(bounds.origin.y, area.origin.y), area.origin.y + area.size.height - height);
  if (x === bounds.origin.x && y === bounds.origin.y && width === bounds.size.width && height === bounds.size.height) {
    return null;
  }
  return { origin: { x, y }, size: { width, height } };
}

/**
 * Fits the first window into its display's work area, once. NSH opens it at the hidden host's size (1200 × 800 pt)
 * and origin and does not clamp it to the work area, so at 150 % on a 1920 × 1080 display it opens partly off-screen
 * (#2532). Later moves are the user's and stay as they are.
 */
export function fitFirstWindow(win: WindowRef): void {
  let fitted = false;
  effect(() => {
    if (fitted) {
      return;
    }
    const state = win.state();
    if (!state?.display) {
      return;
    }
    fitted = true;
    const bounds = state.mode === "normal" ? fitIntoWorkArea(state.bounds, state.display.visibleBounds) : null;
    if (bounds) {
      win.setBounds(bounds);
    }
  });
}

/**
 * Configures desktop window close-to-tray (`closeOnPress: false` + hide on `closePress`)
 * and binds `reopen` / `secondInstance` to focus the preserved window.
 */
export function installDesktopShell(win: WindowRef | null): () => void {
  const unbindWindowRef = bindMainWindow(win);
  if (!isAvailable || !win) {
    return unbindWindowRef;
  }
  win.set({
    closeOnPress: false,
    minSize: { width: 840, height: 560 },
    // Mica on Windows (DESIGN.md §20). Set before the first window opens: only a window being made takes a backdrop.
    backdrop: windowBackdrop(),
    // macOS and Windows: the column tops are the title bar (`ColumnHeader`); on Windows no Win32 menu bar (#2704).
    ...mainWindowChrome(),
  });
  const stopClose = win.on("closePress", () => {
    hideMainWindow();
  });
  const stopReopen = Application.on("reopen", () => {
    showMainWindow();
  });
  const stopSecondInstance = Application.on("secondInstance", () => {
    showMainWindow();
  });
  // A message a product got ready (ADR-0091 D1) whose window the system kept behind others: one notification leads to it.
  const stopPrepared = onThreadPrepared((prepared) => {
    showMainWindow();
    setTimeout(() => {
      if (focusedWindow() !== null) return;
      const key = `prepared:${prepared.botId}:${prepared.threadId}`;
      requestMainWindowAttention();
      permission ??= Notifications.requestPermission().then((state) => state === "granted", () => false);
      void permission.then((granted) => {
        if (!granted) return;
        noticeTargets.set(key, { botId: prepared.botId, threadId: prepared.threadId });
        const bot = boardView()?.bots.find((candidate) => candidate.id === prepared.botId)?.name ?? brand.productName;
        void Notifications.show({ id: key, title: bot, body: prepared.text, silent: !notifyPrefs().sound }).catch(() => undefined);
      });
    }, PREPARED_FOCUS_WAIT_MS);
  });
  // A pressed notification brings the window forward on its thread (ADR-0069 D3).
  const stopPress = Notifications.on("press", ({ id }) => {
    showMainWindow();
    if (id === DIGEST_ID) {
      showAsks?.();
      return;
    }
    const target = noticeTargets.get(id);
    if (target !== undefined) openThread(target.botId, target.threadId);
  });
  return () => {
    stopPrepared();
    stopPress();
    stopSecondInstance();
    stopReopen();
    stopClose();
    Tray.set(null);
    Menu.setApplicationMenu(null);
    unbindWindowRef();
  };
}
