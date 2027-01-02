import { ByokShell } from "byok-nsh-adapter";
import { appInfo, batch, computed, effect, lifecycle, resource, setColorScheme, signal, untracked } from "nsh";
import type { WindowRef } from "nsh/desktop";
import type { PageRef } from "../../../src/bridge/domains/bot.ts";
import type { ComputerAccess, ShellView } from "../../../src/bridge/domains/shell.ts";
import type { SupervisedHostState } from "../../../src/bridge/protocol.ts";
import { BridgeCallError, bindBridge, bridge, createBridge, toBridgeCallError } from "../bridge.ts";
import { t } from "../i18n.ts";
import { bridgeErrorText } from "../statusCopy.ts";
import {
  bumpStateHintCount,
  emitHostEvent,
  hostReady,
  hostState,
  setLiveHostState,
  setShellStart,
} from "./host.ts";
import { inspector, route } from "./navigation.ts";
import { clearBoardPins, restoreBoardPins } from "./pins.ts";
import { resetShareOffer } from "./share.ts";

bindBridge(createBridge((method, params) => ByokShell.call(method, params)));

export type AppearanceMode = "light" | "dark" | "system";

const powerErrorSignal = signal<string | null>(null);
const quittingSignal = signal(false);
const recoveryBusySignal = signal(false);
const appearanceSignal = signal<AppearanceMode>("system");

let mainWindowRef: WindowRef | null = null;

/** Latest keep-awake acquisition error message from Rust, if any. */
export const powerError = () => powerErrorSignal();

/** True once app shutdown drain has started. */
export const isQuitting = () => quittingSignal();

/** True while S1 store restore/start-fresh recovery is running or handing over to restart. */
export const isRecoveryBusy = () => recoveryBusySignal();

/** Active appearance override selected in the UI shell. */
export const appearance = () => appearanceSignal();

/** Single app-wide command for setting color appearance. */
export function setAppearance(mode: AppearanceMode): void {
  appearanceSignal.set(mode);
  setColorScheme(mode);
}

/** Registers the active desktop main window ref so Show/Hide commands share one target. */
export function bindMainWindow(win: WindowRef | null): () => void {
  mainWindowRef = win;
  return () => {
    if (mainWindowRef === win) {
      mainWindowRef = null;
    }
  };
}

/** Shows, restores (if minimized), and focuses the desktop main window. */
export function showMainWindow(): void {
  const win = mainWindowRef;
  if (!win) {
    return;
  }
  if (win.state()?.minimized) {
    win.restore();
  }
  win.show();
  win.focus();
}

/** Asks for the owner's attention until they bring the app forward: the Dock icon bounces, the taskbar button flashes. */
export function requestMainWindowAttention(): void {
  mainWindowRef?.requestAttention({ critical: true });
}

/** Hides the desktop main window to keep reactive UI state and active locks alive in tray. */
export function hideMainWindow(): void {
  mainWindowRef?.hide();
}

function readPowerMessage(raw: unknown): string | null {
  if (typeof raw === "object" && raw !== null && "message" in raw) {
    const msg = (raw as { readonly message?: unknown }).message;
    return typeof msg === "string" ? msg : null;
  }
  return null;
}

/**
 * Every write of the mirrored Host state and the start's outcome goes through here. Once the app runs again
 * (`hostReady`), an update failure whose recovery left it stopped is over: it clears with its recovery code, so Settings ›
 * Updates and the Host state screen agree (#2704). A start that fails again leaves it; a corrupted install keeps its
 * repair, which a running Host does not undo.
 */
function mirrorHost(write: () => void): void {
  batch(() => {
    const wasReady = untracked(hostReady);
    write();
    const ready = untracked(hostReady);
    if (!wasReady && ready) resetShareOffer();
    if (!ready) return;
    const view = untracked(updateViewSignal);
    if (view.failure === null || view.failure.recoveryCode === null || isCorruptedInstall(view.failure)) return;
    updateViewSignal.set({ ...view, failure: null });
  });
}

/**
 * Subscribes the store's mirror signals to the Rust singleton supervisor and registers
 * native desktop quit hooks. Returns one idempotent cleanup callback.
 */
