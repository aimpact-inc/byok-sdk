import { batch, resource, signal, untracked } from "nsh";
import type { BridgeMethods } from "../../../src/bridge/protocol.ts";
import type { ThreadView } from "../../../src/host/conversation/view.ts";
import type { ReportRead } from "../../../src/host/store/types.ts";
import { bridge, toBridgeCallError } from "../bridge.ts";
import type { ConfirmationRequest } from "../features/conversation/widgets/actions.ts";
import type { PanelTab } from "../features/conversation/widgets/catalog.ts";
import {
  boardView,
  conversationOf,
  mainThread,
  openThread,
  reloadBoardView,
  selectedBot,
  setHistoryUnfolded,
} from "./board.ts";
import { hostReady } from "./host.ts";
import {
  composerThread,
  openWidgetDetail,
  overviewShown,
  panelThreadId,
  panelThreadView,
  selectedBotId,
  setComposerFocusedFlag,
  setComposerThread,
  setOverviewPanelBot,
  setPanelThread,
  widgetDetail,
  type DetailItem,
  type DocTab,
} from "./navigation.ts";

const headerCommandSignal = signal<{ readonly running: "clear" | "stop" | null; readonly error: string | null }>({
  running: null,
  error: null,
});

/** The owner confirms or declines a pending card (`thread.decideCard`, ADR-058 D1). */
export async function decideCard(cardId: string, decision: "confirmed" | "rejected", always = false): Promise<null> {
  return await bridge.call("thread.decideCard", { cardId, decision, ...(always ? { always } : {}) });
}

/** The owner stops a confirmed card (`thread.cancelCard`, ADR-058 D4). */
export async function cancelCard(cardId: string): Promise<null> {
  return await bridge.call("thread.cancelCard", { cardId });
}

/** A message field took or lost the focus; one that took it makes its thread (`threadId`) Stop Turn's. */
export function setComposerFocused(focused: boolean, threadId?: string): void {
  batch(() => {
    setComposerFocusedFlag(focused);
    if (focused && threadId !== undefined) {
      const main = untracked(selectedBot)?.mainThreadId;
      setComposerThread(threadId === main ? null : threadId);
    }
  });
}

/** One send keyed by the UI's action id, reused on retry (`thread.send`); it names its thread. */
export async function sendMessage(
  params: BridgeMethods["thread.send"]["params"],
): Promise<BridgeMethods["thread.send"]["result"]> {
  return await bridge.call("thread.send", params);
}

const pendingClears = new Map<string, string>();

/**
 * Clears one thread's context: its later Turns no longer see the messages above (`thread.clear`). The action id stays
 * with the thread until the Host confirms the clear, so a retry after a lost reply, also after a thread switch, adds no
 * second clear.
 */
export async function clearContext(botId: string, threadId: string): Promise<null> {
  let actionId = pendingClears.get(threadId);
  if (actionId === undefined) {
    actionId = crypto.randomUUID();
    pendingClears.set(threadId, actionId);
  }
  await bridge.call("thread.clear", { actionId, botId, threadId });
  if (pendingClears.get(threadId) === actionId) {
    pendingClears.delete(threadId);
  }
  return null;
}

const pendingOpens = new Map<string, string>();

/**
 * Opens an owner thread of the Bot (`thread.open`, ADR-057 D7) and shows it. The request id stays with the Bot and title
 * until the Host answers, so a retry after a lost reply opens no second thread.
 */
export async function openNewThread(botId: string, title: string): Promise<string> {
  const key = JSON.stringify([botId, title]);
  let requestId = pendingOpens.get(key);
  if (requestId === undefined) {
    requestId = crypto.randomUUID();
    pendingOpens.set(key, requestId);
  }
  const { threadId } = await bridge.call("thread.open", { requestId, botId, title });
  pendingOpens.delete(key);
  batch(() => {
    openThread(botId, threadId);
    // The Threads tab lists the new thread at once; the centre's `main` read holds the Bot's groups.
    reloadBoardView();
  });
  return threadId;
}

/** Closes a thread (`thread.close`): K8 disposes of the work still open in it (ADR-057 D4a). */
export async function closeThread(threadId: string): Promise<null> {
  return await bridge.call("thread.close", { threadId });
}

/** Renames a thread (`thread.rename`); K8 refuses `main` and a title outside 1 to 80 characters. */
export async function renameThread(threadId: string, title: string): Promise<null> {
  const result = await bridge.call("thread.rename", { threadId, title });
  reloadBoardView();
  return result;
}

export async function reviewThread(params: BridgeMethods["thread.review"]["params"]): Promise<boolean> {
  try {
    return await bridge.call("thread.review", params);
  } finally {
    reloadBoardView();
  }
}

