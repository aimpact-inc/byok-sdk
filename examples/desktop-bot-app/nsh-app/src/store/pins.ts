import { signal, Storage, untracked } from "nsh";

/**
 * The board (ADR-0090 D6, DESIGN.md §43): reports the owner pinned to follow, as tabs of the right panel that stay first
 * and do not close. A Turn that updates one (a routine's `patch_report`) changes it in place and leaves one update line
 * in the conversation. Pins are kept on this device (`Storage`), by Bot; a pin is the owner's way to look, not the Bot's
 * data, so it never reaches the Host.
 */
// 0.57 has its pins under "board-pins". They name its threads, and it needs them again when the user goes back.
const STORAGE_KEY = "board-pins-v2";
/** At most this many reports per Bot: the strip keeps room for the documents opened beside them. */
export const BOARD_MAX = 3;

/** A pinned report: its key and the thread whose transcript holds it. */
export interface BoardPin {
  readonly itemKey: string;
  readonly threadId: string;
}

/** Snapshot of board pins before a speculative clear (e.g., `shell.startFresh`), restorable if the call rejects. */
export interface BoardPinsSnapshot {
  readonly memory: Readonly<Record<string, readonly BoardPin[]>>;
  readonly stored: string | null;
}

const pinsSignal = signal<Readonly<Record<string, readonly BoardPin[]>>>({});

function persist(next: Readonly<Record<string, readonly BoardPin[]>>): void {
  pinsSignal.set(next);
  void Storage.setItem(STORAGE_KEY, JSON.stringify(next)).catch(() => undefined);
}

const isPin = (value: unknown): value is BoardPin =>
  typeof value === "object" && value !== null
  && typeof (value as BoardPin).itemKey === "string" && /^r\d+$/.test((value as BoardPin).itemKey)
  && typeof (value as BoardPin).threadId === "string" && (value as BoardPin).threadId !== "";

/** Reads the kept pins once at start; an unreadable entry keeps none. */
export async function loadBoardPins(): Promise<void> {
  const saved = await Storage.getItem(STORAGE_KEY);
  if (saved === null) return;
  try {
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    pinsSignal.set(Object.fromEntries(Object.entries(parsed).map(([botId, pins]) => [
      botId, Array.isArray(pins) ? pins.filter(isPin).slice(0, BOARD_MAX) : [],
    ])));
  } catch {
    // An unreadable entry: nothing is pinned.
  }
}

/** The Bot's pinned reports, in the order they were pinned. */
export const boardPins = (botId: string): readonly BoardPin[] => pinsSignal()[botId] ?? [];

export const isPinned = (botId: string, itemKey: string): boolean => boardPins(botId).some((pin) => pin.itemKey === itemKey);

/** Pins the report, unless the board is full; false then. */
export function pinReport(botId: string, threadId: string, itemKey: string): boolean {
  const pins = boardPins(botId);
  if (pins.some((pin) => pin.itemKey === itemKey)) return true;
  if (pins.length >= BOARD_MAX) return false;
  persist({ ...pinsSignal(), [botId]: [...pins, { itemKey, threadId }] });
  return true;
}

export function unpinReport(botId: string, itemKey: string): void {
  const current = boardPins(botId);
  const next = current.filter((pin) => pin.itemKey !== itemKey);
  if (next.length === current.length) return;
  persist({ ...pinsSignal(), [botId]: next });
}

/**
 * Clears every kept board pin before `shell.startFresh` restarts the process, returning a snapshot so the caller can
 * restore it if `shell.startFresh` rejects before restart.
 */
export async function clearBoardPins(): Promise<BoardPinsSnapshot> {
  const snapshot: BoardPinsSnapshot = {
    memory: untracked(pinsSignal),
    stored: await Storage.getItem(STORAGE_KEY).catch(() => null),
  };
  pinsSignal.set({});
  await Storage.setItem(STORAGE_KEY, "{}").catch(() => undefined);
  return snapshot;
}

/** Restores a board-pins snapshot returned by {@link clearBoardPins} when `shell.startFresh` rejects. */
export async function restoreBoardPins(snapshot: BoardPinsSnapshot): Promise<void> {
  pinsSignal.set(snapshot.memory);
  if (snapshot.stored !== null) {
    await Storage.setItem(STORAGE_KEY, snapshot.stored).catch(() => undefined);
  }
}

/** Drops pins whose Bot no longer exists in the Host store. */
export function pruneBoardBots(liveBotIds: ReadonlySet<string>): void {
  const current = pinsSignal();
  const stale = Object.keys(current).some((botId) => !liveBotIds.has(botId));
  if (!stale) return;
  persist(Object.fromEntries(Object.entries(current).filter(([botId]) => liveBotIds.has(botId))));
}

/** Drops pins for `botId` in `threadId` whose report is no longer held by that thread (or when the thread is gone). */
export function pruneThreadPins(botId: string, threadId: string, existingReportKeys: ReadonlySet<string>): void {
  const current = boardPins(botId);
  const next = current.filter((pin) => pin.threadId !== threadId || existingReportKeys.has(pin.itemKey));
  if (next.length === current.length) return;
  persist({ ...pinsSignal(), [botId]: next });
}