export function connectShell(): () => void {
  const initialState = ByokShell.state() as SupervisedHostState | null;
  if (initialState !== null) {
    mirrorHost(() => setLiveHostState(initialState));
  }
  powerErrorSignal.set(readPowerMessage(ByokShell.powerError()));

  const stopHooks = ByokShell.installQuitHooks();
  const stopState = ByokShell.onState((next) => {
    mirrorHost(() => setLiveHostState((next as SupervisedHostState | null) ?? null));
  });
  const stopHint = ByokShell.onStateHint(() => {
    bumpStateHintCount();
  });
  const stopPower = ByokShell.onPowerError((err) => {
    powerErrorSignal.set(readPowerMessage(err));
  });
  const stopQuit = ByokShell.onQuitting(() => {
    quittingSignal.set(true);
  });
  const stopHostEvent = ByokShell.onHostEvent((event) => {
    emitHostEvent(event);
  });

  return () => {
    stopHostEvent();
    stopQuit();
    stopPower();
    stopHint();
    stopState();
    stopHooks();
  };
}

/**
 * Starts (or confirms) the process-wide Host supervisor and records the outcome in `shellStart`.
 * Runs once from app startup after `connectShell` subscribed to state, and again only on an
 * explicit user retry. The returned state seeds `hostState`; later transitions arrive via `onState`.
 */
export async function startShell(): Promise<void> {
  setShellStart({ status: "pending" });
  try {
    const result = (await ByokShell.start(appInfo().version)) as { readonly state: SupervisedHostState | null };
    mirrorHost(() => {
      if (result.state !== null) {
        setLiveHostState(result.state);
      }
      setShellStart({ status: "started" });
    });
  } catch (error) {
    setShellStart({ status: "failed", error: toBridgeCallError(error) });
  }
}

/** Single app-wide command for triggering unified graceful shutdown. */
export function requestQuit(): void {
  ByokShell.requestQuit();
}

/** Single app-wide command for restarting the supervised Host process off the engine thread. */
export async function restartHost(): Promise<void> {
  if (quittingSignal() || recoveryBusySignal()) {
    return;
  }
  await ByokShell.restart();
}

async function withRecoveryLock<T>(operation: () => Promise<T>): Promise<T> {
  if (recoveryBusySignal() || quittingSignal()) {
    throw new BridgeCallError(
      "RECOVERY_IN_PROGRESS",
      "Another recovery or shutdown operation is already in progress.",
    );
  }
  recoveryBusySignal.set(true);
  try {
    return await operation();
  } catch (error) {
    recoveryBusySignal.set(false);
    throw error;
  }
}

/** Reads recovery snapshot state (`shell.state`) from the Rust shell. */
export async function readShellView(): Promise<ShellView> {
  return await bridge.call("shell.state", undefined);
}

/** Triggers S1 store restore and app restart (`shell.restore`). */
export async function runShellRestore(): Promise<{ asidePath: string }> {
  return await withRecoveryLock(() => bridge.call("shell.restore", undefined));
}

/** Triggers S1 start-fresh move-aside and app restart (`shell.startFresh`). */
export async function runShellStartFresh(): Promise<{ moved: readonly unknown[] }> {
  return await withRecoveryLock(async () => {
    const pins = await clearBoardPins();
    try {
      return await bridge.call("shell.startFresh", undefined);
    } catch (error) {
      await restoreBoardPins(pins);
      throw error;
    }
  });
}

/**
 * #2704: opens the Bot's `MEMORY.md` in the system's own editor (the memory tab's Edit). The shell asks the Host for the
 * path, so the app names only the Bot.
 */
export function editBotMemoryElsewhere(botId: string): Promise<null> {
  return bridge.call("shell.openMemory", { botId });
}

export function pickFile(): Promise<{ path: string } | null> {
  return bridge.call("shell.pickFile", undefined);
}

export function pickFolder(): Promise<{ path: string } | null> {
  return bridge.call("shell.pickFolder", undefined);
}

/** Asks where to save a text file and writes it there (a report's CSV, ADR-056 D17). Null when the reader cancels. */
export function saveFile(name: string, text: string): Promise<{ path: string } | null> {
  return bridge.call("shell.saveFile", { name, text });
}

/**
 * Writes a report's print document in the app's print folder and opens it in the default browser, which shows the
 * print dialog (ADR-056 D18): where it was written.
 */
export function printReport(name: string, html: string): Promise<{ path: string }> {
  return bridge.call("shell.print", { name, html });
}

