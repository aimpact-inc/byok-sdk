import { batch, resource, signal, untracked } from "nsh";
import type { BridgeMethods } from "../../../src/bridge/protocol.ts";
import type { BotView, ThreadView } from "../../../src/host/conversation/view.ts";
import type { BotProfile } from "../../../src/host/store/types.ts";
import type { ThreadStatus } from "../../../src/host/threads/project.ts";
import { bridge } from "../bridge.ts";
import { formatListTime, t } from "../i18n.ts";
import { turnConclusionText } from "../statusCopy.ts";
import { BUSY_REREAD_MS, hostReady, stateHintCount } from "./host.ts";
import {
  allBotsPanel,
  boardShown,
  botQuery,
  botSheet,
  bumpBotSearchRequests,
  leavePanelThread,
  navigate,
  onAfterNavigate,
  onboardingDismissed,
  onboardingHeld,
  overviewShown,
  panelThreadId,
  panelThreadView,
  route,
  selectedBotId,
  setArchiveConfirm,
  setBoardShown,
  setBotSettingsSection,
  setBotSheet,
  setNewThreadOpen,
  setOverviewPanelBot,
  setPanelThreadView,
  setSelectedBot,
  setSelectedChannelId,
  setSidebarFolded,
  showInspectorTab,
  showPanelThread,
  type BotSettingsSection,
  type BotSheet,
  type BotSheetRequest,
} from "./navigation.ts";
import { pruneBoardBots, pruneThreadPins } from "./pins.ts";

/** Thread groups the owner opened or closed, by `listKey|status`; the rest show their default (all open but Resolved). */
const groupOpenSignal = signal<ReadonlyMap<string, boolean>>(new Map());
const k8ReloadSignal = signal(0);
const k8BusyRereadSignal = signal(0);
const overviewReloadSignal = signal(0);
const unfoldedBotsSignal = signal<ReadonlySet<string>>(new Set());

let busyRereadTimer: ReturnType<typeof setTimeout> | undefined;
let reviewTimer: ReturnType<typeof setTimeout> | undefined;

const reportKeysOf = (thread: ThreadView): ReadonlySet<string> =>
  new Set(thread.items.filter((item) => item.kind === "report").map((item) => item.key));

/**
 * The app's one `board.view` load for the selected Bot and its `main` (the centre): it starts once the Host runs and
 * reloads on each Host state hint, on a Bot switch, on `reloadBoardView`, and after {@link BUSY_REREAD_MS} while the
 * last read said `busy` and the Conversation section shows (`armBusyReread`).
 * Module-scoped, so a section switch neither drops nor repeats it and no screen polls on its own. The resource keeps
 * its last value while it loads again and after a failure, so a failed read leaves the last snapshot on screen.
 */
export const boardView = resource(
  () => {
    if (!hostReady()) return false;
    const botId = selectedBotId();
    return { botId, tick: stateHintCount() + k8ReloadSignal() + k8BusyRereadSignal() };
  },
  async (source, info) => {
    clearTimeout(busyRereadTimer);
    const snapshot = await bridge.call("board.view", { botId: source.botId, threadId: null });
    if (!info.signal.aborted) {
      armBusyReread(snapshot.busy);
      // Wake at the first deadline even when all Bots are quiet. Only the Host decides eligibility.
      clearTimeout(reviewTimer);
      if (snapshot.nextReviewAt !== undefined) {
        reviewTimer = setTimeout(reloadBoardView, Math.min(2_147_483_647, Math.max(0, snapshot.nextReviewAt - Date.now())));
      }
      // Drop the Bots the snapshot no longer lists, so the set does not grow with every Bot ever seen.
      const live = new Set(snapshot.bots.map((bot) => bot.id));
      unfoldedBotsSignal.update((current) =>
        [...current].every((id) => live.has(id)) ? current : new Set([...current].filter((id) => live.has(id))),
      );
      pruneBoardBots(live);
      if (snapshot.thread !== undefined) {
        pruneThreadPins(snapshot.thread.botId, snapshot.thread.threadId, reportKeysOf(snapshot.thread));
      }
    }
    return snapshot;
  },
);

/**
 * Schedules the next busy reread, only while Bots mode shows: the Bot list and transcript are what follow a runtime or
 * profile catching up. Leaving it cancels it; the route stays out of `boardView`'s source, so a route change never reads
 * `board.view` by itself.
 */
function armBusyReread(busy: boolean): void {
  clearTimeout(busyRereadTimer);
  if (busy && untracked(() => route().mode) === "bots") {
    busyRereadTimer = setTimeout(() => k8BusyRereadSignal.update((n) => n + 1), BUSY_REREAD_MS);
  }
}

