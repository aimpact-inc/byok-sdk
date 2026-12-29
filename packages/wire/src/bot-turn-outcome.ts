import {
  RESULT_OUTCOME_MAX_BYTES, RESULT_SCHEMA_MAX_BYTES, checkResultSchema, type ResultSchemaJson,
  resultOutcomeMaxBytes,
} from './result-schema.js';
import { CONTRACT } from './bot-turn-outcome-contract.js';
import { ROUTINE_DAYS_OF_WEEK, type RoutineDayOfWeek } from './routine-schedule.js';

export { CONTRACT };

/** Maximum Host-offered available provider entries in a Turn outcome enum (ADR-064 D4, D7.6). */
export const PROVIDER_ENUM_MAX = 16;
/** Allowed `kind` values for `resolve_thread` completion evidence (ADR-0082). */
export const RESOLVE_EVIDENCE_KINDS = Object.freeze(['link', 'diff', 'test', 'file'] as const);
export type ResolveEvidenceKind = (typeof RESOLVE_EVIDENCE_KINDS)[number];

/** Code-point and item caps for Bot turn outcomes. */
export const BOT_TURN_OUTCOME_LIMITS = Object.freeze({
  continueThreadRequestMaxLength: 1_000,
  openThreadMaxItems: 4,
  threadTitleMaxLength: 80,
  threadRequestMaxLength: 1_000,
  /** Non-blank selection rationale on `open_thread` and `retarget_thread`. */
  threadReasonMaxLength: 80,
  /** Maximum Host-offered available providers in `open_thread` and `retarget_thread` enums. */
  providerEnumMaxItems: PROVIDER_ENUM_MAX,
  /** Maximum `message_thread` actions in one coordinator outcome. */
  messageThreadMaxItems: 4,
  /** Maximum code points of one `message_thread` body. */
  messageThreadTextMaxLength: 1_000,
  /** Maximum `resolve_thread` actions in one outcome. */
  resolveThreadMaxItems: 4,
  /** Maximum evidence items per `resolve_thread` action. */
  resolveEvidenceMaxItems: 3,
  /** Maximum code points of one `resolve_thread` evidence `ref`. */
  resolveEvidenceRefMaxLength: 200,
  /** Maximum code points of an optional `resolve_thread` evidence `note`. */
  resolveEvidenceNoteMaxLength: 80,
  /** Maximum `retitle_thread` actions in one coordinator outcome. */
  retitleThreadMaxItems: 4,
  /** Maximum `retarget_thread` actions in one coordinator outcome. */
  retargetThreadMaxItems: 4,
  forwardToThreadMaxItems: 4,
  /** The Host enumerates at most this many target threads in the shared thread-overview enum (ADR-057 D5, D7). */
  threadTargetsMaxItems: 16,
  forwardNoteMaxLength: 300,
  reactMaxItems: 3,
  /** The Host enumerates at most this many human input messageRefs of the Turn's own thread. */
  reactTargetsMaxItems: 16,
  /** Every valid RGI emoji of at most REACTION_EMOJI_MAX_BYTES (32) UTF-8 bytes has at most 32 code points. */
  reactEmojiMaxLength: 32,
  statusNoteMaxLength: 120,
  askUserQuestionMaxLength: 400,
  askUserOptionsMaxItems: 6,
  askUserOptionIdMaxLength: 24,
  askUserOptionLabelMaxLength: 80,
  /** Maximum code points of an optional per-option `consequence` on `ask_user` `single_choice`. */
  askUserOptionConsequenceMaxLength: 200,
  /** Minimum minutes for an optional `ask_user` `single_choice` `expires` deadline. */
  askUserExpiresMinMinutes: 5,
  /** Maximum minutes (7 days) for an optional `ask_user` `single_choice` `expires` deadline. */
  askUserExpiresMaxMinutes: 10_080,
  confirmableActionMaxItems: 1,
  confirmableSummaryMaxLength: 300,
  confirmableDraftMaxBytes: 16_384,
  /** Maximum code points of `propose_rule.reason`. */
  proposeRuleReasonMaxLength: 200,
  createRoutineMaxItems: 1,
  updateRoutineMaxItems: 1,
  cancelRoutineMaxItems: 2,
  routinePromptMaxLength: 500,
  teamNoteMaxLength: 300,
});
const L = BOT_TURN_OUTCOME_LIMITS;

export type NonEmptyIds = readonly [string, ...string[]];
const text = (maxLength: number): ResultSchemaJson =>
  ({ type: 'string', minLength: 1, maxLength });
