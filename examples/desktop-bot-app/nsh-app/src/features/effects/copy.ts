import { formatDate, formatNumber, t } from "../../i18n.ts";
import { errorText } from "../../statusCopy.ts";
import type { CardFailureCode, CardItem, CardPhase, CardSubject, WatchSubject } from "../../../../src/host/conversation/view.ts";
import type en from "../../../locales/en.json";
import type { ThreadReason } from "../../../../src/host/threads/project.ts";

/**
 * The words of confirmation cards (ADR-058, ADR-059, DESIGN.md §26): a card's title and phase, a watch's condition, and
 * the refusals of the card commands. The Host gives the subject parsed; this file only
 * words it.
 */

/** Each phase's glyph; the glyph is never read alone, the phase's words follow it. */
const PHASE_GLYPHS: Readonly<Record<CardPhase, string>> = {
  pending: "!",
  rejected: "○",
  expired: "○",
  starting: "◐",
  running: "◐",
  succeeded: "✓",
  failed: "✕",
  cancelled: "○",
  unknown: "?",
};

/** The card's title: what it does, in one line. */
export function cardTitle(subject: CardSubject): string {
  switch (subject.kind) {
    case "watch":
      return t(`effects.card.title.${subject.action}`);
    case "bot":
      return t("effects.card.title.bot");
    case "plugin_install":
      return t("effects.card.title.plugin_install");
    case "rule_proposal":
      return t("effects.card.title.rule_proposal");
    case "remote_setup":
      return t(`effects.card.title.remote_setup.${subject.operation}`);
    case "secret":
      return t("effects.card.title.secret");
    case "extension":
      return subject.title;
    case "unknown":
      return t("effects.card.title.unknown", { action: subject.action });
  }
}

/** Whether a phase is past the owner's decision and the run: nothing more will happen to the card. */
export const settledPhase = (phase: CardPhase): boolean =>
  phase !== "pending" && phase !== "starting" && phase !== "running";

/** The card's glyph; the phase's words always follow it. */
export const phaseGlyph = (card: Pick<CardItem, "phase">): string => PHASE_GLYPHS[card.phase];

/** The words for each reason of a failed card. Codes that mean the same for the owner share one text. */
const FAILURES: Readonly<Record<CardFailureCode, keyof typeof en>> = {
  too_late: "effects.failed.askAgain",
  watch_unchanged: "effects.failed.askAgain",
  watch_failed: "effects.failed.askAgain",
  store_conflict: "effects.failed.askAgain",
  mcp_toolset_revision_conflict: "effects.failed.askAgain",
  skill_library_revision_conflict: "effects.failed.askAgain",
  create_bot_failed: "effects.failed.askAgain",
  install_plugin_failed: "effects.failed.askAgain",
  contract_changed: "effects.failed.changed",
  report_revision_changed: "effects.failed.changed",
  not_offered: "effects.failed.gone",
  card_gone: "effects.failed.gone",
  watch_not_found: "effects.failed.gone",
  watch_source_unknown: "effects.failed.gone",
  report_not_found: "effects.failed.gone",
  bot_stopped: "effects.failed.stopped",
  cancelled: "effects.failed.stopped",
  watch_cancelled: "effects.failed.stopped",
  sign_in_cancelled: "effects.failed.stopped",
  rule_revoked: "effects.failed.ruleGone",
  watch_unreachable: "effects.failed.tryLater",
  cloudflare_cli_missing: "effects.failed.tryLater",
  cloudflare_cli_installing: "effects.failed.tryLater",
  cloudflare_cli_unavailable: "effects.failed.tryLater",
  remote_not_ready: "effects.failed.tryLater",
  setup_busy: "effects.failed.tryLater",
  watch_config_invalid: "effects.failed.details",
  watch_params_invalid: "effects.failed.details",
  watch_every_invalid: "effects.failed.details",
  watch_window_invalid: "effects.failed.details",
  invalid_params: "effects.failed.details",
  watch_limit: "effects.failed.tooManyWatches",
  watch_push_fanout_limit: "effects.failed.tooManyWatches",
  watch_state: "effects.failed.watchSame",
  watch_test_failed: "effects.failed.sourceUnread",
  watch_not_connected: "effects.failed.cloudflareSignIn",
  cloudflare_unauthorized: "effects.failed.cloudflareSignIn",
  watch_not_enabled: "effects.failed.cloudflareOff",
  watch_upgrade_needed: "effects.failed.watchUpdate",
  watch_secret_missing: "effects.failed.dataKey",
  mcp_toolset_model_unsupported: "effects.failed.modelCant",
  skill_model_unsupported: "effects.failed.modelCant",
  resource_model_unsupported: "effects.failed.modelCant",
  skill_not_verified: "effects.failed.skillBroken",
  mcp_toolset_server_name_collision: "effects.failed.toolClash",
  plugin_changed: "effects.failed.pluginChanged",
  plugin_gone: "effects.failed.pluginGone",
  in_use: "effects.failed.pluginInUse",
  folder_out_of_scope: "effects.failed.pluginPlace",
  resource_worktree_refused: "effects.failed.pluginPlace",
  wrong_file_kind: "effects.failed.pluginPlace",
  unreadable: "effects.failed.pluginPlace",
  remote_disabled: "effects.failed.phoneOff",
  remote_enabled: "effects.failed.phoneOn",
  remote_ready: "effects.failed.phoneOn",
  provider_required: "effects.failed.phoneWay",
  provider_unavailable: "effects.failed.phoneWay",
  cloudflare_access_unavailable: "effects.failed.phoneWay",
  hostname_required: "effects.failed.phoneAddress",
  hostname_invalid: "effects.failed.phoneAddress",
  cli_missing: "effects.failed.phoneUnfinished",
  sign_in_required: "effects.failed.phoneUnfinished",
  sign_in_failed: "effects.failed.phoneUnfinished",
  forbidden_target_port: "effects.failed.phoneUnfinished",
  route_failed: "effects.failed.phoneUnfinished",
  access_policy_failed: "effects.failed.phoneUnfinished",
  reachability_failed: "effects.failed.phoneUnfinished",
  reachability_required: "effects.failed.phoneUnfinished",
  pairing_failed: "effects.failed.phoneUnfinished",
  mobile_unavailable: "effects.failed.phoneBroken",
  mobile_disabled: "effects.failed.phoneOff",
  mobile_phone_not_found: "effects.failed.phoneBroken",
  mobile_revocation_damaged: "effects.failed.phoneBroken",
  correlation_mismatch: "effects.failed.sameFile",
  invalid_output_dir: "effects.failed.folder",
  local_save_invalid_input: "effects.failed.askAgain",
  local_save_failed: "effects.failed.folder",
};

