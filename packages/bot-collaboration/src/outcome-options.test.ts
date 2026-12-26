import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import * as protocol from '@byok-sdk/wire';
import { type LedgerState, project } from '@byok-sdk/host';
import { type ExecutionServer, HostLedger } from '@byok-sdk/host/node';
import { canonical, hash } from '@byok-sdk/kernel';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { addTurn, stateOf, type CollaborationState } from './model';
import { CONFIRMABLE_MAX, DEFAULT_CONFIRMABLE, DRAFT_CHOICE_MAX_LENGTH, DRAFT_CHOICE_VALUES_MAX, outcomeOffer, outcomeSchema, TIME_ZONES_MAX, type DraftChoices, type OutcomeOffer } from './schema';
import { BotCollaboration, type BotOptions } from './host';
import { claimCardRuns, writeLedger } from './commit';
import { findHostUnknownCards, type HostFlushContext } from './host-flush';
import { CARD_APPROVAL_START_MS, endCardRun } from './rules/cards';
import { allowStoredStandingRule, confirmableActionDigest, NO_ACCOUNT_TARGET, revokeStoredStandingRule } from './rules/standing-rules';
import { seedCollaboration, VECTOR_NOW } from './commit-vectors.test-support';
import { botLedgerOptions } from './compaction';
import { routineViews } from './routines.test-support';
import { promptActions } from './rules/schema';
import { mainThreadId, addMainThread } from './rules/threads';

/** #881: the Host's outcome offer narrows the frozen schema of new Turns. */
type Schema = protocol.ResultSchema;
const keys = (schema: Schema) => Object.keys(schema.properties ?? {});
const schedule = (schema: Schema, action: string) => schema.properties![action]!.items!.properties!.schedule!;
const zones = (schema: Schema, action: string) => schedule(schema, action).properties!.tz!.enum;
/** A local team state whose Main Bot has one coordinator `main` Turn `t1` and one executor `owner` thread Turn `exec`. */
function ownerState(withPeer = false): { state: CollaborationState; turn: ReturnType<typeof addTurn>; exec: ReturnType<typeof addTurn> } {
  const state = stateOf({});
  state.team.bots.main = { id: 'main', name: 'Captain', role: 'Coordinator', persona: '', model: 'default', mainBot: true, archived: false,
    revision: '1', readyRevision: '1', execution: template('device') }; addMainThread(state, 'main', 0);
  if (withPeer) {
    state.team.bots.helper = { id: 'helper', name: 'Helper', role: 'Worker', persona: '', model: 'default', mainBot: false, archived: false,
      revision: '1', readyRevision: '1', execution: template('device', 'helper') }; addMainThread(state, 'helper', 0);
  }
  state.threads.work = { id: 'work', botId: 'main', title: 'Work', origin: 'owner', state: 'open', createdAt: 1, lastTurnOrdinal: 0 };
  const turn = addTurn(state, { id: 't1', root: 't1', source: 'user', request: 'Work', botId: 'main', threadId: mainThreadId('main'), authority: 'owner' });
  const exec = addTurn(state, { id: 'exec', root: 'exec', source: 'user', request: 'Run', botId: 'main', threadId: 'work', authority: 'owner' });
  return { state, turn, exec };
}
const DRAFT: Schema = { type: 'object', additionalProperties: false, required: ['symbol'], properties: { symbol: { type: 'string', minLength: 1, maxLength: 12 } } };

it('keeps the default schema byte for byte without an offer or with an empty one', () => {
  const { state, turn } = ownerState();
  expect(canonical(outcomeSchema('main', state, turn, ['default'], [], outcomeOffer({})))).toBe(canonical(outcomeSchema('main', state, turn)));
  expect(canonical(outcomeSchema('main', state, turn, ['default'], [], outcomeOffer({ actions: {} })))).toBe(canonical(outcomeSchema('main', state, turn)));
});

it('offers only the allowed actions of each Turn kind, and the frozen schema refuses the others', () => {
  const { state, turn, exec } = ownerState(true);
  const offer = outcomeOffer({ actions: { turn: ['continue_thread', 'ask_user'], main: ['team_note'] } });
  const owner = outcomeSchema('main', state, turn, ['default'], [], offer);
  // A threaded Turn always has status_note (ADR-057 D6); it is not an action, so the offer does not narrow it.
  // Coordinator main Turn omits continue_thread.
  expect(keys(owner)).toEqual(['ask_user', 'status_note', 'team_note']);
  // A Bot Turn without owner authority gets only the `turn` list.
  expect(keys(outcomeSchema('main', state, { ...turn, authority: 'bot' }, ['default'], [], offer))).toEqual(['ask_user', 'status_note']);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema: owner }, { ask_user: { question: 'Why?', answerKind: 'text' } }).ok).toBe(true);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema: owner }, { continue_thread: { request: 'Loop' } }).ok).toBe(false);
  // An executor thread Turn offers continue_thread and omits Main Bot team actions.
  const executor = outcomeSchema('main', state, exec, ['default'], [], offer);
  expect(keys(executor)).toEqual(['continue_thread', 'ask_user', 'status_note']);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema: executor }, { continue_thread: { request: 'Continue' } }).ok).toBe(true);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema: executor }, { team_note: { text: 'No' } }).ok).toBe(false);
  // An empty list removes every action of that kind.
  expect(keys(outcomeSchema('main', state, turn, ['default'], [], outcomeOffer({ actions: { turn: [], main: [] } })))).toEqual(['status_note']);
});

