import { describe, expect, it } from 'vitest';
import {
  checkResultSchema, RESULT_OUTCOME_MAX_BYTES, RESULT_SCHEMA_MAX_BYTES, resultOutcomeMaxBytes, validateResultOutcome, type ResultSchema,
} from '../result-schema';
import { TerminalProjectionSelectionSchema } from '../terminal-projection';
import {
  botTurnOutcomeFragments as F, composeBotTurnOutcomeSchema, BotTurnOutcomeSchemaError, BOT_TURN_OUTCOME_LIMITS,
  BOT_TURN_OUTCOME_CONTRACT, PROVIDER_ENUM_MAX, unknownSdkResultContract,
  type NonEmptyIds,
} from '../bot-turn-outcome';
import {
  type BotTurnOutcome,
  type ContinueThreadAction,
  type MessageThreadAction,
  type OpenThreadAction,
  type ProposeRuleAction,
  RESOLVE_EVIDENCE_KINDS,
  type ReactAction,
  type ResolveThreadAction,
  type ResolveThreadEvidence,
  type RetargetThreadAction,
  type RetitleThreadAction,
} from '../bot-turn-outcome';
import { REACTION_EMOJI_MAX_BYTES, isReactionEmoji } from '../reaction-emoji';
import type { BotTurnOutcomeKind } from '../bot-turn-outcome';
import { worstCaseInstance } from './bot-outcome-fixtures';

// The witnesses repeat option ids, so their cases check the schema bound under a contract with no rules.
const SCHEMA_ONLY = 'example.schema-only.v1';
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

// Host context. Ids are 64 ASCII characters, the idMaxLength worst case.
const id = (prefix: string, n: number) => `${prefix}_${String(n).padStart(64 - prefix.length - 1, '0')}`;
const self = id('agt', 0);
const team = Array.from({ length: 11 }, (_, i) => id('agt', i + 1));
const routines = Array.from({ length: 8 }, (_, i) => id('rtn', i)) as unknown as NonEmptyIds;
const models = ['pi/xai/grok-4', 'pi/deepseek/deepseek-chat', 'pi/openai/gpt-5', 'pi/anthropic/claude-sonnet-5-5', 'pi/zai/glm-5'] as const;
const providers = Array.from({ length: PROVIDER_ENUM_MAX }, (_, i) => id('prov', i)) as unknown as NonEmptyIds;
const timeZones = ['Asia/Shanghai', 'UTC'] as const;
const maxTimeZones = [
  'America/Argentina/Buenos_Aires',
  'America/Indiana/Indianapolis',
  'America/Kentucky/Louisville',
  'America/North_Dakota/New_Salem',
  'America/Argentina/Rio_Gallegos',
  'America/Argentina/ComodRivadavia',
  'Australia/Lord_Howe',
  'Pacific/Kiritimati',
] as const;
const roster = [self, ...team] as unknown as NonEmptyIds;

// Host-defined drafts. Each must stay inside confirmableDraftMaxBytes.
const addr = { type: 'string', minLength: 3, maxLength: 254 } as const;
const sendEmailDraft: ResultSchema = {
  type: 'object', additionalProperties: false, required: ['to', 'subject', 'body'],
  properties: {
    to: { type: 'array', minItems: 1, maxItems: 3, items: addr },
    subject: { type: 'string', minLength: 1, maxLength: 120 },
    body: { type: 'string', minLength: 1, maxLength: 1_800 },
  },
};
const sendMessageDraft: ResultSchema = {
  type: 'object', additionalProperties: false, required: ['channel', 'text'],
  properties: { channel: { enum: ['telegram', 'slack', 'sms'] }, text: { type: 'string', minLength: 1, maxLength: 2_700 } },
};
const confirmables = [
  { action: 'send_email', draft: sendEmailDraft },
  { action: 'send_message', draft: sendMessageDraft },
] as const;

const routineSlots = ['new_routine_1'] as const;
const threadSlots = ['new_thread_1', 'new_thread_2', 'new_thread_3', 'new_thread_4'] as const;
const inputIds = [id('input', 0), id('input', 1)] as unknown as NonEmptyIds;
const maxInputIds = Array.from({ length: BOT_TURN_OUTCOME_LIMITS.reactTargetsMaxItems }, (_, i) => id('input', i)) as unknown as NonEmptyIds;
const threadIds = Array.from({ length: BOT_TURN_OUTCOME_LIMITS.threadTargetsMaxItems }, (_, index) => id('thread', index)) as unknown as NonEmptyIds;

const coordinatorFragments = (
  zones: NonEmptyIds = timeZones,
  routineIds: NonEmptyIds = routines,
  providerIds: NonEmptyIds = models,
  messageRefs: NonEmptyIds = inputIds,
) => ({
  open_thread: F.openThread({ localIds: threadSlots, providers: providerIds }),
  message_thread: F.messageThread({ threadIds }),
  forward_to_thread: F.forwardToThread({ messageRefs, threadIds }),
  resolve_thread: F.resolveThread({ threadIds }),
  retitle_thread: F.retitleThread({ threadIds }),
  retarget_thread: F.retargetThread({ threadIds, providers: providerIds }),
  react: F.react({ messageRefs }),
  status_note: F.statusNote(),
  ask_user: F.askUser(),
  create_routine: F.createRoutine({ localIds: routineSlots, timeZones: zones }),
  update_routine: F.updateRoutine({ routineIds, timeZones: zones }),
  cancel_routine: F.cancelRoutine({ routineIds }),
});