/** Reopens a closed thread (`thread.reopen`); nothing its close disposed of comes back. */
export async function reopenThread(threadId: string): Promise<null> {
  return await bridge.call("thread.reopen", { threadId });
}

/** The owner saw a thread now (`thread.markViewed`, ADR-057 D6): it stops being ready for review. */
export async function markThreadViewed(threadId: string): Promise<null> {
  return await bridge.call("thread.markViewed", { threadId });
}

/** Forwards an input or reply of a thread to another thread (`thread.forward`, ADR-057 D4b), then shows that thread. */
export async function forwardItem(params: BridgeMethods["thread.forward"]["params"]): Promise<string> {
  const { turnId } = await bridge.call("thread.forward", params);
  batch(() => {
    openThread(params.toBotId, params.toThreadId);
    reloadBoardView();
  });
  return turnId;
}

/** Cancels one open Turn (`thread.cancel`). */
export async function cancelTurn(turnId: string): Promise<BridgeMethods["thread.cancel"]["result"]> {
  return await bridge.call("thread.cancel", { turnId });
}

/** The header's commands (Clear context and Stop turn, from a button, a menu or a shortcut): running, or the last failure code. */
export const headerCommand = () => headerCommandSignal();

async function runHeaderCommand(kind: "clear" | "stop", command: () => Promise<unknown>): Promise<void> {
  if (untracked(headerCommandSignal).running !== null) return;
  headerCommandSignal.set({ running: kind, error: null });
  try {
    await command();
    headerCommandSignal.set({ running: null, error: null });
  } catch (cause) {
    headerCommandSignal.set({ running: null, error: toBridgeCallError(cause).code });
  }
}

/** Clears the context of the Bot's `main`, the centre's conversation, through the store's one `clearContext`. */
export async function clearSelectedContext(): Promise<void> {
  const bot = untracked(selectedBot);
  if (bot === undefined || bot.archived || !untracked(hostReady)) return;
  await runHeaderCommand("clear", () => clearContext(bot.id, bot.mainThreadId));
}

/**
 * The open Turns, oldest first, of the thread whose message field last had the focus: a right-panel thread's, else the
 * centre's `main`.
 */
export const selectedCancellable = (): readonly string[] => {
  const id = composerThread();
  return (id === null ? mainThread() : conversationOf(id))?.cancellable ?? [];
};

/**
 * Stop turn: cancels the oldest open Turn of `threadId` (a composer's own Stop button), else of the thread whose message
 * field last had the focus (Escape, the menu).
 */
export async function stopSelectedTurn(threadId?: string): Promise<void> {
  const turnId = untracked(() => (threadId === undefined ? selectedCancellable() : conversationOf(threadId)?.cancellable ?? []))[0];
  if (turnId === undefined || !untracked(hostReady)) return;
  await runHeaderCommand("stop", () => cancelTurn(turnId));
}

type ActParams = BridgeMethods["thread.act"]["params"];
/** What the reader entered: an answer's text, or a widget's choices and field values by id. */
type ItemDraftValues = Readonly<Record<string, string | boolean>>;

interface ItemActionDraft {
  readonly values: ItemDraftValues;
  readonly running: boolean;
  readonly error: string | null;
}

const itemActionDrafts = signal<ReadonlyMap<string, ItemActionDraft>>(new Map());

/**
 * By item key, then by action: the key of each action that the Host may already have committed, kept for that action's
 * retry, also across revisions. Another action of the item gets its own key, because the Host refuses a key that another
 * action used, and a success retires only its own action's key: the Host keeps the binding of an action whose input it
 * never bound to a Turn, and refuses a new key for it. Nothing draws these keys, so they are not a signal.
 */
const retainedActionKeys = new Map<string, Map<string, string>>();

function retainActionKey(itemKey: string, action: string, actionKey: string): void {
  const keys = retainedActionKeys.get(itemKey) ?? new Map<string, string>();
  retainedActionKeys.set(itemKey, keys.set(action, actionKey));
}

function retireActionKey(itemKey: string, action: string): void {
  const keys = retainedActionKeys.get(itemKey);
  keys?.delete(action);
  if (keys?.size === 0) retainedActionKeys.delete(itemKey);
}

export const itemActionDraft = (itemKey: string): ItemActionDraft | undefined => itemActionDrafts().get(itemKey);

/**
 * The conversation's one open widget confirmation. The Transcript that shows it clears it when it unmounts, so a
 * section or Bot switch never brings it back.
 */
const widgetConfirmationSignal = signal<ConfirmationRequest | null>(null);

export const widgetConfirmation = () => widgetConfirmationSignal();

export function setWidgetConfirmation(request: ConfirmationRequest | null): void {
  widgetConfirmationSignal.set(request);
}

function setItemActionDraft(itemKey: string, draft: ItemActionDraft | null): void {
  itemActionDrafts.update((current) => {
    const next = new Map(current);
    if (draft === null) next.delete(itemKey);
    else next.set(itemKey, draft);
    return next;
  });
}