it('refuses removed Bot management actions in Main Bot allowlists', () => {
  for (const removed of ['create_bot', 'update_bot', 'delete_bot']) {
    expect(() => outcomeOffer({ actions: { main: [removed as never] } })).toThrow(`Unknown Main Bot action: ${removed}`);
  }
});

it('offers the Host time zones in create_routine and update_routine', () => {
  const offer = outcomeOffer({ timeZones: ['Asia/Shanghai', 'Asia/Hong_Kong'] });
  const schema = outcomeSchema('main', stateOf({}), undefined, ['default'], routineViews('main', 1, 'report'), offer);
  for (const action of ['create_routine', 'update_routine']) expect(zones(schema, action), action).toEqual(['Asia/Shanghai', 'Asia/Hong_Kong']);
  const routine = (tz: string) => ({ create_routine: [{ localId: 'new_routine_1', schedule: { minute: 0, hour: 9, tz }, prompt: 'Brief' }] });
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema }, routine('Asia/Shanghai')).ok).toBe(true);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema }, routine('UTC')).ok).toBe(false);
});

it('offers the Host confirmable actions on executor threads, so the connector gets only those', () => {
  const { state, exec } = ownerState();
  const schema = outcomeSchema('main', state, exec, ['default'], [], outcomeOffer({ confirmable: [{ action: 'place_order', draft: DRAFT, runDeadlineMs: 60_000 }] }));
  const action = (name: string) => ({ confirmable_action: [{ action: name, summary: 'Buy', draft: { symbol: 'ACME' } }] });
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema }, action('place_order')).ok).toBe(true);
  expect(protocol.validateResultOutcome({ contract: protocol.BOT_TURN_OUTCOME_CONTRACT, schema }, action('send_message')).ok).toBe(false);  // The run deadline is Host policy: it never enters the frozen schema.
  expect(JSON.stringify(schema)).not.toContain('runDeadlineMs');
});

it('omits confirmable_action on executor threads when the Host offers no confirmable branches', () => {
  const { state, exec } = ownerState();
  const offer = outcomeOffer({ actions: { turn: ['ask_user', 'confirmable_action'] }, confirmable: [] });
  const schema = outcomeSchema('main', state, exec, ['default'], [], offer);
  expect(keys(schema)).toEqual(['ask_user', 'status_note']);
});

it.each<[string, OutcomeOffer, string]>([
  ['an unknown Turn action', { actions: { turn: ['unknown_action' as never] } }, 'Unknown Turn action: unknown_action'],
  ['a Main Bot action in the Turn list', { actions: { turn: ['team_note' as never] } }, 'Unknown Turn action: team_note'],
  ['a duplicate action', { actions: { main: ['team_note', 'team_note'] } }, 'Each Main Bot action must be distinct'],
  ['an invalid time zone', { timeZones: ['Mars/Olympus'] }, 'Invalid time zone Mars/Olympus'],
  ['no time zone', { timeZones: [] }, `An offer has 1 to ${TIME_ZONES_MAX} time zones`],
  ['too many time zones', { timeZones: ['UTC', 'Asia/Tokyo', 'Asia/Seoul', 'Asia/Shanghai', 'Asia/Singapore', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'America/Chicago'] },
    `An offer has 1 to ${TIME_ZONES_MAX} time zones`],
  ['a duplicate time zone', { timeZones: ['UTC', 'UTC'] }, 'Each time zone must be distinct'],
  ['too many confirmable actions', { confirmable: Array.from({ length: CONFIRMABLE_MAX + 1 }, (_, n) => ({ action: `a${n}`, draft: DRAFT, runDeadlineMs: 60_000 })) },
    `An offer has at most ${CONFIRMABLE_MAX} confirmable actions`],
  ['a duplicate confirmable action', { confirmable: [{ action: 'a', draft: DRAFT, runDeadlineMs: 60_000 }, { action: 'a', draft: DRAFT, runDeadlineMs: 60_000 }] }, 'Each confirmable action must be distinct'],
  ['an unbounded draft', { confirmable: [{ action: 'a', draft: { type: 'string' }, runDeadlineMs: 60_000 }] }, 'draft for a is unbounded'],
  ['no run deadline', { confirmable: [{ action: 'a', draft: DRAFT } as never] }, 'Confirmable action a needs runDeadlineMs from 1000 to 900000'],
  ['a run deadline under 1 s', { confirmable: [{ action: 'a', draft: DRAFT, runDeadlineMs: 999 }] }, 'Confirmable action a needs runDeadlineMs'],
  ['a run deadline over 15 min', { confirmable: [{ action: 'a', draft: DRAFT, runDeadlineMs: 900_001 }] }, 'Confirmable action a needs runDeadlineMs'],
])('refuses %s', (_name, offer, message) => {
  expect(() => outcomeOffer(offer)).toThrow(message);
});