const oneOfIds = (ids: NonEmptyIds): ResultSchemaJson => ({ enum: [...ids] });
const closed = (properties: Record<string, ResultSchemaJson>, required: string[]): ResultSchemaJson =>
  ({ type: 'object', additionalProperties: false, required, properties });
const list = (items: ResultSchemaJson, maxItems: number): ResultSchemaJson =>
  ({ type: 'array', minItems: 1, maxItems, items });

const integer = (minimum: number, maximum: number): ResultSchemaJson => ({ type: 'integer', minimum, maximum });

export type BotTurnOutcomeSchemaErrorCode = 'not-subset' | 'schema-over-budget' | 'over-budget' | 'draft-over-budget';

export class BotTurnOutcomeSchemaError extends Error {
  constructor(readonly code: BotTurnOutcomeSchemaErrorCode, message: string) {
    super(message); this.name = 'BotTurnOutcomeSchemaError';
  }
}

/**
 * Field types, ranges and enums only. The combinations (daysOfWeek and
 * dayOfMonth never together, month needs dayOfMonth), repeated days and
 * dates a month never has are bot-turn-outcome.v4 contract rules
 * (checkRoutineSchedule).
 */
function schedule(timeZones: NonEmptyIds): ResultSchemaJson {
  return {
    description: 'Local time in tz. No day field: every day. daysOfWeek: those days only. dayOfMonth: that day of each month, or of month only.',
    ...closed({
      minute: integer(0, 59), hour: integer(0, 23),
      daysOfWeek: { type: 'array', minItems: 1, maxItems: 7, items: { enum: [...ROUTINE_DAYS_OF_WEEK] } },
      dayOfMonth: integer(1, 31), month: integer(1, 12), tz: oneOfIds(timeZones),
    }, ['minute', 'hour', 'tz']),
  };
}

function checkThreadTargets(threadIds: NonEmptyIds): void {
  if (threadIds.length > L.threadTargetsMaxItems) {
    throw new BotTurnOutcomeSchemaError('not-subset', `thread targets are at most ${L.threadTargetsMaxItems}`);
  }
}
function checkProviderTargets(providers: NonEmptyIds): void {
  if (providers.length > PROVIDER_ENUM_MAX) {
    throw new BotTurnOutcomeSchemaError('not-subset', `provider targets are at most ${PROVIDER_ENUM_MAX}`);
  }
}

/**
 * Every id is a Host-filled enum. New objects use Host-offered localId slots
 * (e.g. "new_thread_1"), so a same-outcome reference is also an enum member.
 */
