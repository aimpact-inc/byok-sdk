import { batch, signal } from "nsh";
import type { ToastData, ToastType } from "nsh-design";
import type { PairedHostRecord } from "@byok-sdk/core/direct-channel";
import type {
  DraftUpdate,
  HostState,
  PhoneBoardView,
  PhoneConversationItem,
  PhoneMethodResult,
  PhoneReportRead,
  PhoneThreadView,
} from "@byok-sdk/example-desktop-bot-app/phone-contract";
import {
  isTransportError,
  pairingLinkHostAddress,
  type MobileTransport,
  type TransportEvent,
} from "../transport/client.ts";

export type ActivityCardItem = PhoneMethodResult<"activity.cards">[number];
export type ApprovalEntry = NonNullable<ActivityCardItem["approvals"]>["items"][number];
export type QuestionConversationItem = Extract<PhoneConversationItem, { kind: "question" }>;
export type CardConversationItem = Extract<PhoneConversationItem, { kind: "card" }>;

export type ConnectionState =
  | "loading"
  | "unpaired"
  | "connecting"
  | "reconciling"
  | "ready"
  | "disconnected"
  | "edge_blocked"
  | "revoked";

export interface UnifiedApprovalItem {
  readonly key: string;
  readonly kind: "approval";
  readonly taskId: string;
  readonly approvalId: string;
  readonly botId?: string;
  readonly summary: string;
  readonly status: "pending" | "approved" | "rejected" | "resolved";
  readonly resolvedBy?: "local" | "host";
}

export interface UnifiedCardItem {
  readonly key: string;
  readonly kind: "card";
  readonly cardId: string;
  readonly botId: string;
  readonly threadId: string;
  readonly summary: string;
  readonly phase: CardConversationItem["phase"] | "resolved";
  readonly undoability: CardConversationItem["undoability"];
}

export interface UnifiedQuestionItem {
  readonly key: string;
  readonly kind: "question";
  readonly questionId: string;
  readonly itemKey: string;
  readonly botId: string;
  readonly threadId: string;
  readonly prompt: string;
  readonly question?: QuestionConversationItem["question"];
  readonly answer?: string;
  readonly answeredBy?: QuestionConversationItem["answeredBy"];
  readonly closed?: true;
}

export type UnifiedAsk = UnifiedApprovalItem | UnifiedCardItem | UnifiedQuestionItem;

export function approvalDecisionKey(taskId: string, approvalId: string): string {
  return `approval:${taskId}:${approvalId}`;
}

export function cardDecisionKey(cardId: string): string {
  return `card:${cardId}`;
}

export function questionDecisionKey(botId: string, itemKey: string): string {
  return `question:${botId}:${itemKey}`;
}

function randomActionId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `${prefix}-${hex}`;
}

function threadKey(botId: string, threadId: string): string {
  return `${botId}:${threadId}`;
}

function reportKey(botId: string, itemKey: string): string {
  return `${botId}:${itemKey}`;
}

export interface MobileAppStore {
  readonly connectionState: () => ConnectionState;
  readonly pairedHost: () => PairedHostRecord | null;
  readonly hostState: () => HostState | null;
  readonly board: () => PhoneBoardView | null;
  readonly activityCards: () => readonly ActivityCardItem[];
  readonly activeThread: () => PhoneThreadView | null;
  readonly selectedBotId: () => string | null;
  readonly selectedThreadId: () => string | null;
  readonly liveDrafts: () => Readonly<Record<string, DraftUpdate>>;
  readonly reports: () => Readonly<Record<string, PhoneReportRead>>;
  readonly cardsStale: () => boolean;
  readonly reconciling: () => boolean;
  readonly refreshing: () => boolean;
  readonly statusNotice: () => string | null;
  readonly pairError: () => string | null;
  readonly pairingBusy: () => boolean;
  readonly toasts: () => ToastData[];
  readonly asks: () => readonly UnifiedAsk[];
  readonly pendingAskCount: () => number;
  isDecisionInFlight(key: string): boolean;
  unconfirmedNote(key: string): string | null;
  actionsDisabled(key?: string): boolean;
  findAsk(key: string): UnifiedAsk | undefined;
  dismissToast(id: string): void;
  clearToasts(): void;
  start(): Promise<void>;
  pair(qrText: string, phoneLabel: string): Promise<boolean>;
  /**
   * Host address named by a pairing link, or `null` with `pairError` set when the link is invalid.
   * Also `null`, with nothing written, once a newer preview or a pairing attempt has started.
   */
  previewPairingLink(uri: string): Promise<string | null>;
  reconnect(): Promise<void>;
  refresh(): Promise<void>;
  onBackground(): void;
  onForeground(): Promise<void>;
  unpair(): Promise<void>;
  selectThread(botId: string, threadId: string): Promise<PhoneThreadView | null>;
  clearSelectedThread(): void;
  loadReport(botId: string, itemKey: string): Promise<PhoneReportRead | null>;
  sendTurn(botId: string, threadId: string, text: string): Promise<boolean>;
  cancelTurn(turnId: string): Promise<boolean>;
  approveTool(taskId: string, approvalId: string): Promise<boolean>;
  rejectTool(taskId: string, approvalId: string, reason?: string): Promise<boolean>;
  decideCard(cardId: string, decision: "confirmed" | "rejected"): Promise<boolean>;
  answerQuestion(botId: string, itemKey: string, answer: string): Promise<boolean>;
  dispose(): void;
}