const LONG_ZONES = ['America/Argentina/ComodRivadavia', 'America/North_Dakota/New_Salem', 'America/Argentina/Buenos_Aires',
  'America/Argentina/Rio_Gallegos', 'America/Indiana/Indianapolis', 'America/Kentucky/Louisville', 'America/North_Dakota/Beulah',
  'America/Argentina/Catamarca'];

it('keeps both bounds with eight long time zones at the eight-routine limit', () => {
  const offer = outcomeOffer({ timeZones: LONG_ZONES });
  const schema = outcomeSchema('main', stateOf({}), undefined, ['default'], routineViews('main', 8, 'report'), offer);
  expect(Buffer.byteLength(JSON.stringify(schema))).toBeLessThanOrEqual(protocol.RESULT_SCHEMA_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(schema)).toBeLessThanOrEqual(protocol.RESULT_OUTCOME_MAX_BYTES);
  expect(zones(schema, 'update_routine')).toEqual(offer.timeZones);
});

it('keeps both bounds with the most confirmable actions on executor and worst-case coordinator main schema', () => {
  const { state, turn, exec } = ownerState(true);
  const confirmable = Array.from({ length: CONFIRMABLE_MAX }, (_, n) => ({ action: `confirm_${n}`.padEnd(64, '_'), draft: DEFAULT_CONFIRMABLE[0].draft, runDeadlineMs: 60_000 }));
  const execSchema = outcomeSchema('main', state, exec, ['default'], [], outcomeOffer({ confirmable }));
  expect(Buffer.byteLength(JSON.stringify(execSchema))).toBeLessThanOrEqual(protocol.RESULT_SCHEMA_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(execSchema)).toBeLessThanOrEqual(protocol.RESULT_OUTCOME_MAX_BYTES);
  expect(execSchema.properties!.confirmable_action!.items!.oneOf).toHaveLength(CONFIRMABLE_MAX);

  // Coordinator `main` at 16 overview threads, 16 providers, 8 long time zones and 8 routines fits both bounds.
  for (let i = 0; i < 16; i++) state.threads[`t-${i}`] = { id: `t-${i}`, botId: 'main', title: `Thread ${i}`, origin: 'owner', state: 'open', createdAt: i + 10, lastTurnOrdinal: 0 };
  const providers = Array.from({ length: protocol.PROVIDER_ENUM_MAX }, (_, i) => `provider_${i}`);
  const mainSchema = outcomeSchema('main', state, turn, ['default'], routineViews('main', 8, 'report'), outcomeOffer({ timeZones: LONG_ZONES }), undefined, undefined, providers);
  expect(Buffer.byteLength(JSON.stringify(mainSchema))).toBeLessThanOrEqual(protocol.RESULT_SCHEMA_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(mainSchema)).toBeLessThanOrEqual(protocol.RESULT_OUTCOME_MAX_BYTES);
});