const coordinator = () => composeBotTurnOutcomeSchema(coordinatorFragments());

function mainBotFragments(
  zones: NonEmptyIds = timeZones,
  routineIds: NonEmptyIds = routines,
  providerIds: NonEmptyIds = models,
  messageRefs: NonEmptyIds = inputIds,
) {
  return {
    open_thread: F.openThread({ localIds: threadSlots, providers: providerIds }),
    message_thread: F.messageThread({ threadIds }),
    forward_to_thread: F.forwardToThread({ messageRefs, threadIds }),
    resolve_thread: F.resolveThread({ threadIds }),
    retitle_thread: F.retitleThread({ threadIds }),
    retarget_thread: F.retargetThread({ threadIds, providers: providerIds }),
    react: F.react({ messageRefs }),
    status_note: F.statusNote(),
    ask_user: F.askUser(),
    create_routine: F.createRoutine({ localIds: routineSlots, timeZones: zones, targets: roster }),
    update_routine: F.updateRoutine({ routineIds, timeZones: zones }),
    cancel_routine: F.cancelRoutine({ routineIds }),
    team_note: F.teamNote(),
  };
}

const mainBot = (zones: NonEmptyIds = timeZones, routineIds: NonEmptyIds = routines) =>
  composeBotTurnOutcomeSchema(mainBotFragments(zones, routineIds));

const worker = () => composeBotTurnOutcomeSchema({
  continue_thread: F.continueThread(),
  ask_user: F.askUser(),
  confirmable_action: F.confirmableAction({ actions: confirmables }),
  propose_rule: F.proposeRule({ actions: ['send_email', 'send_message'] }),
  resolve_thread: F.resolveThread({ threadIds: [threadIds[0]] }),
  react: F.react({ messageRefs: inputIds }),
  status_note: F.statusNote(),
});