const isFailureCode = (code: string | undefined): code is CardFailureCode => code !== undefined && Object.hasOwn(FAILURES, code);

/** The code in front of a text of the Host, `card_expired: ...`. */
const leadingCode = (text: string): string | undefined => /^([a-z_]+): /.exec(text)?.[1];

/** How the card stands. A failed one says why, by its code: the English text behind it never shows. */
export function phaseText(card: Pick<CardItem, "phase" | "runEnd" | "error">): string {
  if (card.phase === "unknown" && card.runEnd === "cancelled") return t("effects.phase.stoppedByYou");
  const code = card.phase === "failed" && card.error !== undefined ? leadingCode(card.error) : undefined;
  return t(isFailureCode(code) ? FAILURES[code] : `effects.phase.${card.phase}`);
}

/** Where the owner can see for himself what became of a card with an unknown end. */
export function lookText({ phase, subject }: Pick<CardItem, "phase" | "subject">): string | undefined {
  if (phase !== "unknown") return undefined;
  switch (subject.kind) {
    case "watch":
    case "secret":
    case "remote_setup":
      return t("effects.look.connections");
    case "plugin_install":
      return t("effects.look.plugins");
    case "bot":
      return t("effects.look.bots");
    case "extension":
      return subject.report === undefined ? undefined : t("effects.look.folder");
    case "rule_proposal":
    case "unknown":
      return undefined;
  }
}

/** A watch condition in words (ADR-059 D9). */
export function conditionText(subject: WatchSubject): string {
  const condition = subject.config.condition;
  const unit = subject.source?.unit ? ` ${subject.source.unit}` : "";
  switch (condition.op) {
    case "lt":
    case "lte":
    case "gt":
    case "gte":
      return t(`effects.watch.condition.${condition.op}`, { value: `${formatNumber(condition.value)}${unit}` });
    case "crosses":
      return t(`effects.watch.condition.crosses.${condition.direction}`, { value: `${formatNumber(condition.value)}${unit}` });
    case "changes":
      return t("effects.watch.condition.changes", { delta: `${formatNumber(condition.minDelta)}${unit}` });
    case "pctMove":
      return t(`effects.watch.condition.pctMove.${condition.window}`, { pct: formatNumber(condition.pct) });
  }
}

/** How often a watch checks: an interval, once the source publishes, or on each push (ADR-063 push sources). */
export function everyText(subject: WatchSubject): string {
  const every = subject.config.every;
  if (every === undefined) return t("effects.watch.everyPush");
  return every === "release" ? t("effects.watch.everyRelease") : t("effects.watch.every", { interval: every });
}

/** When a watch checks: the source's sessions, or a local window inside them. A push watch has no window. */
export function windowText(subject: WatchSubject): string | undefined {
  const window = subject.config.window;
  if (window === undefined) return undefined;
  return window === "source" ? t("effects.watch.windowSource") : t("effects.watch.window", { from: window.from, to: window.to });
}

/** The source and its parameters, `fx-rate (base EUR, quote USD)`. */
export function sourceText(subject: WatchSubject): string {
  const params = Object.entries(subject.config.source.params).map(([name, value]) => `${name} ${String(value)}`).join(", ");
  const name = subject.source?.label ?? subject.config.source.id;
  return params === "" ? name : `${name} (${params})`;
}

/** The thread status words of a running card (ADR-058 D3), for `copy.ts`'s reason text. */
export function actionReasonText(reason: Extract<ThreadReason, { kind: "action" }>): string {
  return t(`effects.reason.${reason.subject}`, { target: reason.target });
}

/** The leading code of a card command's refusal (`card_expired: ...`), which the Host answers as `invalid_params`. */
const CARD_REFUSALS = [
  "card_not_found",
  "card_expired",
  "card_decided",
  "card_not_running",
  "card_action_unknown",
  "card_preview_invalid",
  "card_undisclosed_params",
  "report_not_found",
  "report_revision_changed",
  "standing_rule_action_not_allowed",
] as const;

export function cardErrorText(error: { readonly code: string; readonly message: string }): string {
  const code = error.code === "invalid_params" ? leadingCode(error.message) : undefined;
  return code !== undefined && (CARD_REFUSALS as readonly string[]).includes(code) ? t(`effects.refusal.${code}`) : errorText(error.code);
}

export const expiresText = (at: number): string => t("effects.card.expires", { at: formatDate(at) });