/**
 * A web page artifact's notice, by its item key (ADR-0070 D5): why the last open or save failed, shown on its card and
 * its Library row until the next try.
 */
const pageNoticeSignal = signal<ReadonlyMap<string, string>>(new Map());
export const pageNotice = (key: string): string | undefined => pageNoticeSignal().get(key);

const setPageNotice = (key: string, message: string | undefined) => {
  const next = new Map(untracked(pageNoticeSignal));
  if (message === undefined) next.delete(key);
  else next.set(key, message);
  pageNoticeSignal.set(next);
};

/** Opens one version of a web page artifact in the default browser (ADR-0070 D5); a failure becomes its notice. */
export function openPage(key: string, ref: PageRef): void {
  setPageNotice(key, undefined);
  bridge.call("shell.openPage", ref).catch((error: unknown) => setPageNotice(key, t("page.openFailed", { reason: bridgeErrorText(error) })));
}

/** Saves one version of a web page artifact as a single `.html` file where the reader picks (ADR-0070 D7). */
export function savePage(key: string, ref: PageRef): void {
  setPageNotice(key, undefined);
  bridge.call("shell.savePage", ref).catch((error: unknown) => setPageNotice(key, t("page.saveFailed", { reason: bridgeErrorText(error) })));
}

/** Whether Settings › What Bots can do or the right panel's Preview shows: the views that read macOS computer access. */
const effectsShown = () => {
  const current = route();
  return current.mode === "settings" ? current.page === "abilities" : current.mode === "bots" && inspector() === "preview";
};

const computerAccessTick = signal(0);
let computerAccessHolders = 0;
let computerAccessTimer: ReturnType<typeof setInterval> | undefined;
/** How often a shown checklist reads the permissions again: System Settings tells the app nothing when the owner flips them. */
const COMPUTER_ACCESS_POLL_MS = 2000;

/**
 * What macOS allows this app for computer use (`shell.computerAccess`, ADR-058 D7), while the effects views show; null
 * on other platforms. It is read again every two seconds while a view holds the poll (`holdComputerAccessPoll`), so a
 * switch flipped in System Settings shows here without a reload.
 */
export const computerAccess = resource(
  () => (hostReady() && effectsShown() ? { tick: computerAccessTick() } : false),
  async (): Promise<ComputerAccess | null> => await bridge.call("shell.computerAccess", undefined),
);

/** Keeps `computerAccess` polling until the returned release runs; the last release stops the timer. */
export function holdComputerAccessPoll(): () => void {
  computerAccessHolders += 1;
  if (computerAccessTimer === undefined) {
    computerAccessTimer = setInterval(() => computerAccessTick.update((n) => n + 1), COMPUTER_ACCESS_POLL_MS);
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    computerAccessHolders -= 1;
    if (computerAccessHolders === 0) {
      clearInterval(computerAccessTimer);
      computerAccessTimer = undefined;
    }
  };
}

/** Reads the permissions now, past the poll: a switch just turned on decides on what macOS says at that moment. */
export async function readComputerAccess(): Promise<ComputerAccess | null> {
  const access = await bridge.call("shell.computerAccess", undefined);
  computerAccess.mutate(access);
  return access;
}

/**
 * Lists the app in System Settings' Accessibility or Screen Recording pane and opens it
 * (`shell.requestComputerAccess`), so the owner only flips the app's switch there.
 */
export async function requestComputerAccess(kind: "accessibility" | "screenRecording"): Promise<void> {
  const access = await bridge.call("shell.requestComputerAccess", { kind });
  computerAccess.mutate(access);
}

/** Opens the system settings page where the person allows voice input (`shell.openVoiceSettings`, ADR-0074). */
export async function openVoiceSettings(): Promise<void> {
  await bridge.call("shell.openVoiceSettings", undefined);
}

/** Whether the computer stays awake while Bots work. The shell keeps the choice: on unless the owner turned it off. */
export const readKeepAwake = async (): Promise<boolean> => await ByokShell.keepAwake();

/** Stores that choice, which the shell follows at once, and returns the stored one. */
export const saveKeepAwake = async (enabled: boolean): Promise<boolean> => await ByokShell.setKeepAwake(enabled);

