import brand from "../../../brand.config.ts";
import { signal } from "nsh";
import type { BridgeCallError } from "../../../src/bridge/error.ts";
import type { SupervisedHostState } from "../../../src/bridge/protocol.ts";
import { formatNumber, t } from "../i18n.ts";
import { errorText, restartSeconds } from "../statusCopy.ts";

/** Outcome of the app-startup `ByokShell.start`: Keys bridge calls wait for `started`. */
export type ShellStart =
  | { readonly status: "pending" }
  | { readonly status: "started" }
  | { readonly status: "failed"; readonly error: BridgeCallError };

/** A Host state that takes the whole window (#2701). */
export type HostGate = "starting" | "restarting" | "stopped" | "failed";

/** How soon `board.view` is read again while some Bot is busy: a brain or profile catching up reaches no Host hint. */
export const BUSY_REREAD_MS = 1500;

const liveHostStateSignal = signal<SupervisedHostState | null>(null);
const previewHostStateSignal = signal<SupervisedHostState | null>(null);
const stateHintCountSignal = signal(0);
const shellStartSignal = signal<ShellStart>({ status: "pending" });

const hostEventListeners = new Set<(event: unknown) => void>();

/** Latest live Host supervisor state mirrored from Rust (null before first state arrives). */
export const hostState = () => liveHostStateSignal();

/** Isolated preview Host state used exclusively inside the Foundations Gallery showcase. */
export const previewHostState = () => previewHostStateSignal();

/** Allows Gallery / showcase previews to inspect every Host-state badge token without touching live `hostReady()`. */
export function setPreviewHostState(next: SupervisedHostState | null): void {
  previewHostStateSignal.set(next);
}

/** Counter incremented on each 50 ms coalesced Host state hint. */
export const stateHintCount = () => stateHintCountSignal();

/** Latest `ByokShell.start` outcome (`pending` until startup or a retry settles). */
export const shellStart = () => shellStartSignal();

/** True once the shell started and the live supervised Host reports `running`. */
export const hostReady = () =>
  shellStartSignal().status === "started" && liveHostStateSignal()?.state === "running";

/**
 * What the whole window shows in place of the app while the Host does not run: `starting` until the first Host state
 * arrives (unless the start itself failed: then no supervisor runs and the app shows Offline), else the Host's own
 * state; null while it runs.
 */
export const hostGate = (): HostGate | null => {
  const current = liveHostStateSignal();
  if (current === null) {
    return shellStartSignal().status === "failed" ? null : "starting";
  }
  return current.state === "running" ? null : current.state;
};

/** A start refusal has no supervisor state, so the sidebar and tray report its coded error. */
function hostlessStatus(start: ShellStart): string {
  return start.status === "failed"
    ? t("host.stoppedWithError", { product: brand.productName, error: errorText(start.error.code) })
    : t("host.startingDetail", { product: brand.productName });
}

export function describeHostState(host: SupervisedHostState | null, start: ShellStart): string {
  if (host === null) return hostlessStatus(start);
  if (host.state === "restarting") {
    return t("host.restartingDetail", { product: brand.productName, seconds: restartSeconds(host) });
  }
  return t("host." + host.state + "Detail", { product: brand.productName });
}

export function trayStatusLabel(state: SupervisedHostState | null, start: ShellStart): string {
  return state?.state === "running"
    ? t("host.activeTasks", { count: formatNumber(state.activeWork) })
    : describeHostState(state, start);
}

/** Updates the mirrored live Host state (driven by the shell lifecycle adapter or another Host transport). */
export function setLiveHostState(next: SupervisedHostState | null): void {
  liveHostStateSignal.set(next);
}

/** Updates the mirrored shell-start state (driven by the shell lifecycle adapter or another Host transport). */
export function setShellStart(next: ShellStart): void {
  shellStartSignal.set(next);
}

/** Records a coalesced Host state hint so domain resources reload. */
export function bumpStateHintCount(): void {
  stateHintCountSignal.update((count) => count + 1);
}

/** Subscribes a Host domain module to unsolicited Host push events without importing the native shell adapter. */
export function onHostEvent(listener: (event: unknown) => void): () => void {
  hostEventListeners.add(listener);
  return () => {
    hostEventListeners.delete(listener);
  };
}

/** Dispatches an unsolicited Host push event to registered domain listeners. */
export function emitHostEvent(event: unknown): void {
  for (const listener of hostEventListeners) {
    listener(event);
  }
}