it('keeps schema and draft bounds at DRAFT_CHOICE_VALUES_MAX (16) for single-select and multi-select choices', () => {
  const { state, exec } = ownerState(true);
  const maxValues = (prefix: string) =>
    Array.from({ length: DRAFT_CHOICE_VALUES_MAX }, (_, n) => `${prefix}_${n}`.padEnd(DRAFT_CHOICE_MAX_LENGTH, 'x'));
  const multiDraft: Schema = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'role', 'persona', 'model', 'tools', 'skills', 'autonomy'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 40 },
      role: { type: 'string', minLength: 1, maxLength: 80 },
      persona: { type: 'string', minLength: 1, maxLength: 300 },
      model: { type: 'string', enum: ['default'] },
      tools: { type: 'array', maxItems: DRAFT_CHOICE_VALUES_MAX, items: { type: 'string', enum: ['default'] } },
      skills: { type: 'array', maxItems: DRAFT_CHOICE_VALUES_MAX, items: { type: 'string', enum: ['default'] } },
      autonomy: { type: 'string', enum: ['auto', 'observe'] },
    },
  };
  const multiChoices: DraftChoices = {
    create_bot: { model: maxValues('m'), tools: maxValues('t'), skills: maxValues('s') },
  };
  const createSchema = outcomeSchema('main', state, exec, ['default'], [], outcomeOffer({
    confirmable: [{ action: 'create_bot', draft: multiDraft, runDeadlineMs: 15_000 }],
  }), multiChoices);
  expect(Buffer.byteLength(JSON.stringify(createSchema))).toBeLessThanOrEqual(protocol.RESULT_SCHEMA_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(createSchema)).toBeLessThanOrEqual(protocol.RESULT_OUTCOME_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(createSchema.properties!.confirmable_action!.items!.properties!.draft!))
    .toBeLessThanOrEqual(protocol.BOT_TURN_OUTCOME_LIMITS.confirmableDraftMaxBytes);

  // Every branch at CONFIRMABLE_MAX carrying a maximal 16 x 64-byte choice enum still fits both bounds.
  const singleChoiceDraft: Schema = {
    type: 'object', additionalProperties: false, required: ['pick'], properties: { pick: { type: 'string', enum: ['default'] } },
  };
  const confirmable = Array.from({ length: CONFIRMABLE_MAX }, (_, n) => ({
    action: `confirm_${n}`.padEnd(64, '_'), draft: singleChoiceDraft, runDeadlineMs: 60_000,
  }));
  const allChoices: DraftChoices = Object.fromEntries(confirmable.map(({ action }, n) => [action, { pick: maxValues(`b${n}`) }]));
  const maxChoiceSchema = outcomeSchema('main', state, exec, ['default'], [], outcomeOffer({ confirmable }), allChoices);
  expect(Buffer.byteLength(JSON.stringify(maxChoiceSchema))).toBeLessThanOrEqual(protocol.RESULT_SCHEMA_MAX_BYTES);
  expect(protocol.resultOutcomeMaxBytes(maxChoiceSchema)).toBeLessThanOrEqual(protocol.RESULT_OUTCOME_MAX_BYTES);
});

const server = {
  executions: { submit: async () => ({}) },
  tasks: { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => undefined, cancel: async () => undefined },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
} as unknown as ExecutionServer;
let root: string | undefined, ledger: HostLedger | undefined, bot: BotCollaboration | undefined;
afterEach(async () => {
  await bot?.close(); ledger?.close();
  if (root) rmSync(root, { recursive: true, force: true });
  root = ledger = bot = undefined;
});
function open(outcome?: OutcomeOffer, draftChoices?: (botId: string) => DraftChoices, options?: Partial<BotOptions>): BotCollaboration {
  root ??= mkdtempSync(join(tmpdir(), 'k8-outcome-'));
  ledger ??= new HostLedger(join(root, 'host.sqlite'), 'tenant', botLedgerOptions);
  return new BotCollaboration(server as never, ledger, { ...testProviderOptions(), botId: 'main', execution: template('device'), connector: { start: () => {} },
    ...(outcome ? { outcome } : {}), ...(draftChoices ? { draftChoices } : {}), ...options });
}

it('freezes the offer of BotOptions.outcome, and a new offer changes only Turns frozen after it', async () => {
  expect(() => open({ timeZones: ['Mars/Olympus'] })).toThrow('Invalid time zone Mars/Olympus');
  expect(() => open({ confirmable: [{ action: 'a', draft: { type: 'object' }, runDeadlineMs: 60_000 }] })).toThrow(protocol.BotTurnOutcomeSchemaError);
  bot = open({ actions: { turn: ['continue_thread', 'ask_user'], main: [] } });
  const work = await bot.openThread('main', { requestId: 'work', title: 'Work' });
  const first = await bot.input('k1', 'Hello', { threadId: work });
  expect(keys(bot.snapshot().schemas[first]!)).toEqual(['continue_thread', 'ask_user', 'status_note']);
  await bot.close(); bot = undefined;
  bot = open({ actions: { turn: ['continue_thread'], main: [] } });
  const secondThread = await bot.openThread('main', { requestId: 'second', title: 'Second thread' });
  const second = await bot.input('k2', 'Hello again', { threadId: secondThread });
  expect({ first: keys(bot.snapshot().schemas[first]!), second: keys(bot.snapshot().schemas[second]!) })
    .toEqual({ first: ['continue_thread', 'ask_user', 'status_note'], second: ['continue_thread', 'status_note'] });
});