export const botTurnOutcomeFragments = {
  /** Executor thread only. Continues this Turn's own thread with a new Turn on the same root. */
  continueThread(): ResultSchemaJson {
    return closed({ request: text(L.continueThreadRequestMaxLength) }, ['request']);
  },
  /** New worker threads of this Bot. `localIds` are Host slots; `providers` are at most PROVIDER_ENUM_MAX. The contract refuses a repeated localId. */
  openThread(o: { localIds: NonEmptyIds; providers: NonEmptyIds }): ResultSchemaJson {
    checkProviderTargets(o.providers);
    return list(closed({
      localId: oneOfIds(o.localIds),
      title: text(L.threadTitleMaxLength),
      request: text(L.threadRequestMaxLength),
      provider: oneOfIds(o.providers),
      reason: text(L.threadReasonMaxLength),
    }, ['localId', 'title', 'request', 'provider', 'reason']), L.openThreadMaxItems);
  },
  /** Coordinator-only. Sends a message to open threads (`threadIds` at most threadTargetsMaxItems). The contract refuses a repeated threadId. */
  messageThread(o: { threadIds: NonEmptyIds }): ResultSchemaJson {
    checkThreadTargets(o.threadIds);
    return list(closed({ threadId: oneOfIds(o.threadIds), text: text(L.messageThreadTextMaxLength) },
      ['threadId', 'text']), L.messageThreadMaxItems);
  },
  /**
   * Coordinator owner-input Turns only. `messageRefs` are the input ids of this Turn; `threadIds` are at most threadTargetsMaxItems
   * open threads of this Bot. The contract refuses a repeated (messageRef, threadId) pair.
   */
  forwardToThread(o: { messageRefs: NonEmptyIds; threadIds: NonEmptyIds }): ResultSchemaJson {
    checkThreadTargets(o.threadIds);
    return list(closed({ messageRef: oneOfIds(o.messageRefs), threadId: oneOfIds(o.threadIds), note: text(L.forwardNoteMaxLength) },
      ['messageRef', 'threadId']), L.forwardToThreadMaxItems);
  },
  /** Closes eligible non-main, non-routine threads (`threadIds` at most threadTargetsMaxItems) with required completion evidence. The contract refuses a repeated threadId. */
  resolveThread(o: { threadIds: NonEmptyIds }): ResultSchemaJson {
    checkThreadTargets(o.threadIds);
    const evidenceItem = closed({
      kind: { enum: [...RESOLVE_EVIDENCE_KINDS], description: 'Evidence type: link, diff, test, or file.' },
      ref: { ...text(L.resolveEvidenceRefMaxLength), description: 'URL, diff/commit reference, test run/command result, or file path proving completion.' },
      note: { ...text(L.resolveEvidenceNoteMaxLength), description: 'Optional short note explaining what this evidence proves.' },
    }, ['kind', 'ref']);
    return list(closed({
      threadId: oneOfIds(o.threadIds),
      evidence: {
        description: 'Links, diffs, test results, or output files that prove the work is done (1 to 3 items).',
        ...list(evidenceItem, L.resolveEvidenceMaxItems),
      },
    }, ['threadId', 'evidence']), L.resolveThreadMaxItems);
  },
  /** Coordinator-only. Renames open non-main threads (`threadIds` at most threadTargetsMaxItems). The contract refuses a repeated threadId. */
  retitleThread(o: { threadIds: NonEmptyIds }): ResultSchemaJson {
    checkThreadTargets(o.threadIds);
    return list(closed({ threadId: oneOfIds(o.threadIds), title: text(L.threadTitleMaxLength) },
      ['threadId', 'title']), L.retitleThreadMaxItems);
  },
  /** Coordinator-only. Changes the provider of open non-main threads (`threadIds` at most threadTargetsMaxItems, `providers` at most PROVIDER_ENUM_MAX). The contract refuses a repeated threadId. */
  retargetThread(o: { threadIds: NonEmptyIds; providers: NonEmptyIds }): ResultSchemaJson {
    checkThreadTargets(o.threadIds);
    checkProviderTargets(o.providers);
    return list(closed({
      threadId: oneOfIds(o.threadIds),
      provider: oneOfIds(o.providers),
      reason: text(L.threadReasonMaxLength),
    }, ['threadId', 'provider', 'reason']), L.retargetThreadMaxItems);
  },
  /**
   * Human (owner) input messages of the Turn's own thread. `messageRefs` are at most reactTargetsMaxItems refs offered by
   * the Host. The contract refuses a non-RGI emoji (`invalid-emoji`) and a repeated (messageRef, emoji) pair
   * (`duplicate-reaction`).
   */
  react(o: { messageRefs: NonEmptyIds }): ResultSchemaJson {
    if (o.messageRefs.length > L.reactTargetsMaxItems) {
      throw new BotTurnOutcomeSchemaError('not-subset', `react targets are at most ${L.reactTargetsMaxItems}`);
    }
    return list(closed({ messageRef: oneOfIds(o.messageRefs), emoji: text(L.reactEmojiMaxLength) },
      ['messageRef', 'emoji']), L.reactMaxItems);
  },
  /** A short note the Host shows on the thread when it has no structural status reason. It never sets the status. */
  statusNote(): ResultSchemaJson {
    return text(L.statusNoteMaxLength);
  },
  askUser(): ResultSchemaJson {
    const question = text(L.askUserQuestionMaxLength);
    const option = closed({
      id: text(L.askUserOptionIdMaxLength),
      label: text(L.askUserOptionLabelMaxLength),
      consequence: text(L.askUserOptionConsequenceMaxLength),
    }, ['id', 'label']);
    return { oneOf: [
      closed({ question, answerKind: { const: 'text' } }, ['question', 'answerKind']),
      closed({
        question,
        answerKind: { const: 'single_choice' },
        options: { type: 'array', minItems: 2, maxItems: L.askUserOptionsMaxItems, items: option },
        recommended: text(L.askUserOptionIdMaxLength),
        undoable: {
          type: 'boolean',
          description: 'True only if the owner can reverse the choice after it takes effect; false if irreversible or externally visible.',
        },
        expires: {
          description: 'Optional auto-answer deadline. Set only when a safe, sensible default option exists if the owner does not reply in time.',
          ...closed({
            minutes: {
              ...integer(L.askUserExpiresMinMinutes, L.askUserExpiresMaxMinutes),
              description: 'Minutes until auto-answering with default (integer 5 to 10080).',
            },
            default: {
              ...text(L.askUserOptionIdMaxLength),
              description: 'Option id from options[] chosen automatically when minutes elapse with no owner answer.',
            },
          }, ['minutes', 'default']),
        },
      }, ['question', 'answerKind', 'options', 'recommended', 'undoable']),
    ] };
  },
  /** One branch per Host action; each draft needs a finite bound of at most confirmableDraftMaxBytes. */
  confirmableAction(o: { actions: readonly [{ action: string; draft: ResultSchemaJson }, ...{ action: string; draft: ResultSchemaJson }[]] }): ResultSchemaJson {
    for (const { action, draft } of o.actions) {
      const bound = resultOutcomeMaxBytes(draft);
      if (bound === null || bound > L.confirmableDraftMaxBytes) {
        throw new BotTurnOutcomeSchemaError('draft-over-budget', `draft for ${action} is ${bound ?? 'unbounded'}; cap ${L.confirmableDraftMaxBytes}`);
      }
    }
    const branches = o.actions.map(({ action, draft }) =>
      closed({ action: { const: action }, summary: text(L.confirmableSummaryMaxLength), draft }, ['action', 'summary', 'draft']));
    return list(branches.length === 1 ? branches[0]! : { oneOf: branches }, L.confirmableActionMaxItems);
  },
  /** Bot proposal for a standing auto-confirm rule on a Host confirmable action; only the owner can add it. */
  proposeRule(o: { actions: NonEmptyIds }): ResultSchemaJson {
    return {
      description: 'Propose a standing rule so future instances of this confirmable action auto-confirm without asking. Propose only after the owner confirmed the same action at least twice.',
      ...closed({ action: oneOfIds(o.actions), reason: text(L.proposeRuleReasonMaxLength) }, ['action', 'reason']),
    };
  },
  /** `targets` only for a Main Bot: the Bot itself first, then team Bots. Omitted means the Bot itself. */
  createRoutine(o: { localIds: NonEmptyIds; timeZones: NonEmptyIds; targets?: NonEmptyIds }): ResultSchemaJson {
    return list(closed({
      localId: oneOfIds(o.localIds), schedule: schedule(o.timeZones), prompt: text(L.routinePromptMaxLength),
      ...(o.targets ? { target: oneOfIds(o.targets) } : {}),
    }, ['localId', 'schedule', 'prompt']), L.createRoutineMaxItems);
  },
  /** The contract refuses an item with neither schedule nor prompt. */
  updateRoutine(o: { routineIds: NonEmptyIds; timeZones: NonEmptyIds }): ResultSchemaJson {
    return list(closed({ routineId: oneOfIds(o.routineIds), schedule: schedule(o.timeZones), prompt: text(L.routinePromptMaxLength) },
      ['routineId']), L.updateRoutineMaxItems);
  },
  /** The contract refuses a repeated routineId. */
  cancelRoutine(o: { routineIds: NonEmptyIds }): ResultSchemaJson {
    return list(closed({ routineId: oneOfIds(o.routineIds) }, ['routineId']), L.cancelRoutineMaxItems);
  },
  teamNote(): ResultSchemaJson {
    return closed({ text: text(L.teamNoteMaxLength) }, ['text']);
  },
};

