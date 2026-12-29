/**
 * The cards of a thread as the owner sees them. The feature that has the action reads the draft. What an extension shows is
 * checked here again: a card that hides a part of its draft cannot be confirmed.
 */
import type { CardView } from '@byok-sdk/bot-collaboration/next';
import { type CardEnd, type Lost, type NotRun, type Step, connectionOf, stepEndsAt } from '@byok-sdk/bot-collaboration/next/rules';
import { logicalId } from '@byok-sdk/host';
import type { ActionGroup, CardFace } from '../bots/contract.ts';
import type { HostStore } from '../store/store.ts';
import type { CardActivity, CardItem, CardRunEnd, CardSubject, ExtensionCardField, ExtensionCardSubject } from './card-types.ts';
import {
  EXTENSION_CARD_MAX_FIELD_LABEL, EXTENSION_CARD_MAX_FIELD_VALUE, EXTENSION_CARD_MAX_FIELDS, EXTENSION_CARD_MAX_RESULT_SUMMARY,
  EXTENSION_CARD_MAX_TARGET, EXTENSION_CARD_MAX_TITLE, EXTENSION_CARD_RISKS, redactLocalFilesystemPaths, REPORT_ID_PATTERN, sanitizeCardDisplayText,
} from './card-sanitize.ts';

/**
 * One card as its thread shows it. The view folds it with its turn. `step` is where the open card stands, as `asksOf(thread)`
 * says, and `null` for one that ended. `bot` is the Bot of the thread.
 */
export function cardItem(view: CardView, step: Step | null, groups: readonly ActionGroup[], bot: string): Omit<CardItem, 'folded'> {
  const { card: { id, proposal }, end } = view;
  const { subject, undoability } = faceOf(view, groups, bot);
  return {
    kind: 'card', key: `k${id}`, id, subject, undoability,
    summary: proposal.kind === 'rule' ? proposal.reason : summaryOf(proposal.summary, subject),
    ...(end === null ? standing(step) : ended(view, end)),
  };
}

export function cardActivity(view: CardView, _step: Step | null, groups: readonly ActionGroup[]): CardActivity {
  const { subject } = faceOf(view, groups, '');
  return { subject: subject.kind, target: targetOf(subject) };
}

/**
 * What the owner and a model may read about an error that nobody expected: never its own text, which can name a folder or
 * a person.
 */
export function failureText(what: string, error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/u.test(code) ? `${what} (${code})` : what;
}

/** What came of an action that happened, also when somebody learned it later. `null` when it did not, or nobody knows. */
export function receiptOf({ ending }: CardEnd): string | null {
  if (ending.kind !== 'approved') return null;
  const { outcome } = ending;
  if (outcome.kind === 'done') return outcome.result;
  return outcome.kind === 'unknown' && outcome.later.kind === 'learned' && outcome.later.report.kind === 'done' ? outcome.later.report.result : null;
}

/**
 * STAND-IN: which Bot works in a thread, or `null` until its first turn is logged. `ActionGroup.face` should get the Bot of
 * the card, as {@link cardItem} does. Then this goes.
 */
export function botOfThread(store: Pick<HostStore, 'loggedTurns'>): (thread: string) => string | null {
  const known = new Map<string, string>();
  return thread => {
    const bot = known.get(thread) ?? store.loggedTurns(thread, 0)[0]?.bot;
    if (bot === undefined) return null;
    known.set(thread, bot);
    return bot;
  };
}

type Course = Pick<CardItem, 'phase' | 'expiresAt' | 'decidedAt' | 'deadlineAt' | 'error' | 'runEnd' | 'confirmedBy' | 'confirmedRuleId'>;

function standing(step: Step | null): Course {
  // The card ended between the read of its thread and its own. The next read has the end.
  if (step === null) return { phase: 'running', expiresAt: 0 };
  const expiresAt = stepEndsAt(step);
  switch (step.kind) {
    case 'pending': return { phase: 'pending', expiresAt };
    case 'approved': return { phase: 'starting', expiresAt, decidedAt: step.approval.at };
    case 'acting': return { phase: 'running', expiresAt, decidedAt: step.approval.at, deadlineAt: step.until };
  }
}

const RUN_ENDS: Readonly<Record<Lost, CardRunEnd>> = {
  cancelled: 'cancelled', deadline: 'deadline', host_restarted: 'restart', start_timeout: 'start_timeout',
};
const NOT_RUN: Readonly<Record<Exclude<NotRun, 'cancelled'>, string>> = {
  not_offered: 'not_offered: This app does not have the action any more',
  contract_changed: 'contract_changed: The action has changed since it was confirmed',
  too_late: 'too_late: The action could not start in time',
  bot_stopped: 'bot_stopped: The Bot was stopped before the action started',
  rule_revoked: 'rule_revoked: The rule that allowed the action does not hold any more',
};

function ended({ card: { proposal } }: CardView, { at, ending }: CardEnd): Course {
  switch (ending.kind) {
    case 'rejected': return { phase: 'rejected', expiresAt: at, decidedAt: at };
    case 'expired': return { phase: 'expired', expiresAt: at };
    case 'approved': break;
  }
  const { approval: { by, at: decidedAt }, outcome } = ending;
  const decided = {
    expiresAt: at, decidedAt, confirmedBy: by.kind,
    ...(by.kind === 'owner' ? {} : {
      // The same text as the id of the rule in `rules.list`.
      confirmedRuleId: JSON.stringify([by.scope.kind === 'bot' ? by.scope.bot : null, proposal.action.name, connectionOf(proposal.target)]),
    }),
  };
  const failed = (error: string): Course => ({ ...decided, phase: 'failed', error: redactLocalFilesystemPaths(error) });
  switch (outcome.kind) {
    case 'done': return { ...decided, phase: 'succeeded' };
    case 'failed': return failed(outcome.error);
    case 'not_run': return outcome.why === 'cancelled' ? { ...decided, phase: 'cancelled' } : failed(NOT_RUN[outcome.why]);
    case 'unknown': {
      const report = outcome.later.kind === 'learned' ? outcome.later.report : null;
      if (report?.kind === 'done') return { ...decided, phase: 'succeeded' };
      if (report?.kind === 'failed') return failed(report.error);
      return { ...decided, phase: 'unknown', runEnd: RUN_ENDS[outcome.why] };
    }
  }
}