const BROWSER: OutcomeOffer['confirmable'] = [{ action: 'browser_run', runDeadlineMs: 60_000, draft: { type: 'object', additionalProperties: false,
  required: ['basedOn', 'url'], properties: { basedOn: { enum: ['fresh'] }, url: { type: 'string', minLength: 1, maxLength: 200 } } } }];
const actionsOf = (schema: Schema) => {
  const items = schema.properties!.confirmable_action!.items!;
  return (items.oneOf ?? [items]).map(branch => branch.properties!.action!.const);
};

it('setOffer replaces the offer for Turns frozen after it, and refuses an offer it cannot take without changing anything', async () => {
  bot = open({ confirmable: BROWSER });
  const work = await bot.openThread('main', { requestId: 'work', title: 'Work' });
  const first = await bot.input('k1', 'Hello', { threadId: work });
  await expect(bot.setOffer({ timeZones: ['Mars/Olympus'] })).rejects.toThrow('Invalid time zone Mars/Olympus');
  await expect(bot.setOffer({ confirmable: [{ action: 'a', draft: { type: 'object' }, runDeadlineMs: 60_000 }] })).rejects.toThrow(protocol.BotTurnOutcomeSchemaError);
  const secondThread = await bot.openThread('main', { requestId: 'second', title: 'Second thread' });
  const second = await bot.input('k2', 'Hello again', { threadId: secondThread });
  await bot.setOffer({ confirmable: [...BROWSER!, ...DEFAULT_CONFIRMABLE], actions: { turn: ['confirmable_action'], main: [] } });
  const thirdThread = await bot.openThread('main', { requestId: 'third', title: 'Third thread' });
  const third = await bot.input('k3', 'And again', { threadId: thirdThread });
  const schemas = bot.snapshot().schemas;
  expect([first, second, third].map(id => actionsOf(schemas[id]!))).toEqual([['browser_run'], ['browser_run'], ['browser_run', 'send_message']]);
  expect(keys(schemas[third]!)).toEqual(['confirmable_action', 'status_note']);
  expect(keys(schemas[first]!)).toContain('continue_thread');
});

it('draftChoices narrows the draft enums of each Turn as it freezes, per Bot, with the values of that moment', async () => {
  let observation: string | undefined;
  const asked: string[] = [];
  bot = open({ confirmable: BROWSER }, (botId): DraftChoices => {
    asked.push(botId);
    return observation ? { browser_run: { basedOn: [observation, 'fresh'] } } : {};
  });
  const work = await bot.openThread('main', { requestId: 'work', title: 'Work' });
  const basedOn = (turnId: string) => bot!.snapshot().schemas[turnId]!.properties!.confirmable_action!.items!.properties!.draft!.properties!.basedOn!.enum;
  const fresh = await bot.input('k1', 'Open the page', { threadId: work });
  observation = 'obs-1';
  const laterThread = await bot.openThread('main', { requestId: 'later', title: 'Later thread' });
  const later = await bot.input('k2', 'Click the button', { threadId: laterThread });
  expect({ fresh: basedOn(fresh), later: basedOn(later) }).toEqual({ fresh: ['fresh'], later: ['obs-1', 'fresh'] });
  expect(asked).toEqual(['main', 'main']);
});

it('draftChoices that the offer cannot take fail the pass, and the Turn does not freeze', async () => {
  bot = open({ confirmable: BROWSER }, () => ({ browser_run: { url: ['https://example.com'] } }));
  const work = await bot.openThread('main', { requestId: 'work', title: 'Work' });
  await expect(bot.input('k1', 'Open the page', { threadId: work })).rejects.toThrow('The browser_run draft declares no top-level string enum url');
  expect(bot.snapshot().schemas).toEqual({});
});

it('draftChoices fills multi-select string-enum array properties and narrows empty arrays on Turn freeze', async () => {
  const draft: Schema = {
    type: 'object', additionalProperties: false, required: ['tools'],
    properties: { tools: { type: 'array', maxItems: 16, items: { type: 'string', enum: ['_'] } } },
  };
  let liveTools: string[] = [];
  bot = open({ confirmable: [{ action: 'create_bot', draft, runDeadlineMs: 15_000 }] }, () => ({
    create_bot: { tools: liveTools },
  }));
  const firstThread = await bot.openThread('main', { requestId: 't-empty', title: 'Empty' });
  const first = await bot.input('k1', 'Create one', { threadId: firstThread });
  liveTools = ['docs', 'search'];
  const secondThread = await bot.openThread('main', { requestId: 't-full', title: 'Full' });
  const second = await bot.input('k2', 'Create two', { threadId: secondThread });
  const toolsOf = (turnId: string) => bot!.snapshot().schemas[turnId]!.properties!.confirmable_action!.items!.properties!.draft!.properties!.tools;
  expect(toolsOf(first)).toEqual({ type: 'array', maxItems: 0, items: { type: 'string' } });
  expect(toolsOf(second)).toEqual({ type: 'array', maxItems: 16, items: { type: 'string', enum: ['docs', 'search'] } });
});

