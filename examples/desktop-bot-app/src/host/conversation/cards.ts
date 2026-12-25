/**
 * The confirmation cards of a thread as the owner sees them (ADR-058 D2; ADR-059 D9; DESIGN.md §26; #3217). K8 holds
 * every card; this file reads each card into its phase and its Host-sanitized subject, so the renderer never parses a
 * raw draft or result. Unknown or unregistered actions project as `unknown` with zero `draft` and cannot be confirmed.
 */
import { PROPOSE_RULE_ACTION, type Card, type ConfirmableSpec, type ProposeRuleDraft } from '@byok-sdk/bot-collaboration/host-kit';
import { CARD_CANCELLED_BEFORE_START } from '@byok-sdk/bot-collaboration/rules';
import { logicalId } from '@byok-sdk/protocol/extension-preview';
import { WATCH_ACTIONS, type WatchAction } from '@byok-sdk/watch-worker/contract';
import { REMOTE_SETUP_ACTION, type RemoteSetupDraft } from '../connect/remote-onboarding-guidance.ts';
import { INSTALL_PLUGIN_ACTION } from '../plugins/creator-protocol.ts';
import { CLOUDFLARE_PUT_SECRET } from '../watch/service.ts';
import type {
  CardActivity, CardItem, CardLabelledId, CardPhase, CardSubject, ExtensionCardField, ExtensionCardReportRef,
  ExtensionCardRisk, ExtensionCardSubject, PluginInstallSubject, WatchSubject,
} from './card-types.ts';
import type { CreateBotDraft } from './create-bot.ts';
import { CREATE_BOT_ACTION } from './create-bot-guidance.ts';
import type { Undoability } from '../task-links.ts';
import {
  containsLocalFilesystemPath, EXTENSION_CARD_MAX_FIELD_LABEL, EXTENSION_CARD_MAX_FIELD_VALUE, EXTENSION_CARD_MAX_FIELDS,
  EXTENSION_CARD_MAX_RESULT_SUMMARY, EXTENSION_CARD_MAX_TARGET, EXTENSION_CARD_MAX_TITLE, EXTENSION_CARD_RISKS,
  redactLocalFilesystemPaths, REPORT_ID_PATTERN, sanitizeCardDisplayText,
} from './card-sanitize.ts';

export {
  containsLocalFilesystemPath, EXTENSION_CARD_MAX_FIELD_LABEL, EXTENSION_CARD_MAX_FIELD_VALUE, EXTENSION_CARD_MAX_FIELDS,
  EXTENSION_CARD_MAX_RESULT_SUMMARY, EXTENSION_CARD_MAX_TARGET, EXTENSION_CARD_MAX_TITLE, EXTENSION_CARD_RISKS,
  REPORT_ID_PATTERN, sanitizeCardDisplayText,
};

/** Live catalog labels used to project a `create_bot` card into display-ready `{ id, label }` entries. */
export interface CardCatalogLabels {
  readonly models: ReadonlyMap<string, string>;
  readonly tools: ReadonlyMap<string, string>;
  readonly skills: ReadonlyMap<string, string>;
}

/** Structured preview returned by a registered `ConfirmableExtension.preview()` before Host sanitization. */
export interface ExtensionCardPreview {
  readonly title: string;
  readonly target: string;
  readonly report?: ExtensionCardReportRef;
  readonly fields: readonly ExtensionCardField[];
  readonly risk: ExtensionCardRisk;
  readonly undoability?: Undoability;
  readonly resultSummary?: string;
  /** Optional subset/full list of draft keys this preview discloses; defaults to all keys present in `card.action.draft`. */
  readonly disclosedDraftKeys?: readonly string[];
}

/** Resolved Host-sanitized extension preview plus optional declared undoability. */
export interface SanitizedExtensionCard {
  readonly subject: ExtensionCardSubject;
  readonly undoability: Undoability;
}

export type ExtensionCardValidationResult =
  | { readonly ok: true; readonly card: SanitizedExtensionCard }
  | { readonly ok: false; readonly error: string };

/** Host-side lookup resolving a registered extension card into its sanitized subject and undoability. */
export type ExtensionCardResolver = (card: Card) => ExtensionCardValidationResult | undefined;
/** Host-side lookup resolving an `install_plugin` card at view time without exposing local paths. */
export type PluginCardResolver = (card: Card) => PluginInstallSubject | undefined;
/** Watch plugin lookup resolving a `watch_*` card into a `WatchSubject` when the watch plugin is composed. */
export type WatchCardResolver = (card: Card) => WatchSubject | undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isWatchAction = (action: string): action is WatchAction => (WATCH_ACTIONS as readonly string[]).includes(action);

