import { resource, signal } from "nsh";
import type { PermissionRulesView, RunWithoutAsking } from "../../../src/bridge/domains/permissions.ts";
import type { CloseSessionParams, EffectShotView, EffectsBackend, EffectsView } from "../../../src/host/effects/types.ts";
import { bridge } from "../bridge.ts";
import { hostReady, stateHintCount } from "./host.ts";
import { route } from "./navigation.ts";
import { reloadProvidersView } from "./settings.ts";

const permissionsReloadSignal = signal(0);
const effectsReloadSignal = signal(0);

const PERMISSION_PAGES: readonly string[] = ["abilities", "skills", "mcp"];

/**
 * `permissions.view` while a Settings page with tool choices shows: What Bots can do (ADR-065 D4), the Tools library and
 * Custom tools. Read again on each Host state hint, so a toolset or effects change made elsewhere shows there.
 */
export const permissionsView = resource(
  () => {
    const current = route();
    return hostReady() && current.mode === "settings" && PERMISSION_PAGES.includes(current.page)
      ? { tick: stateHintCount() + permissionsReloadSignal() }
      : false;
  },
  async (): Promise<PermissionRulesView> => await bridge.call("permissions.view", undefined),
);

/** Reads `permissions.view` again (Retry, and after a revision conflict). */
export function reloadPermissionsView(): void {
  permissionsReloadSignal.update((n) => n + 1);
}

/** The owner's answer to Bots that work without asking, read once per Host start: only this window changes it. */
export const runWithoutAsking = resource(
  () => hostReady(),
  async (): Promise<RunWithoutAsking> => await bridge.call("permissions.runWithoutAsking", undefined),
);

/** Lets every Bot work without asking, or not (`permissions.setRunWithoutAsking`). An answer in Settings also answers the start question. */
export async function setRunWithoutAsking(enabled: boolean): Promise<void> {
  runWithoutAsking.mutate(await bridge.call("permissions.setRunWithoutAsking", { enabled }));
  // The answer decides which models can take work, and the composer lists only those.
  reloadProvidersView();
}

/**
 * Browser and computer use (ADR-058, DESIGN.md §26): the one `effects.settings` load while a Bot's conversation or
 * Settings › What Bots can do shows, and again on each Host state hint and on `reloadEffectsView`. It carries the
 * two switches, each kind's programs' state, the open sessions, and each thread's browser and computer steps (Preview,
 * and the thread header's link to it).
 */
export const effectsView = resource(
  () => {
    if (!hostReady()) return false;
    const current = route();
    const shows = current.mode === "settings" ? current.page === "abilities" : current.mode === "bots";
    return shows ? { tick: stateHintCount() + effectsReloadSignal() } : false;
  },
  async (): Promise<EffectsView> => await bridge.call("effects.settings", undefined),
);

/** Reads `effects.settings` again (Retry, and after a session close). */
export function reloadEffectsView(): void {
  effectsReloadSignal.update((n) => n + 1);
}

/** Turns browser use or computer use on or off (`effects.setEnabled`); on starts its programs' install. */
export async function setEffectsEnabled(backend: EffectsBackend, enabled: boolean): Promise<void> {
  effectsView.mutate(await bridge.call("effects.setEnabled", { backend, enabled }));
}

/** Installs a kind's programs again after a failed install (`effects.retryInstall`). */
export async function retryEffectsInstall(backend: EffectsBackend): Promise<void> {
  effectsView.mutate(await bridge.call("effects.retryInstall", { backend }));
}

/** Ends one session (`effects.closeSession`): its next card starts fresh (ADR-058 D5). */
export async function closeEffectsSession(params: CloseSessionParams): Promise<void> {
  await bridge.call("effects.closeSession", params);
  reloadEffectsView();
}

/** One canonical screenshot (`effects.shot`, ADR-058 D8). */
export async function readEffectShot(id: string): Promise<EffectShotView | null> {
  return await bridge.call("effects.shot", { id });
}