onAfterNavigate(() => {
  armBusyReread(untracked(() => boardView()?.busy === true));
});

/**
 * The panel thread's conversation (owner 2026-12-08): `board.view` for that thread, read when it opens and on the same
 * reloads as {@link boardView}. Each read lands in {@link panelThreadView} while that thread still shows.
 */
export const panelThreadRead = resource(
  () => {
    const botId = selectedBotId();
    const threadId = panelThreadId();
    if (!hostReady() || botId === null || threadId === null) return false;
    return { botId, threadId, tick: stateHintCount() + k8ReloadSignal() + k8BusyRereadSignal() };
  },
  async (source, info) => {
    const snapshot = await bridge.call("board.view", { botId: source.botId, threadId: source.threadId });
    const thread = snapshot.thread !== undefined && snapshot.thread.threadId === source.threadId ? snapshot.thread : null;
    if (!info.signal.aborted) {
      pruneThreadPins(source.botId, source.threadId, thread === null ? new Set() : reportKeysOf(thread));
      if (untracked(panelThreadId) === source.threadId) setPanelThreadView(thread);
    }
    return thread;
  },
);

/**
 * Opens one thread of a Bot, from a thread row, a thread card, the activity pill or a sent `@` message: the centre
 * shows the Bot's `main` (null), and any other thread opens in the right panel's Threads tab (owner 2026-12-08), where
 * the owner talks to it directly.
 */
export function openThread(botId: string, threadId: string | null): void {
  const main = untracked(() => boardView()?.bots.find((bot) => bot.id === botId)?.mainThreadId);
  const panel = threadId !== null && threadId !== main;
  batch(() => {
    if (route().mode !== "bots") navigate({ mode: "bots" });
    setBotSheet(null);
    // Over the overview or a channel a thread opens in the right panel and the centre stays (owner 2026-12-10); `main` is the Bot's page.
    if (panel && overviewShown()) {
      setOverviewPanelBot(botId);
      showPanelThread(threadId);
      return;
    }
    setSelectedBot(botId);
    setSelectedChannelId(null);
    setBoardShown(false);
    if (panel) showPanelThread(threadId);
  });
}

/** Whether group `status` of list `key` (`board`, or a Bot id) shows its threads: open unless closed, Resolved closed unless opened. */
export const groupOpen = (key: string, status: ThreadStatus) => groupOpenSignal().get(`${key}|${status}`) ?? status !== "resolved";

export function setGroupOpen(key: string, status: ThreadStatus, open: boolean): void {
  groupOpenSignal.update((current) => new Map(current).set(`${key}|${status}`, open));
}

/** Reads `board.view` again (the Retry of a failed read). */
export function reloadBoardView(): void {
  k8ReloadSignal.update((n) => n + 1);
}

/** Whether the rows above the latest clear show for `botId`; kept per Bot across Bot and section switches. */
export const historyUnfolded = (botId: string) => unfoldedBotsSignal().has(botId);

/** Shows or hides the rows above the latest clear for `botId`. */
export function setHistoryUnfolded(botId: string, unfolded: boolean): void {
  unfoldedBotsSignal.update((current) => {
    const next = new Set(current);
    if (unfolded) {
      next.add(botId);
    } else {
      next.delete(botId);
    }
    return next;
  });
}

/** True while the first `board.view` is in flight so first launch does not flash Keys or read `keys.list` prematurely. */
export const onboardingPending = () =>
  hostReady() && !onboardingDismissed() && boardView() === undefined && boardView.error() === undefined;

/** True on a first launch (no Bots ever created and no Pi key profile configured) until dismissed or settled. */
export const showOnboarding = () => {
  if (!hostReady() || onboardingDismissed()) {
    return false;
  }
  if (onboardingHeld()) {
    return true;
  }
  if (boardView.error() !== undefined) {
    return false;
  }
  const view = boardView();
  return view !== undefined && view.bots.length === 0 && !view.models.some((model) => model.keyProfile);
};

/**
 * A Bot row's second line (#2698 D1): the latest visible row the Host previews, or the Bot's role while it has none.
 * Which AI runs the Bot is a setting, shown only in its settings (owner 2026-12-11).
 */
export function botPreviewText(bot: BotView): string {
  const last = bot.last;
  if (last === undefined) return bot.role;
  if (last.kind === "clear") return t("shell.preview.clear");
  if (last.kind === "ended") return turnConclusionText(last.conclusion);
  return last.kind === "input" ? t("shell.preview.input", { text: last.text }) : last.text;
}