// A historical card can outlive a removed keys profile, toolset or skill, so fall back to its raw id when absent.
const labelOf = (map: ReadonlyMap<string, string>, id: string): CardLabelledId => ({ id, label: map.get(id) ?? id });

function collectPrimitiveTokens(value: unknown, out: string[]): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const token = String(value).replace(/\s+/gu, ' ').trim().toLowerCase();
    if (token.length > 0) out.push(token);
    return true;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!collectPrimitiveTokens(item, out)) return false;
    }
    return true;
  }
  if (isRecord(value)) {
    for (const entry of Object.values(value)) {
      if (!collectPrimitiveTokens(entry, out)) return false;
    }
    return true;
  }
  return false;
}

/**
 * Validates and sanitizes an extension's `ExtensionCardPreview` against the card's actual `draft` and frozen branch schema:
 * - Rejects undeclared draft keys not in `branch.draft.properties`.
 * - Rejects undisclosed draft parameters whose values are not visibly represented in the sanitized preview.
 * - Rejects raw local paths, control characters, oversized/empty display fields, and mismatched pinned report refs.
 */
export function sanitizeExtensionCardPreview(input: {
  readonly extensionId: string;
  readonly branch: ConfirmableSpec;
  readonly card: Card;
  readonly preview: ExtensionCardPreview | undefined;
}): ExtensionCardValidationResult {
  const { extensionId, branch, card, preview } = input;
  const action = card.action.action;
  if (action !== branch.action || !logicalId(extensionId) || !action.startsWith(`${extensionId}/`)) {
    return { ok: false, error: 'card_preview_invalid: Extension preview action mismatch' };
  }
  if (!preview || !isRecord(preview)) {
    return { ok: false, error: 'card_preview_invalid: Extension did not supply a structured preview' };
  }
  const title = sanitizeCardDisplayText(preview.title, EXTENSION_CARD_MAX_TITLE);
  const target = sanitizeCardDisplayText(preview.target, EXTENSION_CARD_MAX_TARGET);
  if (title === undefined || target === undefined) {
    return { ok: false, error: 'card_preview_invalid: Preview title and target must be sanitized non-empty text' };
  }
  if (typeof preview.risk !== 'string' || !EXTENSION_CARD_RISKS.has(preview.risk)) {
    return { ok: false, error: 'card_preview_invalid: Preview risk must be low, medium, or high' };
  }
  if (!Array.isArray(preview.fields) || preview.fields.length > EXTENSION_CARD_MAX_FIELDS) {
    return { ok: false, error: 'card_preview_invalid: Preview fields must be a bounded array' };
  }
  const fields: ExtensionCardField[] = [];
  for (const field of preview.fields) {
    if (!isRecord(field)) return { ok: false, error: 'card_preview_invalid: Invalid preview field entry' };
    const label = sanitizeCardDisplayText(field.label, EXTENSION_CARD_MAX_FIELD_LABEL);
    const value = sanitizeCardDisplayText(field.value, EXTENSION_CARD_MAX_FIELD_VALUE);
    if (label === undefined || value === undefined) {
      return { ok: false, error: 'card_preview_invalid: Preview field label/value must be sanitized non-empty text' };
    }
    fields.push({ label, value });
  }
  let report: ExtensionCardReportRef | undefined;
  if (preview.report !== undefined) {
    if (
      !isRecord(preview.report)
      || typeof preview.report.reportId !== 'string'
      || !REPORT_ID_PATTERN.test(preview.report.reportId)
      || typeof preview.report.rev !== 'number'
      || !Number.isSafeInteger(preview.report.rev)
      || preview.report.rev < 1
    ) {
      return { ok: false, error: 'card_preview_invalid: Preview report reference must specify a valid reportId and rev >= 1' };
    }
    report = { reportId: preview.report.reportId, rev: preview.report.rev };
  }
  let resultSummary: string | undefined;
  if (preview.resultSummary !== undefined) {
    const clean = sanitizeCardDisplayText(preview.resultSummary, EXTENSION_CARD_MAX_RESULT_SUMMARY);
    if (clean === undefined) {
      return { ok: false, error: 'card_preview_invalid: Preview resultSummary contains invalid text or local paths' };
    }
    resultSummary = clean;
  }
  const undoability: Undoability = preview.undoability === 'undoable'
    || preview.undoability === 'not-undoable'
    || preview.undoability === 'unknown'
    ? preview.undoability
    : 'not-undoable';

  const draft = card.action.draft;
  if (!isRecord(draft)) {
    return { ok: false, error: 'card_invalid_draft: Extension card draft must be an object' };
  }
  const allowedProps = branch.draft.properties ?? {};
  const disclosedSet = preview.disclosedDraftKeys === undefined ? undefined : new Set(preview.disclosedDraftKeys);
  const renderedCorpus = [
    title,
    target,
    ...(report === undefined ? [] : [report.reportId, `rev ${report.rev}`, String(report.rev)]),
    ...fields.map(field => `${field.label} ${field.value}`),
  ].join('\n').toLowerCase();

  for (const [key, value] of Object.entries(draft)) {
    if (!Object.hasOwn(allowedProps, key)) {
      return { ok: false, error: `card_undisclosed_params: Draft contains undeclared parameter ${key}` };
    }
    if (value === undefined) continue;
    if (disclosedSet !== undefined && !disclosedSet.has(key)) {
      return { ok: false, error: `card_undisclosed_params: Draft parameter ${key} is not disclosed in preview` };
    }
    if (report !== undefined && key === 'reportId' && value !== report.reportId) {
      return { ok: false, error: 'card_undisclosed_params: Draft reportId does not match preview report reference' };
    }
    if (report !== undefined && key === 'rev' && value !== report.rev) {
      return { ok: false, error: 'card_undisclosed_params: Draft rev does not match preview report reference' };
    }
    const tokens: string[] = [];
    if (!collectPrimitiveTokens(value, tokens)) {
      return { ok: false, error: `card_undisclosed_params: Draft parameter ${key} cannot be verified in preview` };
    }
    for (const token of tokens) {
      if (!renderedCorpus.includes(token)) {
        return { ok: false, error: `card_undisclosed_params: Draft parameter ${key} is not shown on the confirmation card` };
      }
    }
  }

  return {
    ok: true,
    card: {
      subject: {
        kind: 'extension',
        extensionId,
        action,
        title,
        target,
        ...(report === undefined ? {} : { report }),
        fields,
        risk: preview.risk,
        ...(resultSummary === undefined ? {} : { resultSummary }),
      },
      undoability,
    },
  };
}