describe('Bot turn outcome fragments', () => {
  it('admits continue_thread on executor schemas and refuses invalid shapes or coordinator use', () => {
    const kind: BotTurnOutcomeKind = 'continue_thread';
    const action: ContinueThreadAction = { request: 'Finish track 2 and synthesize findings' };
    const schema = composeBotTurnOutcomeSchema({ [kind]: F.continueThread() });
    expect(BOT_TURN_OUTCOME_LIMITS.continueThreadRequestMaxLength).toBe(1_000);
    expect(checkResultSchema(schema).ok).toBe(true);
    expect(TerminalProjectionSelectionSchema.safeParse({ mode: 'result-document', contract: BOT_TURN_OUTCOME_CONTRACT, schema }).success).toBe(true);
    const outcome: BotTurnOutcome = { continue_thread: action };
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, outcome).ok).toBe(true);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: worker() }, outcome).ok).toBe(true);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() }, outcome).ok).toBe(false);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, {}).ok).toBe(true);
    for (const continue_thread of [
      {}, { request: '' }, { request: '   ' }, { request: 'x'.repeat(1001) },
      { request: 'ok', extra: true }, [{ request: 'ok' }], 'ok',
    ]) expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, { continue_thread }).ok).toBe(false);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, { continue_thread: { request: ' ' } })).toMatchObject({
      ok: false, reason: 'contract-mismatch',
      issues: [{ pointer: '/continue_thread/request', keyword: 'blank-text', message: 'Blank text' }],
    });
  });

  it('keeps a maximal main-role outcome schema (16 thread targets + 16 providers + maximal enums) under RESULT_SCHEMA_MAX_BYTES and RESULT_OUTCOME_MAX_BYTES', () => {
    const schema = composeBotTurnOutcomeSchema(mainBotFragments(maxTimeZones, routines, providers, maxInputIds));
    const checked = checkResultSchema(schema);
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error('unreachable');
    expect(checked.bytes).toBeLessThanOrEqual(RESULT_SCHEMA_MAX_BYTES);
    expect(TerminalProjectionSelectionSchema.safeParse({ mode: 'result-document', contract: BOT_TURN_OUTCOME_CONTRACT, schema }).success).toBe(true);
    const bound = resultOutcomeMaxBytes(schema)!;
    expect(bound).toBeLessThanOrEqual(RESULT_OUTCOME_MAX_BYTES);
    const witness = worstCaseInstance(schema) as BotTurnOutcome;
    expect(witness.open_thread).toHaveLength(4);
    expect(witness.message_thread).toHaveLength(4);
    expect(witness.resolve_thread).toHaveLength(4);
    expect(witness.retitle_thread).toHaveLength(4);
    expect(witness.retarget_thread).toHaveLength(4);
    expect(validateResultOutcome({ contract: SCHEMA_ONLY, schema }, witness).ok).toBe(true);
    expect(bytes(witness)).toBeLessThanOrEqual(bound);
  });

  it.each([
    ['coordinator', coordinator],
    ['mainBot', mainBot],
    ['worker', worker],
  ] as const)('admits the %s variant and its largest witness', (_name, build) => {
    const schema = build();
    const checked = checkResultSchema(schema);
    expect(checked.ok).toBe(true);
    if (!checked.ok) throw new Error('unreachable');
    expect(checked.bytes).toBeLessThanOrEqual(RESULT_SCHEMA_MAX_BYTES);
    expect(TerminalProjectionSelectionSchema.safeParse({ mode: 'result-document', contract: BOT_TURN_OUTCOME_CONTRACT, schema }).success).toBe(true);
    const bound = resultOutcomeMaxBytes(schema)!;
    expect(bound).toBeLessThanOrEqual(RESULT_OUTCOME_MAX_BYTES);
    const witness = worstCaseInstance(schema);
    expect(validateResultOutcome({ contract: SCHEMA_ONLY, schema }, witness).ok).toBe(true);
    expect(bytes(witness)).toBeLessThanOrEqual(bound);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['daily', {}, true],
    ['weekly', { daysOfWeek: ['mon', 'fri'] }, true],
    ['all weekdays', { daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] }, true],
    ['monthly', { dayOfMonth: 31 }, true],
    ['yearly', { dayOfMonth: 31, month: 12 }, true],
    ['weekday and date', { daysOfWeek: ['mon'], dayOfMonth: 1 }, false],
    ['weekday and month', { daysOfWeek: ['mon'], month: 2 }, false],
    ['all day selectors', { daysOfWeek: ['mon'], dayOfMonth: 1, month: 2 }, false],
    ['month without date', { month: 2 }, false],
    ['empty weekdays', { daysOfWeek: [] }, false],
    ['too many weekdays', { daysOfWeek: Array(8).fill('mon') }, false],
    ['unknown weekday', { daysOfWeek: ['MON'] }, false],
    ['numeric weekday', { daysOfWeek: [1] }, false],
    ['weekday string', { daysOfWeek: 'mon' }, false],
    ['date below range', { dayOfMonth: 0 }, false],
    ['date above range', { dayOfMonth: 32 }, false],
    ['fractional date', { dayOfMonth: 1.5 }, false],
    ['month below range', { dayOfMonth: 1, month: 0 }, false],
    ['month above range', { dayOfMonth: 1, month: 13 }, false],
    ['month string', { dayOfMonth: 1, month: '2' }, false],
    ['unknown field', { cron: '0 9 * * *' }, false],
  ])('matches the three-branch schedule schema under the contract: %s', (_name, dayFields, validDayFields) => {
    const schema = coordinator();
    const time: Record<string, ResultSchema> = {
      minute: { type: 'integer', minimum: 0, maximum: 59 },
      hour: { type: 'integer', minimum: 0, maximum: 23 },
      tz: { enum: ['Asia/Shanghai', 'UTC'] },
    };
    const threeBranch: ResultSchema = { oneOf: [
      { type: 'object', additionalProperties: false, required: ['minute', 'hour', 'tz'], properties: { ...time } },
      { type: 'object', additionalProperties: false, required: ['minute', 'hour', 'tz', 'daysOfWeek'], properties: {
        ...time, daysOfWeek: { type: 'array', minItems: 1, maxItems: 7, items: { enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] } },
      } },
      { type: 'object', additionalProperties: false, required: ['minute', 'hour', 'tz', 'dayOfMonth'], properties: {
        ...time, dayOfMonth: { type: 'integer', minimum: 1, maximum: 31 }, month: { type: 'integer', minimum: 1, maximum: 12 },
      } },
    ] };
    const root = (schedule: ResultSchema): ResultSchema => ({
      type: 'object', additionalProperties: false, required: ['schedule'], properties: { schedule },
    });
    const refRoot = root(threeBranch);
    expect(checkResultSchema(refRoot).ok).toBe(true);
    const create = (schedule: unknown) => ({ create_routine: [{ localId: routineSlots[0], schedule, prompt: 'check' }] });
    for (const minute of [0, 59, -1, 60, 1.5, '0', undefined]) {
      for (const hour of [0, 23, 24, undefined]) {
        for (const tz of ['UTC', 'Asia/Shanghai', 'Mars/Phobos']) {
          const schedule = {
            ...(minute === undefined ? {} : { minute }),
            ...(hour === undefined ? {} : { hour }), tz, ...dayFields,
          };
          const actual = validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, create(schedule)).ok;
          const reference = validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: refRoot }, { schedule }).ok;
          const expected = validDayFields && (minute === 0 || minute === 59)
            && (hour === 0 || hour === 23) && tz !== 'Mars/Phobos';
          const context = JSON.stringify(schedule);
          expect(actual, context).toBe(reference);
          expect(actual, context).toBe(expected);
        }
      }
    }
    for (const schedule of [null, [], 'daily']) {
      expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, create(schedule)).ok).toBe(false);
      expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: refRoot }, { schedule }).ok).toBe(false);
    }
  });

  it('leaves schedule field combinations to the contract: the schema alone admits them', () => {
    const outcome = { create_routine: [{ localId: routineSlots[0], schedule: { minute: 0, hour: 9, tz: 'UTC', month: 3 }, prompt: 'check' }] };
    expect(validateResultOutcome({ contract: SCHEMA_ONLY, schema: coordinator() }, outcome).ok).toBe(true);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() }, outcome)).toMatchObject({ ok: false, reason: 'contract-mismatch' });
  });

  it.each([
    { minute: '0' }, { minute: 1.5 }, { hour: 24 }, { dayOfMonth: 32 },
    { daysOfWeek: [] }, { daysOfWeek: ['MON'] }, { daysOfWeek: Array(8).fill('mon') },
    { tz: 'Mars/Phobos' }, { cron: '0 9 * * *' },
  ])('refuses invalid schedule fields %j', extra => {
    const schema = coordinator();
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, { create_routine: [{ localId: routineSlots[0], schedule: { minute: 0, hour: 9, tz: 'UTC', ...extra }, prompt: 'check' }] }).ok).toBe(false);
  });

  it('enforces role, enum and action boundaries', () => {
    for (const value of [
      { delegate: [{ to: team[0], title: 't', request: 'check' }] },
      { cancel_delegation: [{ delegationId: id('delegation', 0) }] },
      { continue_thread: { request: 'next' } },
      { ask_user: { question: 'why', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }], recommended: 'a', undoable: true } },
      { ask_user: { question: 'why', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], undoable: true } },
      { ask_user: { question: 'why', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'a' } },
      { ask_user: { question: 'why', answerKind: 'text', recommended: 'a' } },
      { ask_user: { question: 'why', answerKind: 'text', undoable: true } },
      { ask_user: { question: 'why', answerKind: 'text', expires: { minutes: 10, default: 'a' } } },
      { actions: [] }, { unknown: true },
    ]) expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() }, value).ok).toBe(false);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: worker() }, {
      confirmable_action: [{ action: 'send_email', summary: 'check', draft: { channel: 'sms', text: 'hi' } }],
    }).ok).toBe(false);
    for (const value of [
      { create_bot: [{ localId: 'new_bot_1', name: 'a', role: 'b', persona: 'c', model: models[0] }] },
      { update_bot: [{ botId: team[0], name: 'a' }] },
      { delete_bot: [{ botId: team[0] }] },
    ]) expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: mainBot() }, value).ok).toBe(false);
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() }, {}).ok).toBe(true);
  });

  it('refuses an oversized enum set as schema-over-budget', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => id('rtn', i)) as unknown as NonEmptyIds;
    expect(() => mainBot(timeZones, ids(22))).not.toThrow();
    expect(() => mainBot(timeZones, ids(256))).toThrow(expect.objectContaining({ code: 'schema-over-budget' }));
  });

  it('keeps subset, schema, outcome and draft budget failures distinct', () => {
    const check = (build: () => unknown, code: string) => {
      expect(build).toThrow(BotTurnOutcomeSchemaError);
      expect(build).toThrow(expect.objectContaining({ code }));
    };
    check(() => composeBotTurnOutcomeSchema({ team_note: { type: 'string', pattern: 'x' } as ResultSchema }), 'not-subset');
    check(() => composeBotTurnOutcomeSchema({ team_note: { type: 'string', maxLength: 22000 } }), 'over-budget');
    check(() => composeBotTurnOutcomeSchema({ team_note: { type: 'object' } }), 'over-budget');
    for (const draft of [{ type: 'object' }, { type: 'string', maxLength: 3000 }] as const) {
      check(() => F.confirmableAction({ actions: [{ action: 'send', draft }] }), 'draft-over-budget');
    }
    expect(() => F.confirmableAction({ actions: [{ action: 'send', draft: { const: { message: 'hi' } } }] })).not.toThrow();
  });

  it('refuses duplicate option ids, invalid recommended/expires.default, and blank model text under the bot-turn-outcome contract only', () => {
    const contract = { contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() };
    const ask = (question: string, options: { id: string; label: string; consequence?: string }[], recommended = 'a',
      expires?: { minutes: number; default: string }) =>
      ({ ask_user: { question, answerKind: 'single_choice', options, recommended, undoable: true, ...(expires ? { expires } : {}) } });
    expect(validateResultOutcome(contract, ask('which', [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]))).toMatchObject({
      ok: false, reason: 'contract-mismatch', truncated: false,
      issues: [{ pointer: '/ask_user/options/1/id', keyword: 'duplicate-option-id', message: 'Duplicate option id' }],
    });
    expect(validateResultOutcome(contract, ask('which', [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], 'c'))).toMatchObject({
      ok: false, reason: 'contract-mismatch', truncated: false,
      issues: [{ pointer: '/ask_user/recommended', keyword: 'recommended-not-option', message: 'Recommended must be an option id' }],
    });
    expect(validateResultOutcome(contract, ask('which', [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], 'a', { minutes: 10, default: 'c' }))).toMatchObject({
      ok: false, reason: 'contract-mismatch', truncated: false,
      issues: [{ pointer: '/ask_user/expires/default', keyword: 'default-not-option', message: 'Expiry default must be an option id' }],
    });
    const blank = {
      ...ask('\u3000', [{ id: 'a', label: 'A', consequence: '  ' }, { id: 'b', label: '\u00a0' }], 'a'),
      status_note: ' ',
    };
    const refused = validateResultOutcome(contract, blank);
    expect(refused).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.issues).toHaveLength(4);
    expect(refused.issues).toEqual(expect.arrayContaining([
      '/ask_user/question', '/ask_user/options/0/consequence', '/ask_user/options/1/label', '/status_note',
    ].map(pointer => ({ pointer, keyword: 'blank-text', message: 'Blank text' }))));
    expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: worker() }, {
      confirmable_action: [{ action: 'send_message', summary: 'Send', draft: { channel: 'sms', text: ' ' } }],
    }).ok).toBe(true);
    expect(validateResultOutcome({ contract: 'other.v1', schema: coordinator() }, blank).ok).toBe(true);
  });

  const schedule = (extra: Record<string, unknown>) => ({ minute: 0, hour: 9, tz: 'UTC', ...extra });
  const routineAt = (extra: Record<string, unknown>) => ({ create_routine: [{ localId: routineSlots[0], schedule: schedule(extra), prompt: 'check' }] });
  it.each<[string, () => ResultSchema, unknown, string, string]>([
    ['open_thread localId', coordinator, { open_thread: [
      { localId: threadSlots[0], title: 'a', request: 'b', provider: models[0], reason: 'fast' },
      { localId: threadSlots[0], title: 'c', request: 'd', provider: models[1], reason: 'deep' },
    ] }, '/open_thread/1/localId', 'duplicate-local-id'],
    ['message_thread threadId', coordinator, { message_thread: [
      { threadId: threadIds[0], text: 'first' }, { threadId: threadIds[0], text: 'second' },
    ] }, '/message_thread/1/threadId', 'duplicate-thread-id'],
    ['resolve_thread threadId', coordinator, { resolve_thread: [
      { threadId: threadIds[0], evidence: [{ kind: 'test', ref: 'vitest: 4 passed' }] },
      { threadId: threadIds[0], evidence: [{ kind: 'diff', ref: 'abc1234' }] },
    ] }, '/resolve_thread/1/threadId', 'duplicate-thread-id'],
    ['retitle_thread threadId', coordinator, { retitle_thread: [
      { threadId: threadIds[0], title: 'One' }, { threadId: threadIds[0], title: 'Two' },
    ] }, '/retitle_thread/1/threadId', 'duplicate-thread-id'],
    ['retarget_thread threadId', coordinator, { retarget_thread: [
      { threadId: threadIds[0], provider: models[0], reason: 'quota' },
      { threadId: threadIds[0], provider: models[1], reason: 'faster' },
    ] }, '/retarget_thread/1/threadId', 'duplicate-thread-id'],
    ['forward pair', coordinator, { forward_to_thread: [{ messageRef: inputIds[0], threadId: threadIds[0] }, { messageRef: inputIds[0], threadId: threadIds[0], note: 'x' }] },
      '/forward_to_thread/1', 'duplicate-forward'],
    ['react invalid emoji', coordinator, { react: [{ messageRef: inputIds[0], emoji: 'not-emoji' }] },
      '/react/0/emoji', 'invalid-emoji'],
    ['react duplicate pair', coordinator, { react: [{ messageRef: inputIds[0], emoji: '👍' }, { messageRef: inputIds[0], emoji: '👍' }] },
      '/react/1', 'duplicate-reaction'],
    ['ask_user recommended not in options', coordinator, { ask_user: {
      question: 'Which?', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'z', undoable: true,
    } }, '/ask_user/recommended', 'recommended-not-option'],
    ['ask_user expires.default not in options', coordinator, { ask_user: {
      question: 'Which?', answerKind: 'single_choice', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommended: 'a', undoable: false,
      expires: { minutes: 15, default: 'z' },
    } }, '/ask_user/expires/default', 'default-not-option'],
    ['cancel_routine id', coordinator, { cancel_routine: [{ routineId: routines[0] }, { routineId: routines[0] }] }, '/cancel_routine/1/routineId', 'duplicate-id'],
    ['update_routine', coordinator, { update_routine: [{ routineId: routines[0] }] }, '/update_routine/0', 'empty-update'],
    ['weekday and date', coordinator, routineAt({ daysOfWeek: ['mon'], dayOfMonth: 1 }), '/create_routine/0/schedule', 'schedule-invalid'],
    ['repeated weekday', coordinator, routineAt({ daysOfWeek: ['mon', 'mon'] }), '/create_routine/0/schedule', 'schedule-invalid'],
    ['April 31', coordinator, routineAt({ dayOfMonth: 31, month: 4 }), '/create_routine/0/schedule', 'schedule-unreachable'],
    ['February 29', coordinator, { update_routine: [{ routineId: routines[0], schedule: schedule({ dayOfMonth: 29, month: 2 }) }] },
      '/update_routine/0/schedule', 'schedule-beyond-horizon'],
  ])('refuses %s under the bot-turn-outcome contract', (_name, build, outcome, pointer, keyword) => {
    const schema = build();
    expect(validateResultOutcome({ contract: SCHEMA_ONLY, schema }, outcome).ok).toBe(true);
    const refused = validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, outcome);
    expect(refused).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    if (refused.ok) throw new Error('unreachable');
    expect(refused.issues.map(issue => [issue.pointer, issue.keyword])).toEqual([[pointer, keyword]]);
  });
});