/** When the Bot's previewed row happened, as the list writes it; `null` while there is none. */
export function botPreviewTime(bot: BotView): string | null {
  return bot.last === undefined ? null : formatListTime(bot.last.at);
}

/**
 * The pending approvals of every listed Bot (#2698 D2): the sum of `BotView.pendingApprovals`, the one number each Bot
 * row's badge shows its share of. The tray reads it.
 */
export function totalPendingApprovals(): number {
  return (boardView()?.bots ?? []).reduce((sum, bot) => sum + bot.pendingApprovals, 0);
}

/** The first Bot in `board.view` order with a pending approval, read untracked for tray activation. */
export function firstPendingApprovalBotId(): string | undefined {
  return untracked(() => boardView()?.bots.find((candidate) => candidate.pendingApprovals > 0)?.id);
}

/** The selected Bot's `main` (the centre), when `boardView` loaded it for that Bot. */
export function mainThread(): ThreadView | undefined {
  const thread = boardView()?.thread;
  return thread !== undefined && thread.botId === selectedBotId() && thread.thread.origin === "main" ? thread : undefined;
}

/** The conversation of `threadId` that is at hand: the centre's `main`, or the right panel's thread as last read. */
export function conversationOf(threadId: string): ThreadView | undefined {
  const main = mainThread();
  if (main !== undefined && main.threadId === threadId) return main;
  return panelThreadId() === threadId ? panelThreadView() ?? undefined : undefined;
}

/**
 * The thread Preview and the Threads tab's carousel follow: the right panel's thread while one is open, else the
 * centre's `main`.
 */
export function focusThread(): ThreadView | undefined {
  return panelThreadId() === null ? mainThread() : panelThreadView() ?? undefined;
}

type BoardThreads = NonNullable<BridgeMethods["board.view"]["result"]["bot"]>;

/** The selected Bot's thread groups (the Threads tab), when `boardView` loaded them for that Bot. */
export function selectedBotThreads(): BoardThreads | undefined {
  const groups = boardView()?.bot;
  return groups !== undefined && groups.botId === selectedBotId() ? groups : undefined;
}

/** The Bots the sidebar lists, in its order: `board.view`'s, filtered by the search text (name or role). */
export function filteredBots(): readonly BotView[] {
  const bots = boardView()?.bots ?? [];
  const query = botQuery().trim().toLocaleLowerCase();
  if (query === "") return bots;
  return bots.filter((bot) =>
    [bot.name, bot.role].some((text) => text.toLocaleLowerCase().includes(query)),
  );
}

/**
 * Find Bot (`mod+f`): shows Bots mode and asks the sidebar to focus its search field. Like New Bot…, it also leaves
 * first-run onboarding, whose full-window page has no sidebar.
 */
export function requestBotSearch(): void {
  batch(() => {
    if (route().mode !== "bots" || showOnboarding()) navigate({ mode: "bots" });
    // The search field is the sidebar's: a folded sidebar comes back to take it.
    setSidebarFolded(false);
    bumpBotSearchRequests();
  });
}

/** A Bot's row, from the current snapshot's rail; undefined for a Bot it does not list. */
export function botById(id: string): BotView | undefined {
  return boardView()?.bots.find((bot) => bot.id === id);
}

/** A Bot's name, from the current snapshot's rail; undefined for a Bot it does not list. */
export function botName(id: string): string | undefined {
  return botById(id)?.name;
}

/** The selected Bot's row, when the current snapshot lists it. */
export const selectedBot = (): BotView | undefined => {
  const botId = selectedBotId();
  return botId === null ? undefined : boardView()?.bots.find((bot) => bot.id === botId);
};

/**
 * The one entry point of New Bot (the sidebar's `+`, the menu bar, `mod+n`). It shows Bots mode, leaving first-run
 * onboarding, whose full-window page has no sidebar. While a sheet is open, another request changes nothing, so its
 * edits are never dropped.
 */
export function openBotSheet(_request: BotSheetRequest): void {
  if (untracked(botSheet) !== null) return;
  const profile: BotProfile = { id: crypto.randomUUID(), name: "", role: "", persona: "", model: "" };
  batch(() => {
    if (route().mode !== "bots" || showOnboarding()) navigate({ mode: "bots" });
    // The overview's panel thread belongs to no selected Bot, so it leaves with the overview.
    if (untracked(boardShown)) leavePanelThread();
    setSelectedChannelId(null);
    setBoardShown(false);
    setBotSheet({ profile });
  });
}

/**
 * Edit Bot… (`mod+e`, the More menu, the Library tab): the Bot's settings tab in the right panel (owner 2026-12-07),
 * on `botId` (the selected Bot by default), which it selects. An archived or unlisted Bot opens nothing.
 */