/**
 * The subject of a card, from the action the Host offered. K8 checked the draft against that action's frozen schema.
 * Unregistered actions or invalid extension previews fail closed to `{ kind: 'unknown', action }` with zero raw draft.
 */
export function cardSubject(card: Card, labels: CardCatalogLabels, resolveExtension?: ExtensionCardResolver, resolvePlugin?: PluginCardResolver, resolveWatch?: WatchCardResolver): CardSubject {
  const { action, draft } = card.action;
  if (isWatchAction(action)) {
    const subject = resolveWatch?.(card);
    if (subject !== undefined) return subject;
    return { kind: 'unknown', action: sanitizeCardDisplayText(action, 128) ?? 'unknown' };
  }
  if (action === CREATE_BOT_ACTION) {
    const parsed = draft as unknown as CreateBotDraft;
    return {
      kind: 'bot',
      name: parsed.name,
      role: parsed.role,
      persona: parsed.persona,
      model: labelOf(labels.models, parsed.model),
      tools: parsed.tools.map(id => labelOf(labels.tools, id)),
      skills: parsed.skills.map(id => labelOf(labels.skills, id)),
      autonomy: parsed.autonomy,
    };
  }
  if (action === INSTALL_PLUGIN_ACTION) {
    return resolvePlugin?.(card) ?? { kind: 'plugin_install', gone: true };
  }
  if (action === PROPOSE_RULE_ACTION) {
    const parsed = draft as unknown as ProposeRuleDraft;
    return { kind: 'rule_proposal', botId: parsed.botId, action: parsed.action, reason: parsed.reason };
  }
  if (action === REMOTE_SETUP_ACTION) {
    const parsed = draft as unknown as RemoteSetupDraft;
    return {
      kind: 'remote_setup',
      operation: parsed.operation,
      ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
      ...(parsed.hostname === undefined ? {} : { hostname: parsed.hostname }),
    };
  }
  if (action === CLOUDFLARE_PUT_SECRET && isRecord(draft) && typeof draft.name === 'string') return { kind: 'secret', name: draft.name };
  const resolved = resolveExtension?.(card);
  if (resolved?.ok === true) return resolved.card.subject;
  return { kind: 'unknown', action: sanitizeCardDisplayText(action, 128) ?? 'unknown' };
}

/** A card's phase from K8's card state. */
export function cardPhase(card: Card): CardPhase {
  if (card.state !== 'confirmed') return card.state;
  if (card.conclusion === 'succeeded') return 'succeeded';
  if (card.runEnd !== undefined) return 'unknown';
  if (card.error === CARD_CANCELLED_BEFORE_START) return 'cancelled';
  if (card.error !== undefined || card.conclusion === 'failed') return 'failed';
  if (!card.run) return 'starting';
  return 'running';
}