describe('bot-turn-outcome.v4 threads and decision cards', () => {
  const contract = () => ({ contract: BOT_TURN_OUTCOME_CONTRACT, schema: coordinator() });

  it('is v4, and refuses v1, v2, v3 and every other SDK outcome contract before the schema', () => {
    expect(BOT_TURN_OUTCOME_CONTRACT).toBe('bot-turn-outcome.v4');
    expect(unknownSdkResultContract('bot-turn-outcome.v1')).toBe(true);
    expect(unknownSdkResultContract('bot-turn-outcome.v2')).toBe(true);
    expect(unknownSdkResultContract('bot-turn-outcome.v3')).toBe(true);
    expect(unknownSdkResultContract('bot-turn-outcome.v5')).toBe(true);
    expect(unknownSdkResultContract(BOT_TURN_OUTCOME_CONTRACT)).toBe(false);
    expect(unknownSdkResultContract('example.schema-only.v1')).toBe(false);
    // Even an outcome that the schema admits, and a schema the guard would refuse, are refused by the contract first.
    expect(validateResultOutcome({ contract: 'bot-turn-outcome.v3', schema: coordinator() }, {})).toMatchObject({ ok: false, reason: 'contract-unknown' });
    expect(validateResultOutcome({ contract: 'bot-turn-outcome.v3', schema: { pattern: 'x' } }, {})).toMatchObject({ ok: false, reason: 'contract-unknown' });
  });

  it('bounds open_thread (with provider and reason), forward_to_thread, status_note and enum caps', () => {
    expect(PROVIDER_ENUM_MAX).toBe(16);
    expect(BOT_TURN_OUTCOME_LIMITS.providerEnumMaxItems).toBe(16);
    expect(BOT_TURN_OUTCOME_LIMITS.threadTargetsMaxItems).toBe(16);
    const open = (n: number): { open_thread: OpenThreadAction[] } => ({
      open_thread: threadSlots.slice(0, n).map(localId => ({ localId, title: 'T', request: 'R', provider: models[0], reason: 'Fast lookup' })),
    });
    expect(validateResultOutcome(contract(), open(4)).ok).toBe(true);
    expect(validateResultOutcome(contract(), {
      open_thread: [...open(4).open_thread, { localId: 'new_thread_5', title: 'T', request: 'R', provider: models[0], reason: 'extra' }],
    }).ok).toBe(false);
    // Missing provider or reason, unknown provider, oversized reason, blank reason are refused.
    expect(validateResultOutcome(contract(), { open_thread: [{ localId: threadSlots[0], title: 'T', request: 'R' }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { open_thread: [{ localId: threadSlots[0], title: 'T', request: 'R', provider: 'unknown', reason: 'ok' }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { open_thread: [{ localId: threadSlots[0], title: 'T', request: 'R', provider: models[0], reason: 'x'.repeat(81) }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { open_thread: [{ localId: threadSlots[0], title: 'T', request: 'R', provider: models[0], reason: '   ' }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    expect(validateResultOutcome(contract(), { open_thread: [{ localId: threadSlots[0], title: ' ', request: 'R', provider: models[0], reason: 'ok' }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    // Shared thread-overview enum admits 16 threads and refuses 17.
    expect(validateResultOutcome(contract(), { forward_to_thread: [{ messageRef: inputIds[1], threadId: threadIds[15], note: 'see' }] }).ok).toBe(true);
    expect(validateResultOutcome(contract(), { forward_to_thread: [{ messageRef: 'other', threadId: threadIds[0] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { status_note: 'x'.repeat(120) }).ok).toBe(true);
    expect(validateResultOutcome(contract(), { status_note: 'x'.repeat(121) }).ok).toBe(false);
    const tooManyThreads = [...threadIds, id('thread', 16)] as unknown as NonEmptyIds;
    const tooManyProviders = [...providers, id('prov', 16)] as unknown as NonEmptyIds;
    expect(() => F.forwardToThread({ messageRefs: inputIds, threadIds: tooManyThreads })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.messageThread({ threadIds: tooManyThreads })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.resolveThread({ threadIds: tooManyThreads })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.retitleThread({ threadIds: tooManyThreads })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.retargetThread({ threadIds: tooManyThreads, providers: models })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.openThread({ localIds: threadSlots, providers: tooManyProviders })).toThrow(BotTurnOutcomeSchemaError);
    expect(() => F.retargetThread({ threadIds, providers: tooManyProviders })).toThrow(BotTurnOutcomeSchemaError);
  });

  it('bounds message_thread, resolve_thread (with required evidence), retitle_thread, and retarget_thread', () => {
    expect(RESOLVE_EVIDENCE_KINDS).toEqual(['link', 'diff', 'test', 'file']);
    const sampleEvidence: readonly ResolveThreadEvidence[] = [
      { kind: 'link', ref: 'https://example.com/pr/1', note: 'PR merged' },
      { kind: 'test', ref: 'vitest: 12 passed', note: 'x'.repeat(80) },
      { kind: 'file', ref: 'x'.repeat(200) },
    ];
    const msgs: MessageThreadAction[] = threadIds.slice(0, 4).map(threadId => ({ threadId, text: 'x'.repeat(1000) }));
    const resolves: ResolveThreadAction[] = threadIds.slice(0, 4).map(threadId => ({ threadId, evidence: sampleEvidence }));
    const retitles: RetitleThreadAction[] = threadIds.slice(0, 4).map(threadId => ({ threadId, title: 'x'.repeat(80) }));
    const retargets: RetargetThreadAction[] = threadIds.slice(0, 4).map(threadId => ({ threadId, provider: models[0], reason: 'x'.repeat(80) }));
    // Distinct actions may reference the same threadId in one outcome; only repeats within one action list are refused.
    expect(validateResultOutcome(contract(), {
      message_thread: msgs,
      resolve_thread: resolves,
      retitle_thread: retitles,
      retarget_thread: retargets,
    }).ok).toBe(true);
    expect(validateResultOutcome(contract(), { message_thread: [] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { message_thread: [...msgs, { threadId: threadIds[4], text: 'too many' }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { message_thread: [{ threadId: threadIds[0], text: 'x'.repeat(1001) }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { message_thread: [{ threadId: threadIds[0], text: ' ' }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    expect(validateResultOutcome(contract(), { resolve_thread: [] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [...resolves, { threadId: threadIds[4], evidence: sampleEvidence }] }).ok).toBe(false);
    // resolve_thread requires 1..3 valid evidence items (ADR-0082).
    const maxEvidence: readonly ResolveThreadEvidence[] = [
      { kind: 'diff', ref: 'commit:abc1234' },
      { kind: 'test', ref: 'vitest: 12 passed' },
      { kind: 'file', ref: 'out/report.md' },
    ];
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: maxEvidence }] }).ok).toBe(true);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [...maxEvidence, { kind: 'file', ref: 'extra.md' }] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [{ kind: 'other', ref: 'x' }] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [{ kind: 'link', ref: 'x'.repeat(201) }] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [{ kind: 'link', ref: 'https://example.com', note: 'x'.repeat(81) }] }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [{ kind: 'link', ref: '   ' }] }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    expect(validateResultOutcome(contract(), { resolve_thread: [{ threadId: threadIds[0], evidence: [{ kind: 'link', ref: 'https://example.com', note: '  ' }] }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    expect(validateResultOutcome(contract(), { retitle_thread: [{ threadId: threadIds[0], title: 'x'.repeat(81) }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { retitle_thread: [{ threadId: threadIds[0], title: ' ' }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
    expect(validateResultOutcome(contract(), { retarget_thread: [{ threadId: threadIds[0], provider: 'unknown', reason: 'r' }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { retarget_thread: [{ threadId: threadIds[0], provider: models[0], reason: 'x'.repeat(81) }] }).ok).toBe(false);
    expect(validateResultOutcome(contract(), { retarget_thread: [{ threadId: threadIds[0], provider: models[0], reason: ' ' }] })).toMatchObject({ ok: false, reason: 'contract-mismatch' });
  });

  it('bounds ask_user single_choice recommended, undoable, optional expires, and optional per-option consequence', () => {
    expect(validateResultOutcome(contract(), {
      ask_user: {
        question: 'Route this to an existing thread or open a new one?',
        answerKind: 'single_choice',
        options: [
          { id: 't1', label: 'Existing thread', consequence: 'x'.repeat(200) },
          { id: 'new', label: 'New thread' },
        ],
        recommended: 't1',
        undoable: true,
        expires: { minutes: 5, default: 't1' },
      },
    }).ok).toBe(true);
    expect(validateResultOutcome(contract(), {
      ask_user: {
        question: 'Publish release?',
        answerKind: 'single_choice',
        options: [{ id: 'yes', label: 'Publish' }, { id: 'no', label: 'Cancel' }],
        recommended: 'no',
        undoable: false,
        expires: { minutes: 10_080, default: 'no' },
      },
    }).ok).toBe(true);
    for (const badExpires of [
      { minutes: 4, default: 'a' },
      { minutes: 10_081, default: 'a' },
      { minutes: 5.5, default: 'a' },
      { minutes: 10 },
      { default: 'a' },
    ]) {
      expect(validateResultOutcome(contract(), {
        ask_user: {
          question: 'Choose',
          answerKind: 'single_choice',
          options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
          recommended: 'a',
          undoable: true,
          expires: badExpires,
        },
      }).ok, JSON.stringify(badExpires)).toBe(false);
    }
    expect(validateResultOutcome(contract(), {
      ask_user: {
        question: 'Choose',
        answerKind: 'single_choice',
        options: [
          { id: 'a', label: 'A', consequence: 'x'.repeat(201) },
          { id: 'b', label: 'B' },
        ],
        recommended: 'a',
        undoable: true,
      },
    }).ok).toBe(false);
    expect(validateResultOutcome(contract(), {
      ask_user: { question: 'Need a date?', answerKind: 'text' },
    }).ok).toBe(true);
  });

  it('bounds react messageRefs, per-Turn cap, and RGI emoji grapheme validation', () => {
    const react = (items: readonly ReactAction[]): BotTurnOutcome => ({ react: items });
    expect(BOT_TURN_OUTCOME_LIMITS.reactMaxItems).toBe(3);
    expect(REACTION_EMOJI_MAX_BYTES).toBe(32);
    // Valid RGI emoji variants: plain, variation selector, skin tone, flag, keycap, ZWJ family (<=32 UTF-8 bytes).
    for (const emoji of ['👍', '❤️', '⚠️', '🎉', '👀', '👍🏽', '🇺🇸', '1️⃣', '👨‍👩‍👧‍👦']) {
      expect(isReactionEmoji(emoji), emoji).toBe(true);
      expect(validateResultOutcome(contract(), react([{ messageRef: inputIds[0], emoji }])).ok, emoji).toBe(true);
    }
    expect(validateResultOutcome(contract(), react([
      { messageRef: inputIds[0], emoji: '👍' },
      { messageRef: inputIds[0], emoji: '🎉' },
      { messageRef: inputIds[1]!, emoji: '👍' },
    ])).ok).toBe(true);
    expect(validateResultOutcome(contract(), react([])).ok).toBe(false);
    expect(validateResultOutcome(contract(), react([
      { messageRef: inputIds[0], emoji: '👍' },
      { messageRef: inputIds[0], emoji: '❤️' },
      { messageRef: inputIds[0], emoji: '🎉' },
      { messageRef: inputIds[1]!, emoji: '👀' },
    ])).ok).toBe(false);
    expect(validateResultOutcome(contract(), react([{ messageRef: 'other', emoji: '👍' }])).ok).toBe(false);
    const tooManyRefs = Array.from({ length: BOT_TURN_OUTCOME_LIMITS.reactTargetsMaxItems + 1 }, (_, i) => id('input', i)) as unknown as NonEmptyIds;
    expect(() => F.react({ messageRefs: tooManyRefs })).toThrow(BotTurnOutcomeSchemaError);
    for (const bad of ['', ' ', 'a', '1', '#', '©', '👍👎', '👍 ', '❤', '⚠', '👨‍👩‍👧‍👦‍👧', '👩🏻‍❤️‍💋‍👨🏽', 'x'.repeat(33)]) {
      expect(isReactionEmoji(bad), JSON.stringify(bad)).toBe(false);
      expect(validateResultOutcome(contract(), react([{ messageRef: inputIds[0], emoji: bad }])).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('bounds propose_rule action enum, reason length and blank-text rejection', () => {
    const workerContract = { contract: BOT_TURN_OUTCOME_CONTRACT, schema: worker() };
    const proposal: ProposeRuleAction = { action: 'send_email', reason: 'x'.repeat(200) };
    const outcome: BotTurnOutcome = { propose_rule: proposal };
    expect(BOT_TURN_OUTCOME_LIMITS.proposeRuleReasonMaxLength).toBe(200);
    expect(validateResultOutcome(workerContract, outcome).ok).toBe(true);
    expect(validateResultOutcome(workerContract, { propose_rule: { action: 'unknown', reason: 'Confirmed twice' } }).ok).toBe(false);
    expect(validateResultOutcome(workerContract, { propose_rule: { action: 'send_email', reason: '' } }).ok).toBe(false);
    expect(validateResultOutcome(workerContract, { propose_rule: { action: 'send_email', reason: 'x'.repeat(201) } }).ok).toBe(false);
    expect(validateResultOutcome(workerContract, { propose_rule: { action: 'send_email', reason: '   ' } })).toMatchObject({
      ok: false, reason: 'contract-mismatch',
      issues: [{ pointer: '/propose_rule/reason', keyword: 'blank-text', message: 'Blank text' }],
    });
    expect(validateResultOutcome(workerContract, { propose_rule: { action: 'send_email', reason: 'ok', extra: true } }).ok).toBe(false);
    expect(validateResultOutcome(contract(), outcome).ok).toBe(false);
  });
});
