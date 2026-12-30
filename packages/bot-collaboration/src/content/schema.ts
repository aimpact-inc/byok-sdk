/**
 * The schema of the result of a turn.
 *
 * A runtime can show it as the definition of a tool, which stands before the whole history. So it is fixed
 * before the digest of the session is computed, and no id of a thread, a model or a message is in it: those
 * change, and stand in the message.
 */
import { PayloadError, ResultSchema, type ResultSchemaJson } from '@byok-sdk/wire';
import { BOT_TURN_OUTCOME_LIMITS as LIMITS } from '@byok-sdk/wire/internal';
import type { OutcomeOffer } from './outcome.js';

/** An action that a Bot can propose and never carry out itself. */
export interface Proposable {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the draft. The registry of the Host has checked that it is one of an object. */
  readonly inputSchema: string;
  /** It works with an account, which the Bot names. */
  readonly hasAccount: boolean;
  /** The owner may allow it for good. */
  readonly isRepeatable: boolean;
}

/** Nobody can make an offer of this. The message is for the owner. */
export class OfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OfferError';
  }
}

export const CONFIRM = 'confirmable_action';
export const RULE = 'propose_rule';
/** It is a field of every result and asks for nothing, so no offer takes it away. */
const NOTE = 'status_note';

/** The characters of an id of a thread, a routine, a model or an account. */
const ID_MAX_CHARS = 160;
/** Of a name that a Bot gives to something new, to use it in the same result. */
const LOCAL_ID_MAX_CHARS = 24;
/** Of the number of a message in its turn. */
const MESSAGE_REF_MAX_CHARS = 4;
const TIME_ZONE_MAX_CHARS = 64;

type Fields = Readonly<Record<string, ResultSchemaJson>>;

const text = (maxLength: number): ResultSchemaJson => ({ type: 'string', minLength: 1, maxLength });
const integer = (minimum: number, maximum: number): ResultSchemaJson => ({ type: 'integer', minimum, maximum });
const upTo = (maxItems: number, items: ResultSchemaJson): ResultSchemaJson => ({ type: 'array', minItems: 1, maxItems, items });
const closed = (required: Fields, optional: Fields = {}): ResultSchemaJson =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(required), properties: { ...required, ...optional } });

/** @throws {OfferError} when the policy names an action that there is not, or the schema is too large. */
export function outcomeSchema(role: 'main' | 'worker', actions: readonly Proposable[], policy: OutcomeOffer | null): ResultSchemaJson {
  const zones = policy?.timeZones ?? null;
  const own = role === 'main' ? mainFields(zones) : { ...workerFields(), ...proposals(actions) };
  const names = policy?.actions ?? null;
  const known = new Set([...Object.keys(mainFields(null)), ...Object.keys(workerFields()), CONFIRM, RULE]);
  known.delete(NOTE);
  const unknown = names?.find(name => !known.has(name));
  if (unknown !== undefined) throw new OfferError(`invalid outcome offer: unknown turn action ${unknown}`);
  return admitted({
    type: 'object',
    additionalProperties: false,
    description: 'Requests to the Host. Leave out what you do not request.',
    properties: Object.fromEntries(Object.entries(own).filter(([name]) => names === null || name === NOTE || names.includes(name))),
  });
}

/** @throws {OfferError} when the wire does not take this schema. */
export function admitted(schema: unknown): ResultSchemaJson {
  try {
    return new ResultSchema(schema).json;
  } catch (error) {
    if (error instanceof PayloadError) throw new OfferError(`invalid ${error.message}`);
    throw error;
  }
}