function undoability(subject: CardSubject, extensionUndoability?: Undoability): Undoability {
  if (subject.kind === 'secret' || subject.kind === 'plugin_install') return 'not-undoable';
  // A created Bot can be archived afterwards; a standing rule can be removed; remote access can be turned off.
  if (subject.kind === 'bot' || subject.kind === 'rule_proposal' || subject.kind === 'remote_setup') return 'undoable';
  if (subject.kind === 'extension') return extensionUndoability ?? 'not-undoable';
  if (subject.kind === 'watch') {
    switch (subject.action) {
      case 'watch_pause':
      case 'watch_resume': return 'undoable';
      case 'watch_remove': return 'not-undoable';
    }
  }
  return 'unknown';
}

/** One card as its thread shows it, without its placement (the view folds it with its Turn). */
export function cardItem(card: Card, labels: CardCatalogLabels, resolveExtension?: ExtensionCardResolver, resolvePlugin?: PluginCardResolver, resolveWatch?: WatchCardResolver): Omit<CardItem, 'folded'> {
  let extensionUndoability: Undoability | undefined;
  const trackingResolver: ExtensionCardResolver | undefined = resolveExtension
    ? candidate => {
      const result = resolveExtension(candidate);
      if (result?.ok === true) extensionUndoability = result.card.undoability;
      return result;
    }
    : undefined;
  const subject = cardSubject(card, labels, trackingResolver, resolvePlugin, resolveWatch);
  const summary = subject.kind === 'extension'
    ? (sanitizeCardDisplayText(card.action.summary, 240) ?? subject.title)
    : subject.kind === 'unknown' || subject.kind === 'plugin_install'
      ? (sanitizeCardDisplayText(card.action.summary, 240) ?? '')
      : card.action.summary;
  const error = card.error === undefined
    ? undefined
    : ((subject.kind === 'extension' || subject.kind === 'unknown' || subject.kind === 'plugin_install') && containsLocalFilesystemPath(card.error)
        ? redactLocalFilesystemPaths(card.error, 500)
        : card.error);
  return {
    kind: 'card', key: `k${card.id}`, id: card.id, subject,
    undoability: undoability(subject, extensionUndoability),
    summary,
    phase: cardPhase(card), expiresAt: card.expiresAt,
    ...(card.decidedAt === undefined ? {} : { decidedAt: card.decidedAt }),
    ...(card.run ? { deadlineAt: card.run.deadlineAt } : {}),
    ...(error === undefined ? {} : { error }),
    ...(card.runEnd === undefined ? {} : { runEnd: card.runEnd }),
    ...(card.confirmedBy === undefined ? {} : { confirmedBy: card.confirmedBy }),
    ...(card.confirmedRuleId === undefined ? {} : { confirmedRuleId: card.confirmedRuleId }),
  };
}

export function cardActivity(card: Card, resolveExtension?: ExtensionCardResolver, resolvePlugin?: PluginCardResolver, resolveWatch?: WatchCardResolver): CardActivity {
  const { action, draft } = card.action;
  if (isWatchAction(action)) {
    const subject = resolveWatch?.(card);
    if (subject !== undefined) return { subject: 'watch', target: subject.config.title };
    return { subject: 'unknown', target: sanitizeCardDisplayText(action, 128) ?? 'unknown' };
  }
  if (action === CREATE_BOT_ACTION) return { subject: 'bot', target: (draft as unknown as CreateBotDraft).name };
  if (action === INSTALL_PLUGIN_ACTION) {
    const subject = resolvePlugin?.(card);
    return { subject: 'plugin_install', target: subject && !subject.gone ? subject.name : 'plugin' };
  }
  if (action === PROPOSE_RULE_ACTION) return { subject: 'rule_proposal', target: (draft as unknown as ProposeRuleDraft).action };
  if (action === REMOTE_SETUP_ACTION) {
    const parsed = draft as unknown as RemoteSetupDraft;
    return { subject: 'remote_setup', target: parsed.provider ?? parsed.operation };
  }
  if (action === CLOUDFLARE_PUT_SECRET && isRecord(draft) && typeof draft.name === 'string') return { subject: 'secret', target: draft.name };
  const resolved = resolveExtension?.(card);
  if (resolved?.ok === true) return { subject: 'extension', target: resolved.card.subject.target };
  return { subject: 'unknown', target: sanitizeCardDisplayText(action, 128) ?? 'unknown' };
}