it('#3525: bot-authority main input stays in the autonomous lane behind owner input, is idempotent, and still offers open_thread', async () => {
  bot = open();
  const mainThread = bot.mainThreadId('main');
  // First turn occupies the Bot's writer queue (`inflight`), so subsequent queued turns test FIFO priority.
  await bot.input('busy-1', 'Hold queue', { threadId: mainThread });
  // Bot-authority event input on main (used by composable plugins such as watch) is idempotent on (threadId, key).
  const eventTurn = await bot.input('plugin-event-1', 'Threshold crossed', { threadId: mainThread, authority: 'bot' });
  expect(await bot.input('plugin-event-1', 'Threshold crossed', { threadId: mainThread, authority: 'bot' })).toBe(eventTurn);
  expect(bot.snapshot().turns[eventTurn]).toMatchObject({ source: 'user', authority: 'bot', threadId: mainThread });
  expect(keys(bot.snapshot().schemas[eventTurn]!)).toContain('open_thread');
  expect(keys(bot.snapshot().schemas[eventTurn]!)).not.toContain('team_note');
  // Owner input on the same Bot overtakes the queued, never-submitted bot-authority input in the Agent FIFO.
  const ownerTurn = await bot.input('owner-msg-1', 'Urgent question', { threadId: mainThread });
  const intents = Object.values(ledger!.snapshot().intents);
  const eventIntent = intents.find(row => row.key === eventTurn)!;
  const ownerIntent = intents.find(row => row.key === ownerTurn)!;
  expect(eventIntent.source).toBe('bot');
  expect(ownerIntent.source).toBe('user');
  expect(ownerIntent.sequence).toBeLessThan(eventIntent.sequence);
});

it('#3525: contextSections injects plugin-neutral ContextPack data and fails closed on reserved core keys', async () => {
  bot = open(undefined, undefined, {
    contextSections: botId => ({ alerts: { botId, count: 2 } }),
  });
  const work = await bot.openThread('main', { requestId: 'ctx-sec', title: 'Context' });
  const turnId = await bot.input('ctx-1', 'Check alerts', { threadId: work });
  const intent = Object.values(ledger!.snapshot().intents).find(row => row.key === turnId)!;
  const packJson = String(intent.execution.payload.instruction).split('ContextPack:\n')[1]!;
  expect(JSON.parse(packJson).alerts).toEqual({ botId: 'main', count: 2 });

  await bot.close(); bot = undefined;
  bot = open(undefined, undefined, {
    contextSections: () => ({ roster: [] }),
  });
  const badThread = await bot.openThread('main', { requestId: 'ctx-bad', title: 'Bad' });
  await expect(bot.input('ctx-bad-1', 'Boom', { threadId: badThread })).rejects.toThrow(/collides with a reserved ContextPack field/);
});

it('#3525: confirmableForBot scopes confirmable_action branches per Bot and supplies deadlines to claimCardRuns', async () => {
  const customBranch = {
    action: 'plugin_act',
    runDeadlineMs: 45_000,
    draft: { type: 'object', additionalProperties: false, required: ['itemId'], properties: { itemId: { enum: ['item-a'] } } },
  } as const;
  let include = true;
  const started: string[] = [];
  bot = open({ confirmable: BROWSER }, undefined, {
    confirmableForBot: (botId, base) => (include && botId === 'main' ? [...base, customBranch] : base),
    connector: { start: card => { started.push(card.action); } },
  });
  const work = await bot.openThread('main', { requestId: 'scoped-1', title: 'Scoped' });
  const t1 = await bot.input('s1', 'Act', { threadId: work });
  expect(actionsOf(bot.snapshot().schemas[t1]!)).toEqual(['browser_run', 'plugin_act']);

  include = false;
  const work2 = await bot.openThread('main', { requestId: 'scoped-2', title: 'Scoped 2' });
  const t2 = await bot.input('s2', 'Act again', { threadId: work2 });
  expect(actionsOf(bot.snapshot().schemas[t2]!)).toEqual(['browser_run']);
});