/** What `ByokShell.checkUpdate` resolves with. Rust sends no release page: the UI uses `brand.releasePageUrl` only. */
export interface AvailableUpdate {
  readonly canInstall: boolean;
  readonly version: string;
  readonly notes: string | null;
  readonly releasePageUrl: null;
}

/** A refused update step (ADR-052 D5). `recoveryCode` is set when the Host of the current version did not start again. */
export interface UpdateFailure {
  readonly code: string;
  readonly hostRecovered: boolean;
  readonly recoveryCode: string | null;
}

/** A corrupted install can come with recovery fields too. It must never offer a restart. */
export const isCorruptedInstall = (failure: UpdateFailure) => failure.code === "update_install_corrupted";

export type UpdateStep = "check" | "stage" | "discard" | "install" | "restart";

export interface UpdateView {
  readonly running: UpdateStep | null;
  /** `null`: the last check found none. `undefined`: no check result holds. */
  readonly update: AvailableUpdate | null | undefined;
  readonly staged: boolean;
  readonly failure: UpdateFailure | null;
}

const NO_UPDATE: UpdateView = { running: null, update: undefined, staged: false, failure: null };

/** Rust keeps a staged update for the whole process, so its view outlives the Settings section. */
const updateViewSignal = signal<UpdateView>(NO_UPDATE);

export const updateView = () => updateViewSignal();

/** Replaceable, as `bridge` is: a module stand-in of `nsh/test` loses the code and fields of a rejection. */
export const updater = {
  check: async (): Promise<AvailableUpdate | null> => (await ByokShell.checkUpdate()) as AvailableUpdate | null,
  stage: async (): Promise<void> => {
    await ByokShell.stageUpdate();
  },
  discard: async (): Promise<void> => {
    await ByokShell.discardUpdate();
  },
  install: async (): Promise<void> => {
    await ByokShell.installUpdate();
  },
  restart: async (): Promise<void> => {
    await restartHost();
  },
  /** Rust keeps the choice in the app data folder: on unless the user turned it off (#2929). */
  automatic: async (): Promise<boolean> => await ByokShell.autoUpdate(),
  setAutomatic: async (enabled: boolean): Promise<boolean> => await ByokShell.setAutoUpdate(enabled),
};

function toUpdateFailure(error: unknown): UpdateFailure {
  const { hostRecovered, recoveryCode } = error as { readonly hostRecovered?: boolean; readonly recoveryCode?: string };
  return {
    code: toBridgeCallError(error).code,
    hostRecovered: hostRecovered === true,
    recoveryCode: recoveryCode ?? null,
  };
}

/** A failure drops the update: the code does not tell whether Rust still holds it, so the user checks again. */
async function runUpdateStep(
  step: UpdateStep,
  operation: (before: UpdateView) => Promise<Partial<UpdateView>>,
): Promise<void> {
  const before = untracked(() => updateViewSignal());
  if (before.running !== null) {
    return;
  }
  updateViewSignal.set({ ...before, running: step });
  try {
    const next = await operation(before);
    updateViewSignal.set({ ...NO_UPDATE, ...next });
  } catch (error) {
    const failure = toUpdateFailure(error);
    updateViewSignal.set({
      ...NO_UPDATE,
      // A refused restart leaves the Host stopped, so the failed recovery still holds.
      failure: step === "restart" ? { ...failure, recoveryCode: before.failure?.recoveryCode ?? null } : failure,
    });
  }
}

export async function checkForUpdate(): Promise<void> {
  await runUpdateStep("check", async () => {
    // A refused install can leave the update staged, and Rust refuses a check while one is staged.
    await updater.discard();
    return { update: await updater.check() };
  });
}

export async function stageUpdate(): Promise<void> {
  await runUpdateStep("stage", async (before) => {
    await updater.stage();
    return { update: before.update, staged: true };
  });
}

export async function discardUpdate(): Promise<void> {
  await runUpdateStep("discard", async () => {
    await updater.discard();
    return {};
  });
}

/**
 * Installs the staged update: on the user's press, or from {@link idleInstall} while nobody is using the app and no task
 * runs (ADR-0072, revising ADR-052 D5). Never on quit.
 */
export async function installUpdate(): Promise<void> {
  await runUpdateStep("install", async (before) => {
    await updater.install();
    // The process now restarts or quits, so no further step may start.
    return { update: before.update, staged: true, running: "install" };
  });
}

