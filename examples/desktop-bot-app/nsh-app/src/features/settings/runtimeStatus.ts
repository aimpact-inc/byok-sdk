import { t } from "../../i18n.ts";
import type { BrainView } from "../../../../src/host/settings/types.ts";
import type { BadgeVariant } from "../../ui/index.ts";

/**
 * Shared brain status vocabulary for Agents settings, first run, Bot editor, sidebar, and failure cards: a glyph and a
 * translated label per status (StatusGlyphs board). Only a status that waits on the user takes a color (`warning` or
 * `destructive`); every other status is `ghost`, the glyph and label alone.
 * Note: "sign-in held (Grok)" (`grok_login_preserved`) is intentionally omitted (#2694 D5): it is a daemon
 * retention-failure event (#2543), not part of a `BrainObservation`, so `settings.device` cannot project it yet.
 */
export type BrainStatusKey =
  | "signed-in"
  | "signed-out"
  | "not-checked"
  | "check-timed-out"
  | "needs-update"
  | "version-blocked"
  | "not-installed"
  | "cant-run"
  | "rejected-during-turn";

export interface BrainStatusMeta {
  readonly key: BrainStatusKey;
  readonly variant: BadgeVariant;
  readonly symbol: string;
  readonly label: string;
}

const BRAIN_STATUS_META: Readonly<Record<BrainStatusKey, Omit<BrainStatusMeta, "label">>> = {
  "signed-in": { key: "signed-in", variant: "ghost", symbol: "✓" },
  "signed-out": { key: "signed-out", variant: "warning", symbol: "▲" },
  "not-checked": { key: "not-checked", variant: "ghost", symbol: "?" },
  "check-timed-out": { key: "check-timed-out", variant: "ghost", symbol: "◐" },
  "needs-update": { key: "needs-update", variant: "destructive", symbol: "↑" },
  "version-blocked": { key: "version-blocked", variant: "destructive", symbol: "⊘" },
  "not-installed": { key: "not-installed", variant: "ghost", symbol: "■" },
  "cant-run": { key: "cant-run", variant: "destructive", symbol: "✕" },
  "rejected-during-turn": { key: "rejected-during-turn", variant: "destructive", symbol: "▲" },
};

/** True for a status that waits on the user, the only ones that take a color. */
export function brainStatusNeedsAttention(meta: Pick<BrainStatusMeta, "variant">): boolean {
  return meta.variant === "warning" || meta.variant === "destructive";
}

export interface BrainStatusOptions {
  /** Set when the brain rejected credentials (`unauthorized`) while running a turn. */
  readonly rejectedDuringTurn?: boolean;
}

/** Returns the presentation metadata for an explicit status key (for example failure cards). */
export function brainStatusMeta(key: BrainStatusKey): BrainStatusMeta {
  return { ...BRAIN_STATUS_META[key], label: t(`brain.${key}`) };
}

/**
 * Projects one `BrainView` (and optional live turn rejection) onto the single shared status vocabulary.
 * Unmeasured fields are never guessed: `authPresent === undefined` maps to `not-checked` unless a stricter
 * state applies, and `outcome === 'timeout'` stays distinct from `signed-out`.
 */
export function brainStatus(
  brain: Pick<BrainView, "outcome" | "reason" | "verdict" | "authPresent">,
  options?: BrainStatusOptions,
): BrainStatusMeta {
  if (brain.outcome === "not-found") return brainStatusMeta("not-installed");
  if (brain.outcome === "timeout") return brainStatusMeta("check-timed-out");
  // Below the brain's minimum version (#2772): detection refuses it and the Host shows the update command.
  if (brain.outcome === "refused" && brain.reason === "version_unsupported") return brainStatusMeta("needs-update");
  if (brain.outcome !== "available") return brainStatusMeta("cant-run");
  if (brain.verdict === "block") return brainStatusMeta("version-blocked");
  if (options?.rejectedDuringTurn === true) return brainStatusMeta("rejected-during-turn");
  if (brain.authPresent === false) return brainStatusMeta("signed-out");
  if (brain.authPresent === true) return brainStatusMeta("signed-in");
  return brainStatusMeta("not-checked");
}

const BRAIN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  grok: "Grok",
  agy: "Antigravity",
  opencode: "OpenCode",
  dsh: "dsh",
};

/** Human-readable display label for known brain ids, falling back to the raw id. */
export function brainDisplayName(brainId: string): string {
  return BRAIN_DISPLAY_NAMES[brainId] ?? brainId;
}

const REFUSAL_KEYS: Readonly<Record<string, string>> = {
  app_server_unavailable: "brain.refusal.app_server_unavailable",
  acp_unavailable: "brain.refusal.acp_unavailable",
  platform_unsupported: "brain.refusal.platform_unsupported",
  brain_environment_unavailable: "brain.refusal.brain_environment_unavailable",
  version_unsupported: "brain.refusal.version_unsupported",
  agent_user_context_unavailable: "brain.refusal.agent_user_context_unavailable",
};

export function brainOutcomeText(brain: Pick<BrainView, "outcome" | "reason">): string {
  const reason = brain.reason;
  if (brain.outcome === "refused" && reason !== undefined && Object.hasOwn(REFUSAL_KEYS, reason)) {
    return t(REFUSAL_KEYS[reason]!);
  }
  return t(`brain.outcome.${brain.outcome}`);
}