it('#3525 R8/R5: evaluates contextSections and extraInstruction lazily only on Turn freeze, cached per Bot per pass, and scopes extraInstruction per Bot', async () => {
  let contextCalls = 0;
  let instructionCalls = 0;
  let guidance = 'Dynamic plugin guidance v1';
  bot = open(undefined, undefined, {
    contextSections: botId => {
      contextCalls += 1;
      return botId === 'main' ? { plugin: { active: true } } : undefined;
    },
    extraInstruction: botId => {
      instructionCalls += 1;
      return botId === 'main' ? guidance : undefined;
    },
  });
  const work = await bot.openThread('main', { requestId: 'lazy-1', title: 'Lazy' });
  const t1 = await bot.input('l1', 'First', { threadId: work });
  expect(contextCalls).toBe(1);
  expect(instructionCalls).toBe(1);
  const inst1 = String(Object.values(ledger!.snapshot().intents).find(row => row.key === t1)!.execution.payload.instruction);
  expect(inst1).toContain('Dynamic plugin guidance v1');
  expect(JSON.parse(inst1.split('ContextPack:\n')[1]!).plugin).toEqual({ active: true });

  // Extra drain passes when no new Turn freezes must NOT invoke contextSections or extraInstruction again.
  await bot.drain();
  await bot.drain();
  expect(contextCalls).toBe(1);
  expect(instructionCalls).toBe(1);

  // Updating dynamic guidance takes effect immediately on the next frozen Turn without recreating BotCollaboration.
  guidance = 'Dynamic plugin guidance v2';
  const work2 = await bot.openThread('main', { requestId: 'lazy-2', title: 'Lazy 2' });
  const t2 = await bot.input('l2', 'Second', { threadId: work2 });
  expect(contextCalls).toBe(2);
  expect(instructionCalls).toBe(2);
  const inst2 = String(Object.values(ledger!.snapshot().intents).find(row => row.key === t2)!.execution.payload.instruction);
  expect(inst2).toContain('Dynamic plugin guidance v2');
  expect(inst2).not.toContain('Dynamic plugin guidance v1');
});

it('GK4B-007 & GK4B-008: claimCardRuns enforces B-2 authorization (revoked rule, stopped bot, closed thread, 24h expiry, changed digest/target)', () => {
  const openConfirmed = () => {
    const dir = mkdtempSync(join(tmpdir(), 'k8-gk4b-claim-'));
    const l = new HostLedger(join(dir, 'host.sqlite'), 'product:gk4b-claim');
    l.transaction(s => {
      const state = stateOf(s.application);
      seedCollaboration(state);
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.cards.c1!.state = 'confirmed';
      state.cards.c1!.decidedAt = VECTOR_NOW;
      state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
    });
    return { ledger: l, close: () => { l.close(); rmSync(dir, { recursive: true, force: true }); } };
  };

  const draftV1 = DEFAULT_CONFIRMABLE[0].draft;
  const draftV2 = { ...draftV1, properties: { text: { type: 'string' as const, minLength: 1, maxLength: 500 } } };
  const targetA = { target: 'connection' as const, id: 'acct-1', label: 'Primary' };
  const targetB = { target: 'connection' as const, id: 'acct-2', label: 'Secondary' };
  const offerA = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV1, runDeadlineMs: 30_000, target: targetA }] });
  const digestA = confirmableActionDigest({ action: 'send_message', draft: draftV1 });

  // 1. Revoked standing rule -> fails closed as not_run (rule_revoked) with action_result Turn and zero starts.
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => {
        const state = stateOf(s.application);
        const rule = allowStoredStandingRule(state, {
          owner: 'owner', scope: { scope: 'bot', botId: 'main' }, action: 'send_message', actionDigest: digestA, target: targetA, now: VECTOR_NOW,
        });
        state.cards.c1!.confirmedBy = 'rule';
        state.cards.c1!.confirmedRuleId = rule.id;
        state.cards.c1!.actionDigest = digestA;
        state.cards.c1!.target = targetA;
        revokeStoredStandingRule(state, rule.id, VECTOR_NOW + 1);
      });
      expect(claimCardRuns(h.ledger, offerA, VECTOR_NOW + 2, () => false, undefined, undefined, { owner: 'owner' })).toEqual([]);
      const state = stateOf(h.ledger.snapshot().application);
      expect(state.cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'rule_revoked' } });
      expect(state.cards.c1).not.toHaveProperty('run');
      expect(state.turns[hash(['action_result', 'c1'])]?.source).toBe('action_result');
    } finally { h.close(); }
  }

  // 2. Suspended bot -> fails closed as not_run (bot_stopped).
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => { stateOf(s.application).team.bots.main!.participation = 'suspended'; });
      expect(claimCardRuns(h.ledger, outcomeOffer({}), VECTOR_NOW + 1, () => false)).toEqual([]);
      expect(stateOf(h.ledger.snapshot().application).cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'bot_stopped' } });
    } finally { h.close(); }
  }

  // 3. Closed thread -> fails closed as not_run (thread_closed) without creating an action_result Turn.
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => { const st = stateOf(s.application); st.threads[st.turns.t1!.threadId]!.state = 'closed'; });
      expect(claimCardRuns(h.ledger, outcomeOffer({}), VECTOR_NOW + 1, () => false)).toEqual([]);
      const state = stateOf(h.ledger.snapshot().application);
      expect(state.cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'thread_closed' }, threadClosed: true });
      expect(state.turns[hash(['action_result', 'c1'])]).toBeUndefined();
    } finally { h.close(); }
  }

  // 4. Expired 24h approval window -> fails closed as not_run (too_late).
  {
    const h = openConfirmed();
    try {
      expect(claimCardRuns(h.ledger, outcomeOffer({}), VECTOR_NOW + CARD_APPROVAL_START_MS, () => false)).toEqual([]);
      expect(stateOf(h.ledger.snapshot().application).cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'too_late' } });
    } finally { h.close(); }
  }

  // 5. Changed draft schema / contract digest -> fails closed as not_run (contract_changed).
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => {
        const c = stateOf(s.application).cards.c1!;
        c.actionDigest = digestA;
        c.target = NO_ACCOUNT_TARGET;
      });
      const offerV2 = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV2, runDeadlineMs: 30_000 }] });
      expect(claimCardRuns(h.ledger, offerV2, VECTOR_NOW + 1, () => false)).toEqual([]);
      expect(stateOf(h.ledger.snapshot().application).cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'contract_changed' } });
    } finally { h.close(); }
  }

  // 6. Changed account target connection id -> fails closed; label-only rename still passes.
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => {
        const c = stateOf(s.application).cards.c1!;
        c.actionDigest = digestA;
        c.target = targetA;
      });
      const offerB = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV1, runDeadlineMs: 30_000, target: targetB }] });
      expect(claimCardRuns(h.ledger, offerB, VECTOR_NOW + 1, () => false)).toEqual([]);
      expect(stateOf(h.ledger.snapshot().application).cards.c1).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'contract_changed' } });
    } finally { h.close(); }
  }
  {
    const h = openConfirmed();
    try {
      h.ledger.transaction(s => {
        const c = stateOf(s.application).cards.c1!;
        c.actionDigest = digestA;
        c.target = targetA;
      });
      const offerRenamed = outcomeOffer({
        confirmable: [{ action: 'send_message', draft: draftV1, runDeadlineMs: 30_000, target: { ...targetA, label: 'Renamed Primary' } }],
      });
      expect(claimCardRuns(h.ledger, offerRenamed, VECTOR_NOW + 1, () => false).map(c => c.id)).toEqual(['c1']);
    } finally { h.close(); }
  }
});

