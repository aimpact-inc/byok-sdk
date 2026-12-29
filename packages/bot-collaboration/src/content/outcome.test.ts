import { describe, expect, it } from 'vitest';
import { envelope, mail, offerOf, opening, ownerTurn, said } from './__tests__/fixtures.js';
import {
  DEFAULT_OUTCOME_OFFER, type FrozenOpening, OfferError, type OutcomeOffer, type Proposable, type Role, freezeOpening, openingDigest, readAnswer,
} from './index.js';

const draft = {
  type: 'object',
  additionalProperties: false,
  required: ['model', 'tools', 'skills', 'mode'],
  properties: {
    model: { type: 'string', enum: ['default'] },
    tools: { type: 'array', maxItems: 2, items: { type: 'string', enum: ['_'] } },
    skills: { type: 'array', minItems: 1, maxItems: 2, items: { enum: ['a'] } },
    mode: { enum: ['auto', 'observe'] },
    name: { type: 'string', maxLength: 80 },
  },
};
const catalogAction = (name: string, inputSchema: object = draft): Proposable => ({ ...mail, name, hasAccount: false, inputSchema: JSON.stringify(inputSchema) });
const catalog = [catalogAction('create_bot'), catalogAction('other')];
const freeze = (policy: Partial<OutcomeOffer>, actions = catalog, role: Role = 'worker') =>
  freezeOpening({ ...opening, role, actions }, { ...DEFAULT_OUTCOME_OFFER, ...policy });

function accepts(frozen: FrozenOpening, document: unknown): boolean {
  const offer = offerOf(frozen);
  try {
    readAnswer(ownerTurn(said('one')), offer, document);
    return true;
  } catch {
    return false;
  }
}

describe('the choices of a draft', () => {
  const choices = { create_bot: { model: ['m'], tools: [], skills: ['b', 'c'] } };
  const chosen = freeze({ confirmable: ['create_bot'], draftChoices: choices });
  const create = (action: string, change: object = {}) =>
    ({ confirmable_action: [{ action, summary: 'create', draft: { model: 'm', tools: [], skills: ['c', 'b'], mode: 'auto', ...change } }] });

  it('replace the values of one field, and of the items of a list', () => {
    expect(accepts(chosen, create('create_bot'))).toBe(true);
    for (const change of [{ model: 'default' }, { tools: ['_'] }, { skills: ['a'] }, { mode: 'other' }]) {
      expect(accepts(chosen, create('create_bot', change))).toBe(false);
    }
    expect(accepts(chosen, create('other'))).toBe(false);
  });

  it('are a part of the digest', () => {
    expect(openingDigest(chosen, envelope)).not.toBe(openingDigest(freeze({ confirmable: ['create_bot'] }), envelope));
    expect(openingDigest(chosen, envelope)).toBe(openingDigest(freeze({ confirmable: ['create_bot'], draftChoices: choices }), envelope));
  });

  it('and the time zones have no order in the digest', () => {
    const digest = (skills: string[], timeZones: string[]) => openingDigest(freeze({ timeZones, draftChoices: { create_bot: { skills } } }), envelope);
    expect(digest(['b', 'c'], ['UTC', 'Asia/Tokyo'])).toBe(digest(['c', 'b'], ['Asia/Tokyo', 'UTC']));
    const zones = (timeZones: string[]) => openingDigest(freeze({ timeZones }, catalog, 'main'), envelope);
    expect(zones(['UTC', 'Asia/Tokyo'])).toBe(zones(['Asia/Tokyo', 'UTC']));
    expect(zones(['UTC', 'Asia/Tokyo'])).not.toBe(zones(['UTC']));
  });

  it('do not have to fit a turn that makes no draft', () => {
    const empty = { draftChoices: { create_bot: { model: [] } } };
    expect(() => freeze(empty)).toThrow(OfferError);
    const main = freeze(empty, catalog, 'main');
    expect(accepts(main, { status_note: 'working' })).toBe(true);
    expect(accepts(main, { confirmable_action: [{ action: 'create_bot', summary: 'x', draft: {} }] })).toBe(false);
  });
});