function faceOf(view: CardView, groups: readonly ActionGroup[], bot: string): CardFace {
  const { card, end } = view;
  const { proposal } = card;
  const { name } = proposal.action;
  // The owner can take a rule back.
  if (proposal.kind === 'rule') return { subject: { kind: 'rule_proposal', botId: bot, action: name, reason: proposal.reason }, undoability: 'undoable' };
  // An action that this build does not have, or cannot show. Nothing of its draft is shown.
  const unknown: CardFace = { subject: { kind: 'unknown', action: sanitizeCardDisplayText(name, 128) ?? 'unknown' }, undoability: 'unknown' };
  const group = groups.find(({ actions }) => actions.some(({ definition }) => definition.about.name === name));
  if (group === undefined) return unknown;
  if (!name.includes('/')) return group.face(card, end) ?? unknown;
  let face: CardFace | null;
  try {
    face = group.face(card, end);
  } catch {
    // The code of an extension must not take the whole chat with it.
    return unknown;
  }
  const subject = face === null ? null : extensionSubject(face.subject, name, JSON.parse(proposal.draft));
  return face === null || subject === null ? unknown : { subject, undoability: face.undoability };
}

/** The Bot wrote the summary. Beside a subject that hides something it must not tell a local path either. */
function summaryOf(summary: string, subject: CardSubject): string {
  switch (subject.kind) {
    case 'extension': return sanitizeCardDisplayText(summary, 240) ?? subject.title;
    case 'unknown':
    case 'plugin_install': return sanitizeCardDisplayText(summary, 240) ?? '';
    default: return summary;
  }
}

function targetOf(subject: CardSubject): string {
  switch (subject.kind) {
    case 'watch': return subject.config.title;
    case 'bot':
    case 'secret': return subject.name;
    case 'plugin_install': return subject.gone ? 'plugin' : subject.name;
    case 'remote_setup': return subject.provider ?? subject.operation;
    case 'extension': return subject.target;
    case 'rule_proposal':
    case 'unknown': return subject.action;
  }
}

/**
 * What an extension shows of its card, or `null` when the owner would not see what he confirms: another subject, a text that
 * is too long or has a local path, or a value of the draft that stands nowhere.
 */
function extensionSubject(subject: CardSubject, action: string, draft: unknown): ExtensionCardSubject | null {
  if (subject.kind !== 'extension' || subject.action !== action) return null;
  const { extensionId, report, risk } = subject;
  if (!logicalId(extensionId) || !action.startsWith(`${extensionId}/`) || !EXTENSION_CARD_RISKS.has(risk)) return null;
  const title = sanitizeCardDisplayText(subject.title, EXTENSION_CARD_MAX_TITLE);
  const target = sanitizeCardDisplayText(subject.target, EXTENSION_CARD_MAX_TARGET);
  if (title === undefined || target === undefined || subject.fields.length > EXTENSION_CARD_MAX_FIELDS) return null;
  const fields: ExtensionCardField[] = [];
  for (const field of subject.fields) {
    const label = sanitizeCardDisplayText(field.label, EXTENSION_CARD_MAX_FIELD_LABEL);
    const value = sanitizeCardDisplayText(field.value, EXTENSION_CARD_MAX_FIELD_VALUE);
    if (label === undefined || value === undefined) return null;
    fields.push({ label, value });
  }
  if (report !== undefined && !(REPORT_ID_PATTERN.test(report.reportId) && Number.isSafeInteger(report.rev) && report.rev >= 1)) return null;
  const resultSummary = subject.resultSummary === undefined ? undefined : sanitizeCardDisplayText(subject.resultSummary, EXTENSION_CARD_MAX_RESULT_SUMMARY);
  if (subject.resultSummary !== undefined && resultSummary === undefined) return null;
  const shown = [
    title, target, ...(report === undefined ? [] : [report.reportId, String(report.rev)]), ...fields.map(({ label, value }) => `${label} ${value}`),
  ].join('\n').toLowerCase();
  if (!isShown(draft, report, shown)) return null;
  return {
    kind: 'extension', extensionId, action, title, target, fields, risk,
    ...(report === undefined ? {} : { report }), ...(resultSummary === undefined ? {} : { resultSummary }),
  };
}

function isShown(draft: unknown, report: ExtensionCardSubject['report'], shown: string): boolean {
  if (typeof draft !== 'object' || draft === null) return false;
  if (report !== undefined) {
    const { reportId, rev } = draft as { readonly reportId?: unknown; readonly rev?: unknown };
    if ((reportId !== undefined && reportId !== report.reportId) || (rev !== undefined && rev !== report.rev)) return false;
  }
  return valuesOf(draft).every(value => shown.includes(value));
}

/** Every text, number and yes or no of a draft, as it would stand in a line. */
function valuesOf(value: unknown): string[] {
  if (value === null) return [];
  if (typeof value === 'object') return Object.values(value).flatMap(valuesOf);
  return [String(value).replace(/\s+/gu, ' ').trim().toLowerCase()];
}
