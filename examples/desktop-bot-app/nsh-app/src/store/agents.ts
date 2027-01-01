import { resource, signal } from "nsh";
import type { AgentAccountChange, AgentsView, SignInChange } from "../../../src/bridge/domains/agents.ts";
import type { UsageView } from "../../../src/bridge/domains/usage.ts";
import { bridge } from "../bridge.ts";
import { BUSY_REREAD_MS, hostReady, stateHintCount } from "./host.ts";
import { onBeforeNavigate, route, type Route } from "./navigation.ts";

const agentsReloadSignal = signal(0);
const usageReloadSignal = signal(0);

let signInRereadTimer: ReturnType<typeof setTimeout> | undefined;

const SIGN_IN_RUNNING: ReadonlySet<string> = new Set(["starting", "waiting", "verifying"]);

/**
 * Settings › AI accounts' one-button sign-ins (`agents.view`): read while the page shows and again on each Host state
 * hint, so the link, the code and each phase of a sign-in the Host runs show as they come. A test shell without the
 * domain answers null: the page then offers no sign-in button.
 */
export const agentsView = resource(
  () => {
    const current = route();
    return hostReady() && current.mode === "settings" && current.page === "agents"
      ? { tick: stateHintCount() + agentsReloadSignal() }
      : false;
  },
  async (_source, info): Promise<AgentsView | null> => {
    clearTimeout(signInRereadTimer);
    const view = await bridge.call("agents.view", undefined);
    // While a sign-in runs, read again on a timer too: the login program ends on its own time, and a missed hint
    // must not leave the panel open.
    const running = view?.brains.some((entry) =>
      [...entry.accounts.map((account) => account.signIn), entry.adding]
        .some((signIn) => signIn !== null && SIGN_IN_RUNNING.has(signIn.phase)),
    );
    if (!info.signal.aborted && running === true) {
      signInRereadTimer = setTimeout(() => agentsReloadSignal.update((n) => n + 1), BUSY_REREAD_MS);
    }
    return view;
  },
);

/** Renames, pauses or removes one of an AI's other accounts (#2885), then reads the view again. */
export async function changeAgentAccount(
  brain: string,
  accountId: string,
  change: { label: string } | { paused: boolean } | { remove: true },
): Promise<AgentAccountChange> {
  try {
    if ("label" in change) return await bridge.call("agents.rename", { brain, accountId, label: change.label });
    if ("paused" in change) return await bridge.call("agents.setPaused", { brain, accountId, paused: change.paused });
    return await bridge.call("agents.remove", { brain, accountId });
  } finally {
    agentsReloadSignal.update((n) => n + 1);
  }
}

/**
 * Starts, cancels or finishes a sign-in, then reads the view again (the Host's hint also does). `start` signs in the
 * AI's own account, or with `accountId` one of its other accounts again; `add` signs in another account (#2885).
 */
export async function signInAgent(
  action: { start: string; accountId?: string } | { add: string } | { cancel: string } | { sessionId: string; code: string },
): Promise<SignInChange> {
  try {
    if ("start" in action) {
      return await bridge.call("agents.signInStart", action.accountId === undefined
        ? { brain: action.start } : { brain: action.start, accountId: action.accountId });
    }
    if ("add" in action) return await bridge.call("agents.signInStart", { brain: action.add, add: true });
    if ("cancel" in action) return await bridge.call("agents.signInCancel", { sessionId: action.cancel });
    return await bridge.call("agents.signInSubmitCode", action);
  } finally {
    agentsReloadSignal.update((n) => n + 1);
  }
}

/** How often the sidebar's usage line reads `usage.view` again: each AI's quota is read at most hourly (owner 2026-12-07). */
export const USAGE_REREAD_MS = 60 * 60_000;
let usageRereadTimer: ReturnType<typeof setTimeout> | undefined;

const isAccountsPage = (current: Route) => current.mode === "settings" && current.page === "agents";

// Entering AI accounts (each AI's quota) reads the quotas again; moving between other pages does not.
onBeforeNavigate((prev, next) => {
  if (isAccountsPage(next) && !isAccountsPage(prev)) usageReloadSignal.update((n) => n + 1);
});

/**
 * `usage.view` (ADR-065 D3) for the sidebar's usage line and popover once the Host runs, again every hour, and again on
 * entering AI accounts. The Host keeps a 60 s cache; Refresh calls `usage.refresh` and puts its answer here.
 */
export const usageView = resource(
  // Only the Host, Refresh/Retry, the hourly timer and entering AI accounts (`navigate`) read again: other route
  // changes must not, or each page switch past the Host's 60 s cache would ask every AI for its quota.
  () => (hostReady() ? { tick: usageReloadSignal() } : false),
  async (_source, info): Promise<UsageView | null> => {
    clearTimeout(usageRereadTimer);
    try {
      return await bridge.call("usage.view", undefined);
    } finally {
      // A failed read tries again on the same hour, so one bridge error does not stop the line updating.
      if (!info.signal.aborted) usageRereadTimer = setTimeout(reloadUsageView, USAGE_REREAD_MS);
    }
  },
);

/**
 * Bypasses the Host's cache and shows the fresh read: one AI's quota for its Check again on AI accounts, else every
 * AI's quota and the product meter (the usage popover's Refresh).
 */
export async function refreshUsage(brainId?: string): Promise<void> {
  usageView.mutate(await bridge.call("usage.refresh", brainId === undefined ? { target: "all" } : { target: "brain", brainId }));
}

/** Reads `usage.view` again (Retry). */
export function reloadUsageView(): void {
  usageReloadSignal.update((n) => n + 1);
}