it('an empty list of actions takes the rules away too', () => {
  expect(accepts(freeze({ confirmable: [] }), { propose_rule: { action: 'create_bot', reason: 'always' } })).toBe(false);
});

it('a turn that can only propose rules has no drafts, however large they are', () => {
  const frozen = freeze({ actions: ['propose_rule'], confirmable: ['create_bot'] }, [catalogAction('create_bot', { type: 'object' })]);
  expect(accepts(frozen, { propose_rule: { action: 'create_bot', reason: 'always' } })).toBe(true);
  expect(accepts(frozen, { confirmable_action: [{ action: 'create_bot', summary: 'x', draft: {} }] })).toBe(false);
});

it('the policy cannot add what the role does not have', () => {
  const policy = { actions: ['create_routine', 'update_routine', 'continue_thread'], timeZones: ['Asia/Hong_Kong'] };
  for (const role of ['main', 'worker'] as const) {
    const frozen = freeze(policy, catalog, role);
    for (const tz of ['Asia/Hong_Kong', 'UTC']) {
      const schedule = { minute: 0, hour: 9, tz };
      const isOffered = role === 'main' && tz === 'Asia/Hong_Kong';
      expect(accepts(frozen, { create_routine: [{ localId: 'r', prompt: 'run', schedule }] })).toBe(isOffered);
      expect(accepts(frozen, { update_routine: [{ routineId: 'r', schedule }] })).toBe(isOffered);
    }
    expect(accepts(frozen, { continue_thread: { request: 'again' } })).toBe(role === 'worker');
    expect(accepts(frozen, { ask_user: { question: 'ok?', answerKind: 'text' } })).toBe(false);
    expect(accepts(frozen, { status_note: 'busy' })).toBe(true);
  }
});

describe('a policy is refused', () => {
  const values = (count: number) => Array.from({ length: count }, (_, index) => `m${index}`);
  const choose = (action: string, property: string, of: readonly string[]) => ({ draftChoices: { [action]: { [property]: of } } });
  const nineZones = ['UTC', 'Asia/Hong_Kong', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'America/New_York'];

  it.each<[string, Partial<OutcomeOffer>]>([
    ['for an action that is not there', choose('absent', 'model', values(1))],
    ['for a field without values', choose('create_bot', 'name', values(1))],
    ['for a field that is not there', choose('create_bot', 'toString', values(1))],
    ['for a choice of nothing', choose('create_bot', 'model', [])],
    ['for an empty list that needs a value', choose('create_bot', 'skills', [])],
    ['for too many values', choose('create_bot', 'model', values(17))],
    ['for one value twice', choose('create_bot', 'model', ['x', 'x'])],
    ['for an empty value', choose('create_bot', 'model', [''])],
    ['for a value of 66 units', choose('create_bot', 'model', ['😀'.repeat(33)])],
    ['for an action that is not registered', { confirmable: ['not-registered'] }],
    ['for an unknown name', { actions: ['unknown'] }],
    ['for the note, which is no action', { actions: ['status_note'] }],
    ['for one name twice', { actions: ['ask_user', 'ask_user'] }],
    ['without a time zone', { timeZones: [] }],
    ['for a time zone that is not there', { timeZones: ['bad/zone'] }],
    ['for one time zone twice', { timeZones: ['UTC', 'UTC'] }],
    ['for nine time zones', { timeZones: nineZones }],
  ])('%s', (_, policy) => {
    expect(() => freeze(policy)).toThrow(OfferError);
  });

  it('for more than 16 actions, and for a draft without an end', () => {
    expect(() => freeze(choose('create_bot', 'model', values(16)))).not.toThrow();
    const many = Array.from({ length: 17 }, (_, index) => catalogAction(`choice-${index}`));
    expect(() => freeze({}, many.slice(1))).not.toThrow();
    expect(() => freeze({}, many)).toThrow(OfferError);
    const text = (more: object) => [catalogAction('create_bot', { type: 'object', additionalProperties: false, properties: { text: { type: 'string', ...more } } })];
    expect(() => freeze({}, text({ maxLength: 2000 }))).not.toThrow();
    expect(() => freeze({}, text({ maxLength: 3000 }))).toThrow(OfferError);
    expect(() => freeze({}, text({}))).toThrow(OfferError);
  });
});
