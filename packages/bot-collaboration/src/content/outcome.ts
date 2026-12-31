/** What a product allows in one turn. It is applied once, before the digest of the session and the offer are made. */
import { BotTurnOutcomeSchemaError, type ResultSchemaJson } from '@byok-sdk/wire';
import { botTurnOutcomeFragments, checkRoutineSchedule } from '@byok-sdk/wire/internal';
import { CONFIRM, OfferError, type Proposable, RULE, admitted } from './schema.js';

/** The most values that can replace the values of one field of a draft. */
export const DRAFT_CHOICE_VALUES_MAX = 16;
const DRAFT_CHOICE_MAX_LENGTH = 64;
const CONFIRMABLE_MAX = 16;
const TIME_ZONES_MAX = 8;

/**
 * The values that a Bot can choose now, by the name of the action and then the field of its draft. They replace
 * the `enum` of the field, or that of its items. Only a list that may be empty can get no values.
 */
export type DraftChoices = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

/**
 * Restrictions of one turn. The Host still owns the schemas and time limits of the actions. A list can take
 * something away and never adds what the role or the place does not have. The order of a list does not matter.
 */
export interface OutcomeOffer {
  /** Names of the contract of the result, for example `ask_user`. `null` keeps all of the role. `status_note` is none. */
  readonly actions: readonly string[] | null;
  /** The IANA time zones of routines, 1 to 8. */
  readonly timeZones: readonly string[];
  /** Of the actions of the opening. `null` keeps all, and an empty list none. */
  readonly confirmable: readonly string[] | null;
  readonly draftChoices: DraftChoices;
}

/** Takes nothing away, except that routines have two time zones. */
export const DEFAULT_OUTCOME_OFFER: OutcomeOffer = Object.freeze({
  actions: null,
  timeZones: Object.freeze(['UTC', 'America/New_York']),
  confirmable: null,
  draftChoices: Object.freeze({}),
});

const invalid = (message: string): OfferError => new OfferError(`invalid outcome offer: ${message}`);
const areDistinct = (values: readonly string[]): boolean => !values.includes('') && new Set(values).size === values.length;

/**
 * The actions that a turn of this role can propose under the policy, with the drafts that it can make.
 *
 * @throws {OfferError} for a policy that does not fit.
 */
export function narrow(role: 'main' | 'worker', available: readonly Proposable[], policy: OutcomeOffer): readonly Proposable[] {
  const { actions: names, timeZones, confirmable, draftChoices } = policy;
  if (names !== null && !areDistinct(names)) throw invalid('action names must be nonempty and distinct');
  if (timeZones.length < 1 || timeZones.length > TIME_ZONES_MAX || !areDistinct(timeZones)) throw invalid('expected 1 to 8 distinct time zones');
  for (const tz of timeZones) {
    const check = checkRoutineSchedule({ minute: 0, hour: 0, tz });
    if (!check.ok) throw invalid(check.message);
  }
  if (confirmable !== null) {
    if (confirmable.length > CONFIRMABLE_MAX || !areDistinct(confirmable)) throw invalid('expected at most 16 distinct confirmable actions');
    const missing = confirmable.find(name => !available.some(action => action.name === name));
    if (missing !== undefined) throw invalid(`no registered branch for ${missing} in this opening`);
  }
  // The choices are the same for all turns of a Bot. Only a turn that can make a draft has to fit them.
  const offers = (name: string): boolean => role === 'worker' && (names === null || names.includes(name));
  if (!offers(CONFIRM) && !offers(RULE)) return [];
  const actions = available.filter(({ name }) => confirmable === null || confirmable.includes(name));
  const wrong = actions.find(({ name }, index) => name === '' || name === RULE || index >= CONFIRMABLE_MAX
    || actions.findIndex(action => action.name === name) !== index);
  if (wrong !== undefined) throw invalid(`invalid confirmable branch ${wrong.name}`);
  if (!offers(CONFIRM)) return actions;
  const drafts = actions.map(action => ({ ...action, inputSchema: draft(action, Object.hasOwn(draftChoices, action.name) ? draftChoices[action.name] ?? {} : {}) }));
  const unused = Object.keys(draftChoices).find(name => !actions.some(action => action.name === name));
  if (unused !== undefined) throw invalid(`no offered draft for ${unused}`);
  return drafts;
}

function draft(action: Proposable, choices: Readonly<Record<string, readonly string[]>>): string {
  const schema = JSON.parse(action.inputSchema) as ResultSchemaJson;
  const properties: Record<string, ResultSchemaJson> = { ...schema.properties };
  for (const [name, values] of Object.entries(choices)) {
    const chosen = values.length <= DRAFT_CHOICE_VALUES_MAX && areDistinct(values) && values.every(value => value.length <= DRAFT_CHOICE_MAX_LENGTH)
      && Object.hasOwn(properties, name) ? choose(properties[name] ?? {}, values) : null;
    if (chosen === null) throw invalid(`invalid draft choices for ${action.name}.${name}`);
    properties[name] = chosen;
  }
  return JSON.stringify(bounded(action.name, schema.properties === undefined ? schema : { ...schema, properties }));
}

/**
 * Whether a turn can offer this action. With one that it cannot offer, no turn of the Bot starts, so check the actions of
 * others before the Host opens.
 *
 * @param inputSchema As in the definition of the action.
 * @throws {OfferError} for a schema that the wire does not take, and for a draft that could be too long.
 */
export function checkDraft(action: string, inputSchema: string): void {
  bounded(action, JSON.parse(inputSchema));
}

function bounded(action: string, schema: unknown): ResultSchemaJson {
  const known = admitted(schema);
  try {
    // The wire owns the rule for how long a draft can be.
    botTurnOutcomeFragments.confirmableAction({ actions: [{ action, draft: known }] });
  } catch (error) {
    if (error instanceof BotTurnOutcomeSchemaError) throw invalid(error.message);
    throw error;
  }
  return known;
}

/** The field with these values in an order that does not depend on the caller, or `null` when it does not take them. */
function choose(field: ResultSchemaJson, chosen: readonly string[]): ResultSchemaJson | null {
  const values = [...chosen].sort();
  if (isStringEnum(field) && values.length > 0) return { ...field, enum: values };
  const { items } = field;
  if (field.type !== 'array' || items === undefined || !isStringEnum(items)) return null;
  if (values.length > 0) return { ...field, items: { ...items, enum: values } };
  if ((field.minItems ?? 0) !== 0) return null;
  // An `enum` cannot be empty.
  const { enum: _enum, ...rest } = items;
  return { ...field, maxItems: 0, items: { ...rest, type: 'string' } };
}

function isStringEnum(schema: ResultSchemaJson): boolean {
  return (schema.type === undefined || schema.type === 'string') && schema.enum !== undefined && schema.enum.length > 0
    && schema.enum.every(value => typeof value === 'string');
}