export function setItemActionValues(itemKey: string, values: ItemDraftValues): void {
  const draft = itemActionDraft(itemKey);
  if (draft?.running) return;
  setItemActionDraft(itemKey, { values, running: false, error: draft?.error ?? null });
}

/**
 * Retains a submission key while the Host may already have committed the action. The draft keeps what the reader
 * entered: a widget sends values of another shape than its draft (ADR-053 D7.5).
 */
export async function actOnItem(params: Omit<ActParams, "actionKey">): Promise<void> {
  const { itemKey, action } = params;
  const draft = itemActionDraft(itemKey);
  if (draft?.running) return;
  const actionKey = retainedActionKeys.get(itemKey)?.get(action) ?? crypto.randomUUID();
  retainActionKey(itemKey, action, actionKey);
  const running: ItemActionDraft = { values: draft?.values ?? {}, running: true, error: null };
  setItemActionDraft(itemKey, running);
  try {
    await bridge.call("thread.act", { ...params, actionKey });
    retireActionKey(itemKey, action);
    setItemActionDraft(itemKey, null);
  } catch (cause) {
    const { code } = toBridgeCallError(cause);
    if (code === "invalid_params") retireActionKey(itemKey, action);
    setItemActionDraft(itemKey, { ...running, running: false, error: code });
  }
}

/** The item of the shown document, from its thread's view (the right panel's document tab reads it here). */
export function widgetDetailItem(): DetailItem | null {
  const detail = widgetDetail();
  return detail === null ? null : docItem(detail);
}

/** A document's item, from its thread's view; null once the thread no longer holds it. */
export function docItem(doc: Pick<DocTab, "botId" | "threadId" | "itemKey">): DetailItem | null {
  const conversation = conversationOf(doc.threadId);
  if (conversation === undefined || conversation.botId !== doc.botId) return null;
  return (
    conversation.items.find(
      (item): item is DetailItem => (item.kind === "widget" || item.kind === "report") && item.key === doc.itemKey,
    ) ?? null
  );
}

/** One report read (ADR-056 D7): which report at which rev the payload was asked for. */
export interface ReportReadKey {
  readonly botId: string;
  readonly itemKey: string;
  readonly rev: number;
}

const sameReportRead = (a: ReportReadKey | null, b: ReportReadKey | null) =>
  a === b || (a !== null && b !== null && a.botId === b.botId && a.itemKey === b.itemKey && a.rev === b.rev);

/** The report whose payload the full view shows; a new rev of it, or another report, reads again. */
const reportRequestSignal = signal<ReportReadKey | null>(null, { equals: sameReportRead });

/** A `thread.report` answer under the key it was read for. */
export interface KeyedReportRead extends ReportReadKey {
  readonly read: ReportRead;
}

/**
 * The one cached `thread.report` read, by `(botId, itemKey, rev)` (ADR-056 D8). The full view asks for its report with
 * `requestReport`; the value names its key, because the resource keeps the last value while the next one loads.
 */
export const reportRead = resource(
  () => reportRequestSignal(),
  async (key): Promise<KeyedReportRead> => ({
    ...key,
    read: await bridge.call("thread.report", { botId: key.botId, itemKey: key.itemKey }),
  }),
);

/** Asks for the payload of `key`'s report; the same key again reads nothing. */
export function requestReport(key: ReportReadKey): void {
  reportRequestSignal.set(key);
}

/** The cached payload of `key`, or undefined while it loads, after a failure, or for another key. */
export function reportPayloadOf(key: ReportReadKey): ReportRead | undefined {
  const value = reportRead();
  return value !== undefined && sameReportRead(value, key) ? value.read : undefined;
}

/** A block retry's state: running, or the bridge code of its refusal. */
export interface ReportBlockRetry {
  readonly running: boolean;
  readonly error: string | null;
}

/** By `<itemKey>:<blockId>`. */
const reportBlockRetriesSignal = signal<ReadonlyMap<string, ReportBlockRetry>>(new Map());

export const reportBlockRetry = (itemKey: string, blockId: string): ReportBlockRetry | undefined =>
  reportBlockRetriesSignal().get(`${itemKey}:${blockId}`);

function setReportBlockRetry(key: string, state: ReportBlockRetry | null): void {
  reportBlockRetriesSignal.update((current) => {
    const next = new Map(current);
    if (state === null) next.delete(key);
    else next.set(key, state);
    return next;
  });
}

/**
 * Runs one failed or unavailable block again (`thread.retryReportBlock`, ADR-056 D4). The answer is the report's rev; the
 * conversation reads `board.view` again, and its new rev reads the payload again.
 */