export function openBotSettings(botId: string | null = untracked(selectedBotId), section?: BotSettingsSection): void {
  if (botId === null) return;
  const bot = untracked(() => boardView()?.bots.find((candidate) => candidate.id === botId));
  if (bot === undefined || bot.archived) return;
  batch(() => {
    if (route().mode !== "bots" || showOnboarding()) navigate({ mode: "bots" });
    setSelectedBot(botId);
    setSelectedChannelId(null);
    setBoardShown(false);
    if (section !== undefined) setBotSettingsSection(section);
    showInspectorTab("settings");
  });
}

/** Edit Bot… on the selected Bot. */
export function editSelectedBot(): void {
  openBotSettings();
}

/** Closes the Bot sheet `entry`; a saved or archived Bot becomes the selected one. A replaced entry changes nothing. */
export function closeBotSheet(entry: BotSheet, saved: string | undefined): void {
  if (untracked(botSheet) !== entry) return;
  batch(() => {
    setBotSheet(null);
    if (saved !== undefined && saved !== untracked(selectedBotId)) {
      setSelectedBot(saved);
      setSelectedChannelId(null);
      setBoardShown(false);
    }
  });
}

/** Selects a Bot from the list or `mod+1..9`, on its `main`: any open Bot sheet closes. */
export function chooseBot(id: string): void {
  openThread(id, null);
}

/** The selected Bot's profile can be edited: listed and not archived. */
export const selectedBotEditable = () => {
  const bot = selectedBot();
  return bot !== undefined && !bot.archived;
};

/** The selected Bot can take commands (Clear context, Archive): listed, not archived, and the Host runs. */
export const selectedBotActionable = () => hostReady() && selectedBotEditable();

/** New Thread… (`mod+t`, the conversation header's New thread, DESIGN.md §25): opens the New thread dialog for the selected Bot. */
export function requestNewThread(): void {
  if (!untracked(selectedBotActionable)) return;
  setNewThreadOpen(true);
}

/**
 * The thread `step` rows away from the right panel's thread, in the order the right panel's Threads tab lists them
 * (the Host's groups, only those open, without `main`: the centre's), or null at either end (DESIGN.md §25). With no
 * thread open, or one the list does not hold, it steps to the list's first row, or back to its last.
 */
export function threadStep(step: 1 | -1): string | null {
  const groups = selectedBotThreads();
  if (groups === undefined) return null;
  const ids = groups.groups
    .filter((group) => groupOpen(groups.botId, group.status))
    .flatMap((group) => group.threads.filter((thread) => thread.origin !== "main").map((thread) => thread.id));
  const current = panelThreadId();
  const at = current === null ? -1 : ids.indexOf(current);
  const next = at === -1 ? (step === 1 ? 0 : ids.length - 1) : at + step;
  return ids[next] ?? null;
}

/**
 * Previous Thread / Next Thread (`mod+shift+[` / `mod+shift+]`): opens the thread `step` rows away, if any, in the
 * right panel; `main` is the centre's.
 */
export function stepThread(step: 1 | -1): void {
  const botId = untracked(selectedBotId);
  const id = untracked(() => threadStep(step));
  if (botId !== null && id !== null) openThread(botId, id);
}

/** Archive Bot…: always asks once more (no shortcut, Shortcuts board). */
export function requestArchiveSelectedBot(): void {
  const bot = untracked(selectedBot);
  if (bot === undefined || bot.archived) return;
  batch(() => {
    if (route().mode !== "bots") navigate({ mode: "bots" });
    setArchiveConfirm(bot.id);
  });
}

/** The Bots the overview lists, in the rail's order: the listed ones, archived ones left out. */
export const overviewBots = (): readonly BotView[] => (boardView()?.bots ?? []).filter((bot) => !bot.archived);

/**
 * What the overview's reads depend on, as one string: the listed Bots and the reload count. A resource loads again only
 * when its source changes (`Object.is`), so a `board.view` read that lists the same Bots reads nothing again.
 */
export function overviewSource(reload: number): string | false {
  if (!hostReady() || route().mode !== "bots" || !allBotsPanel()) return false;
  return JSON.stringify({ bots: overviewBots().map((bot) => bot.id), tick: stateHintCount() + overviewReloadSignal() + reload });
}

export const overviewSourceBots = (source: string): string[] => (JSON.parse(source) as { bots: string[] }).bots;

/** Reads the overview's routines and Libraries again (Retry). */
export function reloadOverview(): void {
  overviewReloadSignal.update((n) => n + 1);
}