export type BotTurnOutcomeKind =
  | 'continue_thread' | 'ask_user' | 'confirmable_action' | 'propose_rule' | 'create_routine' | 'update_routine' | 'cancel_routine'
  | 'team_note'
  | 'open_thread' | 'message_thread' | 'forward_to_thread' | 'resolve_thread' | 'retitle_thread' | 'retarget_thread'
  | 'react' | 'status_note';

/**
 * Host composition: pick fragments, freeze the result in the offer. Refuses a
 * schema outside the K7 subset ('not-subset'), a schema above
 * RESULT_SCHEMA_MAX_BYTES ('schema-over-budget'), or one whose largest
 * instance could exceed RESULT_OUTCOME_MAX_BYTES ('over-budget').
 *
 * On 'schema-over-budget' the Host blocks the turn with a visible reason or
 * runs its defined batch selection. It never drops authorized ids from an
 * enum silently.
 */
export function composeBotTurnOutcomeSchema(
  fragments: BotTurnOutcomeFragments,
  required: readonly BotTurnOutcomeKind[] = [],
): ResultSchemaJson {
  const schema: ResultSchemaJson = {
    type: 'object', additionalProperties: false,
    description: `${CONTRACT}: actions for the Host. Omit a field for no action of that kind; {} means no actions.`,
    ...(required.length ? { required: [...required] } : {}),
    properties: fragments,
  };
  const admitted = checkResultSchema(schema);
  if (!admitted.ok && admitted.reason === 'over-cap') {
    throw new BotTurnOutcomeSchemaError('schema-over-budget', `schema is ${admitted.bytes} bytes; cap ${RESULT_SCHEMA_MAX_BYTES}`);
  }
  if (!admitted.ok) throw new BotTurnOutcomeSchemaError('not-subset', JSON.stringify(admitted.mismatches));
  const bound = resultOutcomeMaxBytes(admitted.canonical);
  if (bound === null || bound > RESULT_OUTCOME_MAX_BYTES) {
    throw new BotTurnOutcomeSchemaError('over-budget', `largest outcome is ${bound ?? 'unbounded'} bytes; cap ${RESULT_OUTCOME_MAX_BYTES}`);
  }
  return admitted.canonical;
}