/**
 * Authoritative mobile client store implementing ADR-0079 D3/D7:
 * - Leaving foreground immediately marks cards stale and discards the socket.
 * - Returning to foreground opens a fresh handshake and fetches `status`, `activity.cards`,
 *   and `board.view` (plus active thread) BEFORE any Ask/approval/confirmation card becomes actionable.
 * - Mid-action disconnects NEVER optimistically complete an Ask and NEVER auto-resend on reconnect.
 */
export function createMobileAppStore(transport: MobileTransport): MobileAppStore {
  const connectionState = signal<ConnectionState>("loading");
  const pairedHost = signal<PairedHostRecord | null>(null);
  const hostState = signal<HostState | null>(null);
  const board = signal<PhoneBoardView | null>(null);
  const activityCards = signal<readonly ActivityCardItem[]>([]);
  const activeThread = signal<PhoneThreadView | null>(null);
  const selectedBotId = signal<string | null>(null);
  const selectedThreadId = signal<string | null>(null);
  const liveDrafts = signal<Readonly<Record<string, DraftUpdate>>>({});
  const reports = signal<Readonly<Record<string, PhoneReportRead>>>({});
  const cardsStale = signal(true);
  const reconciling = signal(false);
  const refreshing = signal(false);
  const statusNotice = signal<string | null>(null);
  const pairError = signal<string | null>(null);
  const pairingBusy = signal(false);
  let pairingLinkSequence = 0;
  const toasts = signal<ToastData[]>([]);
  const inFlightKeys = signal<ReadonlySet<string>>(new Set());
  const unconfirmedNotes = signal<Readonly<Record<string, string>>>({});
  const trackedAsks = signal<Readonly<Record<string, UnifiedAsk>>>({});

  let toastSeq = 0;
  const toastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let syncEpoch = 0;
  let initialSnapshotLoaded = false;
  let knownPendingKeys = new Set<string>();
  let changedRefreshInFlight: Promise<void> | null = null;
  let changedRefreshQueued = false;
  let changedDuringReconcile = false;
  let disposed = false;

  function dismissToast(id: string): void {
    const timer = toastTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimers.delete(id);
    }
    toasts.update((prev) => prev.filter((t) => t.id !== id));
  }

  function pushToast(type: ToastType, title: string, description?: string): void {
    const id = `toast-${++toastSeq}`;
    toasts.update((prev) => [...prev.slice(-3), { id, type, title, description }]);
    const timer = setTimeout(() => dismissToast(id), 3500);
    toastTimers.set(id, timer);
  }

  function clearToasts(): void {
    for (const timer of toastTimers.values()) clearTimeout(timer);
    toastTimers.clear();
    toasts.set([]);
  }

  function addInFlight(key: string): void {
    inFlightKeys.update((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  function removeInFlight(key: string): void {
    inFlightKeys.update((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }

  function markUnconfirmed(key: string, note: string): void {
    unconfirmedNotes.update((prev) => ({ ...prev, [key]: note }));
  }

  function clearUnconfirmed(key: string): void {
    unconfirmedNotes.update((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function collectAuthoritativeAsks(
    cards: readonly ActivityCardItem[],
    currentBoard: PhoneBoardView | null,
    thread: PhoneThreadView | null,
    previousTracked: Readonly<Record<string, UnifiedAsk>>,
  ): readonly UnifiedAsk[] {
    const byKey = new Map<string, UnifiedAsk>();

    // 1. Tool approvals from authoritative `activity.cards`.
    for (const card of cards) {
      for (const item of card.approvals?.items ?? []) {
        if (!item.approvalId) continue;
        const key = approvalDecisionKey(card.taskId, item.approvalId);
        byKey.set(key, {
          key,
          kind: "approval",
          taskId: card.taskId,
          approvalId: item.approvalId,
          botId: card.botId,
          summary: item.summary ?? "Approve tool action",
          status: item.status,
          resolvedBy: item.resolvedBy,
        });
      }
    }

    // 2. Confirmation cards and questions from the loaded active thread.
    if (thread) {
      for (const item of thread.items) {
        if (item.kind === "card") {
          const key = cardDecisionKey(item.id);
          byKey.set(key, {
            key,
            kind: "card",
            cardId: item.id,
            botId: thread.botId,
            threadId: thread.threadId,
            summary: item.summary,
            phase: item.phase,
            undoability: item.undoability,
          });
        } else if (item.kind === "question") {
          const key = questionDecisionKey(thread.botId, item.key);
          byKey.set(key, {
            key,
            kind: "question",
            questionId: item.id,
            itemKey: item.key,
            botId: thread.botId,
            threadId: thread.threadId,
            prompt: item.question.question,
            question: item.question,
            answer: item.answer,
            answeredBy: item.answeredBy,
            closed: item.closed,
          });
        }
      }
    }

    // 3. Pending cards and questions summarized across all threads in `board.view`.
    const allGroups = [
      ...(currentBoard?.groups ?? []),
      ...(currentBoard?.bot?.groups ?? []),
    ];
    for (const group of allGroups) {
      for (const summary of group.threads) {
        const reason = summary.reason;
        if (!reason) continue;
        if (reason.kind === "card") {
          const key = cardDecisionKey(reason.cardId);
          if (!byKey.has(key)) {
            byKey.set(key, {
              key,
              kind: "card",
              cardId: reason.cardId,
              botId: summary.botId,
              threadId: summary.id,
              summary: reason.summary,
              phase: "pending",
              undoability: reason.undoability,
            });
          }
        } else if (reason.kind === "question") {
          const itemKey = `q${reason.questionId}`;
          const key = questionDecisionKey(summary.botId, itemKey);
          if (!byKey.has(key)) {
            byKey.set(key, {
              key,
              kind: "question",
              questionId: reason.questionId,
              itemKey,
              botId: summary.botId,
              threadId: summary.id,
              prompt: reason.question,
            });
          }
        }
      }
    }

    // Preserve previously opened items that disappeared from the pending list (e.g. resolved/expired on
    // desktop) with a neutral non-pending state so stale buttons disable without fabricating success.
    for (const [key, prev] of Object.entries(previousTracked)) {
      if (byKey.has(key)) continue;
      if (prev.kind === "approval" && prev.status === "pending") {
        byKey.set(key, { ...prev, status: "resolved" });
      } else if (prev.kind === "card" && prev.phase === "pending") {
        byKey.set(key, { ...prev, phase: "resolved" });
      } else if (prev.kind === "question" && prev.answer === undefined && !prev.closed) {
        byKey.set(key, { ...prev, closed: true });
      } else {
        byKey.set(key, prev);
      }
    }

    return Array.from(byKey.values());
  }

  function isAskPending(ask: UnifiedAsk): boolean {
    if (ask.kind === "approval") return ask.status === "pending";
    if (ask.kind === "card") return ask.phase === "pending";
    return ask.answer === undefined && !ask.closed;
  }

  function asks(): readonly UnifiedAsk[] {
    return collectAuthoritativeAsks(activityCards(), board(), activeThread(), trackedAsks());
  }

  function pendingAskCount(): number {
    return asks().filter(isAskPending).length;
  }

  function findAsk(key: string): UnifiedAsk | undefined {
    return asks().find((item) => item.key === key);
  }

  function reconcileUnconfirmedAgainstHost(currentAsks: readonly UnifiedAsk[]): void {
    const currentNotes = unconfirmedNotes();
    const keys = Object.keys(currentNotes);
    if (keys.length === 0) return;
    const byKey = new Map(currentAsks.map((item) => [item.key, item]));
    const nextNotes: Record<string, string> = {};
    for (const key of keys) {
      const item = byKey.get(key);
      // Keep the "Not confirmed" badge ONLY when Host state still shows the item pending.
      // If Host already committed it (approved/confirmed/answered), drop the unconfirmed note.
      if (item && isAskPending(item)) {
        nextNotes[key] = currentNotes[key]!;
      }
    }
    unconfirmedNotes.set(nextNotes);
  }

  function notifyNewPendingAsks(currentAsks: readonly UnifiedAsk[]): void {
    const nextPending = new Set<string>();
    for (const item of currentAsks) {
      if (!isAskPending(item)) continue;
      nextPending.add(item.key);
      if (initialSnapshotLoaded && !knownPendingKeys.has(item.key)) {
        const summary = item.kind === "question" ? item.prompt : item.summary;
        pushToast("info", "Decision needed", summary);
      }
    }
    knownPendingKeys = nextPending;
    initialSnapshotLoaded = true;
  }

  async function fetchAuthoritativeState(epoch: number): Promise<boolean> {
    // Re-read until a full authoritative snapshot completes without an intervening `changed` event
    // so reconciliation never unlocks buttons on a stale mid-sync snapshot.
    const MAX_SYNC_PASSES = 5;
    for (let pass = 0; pass < MAX_SYNC_PASSES; pass += 1) {
      changedDuringReconcile = false;
      const botId = selectedBotId();
      const threadId = selectedThreadId();

      const statusRes = await transport.call("status");
      if (disposed || epoch !== syncEpoch) return false;
      if (!statusRes.ok) {
        statusNotice.set(statusRes.message);
        return false;
      }

      const cardsRes = await transport.call("activity.cards");
      if (disposed || epoch !== syncEpoch) return false;
      if (!cardsRes.ok) {
        statusNotice.set(cardsRes.message);
        return false;
      }

      const boardRes = await transport.call("board.view", { botId, threadId });
      if (disposed || epoch !== syncEpoch) return false;
      if (!boardRes.ok) {
        statusNotice.set(boardRes.message);
        return false;
      }

      if (changedDuringReconcile && pass + 1 < MAX_SYNC_PASSES) {
        continue;
      }

      const nextBoard = boardRes.result;
      const nextThread = nextBoard.thread ?? null;
      const nextCards = cardsRes.result;
      const nextAsks = collectAuthoritativeAsks(nextCards, nextBoard, nextThread, trackedAsks());

      const nextTracked: Record<string, UnifiedAsk> = {};
      for (const item of nextAsks) {
        nextTracked[item.key] = item;
      }

      batch(() => {
        hostState.set(statusRes.result);
        activityCards.set(nextCards);
        board.set(nextBoard);
        if (botId !== null && threadId !== null && selectedBotId() === botId && selectedThreadId() === threadId) {
          activeThread.set(nextThread);
          if (nextThread) {
            const hasWorking = nextThread.items.some((item) => item.kind === "working");
            if (!hasWorking) {
              const key = threadKey(botId, threadId);
              liveDrafts.update((prev) => {
                if (!Object.hasOwn(prev, key)) return prev;
                const copy = { ...prev };
                delete copy[key];
                return copy;
              });
            }
          }
        }
        trackedAsks.set(nextTracked);
        reconcileUnconfirmedAgainstHost(nextAsks);
        cardsStale.set(false);
        reconciling.set(false);
        connectionState.set("ready");
        statusNotice.set(null);
      });

      notifyNewPendingAsks(nextAsks);
      return true;
    }
    return false;
  }

  async function connectAndReconcile(): Promise<void> {
    if (disposed) return;
    const epoch = ++syncEpoch;
    changedDuringReconcile = false;
    batch(() => {
      cardsStale.set(true);
      reconciling.set(true);
      connectionState.set("connecting");
      statusNotice.set("Syncing with Host…");
    });

    try {
      await transport.connect();
      if (disposed || epoch !== syncEpoch) return;
      connectionState.set("reconciling");
      const ok = await fetchAuthoritativeState(epoch);
      if (!ok && !disposed && epoch === syncEpoch) {
        batch(() => {
          reconciling.set(false);
          cardsStale.set(true);
          connectionState.set("disconnected");
          if (statusNotice() === null || statusNotice() === "Syncing with Host…") {
            statusNotice.set("Host sync failed");
          }
        });
      }
    } catch (error) {
      if (disposed || epoch !== syncEpoch) return;
      if (isTransportError(error) && error.code === "revoked") {
        return;
      }
      const edgeBlocked = isTransportError(error) && error.code === "edge_auth_required";
      batch(() => {
        reconciling.set(false);
        cardsStale.set(true);
        connectionState.set(edgeBlocked ? "edge_blocked" : "disconnected");
        statusNotice.set(
          edgeBlocked
            ? "Check tunnel access"
            : (error instanceof Error ? error.message : "Host unreachable"),
        );
      });
    }
  }

  function scheduleChangedRefresh(): void {
    if (reconciling() || connectionState() === "reconciling") {
      changedDuringReconcile = true;
      return;
    }
    if (connectionState() !== "ready") return;
    if (changedRefreshInFlight) {
      changedRefreshQueued = true;
      return;
    }
    const epoch = syncEpoch;
    changedRefreshInFlight = fetchAuthoritativeState(epoch)
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        changedRefreshInFlight = null;
        if (changedRefreshQueued && !disposed && epoch === syncEpoch) {
          changedRefreshQueued = false;
          scheduleChangedRefresh();
        }
      });
  }

  function handleTransportEvent(event: TransportEvent): void {
    if (disposed) return;
    if (event.kind === "revoked") {
      syncEpoch += 1;
      batch(() => {
        pairedHost.set(null);
        hostState.set(null);
        board.set(null);
        activityCards.set([]);
        activeThread.set(null);
        liveDrafts.set({});
        reports.set({});
        trackedAsks.set({});
        unconfirmedNotes.set({});
        inFlightKeys.set(new Set());
        cardsStale.set(true);
        reconciling.set(false);
        connectionState.set("revoked");
        statusNotice.set("Access revoked on desktop");
      });
      pushToast("warning", "Access revoked", "Pair again to reconnect");
      return;
    }

    if (event.kind === "disconnected") {
      batch(() => {
        cardsStale.set(true);
        reconciling.set(false);
        if (pairedHost() !== null && connectionState() !== "revoked" && connectionState() !== "unpaired") {
          connectionState.set(event.edgeAuthBlocked ? "edge_blocked" : "disconnected");
          statusNotice.set(event.edgeAuthBlocked ? "Check tunnel access" : "Connection lost");
        }
      });
      return;
    }

    if (event.kind === "bridge") {
      const bridgeEvent = event.event;
      if (bridgeEvent.kind === "state") {
        hostState.set(bridgeEvent.state);
      } else if (bridgeEvent.kind === "draft") {
        const key = threadKey(bridgeEvent.botId, bridgeEvent.threadId);
        liveDrafts.update((prev) => ({ ...prev, [key]: bridgeEvent }));
      } else if (bridgeEvent.kind === "changed") {
        scheduleChangedRefresh();
      }
    }
  }

  const unsubscribeTransport = transport.subscribe(handleTransportEvent);

  function actionsDisabled(key?: string): boolean {
    if (cardsStale() || reconciling() || connectionState() !== "ready") return true;
    if (key !== undefined && inFlightKeys().has(key)) return true;
    return false;
  }

  async function runGuardedDecision(
    key: string,
    execute: () => Promise<{ readonly ok: boolean; readonly message?: string }>,
  ): Promise<boolean> {
    if (actionsDisabled(key)) {
      return false;
    }
    addInFlight(key);
    try {
      const res = await execute();
      if (!res.ok) {
        pushToast("warning", "Action not applied", res.message ?? "State changed on Host");
        await fetchAuthoritativeState(syncEpoch).catch(() => {});
        return false;
      }
      clearUnconfirmed(key);
      await fetchAuthoritativeState(syncEpoch).catch(() => {});
      return true;
    } catch (error) {
      // ADR-0079 D7: mid-action disconnect MUST NOT optimistically complete or auto-resend.
      batch(() => {
        cardsStale.set(true);
        markUnconfirmed(key, "Not confirmed by Host");
        statusNotice.set("Connection lost before Host confirmed. Nothing was resent.");
      });
      pushToast("warning", "Not confirmed", "Connection lost. Nothing was resent.");
      if (isTransportError(error) && error.code === "edge_auth_required") {
        connectionState.set("edge_blocked");
      } else if (connectionState() === "ready") {
        connectionState.set("disconnected");
      }
      return false;
    } finally {
      removeInFlight(key);
    }
  }

  return {
    connectionState,
    pairedHost,
    hostState,
    board,
    activityCards,
    activeThread,
    selectedBotId,
    selectedThreadId,
    liveDrafts,
    reports,
    cardsStale,
    reconciling,
    refreshing,
    statusNotice,
    pairError,
    pairingBusy,
    toasts,
    asks,
    pendingAskCount,
    isDecisionInFlight: (key) => inFlightKeys().has(key),
    unconfirmedNote: (key) => unconfirmedNotes()[key] ?? null,
    actionsDisabled,
    findAsk,
    dismissToast,
    clearToasts,

    async start(): Promise<void> {
      try {
        const existing = await transport.loadPairing();
        if (disposed) return;
        if (existing === null) {
          batch(() => {
            pairedHost.set(null);
            connectionState.set("unpaired");
            cardsStale.set(true);
          });
          return;
        }
        pairedHost.set(existing);
        await connectAndReconcile();
      } catch (error) {
        if (disposed) return;
        batch(() => {
          connectionState.set("unpaired");
          pairError.set(error instanceof Error ? error.message : "Failed to load pairing");
        });
      }
    },

    async previewPairingLink(uri: string): Promise<string | null> {
      const sequence = ++pairingLinkSequence;
      const current = () => !disposed && sequence === pairingLinkSequence;
      try {
        const hostAddress = await pairingLinkHostAddress(uri);
        if (!current()) return null;
        pairError.set(null);
        return hostAddress;
      } catch (error) {
        if (current()) pairError.set(error instanceof Error ? error.message : "Invalid pairing link");
        return null;
      }
    },

    async pair(qrText: string, phoneLabel: string): Promise<boolean> {
      if (pairingBusy()) return false;
      pairingLinkSequence++;
      batch(() => {
        pairingBusy.set(true);
        pairError.set(null);
      });
      try {
        const record = await transport.pairWithQr(qrText, phoneLabel);
        if (disposed) return false;
        batch(() => {
          pairedHost.set(record);
          pairError.set(null);
          initialSnapshotLoaded = false;
          knownPendingKeys = new Set();
        });
        await connectAndReconcile();
        return true;
      } catch (error) {
        if (disposed) return false;
        pairError.set(error instanceof Error ? error.message : "Pairing failed");
        return false;
      } finally {
        if (!disposed) pairingBusy.set(false);
      }
    },

    async reconnect(): Promise<void> {
      if (pairedHost() === null) return;
      await connectAndReconcile();
    },

    async refresh(): Promise<void> {
      if (pairedHost() === null) return;
      refreshing.set(true);
      try {
        if (!transport.isConnected()) {
          await connectAndReconcile();
        } else {
          await fetchAuthoritativeState(syncEpoch);
        }
      } catch {
        // State is already updated by connectAndReconcile / disconnect listener.
      } finally {
        if (!disposed) refreshing.set(false);
      }
    },

    onBackground(): void {
      if (pairedHost() === null) return;
      syncEpoch += 1;
      // ADR-0079 D7: mark all cards stale and discard socket immediately on background.
      batch(() => {
        cardsStale.set(true);
        reconciling.set(false);
        statusNotice.set("Waiting for Host…");
      });
      transport.disconnect();
    },

    async onForeground(): Promise<void> {
      if (pairedHost() === null) return;
      await connectAndReconcile();
    },

    async unpair(): Promise<void> {
      syncEpoch += 1;
      await transport.unpair();
      if (disposed) return;
      batch(() => {
        pairedHost.set(null);
        hostState.set(null);
        board.set(null);
        activityCards.set([]);
        activeThread.set(null);
        selectedBotId.set(null);
        selectedThreadId.set(null);
        liveDrafts.set({});
        reports.set({});
        trackedAsks.set({});
        unconfirmedNotes.set({});
        inFlightKeys.set(new Set());
        cardsStale.set(true);
        reconciling.set(false);
        pairError.set(null);
        statusNotice.set(null);
        connectionState.set("unpaired");
      });
    },

    async selectThread(botId: string, threadId: string): Promise<PhoneThreadView | null> {
      const epoch = syncEpoch;
      batch(() => {
        selectedBotId.set(botId);
        selectedThreadId.set(threadId);
      });
      if (!transport.isConnected()) return activeThread();
      const res = await transport.call("board.view", { botId, threadId });
      if (!res.ok || disposed || epoch !== syncEpoch || selectedBotId() !== botId || selectedThreadId() !== threadId) {
        return null;
      }
      const nextThread = res.result.thread ?? null;
      // Items already visible in the thread the user just opened are not new background alerts.
      if (nextThread) {
        for (const item of nextThread.items) {
          if (item.kind === "card" && item.phase === "pending") {
            knownPendingKeys.add(cardDecisionKey(item.id));
          } else if (item.kind === "question" && item.answer === undefined && !item.closed) {
            knownPendingKeys.add(questionDecisionKey(nextThread.botId, item.key));
          }
        }
      }
      batch(() => {
        board.set(res.result);
        activeThread.set(nextThread);
      });
      if (nextThread?.thread.unread) {
        void transport.call("thread.markViewed", { threadId }).catch(() => {});
      }
      return nextThread;
    },

    clearSelectedThread(): void {
      batch(() => {
        selectedBotId.set(null);
        selectedThreadId.set(null);
        activeThread.set(null);
      });
    },

    async loadReport(botId: string, itemKey: string): Promise<PhoneReportRead | null> {
      if (!transport.isConnected()) return reports()[reportKey(botId, itemKey)] ?? null;
      const res = await transport.call("thread.report", { botId, itemKey });
      if (!res.ok || disposed) return null;
      const key = reportKey(botId, itemKey);
      reports.update((prev) => ({ ...prev, [key]: res.result }));
      return res.result;
    },

    async sendTurn(botId: string, threadId: string, text: string): Promise<boolean> {
      const trimmed = text.trim();
      if (!trimmed || connectionState() !== "ready") return false;
      try {
        const res = await transport.call("thread.send", {
          actionId: randomActionId("mob-send"),
          botId,
          threadId,
          text: trimmed,
        });
        if (!res.ok) {
          pushToast("error", "Send failed", res.message);
          return false;
        }
        await this.selectThread(botId, threadId);
        return true;
      } catch {
        pushToast("warning", "Connection lost", "Message not confirmed");
        return false;
      }
    },

    async cancelTurn(turnId: string): Promise<boolean> {
      if (connectionState() !== "ready") return false;
      try {
        const res = await transport.call("thread.cancel", { turnId });
        if (!res.ok) {
          pushToast("warning", "Cancel failed", res.message);
          return false;
        }
        await fetchAuthoritativeState(syncEpoch).catch(() => {});
        return true;
      } catch {
        pushToast("warning", "Connection lost", "Cancel not confirmed");
        return false;
      }
    },

    approveTool(taskId: string, approvalId: string): Promise<boolean> {
      const key = approvalDecisionKey(taskId, approvalId);
      return runGuardedDecision(key, () => transport.call("activity.approve", { taskId, approvalId }));
    },

    rejectTool(taskId: string, approvalId: string, reason?: string): Promise<boolean> {
      const key = approvalDecisionKey(taskId, approvalId);
      return runGuardedDecision(key, () =>
        transport.call("activity.reject", reason === undefined ? { taskId, approvalId } : { taskId, approvalId, reason }),
      );
    },

    decideCard(cardId: string, decision: "confirmed" | "rejected"): Promise<boolean> {
      const key = cardDecisionKey(cardId);
      return runGuardedDecision(key, () => transport.call("thread.decideCard", { cardId, decision }));
    },

    answerQuestion(botId: string, itemKey: string, answer: string): Promise<boolean> {
      const key = questionDecisionKey(botId, itemKey);
      return runGuardedDecision(key, () =>
        transport.call("thread.act", {
          botId,
          itemKey,
          action: "answer",
          actionKey: randomActionId("mob-ask"),
          values: { answer },
        }),
      );
    },

    dispose(): void {
      disposed = true;
      clearToasts();
      unsubscribeTransport();
      transport.disconnect();
    },
  };
}
