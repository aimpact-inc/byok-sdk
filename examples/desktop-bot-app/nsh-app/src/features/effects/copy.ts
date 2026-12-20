import { formatDate, formatNumber, t } from "../../i18n.ts";
import { errorText } from "../../statusCopy.ts";
import type { CardItem, CardPhase, CardSubject, PreviewReadSubject, WatchSubject } from "../../../../src/host/conversation/view.ts";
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
    case "rule_proposal":
      return t("effects.card.title.rule_proposal");
    case "remote_setup":
      return t(`effects.card.title.remote_setup.${subject.operation}`);
    case "preview_read":
      return t("effects.card.title.preview_read");
    case "secret":
      return t("effects.card.title.secret");
    case "extension":
      return subject.title;
    case "unknown":
      return t("effects.card.title.unknown", { action: subject.action });
  }
}

/** What a preview's live reads would do, in one sentence: which reads, from where, for how long. */
export function previewReadText(subject: PreviewReadSubject): string {
  return t("effects.previewRead.sentence", {
    plugin: subject.plugin,
    reads: subject.reads.join(t("effects.previewRead.listSeparator")),
    host: subject.host,
    minutes: formatNumber(subject.minutes),
  });
}

/** Whether a phase is past the owner's decision and the run: nothing more will happen to the card. */
export const settledPhase = (phase: CardPhase): boolean =>
  phase !== "pending" && phase !== "starting" && phase !== "running";

/** The card's glyph; the phase's words always follow it. */
export const phaseGlyph = (card: Pick<CardItem, "phase">): string => PHASE_GLYPHS[card.phase];

/** A card stopped by the owner after it started reads as stopped by you; any other unknown outcome says so. */
export function phaseText(card: Pick<CardItem, "phase" | "runEnd">): string {
  if (card.phase === "unknown") return t(card.runEnd === "cancelled" ? "effects.phase.stoppedByYou" : "effects.phase.unknown");
  return t(`effects.phase.${card.phase}`);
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
  const code = error.code === "invalid_params" ? /^([a-z_]+): /.exec(error.message)?.[1] : undefined;
  return code !== undefined && (CARD_REFUSALS as readonly string[]).includes(code) ? t(`effects.refusal.${code}`) : errorText(error.code);
}

export const expiresText = (at: number): string => t("effects.card.expires", { at: formatDate(at) });