export type BotTurnOutcomeFragments = Partial<Readonly<Record<BotTurnOutcomeKind, ResultSchemaJson>>>;

export interface ContinueThreadAction { readonly request: string }
export interface OpenThreadAction { readonly localId: string; readonly title: string; readonly request: string; readonly provider: string; readonly reason: string }
export interface MessageThreadAction { readonly threadId: string; readonly text: string }
export interface ForwardToThreadAction { readonly messageRef: string; readonly threadId: string; readonly note?: string }
export interface ResolveThreadEvidence { readonly kind: ResolveEvidenceKind; readonly ref: string; readonly note?: string }
export interface ResolveThreadAction { readonly threadId: string; readonly evidence: readonly ResolveThreadEvidence[] }
export interface RetitleThreadAction { readonly threadId: string; readonly title: string }
export interface RetargetThreadAction { readonly threadId: string; readonly provider: string; readonly reason: string }
export interface ReactAction { readonly messageRef: string; readonly emoji: string }
export interface AskUserExpiry { readonly minutes: number; readonly default: string }
export interface AskUserOption { readonly id: string; readonly label: string; readonly consequence?: string }
export type AskUserAction =
  | { readonly question: string; readonly answerKind: 'text' }
  | { readonly question: string; readonly answerKind: 'single_choice';
      readonly options: readonly AskUserOption[]; readonly recommended: string; readonly undoable: boolean; readonly expires?: AskUserExpiry };
export interface ConfirmableAction<Draft = unknown> { readonly action: string; readonly summary: string; readonly draft: Draft }
export interface ProposeRuleAction { readonly action: string; readonly reason: string }
/**
 * No day field: every day. daysOfWeek and dayOfMonth never appear together;
 * month needs dayOfMonth. The bot-turn-outcome.v4 contract enforces this, so
 * an outcome that ResultContract.admit took has this type.
 */
export type RoutineScheduleFields =
  | { readonly minute: number; readonly hour: number; readonly tz: string }
  | { readonly minute: number; readonly hour: number; readonly daysOfWeek: readonly RoutineDayOfWeek[]; readonly tz: string }
  | { readonly minute: number; readonly hour: number; readonly dayOfMonth: number; readonly month?: number; readonly tz: string };
export interface CreateRoutineAction { readonly localId: string; readonly schedule: RoutineScheduleFields; readonly prompt: string; readonly target?: string }
export interface UpdateRoutineAction { readonly routineId: string; readonly schedule?: RoutineScheduleFields; readonly prompt?: string }
export interface CancelRoutineAction { readonly routineId: string }
export interface TeamNoteAction { readonly text: string }

/** Shape of a document that passed a schema composed from these fragments. */
export interface BotTurnOutcome {
  readonly continue_thread?: ContinueThreadAction;
  readonly ask_user?: AskUserAction;
  readonly confirmable_action?: readonly ConfirmableAction[];
  readonly propose_rule?: ProposeRuleAction;
  readonly create_routine?: readonly CreateRoutineAction[];
  readonly update_routine?: readonly UpdateRoutineAction[];
  readonly cancel_routine?: readonly CancelRoutineAction[];
  readonly team_note?: TeamNoteAction;
  readonly open_thread?: readonly OpenThreadAction[];
  readonly message_thread?: readonly MessageThreadAction[];
  readonly forward_to_thread?: readonly ForwardToThreadAction[];
  readonly resolve_thread?: readonly ResolveThreadAction[];
  readonly retitle_thread?: readonly RetitleThreadAction[];
  readonly retarget_thread?: readonly RetargetThreadAction[];
  readonly react?: readonly ReactAction[];
  readonly status_note?: string;
}