function mainFields(zones: readonly string[] | null): Fields {
  const id = text(ID_MAX_CHARS);
  const title = text(LIMITS.threadTitleMaxLength);
  const reason = text(LIMITS.threadReasonMaxLength);
  const localId = text(LOCAL_ID_MAX_CHARS);
  const prompt = text(LIMITS.routinePromptMaxLength);
  return {
    ask_user: askUser(),
    open_thread: upTo(LIMITS.openThreadMaxItems, closed({ localId, title, request: text(LIMITS.threadRequestMaxLength), provider: id, reason })),
    message_thread: upTo(LIMITS.messageThreadMaxItems, closed({ threadId: id, text: text(LIMITS.messageThreadTextMaxLength) })),
    forward_to_thread: upTo(LIMITS.forwardToThreadMaxItems, closed(
      { messageRef: text(MESSAGE_REF_MAX_CHARS), threadId: id }, { note: text(LIMITS.forwardNoteMaxLength) },
    )),
    react: react(),
    retitle_thread: upTo(LIMITS.retitleThreadMaxItems, closed({ threadId: id, title })),
    retarget_thread: upTo(LIMITS.retargetThreadMaxItems, closed({ threadId: id, provider: id, reason })),
    create_routine: upTo(LIMITS.createRoutineMaxItems, closed({ localId, schedule: schedule(zones), prompt })),
    update_routine: upTo(LIMITS.updateRoutineMaxItems, closed({ routineId: id }, { schedule: schedule(zones), prompt })),
    cancel_routine: upTo(LIMITS.cancelRoutineMaxItems, closed({ routineId: id })),
    [NOTE]: text(LIMITS.statusNoteMaxLength),
  };
}

function workerFields(): Fields {
  return {
    continue_thread: closed({ request: text(LIMITS.continueThreadRequestMaxLength) }),
    ask_user: askUser(),
    react: react(),
    [NOTE]: text(LIMITS.statusNoteMaxLength),
  };
}

/** Every action has a branch of its own, because each has its own draft. */
function proposals(actions: readonly Proposable[]): Fields {
  const about = (action: Proposable): Fields =>
    ({ action: { const: action.name }, ...(action.hasAccount ? { account: text(ID_MAX_CHARS) } : {}) });
  const drafts = actions.map((action): ResultSchemaJson => ({
    description: action.description,
    ...closed({
      ...about(action),
      summary: text(LIMITS.confirmableSummaryMaxLength),
      draft: JSON.parse(action.inputSchema) as ResultSchemaJson,
    }),
  }));
  const rules = actions.filter(action => action.isRepeatable)
    .map(action => closed({ ...about(action), reason: text(LIMITS.proposeRuleReasonMaxLength) }));
  return {
    ...(drafts.length === 0 ? {} : { [CONFIRM]: upTo(LIMITS.confirmableActionMaxItems, { oneOf: drafts }) }),
    ...(rules.length === 0 ? {} : { [RULE]: { oneOf: rules } }),
  };
}

function react(): ResultSchemaJson {
  return upTo(LIMITS.reactMaxItems, closed({ messageRef: text(MESSAGE_REF_MAX_CHARS), emoji: text(LIMITS.reactEmojiMaxLength) }));
}

/** The fields only. The contract of the result knows what fits together. */
function schedule(zones: readonly string[] | null): ResultSchemaJson {
  return closed(
    { minute: integer(0, 59), hour: integer(0, 23), tz: zones === null ? text(TIME_ZONE_MAX_CHARS) : { enum: [...zones].sort() } },
    {
      daysOfWeek: upTo(7, { enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] }),
      dayOfMonth: integer(1, 31),
      month: integer(1, 12),
    },
  );
}

function askUser(): ResultSchemaJson {
  const question = text(LIMITS.askUserQuestionMaxLength);
  const optionId = text(LIMITS.askUserOptionIdMaxLength);
  const option = closed(
    { id: optionId, label: text(LIMITS.askUserOptionLabelMaxLength) }, { consequence: text(LIMITS.askUserOptionConsequenceMaxLength) },
  );
  const minutes = integer(LIMITS.askUserExpiresMinMinutes, LIMITS.askUserExpiresMaxMinutes);
  return {
    oneOf: [
      closed({ question, answerKind: { const: 'text' } }),
      closed({
        question,
        answerKind: { const: 'single_choice' },
        options: { type: 'array', minItems: 2, maxItems: LIMITS.askUserOptionsMaxItems, items: option },
        recommended: optionId,
        undoable: { type: 'boolean' },
      }, { expires: closed({ minutes, default: optionId }) }),
    ],
  };
}