/** Automatic updates (#2929): the first round this long after start (at once when the switch turns on), then one every 4 hours. */
export const AUTO_UPDATE_FIRST_MS = 30_000;
export const AUTO_UPDATE_EVERY_MS = 4 * 60 * 60 * 1000;
/** How long the app stays idle (in the background, no task running) before a staged update installs by itself (ADR-0072). */
export const IDLE_INSTALL_MS = 10 * 60 * 1000;

const autoUpdateSignal = signal<{ readonly on: boolean; readonly saveFailed: boolean }>({ on: false, saveFailed: false });

/** Whether the app checks for and downloads updates by itself, and whether the last change of the switch failed to save. */
export const autoUpdate = () => autoUpdateSignal();

let autoUpdateTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleAutoUpdate(inMs: number): void {
  if (autoUpdateTimer !== undefined) clearTimeout(autoUpdateTimer);
  autoUpdateTimer = undefined;
  if (!untracked(autoUpdateSignal).on) return;
  autoUpdateTimer = setTimeout(() => {
    autoUpdateTimer = undefined;
    void runAutoUpdate().finally(() => scheduleAutoUpdate(AUTO_UPDATE_EVERY_MS));
  }, inMs);
}

/**
 * One automatic round: check the feed, then download and stage an update this app can install, while the Host keeps
 * running. It never installs: a press in the sidebar's ready notice or Settings › Updates does, or the idle install
 * (ADR-0072). A round skips while a step runs, an update is staged, the app quits or recovers, or an update failure
 * stopped the app, so it never clears what the Host state screen explains.
 */
export async function runAutoUpdate(): Promise<void> {
  const ready = () => {
    const view = untracked(updateViewSignal);
    const failure = view.failure;
    return (
      untracked(autoUpdateSignal).on &&
      view.running === null &&
      !view.staged &&
      !quittingSignal() &&
      !recoveryBusySignal() &&
      (failure === null || (failure.recoveryCode === null && !isCorruptedInstall(failure)))
    );
  };
  if (!ready()) return;
  await checkForUpdate();
  if (untracked(updateViewSignal).update?.canInstall === true && ready()) await stageUpdate();
}

/**
 * Whether a staged update may install by itself now (ADR-0072): the switch is on, nobody is using the app (it is not the
 * front app) and the Host runs with no task, so the restart interrupts nothing. Resumable state (threads waiting on the
 * user, routines) lives through the restart.
 */
export function idleForInstall(): boolean {
  const view = updateViewSignal();
  const host = hostState();
  return (
    autoUpdateSignal().on &&
    view.staged &&
    view.running === null &&
    view.update?.canInstall === true &&
    lifecycle() !== "active" &&
    host?.state === "running" &&
    host.activeWork === 0 &&
    !quittingSignal() &&
    !recoveryBusySignal()
  );
}

/** Reads the stored choice and starts the rounds when it is on. Returns the cleanup that stops them. */
export function startAutoUpdates(): () => void {
  let stopped = false;
  void updater.automatic().then((on) => {
    if (stopped) return;
    autoUpdateSignal.set({ on, saveFailed: false });
    scheduleAutoUpdate(AUTO_UPDATE_FIRST_MS);
  });
  // Install once the app stayed idle for IDLE_INSTALL_MS without a break: any use or task restarts the wait.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const idle = computed(idleForInstall);
  effect(() => {
    if (!idle()) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!stopped && untracked(idleForInstall)) void installUpdate();
    }, IDLE_INSTALL_MS);
    return () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
  });
  return () => {
    stopped = true;
    if (autoUpdateTimer !== undefined) clearTimeout(autoUpdateTimer);
    autoUpdateTimer = undefined;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
}

/** The Settings switch: stores the choice, then runs a round at once and keeps the rounds going, or stops them. A staged update stays. */
export async function setAutoUpdate(enabled: boolean): Promise<void> {
  try {
    const on = await updater.setAutomatic(enabled);
    autoUpdateSignal.set({ on, saveFailed: false });
  } catch {
    autoUpdateSignal.set({ ...untracked(autoUpdateSignal), saveFailed: true });
    return;
  }
  scheduleAutoUpdate(0);
}

/** Starts the Host again after its recovery failed. */
export async function restartHostAfterUpdate(): Promise<void> {
  await runUpdateStep("restart", async () => {
    await updater.restart();
    return {};
  });
}