it('GK4B-009: late connector.find after unknown card deadline commits distinct card:<id>:learned projection without conflict or extra Turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'k8-gk4b-find-'));
  const l = new HostLedger(join(dir, 'host.sqlite'), 'product:gk4b-find');
  try {
    l.transaction(s => {
      const state = stateOf(s.application);
      seedCollaboration(state);
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.cards.c1!.state = 'confirmed';
      state.cards.c1!.decidedAt = VECTOR_NOW;
      state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
    });
    expect(claimCardRuns(l, outcomeOffer({}), VECTOR_NOW, () => false).map(c => c.id)).toEqual(['c1']);
    writeLedger(l, s => {
      const state = stateOf(s.application);
      endCardRun(state.cards.c1!, 'deadline', VECTOR_NOW + 30_000, state, (k, v) => project(s, k, v));
    });
    const turnsBefore = Object.keys(stateOf(l.snapshot().application).turns).length;
    const ctx = {
      ledger: l,
      now: () => VECTOR_NOW + 40_000,
      isClosed: () => false,
      connectorStartTimeoutMs: 5_000,
      write: <T,>(apply: (s: LedgerState) => T) => writeLedger(l, s => apply(s)),
      options: {
        connector: {
          start: () => {},
          find: async () => ({ result: { deliveredId: 'msg-42' } }),
        },
      },
    } as unknown as HostFlushContext;
    expect(await findHostUnknownCards(ctx)).toBe(true);
    const snap = l.snapshot();
    const state = stateOf(snap.application);
    expect(state.cards.c1?.outcome).toEqual({
      kind: 'unknown',
      end: 'deadline',
      at: VECTOR_NOW + 30_000,
      later: { kind: 'learned', at: VECTOR_NOW + 40_000, result: { deliveredId: 'msg-42' } },
    });
    expect(Object.keys(state.turns)).toHaveLength(turnsBefore);
    const projections = Object.values(snap.outbox).filter(r => r.kind === 'projection').map(r => r.id);
    expect(projections).toContain('card:c1:confirmed');
    expect(projections).toContain('card:c1:learned');
  } finally {
    l.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
