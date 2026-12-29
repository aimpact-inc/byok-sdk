import { batch, resource, signal, untracked } from "nsh";
import type { ActivityCard } from "../../../src/host/activity/cards.ts";
import { bridge, toBridgeCallError } from "../bridge.ts";
import { boardView, mainThread, panelThreadRead, reloadBoardView } from "./board.ts";
import { hostReady, stateHintCount } from "./host.ts";
import { composerFocused, panelThreadView, route } from "./navigation.ts";

/** One approval decision's state: the decision running, or the Host's refusal of the last attempt. */
export interface ApprovalDecision {
  readonly running: "approve" | "reject" | null;
  readonly error: string | null;
}

const activityReloadSignal = signal(0);
const approvalDecisionsSignal = signal<ReadonlyMap<string, ApprovalDecision>>(new Map());

/** Reads the working rows' `activity.card`s again (after an approval decision). */
function reloadWorkingCards(): void {
  activityReloadSignal.update((n) => n + 1);
}

const decisionKey = (taskId: string, approvalId: string) => `${taskId}\n${approvalId}`;

/** The running or refused decision on one approval; kept in the store, so a recycled List cell neither drops nor repeats it. */
export const approvalDecision = (taskId: string, approvalId: string): ApprovalDecision | undefined =>
  approvalDecisionsSignal().get(decisionKey(taskId, approvalId));

function setApprovalDecision(key: string, decision: ApprovalDecision | null): void {
  approvalDecisionsSignal.update((current) => {
    const next = new Map(current);
    if (decision === null) {
      next.delete(key);
    } else {
      next.set(key, decision);
    }
    return next;
  });
}

/**
 * Approves or rejects exactly this pending approval (`activity.approve` / `activity.reject`) from the conversation's
 * approval card. The Host answers a decision made elsewhere first with `StaleApprovalError`; either way the working
 * cards and the conversation load again, so they show the decided state, and a refusal stays on the approval until the
 * next attempt.
 */
export async function decideApproval(taskId: string, approvalId: string, decision: "approve" | "reject", always = false): Promise<void> {
  const key = decisionKey(taskId, approvalId);
  if (untracked(() => approvalDecisionsSignal().get(key)?.running)) {
    return;
  }
  setApprovalDecision(key, { running: decision, error: null });
  try {
    if (decision === "approve") await bridge.call("activity.approve", { taskId, approvalId, ...(always ? { always } : {}) });
    else await bridge.call("activity.reject", { taskId, approvalId });
    setApprovalDecision(key, null);
  } catch (error) {
    setApprovalDecision(key, { running: null, error: toBridgeCallError(error).code });
  }
  batch(() => {
    reloadWorkingCards();
    reloadBoardView();
  });
}

/**
 * The task ids of the working rows shown, from the latest views: the centre's `main` and the right panel's thread. The Host
 * gives a Turn a new one when it runs it again.
 */
const workingTaskIds = (): readonly string[] =>
  [mainThread(), panelThreadView() ?? undefined].flatMap((conversation) =>
    conversation === undefined
      ? []
      : conversation.items.flatMap((item) => (item.kind === "working" && item.taskId !== undefined ? [item.taskId] : [])),
  );

/**
 * The `activity.card` of each working row of the selected Bot (the work card's steps and commands, #2697 D4), by task
 * id. It loads while Bots mode shows a working row, and again with each `board.view` read, Host state hint and decision.
 * A failed read keeps the last cards; the work card then shows no steps.
 */
export const workingCards = resource(
  () => {
    const ids = workingTaskIds();
    if (!hostReady() || route().mode !== "bots" || ids.length === 0) return false;
    return { ids, view: boardView(), thread: panelThreadRead(), tick: stateHintCount() + activityReloadSignal() };
  },
  async (source): Promise<ReadonlyMap<string, ActivityCard>> => {
    const cards = await Promise.all(source.ids.map((taskId) => bridge.call("activity.card", { taskId })));
    return new Map(cards.map((card) => [card.taskId, card]));
  },
);

/** The loaded card of `taskId`, if any. */
export const workingCard = (taskId: string): ActivityCard | undefined => workingCards()?.get(taskId);

const clockSignal = signal(Date.now());
let clockHolders = 0;
let clockTimer: ReturnType<typeof setInterval> | undefined;

/** Wall time, moved once a second while some view holds the clock (`holdClock`): the work card's elapsed time. */
export const clockNow = () => clockSignal();

/** Keeps `clockNow` ticking once a second until the returned release runs; the last release stops the timer. */
export function holdClock(): () => void {
  clockHolders += 1;
  if (clockTimer === undefined) {
    clockSignal.set(Date.now());
    clockTimer = setInterval(() => clockSignal.set(Date.now()), 1000);
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    clockHolders -= 1;
    if (clockHolders === 0) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

const shownDetailsSignal = signal<ReadonlySet<string>>(new Set());

/** Whether a conversation disclosure (a work card's commands, an approval's technical details) is open, by its key. */
export const detailsShown = (key: string) => shownDetailsSignal().has(key);

export function setDetailsShown(key: string, shown: boolean): void {
  shownDetailsSignal.update((current) => {
    const next = new Set(current);
    if (shown) next.add(key);
    else next.delete(key);
    return next;
  });
}

/** The approvals whose card already took the focus once, so a recycled or remounted card does not take it again. */
const focusedApprovals = new Set<string>();

/** True the first time an approval card asks: it then moves the focus to its reject button (DESIGN.md §17). */
export function claimApprovalFocus(approvalId: string): boolean {
  if (focusedApprovals.has(approvalId) || untracked(composerFocused)) return false;
  focusedApprovals.add(approvalId);
  return true;
}