export async function retryReportBlock(botId: string, itemKey: string, blockId: string): Promise<void> {
  const key = `${itemKey}:${blockId}`;
  if (untracked(() => reportBlockRetriesSignal().get(key))?.running) return;
  setReportBlockRetry(key, { running: true, error: null });
  try {
    await bridge.call("thread.retryReportBlock", { botId, itemKey, blockId });
    setReportBlockRetry(key, null);
    reloadBoardView();
  } catch (cause) {
    setReportBlockRetry(key, { running: false, error: toBridgeCallError(cause).code });
  }
}

/** Where an artifact tile shows (#2733, DESIGN.md §29): the Threads tab's carousel or Profile's Library. */
export type ArtifactPlace = "carousel" | "library";

/** An artifact to open: its Bot, its thread, its transcript key and the detail panel's tab. */
export interface ArtifactTarget {
  readonly botId: string;
  readonly threadId: string;
  readonly key: string;
  readonly tab: PanelTab;
}

/**
 * A request for the keyboard focus on an artifact tile: the panel it opened closed, and the tab that holds the tile
 * mounts it again. The tile claims it once it mounts (`claimArtifactFocus`); a new request is a new object.
 */
const artifactFocusSignal = signal<{ readonly place: ArtifactPlace; readonly key: string } | null>(null);
let artifactFocusClaimed: { readonly place: ArtifactPlace; readonly key: string } | null = null;

/** True once per focus request for the tile `key` at `place`: the tile that sees it (tracked) takes the focus. */
export function claimArtifactFocus(place: ArtifactPlace, key: string): boolean {
  const request = artifactFocusSignal();
  if (request === null || request === artifactFocusClaimed || request.place !== place || request.key !== key) return false;
  artifactFocusClaimed = request;
  return true;
}

/** A Library tile of another thread: it opens once that thread's `board.view` read lands (`settlePendingArtifact`). */
const pendingArtifactSignal = signal<(ArtifactTarget & { readonly place: ArtifactPlace }) | null>(null);

/** Whether a thread's view holds the widget or report `key`. */
const holdsArtifact = (view: ThreadView, key: string) =>
  view.items.some((item) => (item.kind === "widget" || item.kind === "report") && item.key === key);

function showArtifact(view: ThreadView, target: ArtifactTarget, place: ArtifactPlace): void {
  const item = view.items.find((candidate): candidate is DetailItem => (candidate.kind === "widget" || candidate.kind === "report") && candidate.key === target.key);
  if (item === undefined) return;
  batch(() => {
    if (item.folded) setHistoryUnfolded(view.botId, true);
    openWidgetDetail(view.botId, view.threadId, target.key, target.tab, () => artifactFocusSignal.set({ place, key: target.key }));
  });
}

/**
 * Opens an artifact's detail panel (DESIGN.md §12, §22, §29). An artifact of a thread whose view is at hand (the
 * centre's `main`, the right panel's thread) opens at once; one of another thread becomes the panel thread first. A folded
 * artifact unfolds the history, so the transcript keeps it.
 */
export function openArtifact(target: ArtifactTarget, place: ArtifactPlace): void {
  const known = untracked(selectedBotId) === target.botId ? untracked(() => conversationOf(target.threadId)) : undefined;
  if (known !== undefined && holdsArtifact(known, target.key)) {
    showArtifact(known, target, place);
    return;
  }
  // Its thread becomes the panel thread underneath and is read again (a kept view can predate the artifact); the tab
  // the tile is on stays under the document.
  batch(() => {
    pendingArtifactSignal.set({ ...target, place });
    const main = untracked(() => boardView()?.bots.find((bot) => bot.id === target.botId)?.mainThreadId);
    // Over the overview, an artifact of a thread opens with that thread in the right panel; one of `main` opens its Bot.
    if (target.threadId !== main && overviewShown()) setOverviewPanelBot(target.botId);
    else openThread(target.botId, null);
    if (target.threadId !== main) setPanelThread(target.threadId);
    reloadBoardView();
  });
}

/**
 * Opens the pending artifact once its thread's view lands, and forgets it when another Bot or thread shows instead or
 * the thread is gone. The inspector, which holds the Library, runs it in an effect.
 */
export function settlePendingArtifact(): void {
  const pending = pendingArtifactSignal();
  if (pending === null) return;
  const isMain = pending.threadId === selectedBot()?.mainThreadId;
  if (selectedBotId() !== pending.botId || (!isMain && (panelThreadId() !== pending.threadId || panelThreadView() === null))) {
    pendingArtifactSignal.set(null);
    return;
  }
  // A kept view from before the artifact waits for the read that holds it.
  const shown = conversationOf(pending.threadId);
  if (shown === undefined || !holdsArtifact(shown, pending.key)) return;
  untracked(() => {
    pendingArtifactSignal.set(null);
    showArtifact(shown, pending, pending.place);
  });
}
