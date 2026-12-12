import { expect, it } from 'vitest';
import { addTurn, type Turn } from './turn';
import { BotTurnOutcomeSchemaError, BOT_TURN_OUTCOME_CONTRACT, PROVIDER_ENUM_MAX, validateResultOutcome, type ResultSchema } from '@byok-sdk/protocol';
import { applyDraftChoices, COORDINATOR_SYSTEM_PROMPT, DEFAULT_CONFIRMABLE, DRAFT_CHOICE_MAX_LENGTH, DRAFT_CHOICE_VALUES_MAX, EXECUTOR_SYSTEM_PROMPT,
  outcomeOffer, outcomeSchema, runDeadlineOf, SYSTEM_PROMPT, SYSTEM_PROMPT_MAX, systemPrompt, type ContextState, type DraftChoices } from './schema';
import { PROPOSE_RULE_ACTION, PROPOSE_RULE_RUN_DEADLINE_MS } from './standing-rules';
import { addMainThread, addThread, mainThreadId, ownerThreadId, routineThreadId, THREAD_OVERVIEW_MAX, type ThreadOverviewMeta } from './threads';
import { watchThreadId } from './watches';


it('ADR-057 D2 / #881: splits coordinator and executor prompts, narrows per role, and keeps SYSTEM_PROMPT_MAX bounding both', () => {
  expect(COORDINATOR_SYSTEM_PROMPT).toContain("You are the owner's coordinator (main thread)");
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('Never edit files or run tasks directly yourself');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('ContextPack.providers');
  // Claude Projects-style split: main answers from what it has or one quick lookup; multi-step work goes to a thread first.
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('call open_thread right away, before any tool use');
  expect(EXECUTOR_SYSTEM_PROMPT).not.toContain('before any tool use');
  expect(systemPrompt(['ask_user'], undefined, 'coordinator')).not.toContain('one quick lookup');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('ContextPack.threads');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain("open a new thread");
  expect(COORDINATOR_SYSTEM_PROMPT).toContain("Forwarded to 'X'");
  expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('confirmable_action');
  expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('continue_thread');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('undoable');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('expires');
  expect(COORDINATOR_SYSTEM_PROMPT).toContain('evidence');

  expect(EXECUTOR_SYSTEM_PROMPT).toContain('You are an executor thread working on one task');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('remembering long-term in your report');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('confirmable_action');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('continue_thread');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('undoable');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('expires');
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('evidence');
  expect(EXECUTOR_SYSTEM_PROMPT).not.toContain('open_thread');
  expect(EXECUTOR_SYSTEM_PROMPT).not.toContain('forward_to_thread');

  const coordinatorNarrow = systemPrompt(['open_thread', 'status_note'], undefined, 'coordinator');
  expect(coordinatorNarrow).toContain('open_thread');
  expect(coordinatorNarrow).not.toContain('ask_user');
  expect(coordinatorNarrow).not.toContain('continue_thread');

  const executorContinueOnly = systemPrompt(['continue_thread'], undefined, 'executor').toLowerCase();
  for (const name of ['ask_user', 'confirmable_action', 'open_thread', 'resolve_thread', 'react']) expect(executorContinueOnly, name).not.toContain(name);
  expect(executorContinueOnly).toContain('continue_thread');

  const watchHitPrompt = systemPrompt(['ask_user', 'open_thread', 'status_note'], undefined, 'executor');
  expect(watchHitPrompt).toContain('open_thread');
  expect(watchHitPrompt).toContain('ask_user');
  expect(watchHitPrompt).not.toContain('confirmable_action');

  for (const prompt of [COORDINATOR_SYSTEM_PROMPT, EXECUTOR_SYSTEM_PROMPT]) {
    expect(Buffer.byteLength(SYSTEM_PROMPT, 'utf8')).toBeGreaterThanOrEqual(Buffer.byteLength(prompt, 'utf8'));
  }
  for (const role of ['coordinator', 'executor'] as const) {
    for (const watch of [undefined, 'connected', 'none', 'upgrade_needed'] as const) {
      expect(Buffer.byteLength(SYSTEM_PROMPT_MAX, 'utf8')).toBeGreaterThanOrEqual(Buffer.byteLength(systemPrompt(undefined, watch, role), 'utf8'));
    }
  }
});

it('#953: never offers update_routine for a sealed routine, and still offers cancel_routine', () => {
  const state = { team: { bots: { main: { id: 'main', name: 'Main', role: 'Owner', mainBot: true, archived: false, readyRevision: '1' } }, notes: [],
    homeOperations: [] } } as unknown as ContextState;
  const plain = { id: 'plain-1', owner: 'main', lifecycle: 'active' }, sealed = { id: 'sealed-1', owner: 'main', lifecycle: 'active', definition: { sealed: true as const } };
  const actions = (routines: object[]) => outcomeSchema('main', state, undefined, ['default'], routines as never).properties as Record<string, unknown>;
  const both = actions([plain, sealed]);
  expect(JSON.stringify(both.update_routine)).toContain('"plain-1"');
  expect(JSON.stringify(both.update_routine)).not.toContain('"sealed-1"');
  expect(JSON.stringify(both.cancel_routine)).toContain('"sealed-1"');
  const only = actions([sealed]);
  expect(only.update_routine).toBeUndefined();
  expect(JSON.stringify(only.cancel_routine)).toContain('"sealed-1"');
});

/** ADR-058 D2: a browser draft whose `basedOn` the Host narrows per Bot, and a field that it never names. */
const BROWSER_DRAFT: ResultSchema = { type: 'object', additionalProperties: false, required: ['basedOn', 'mode', 'url'], properties: {
  basedOn: { enum: ['fresh'] }, mode: { enum: ['read', 'write'] }, url: { type: 'string', minLength: 1, maxLength: 200 } } };
const BROWSER_OFFER = outcomeOffer({ confirmable: [{ action: 'browser_run', draft: BROWSER_DRAFT, runDeadlineMs: 60_000 },
  { action: 'send_message', draft: DEFAULT_CONFIRMABLE[0].draft, runDeadlineMs: 30_000 }] });

it('ADR-058 D2: replaces only the named draft enums with the choices, and leaves the offer as it was', () => {
  const offerCopy = structuredClone(BROWSER_OFFER);
  const [browser, message] = applyDraftChoices(BROWSER_OFFER, { browser_run: { basedOn: ['obs-7', 'fresh'] } });
  expect(browser!.draft.properties).toEqual({ ...BROWSER_DRAFT.properties, basedOn: { enum: ['obs-7', 'fresh'] } });
  expect(browser).toMatchObject({ action: 'browser_run', runDeadlineMs: 60_000, draft: { required: ['basedOn', 'mode', 'url'] } });
  expect(message).toBe(BROWSER_OFFER.confirmable![1]);
  expect(BROWSER_OFFER).toEqual(offerCopy);
  // No named action: the offered branches as they are. No offer: the default branch.
  expect(applyDraftChoices(BROWSER_OFFER, {})).toEqual(BROWSER_OFFER.confirmable);
  expect(applyDraftChoices(undefined, {})).toEqual(DEFAULT_CONFIRMABLE);
  const max = Array.from({ length: DRAFT_CHOICE_VALUES_MAX }, (_, n) => `${n}`.padEnd(DRAFT_CHOICE_MAX_LENGTH, 'x'));
  expect(applyDraftChoices(BROWSER_OFFER, { browser_run: { basedOn: max } })[0]!.draft.properties!.basedOn!.enum).toEqual(max);
});

it('replaces items.enum on top-level string-enum array properties and narrows optional-empty arrays to maxItems: 0', () => {
  const multiDraft: ResultSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['model', 'tools', 'requiredTags', 'notes', 'numbers'],
    properties: {
      model: { type: 'string', enum: ['default'] },
      tools: { type: 'array', maxItems: 16, items: { type: 'string', enum: ['default'] } },
      requiredTags: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: ['a'] } },
      notes: { type: 'array', maxItems: 4, items: { type: 'string', maxLength: 20 } },
      numbers: { type: 'array', maxItems: 4, items: { enum: [1, 2] } },
    },
  };
  const multiOffer = outcomeOffer({ confirmable: [{ action: 'create_bot', draft: multiDraft, runDeadlineMs: 15_000 }] });
  const copy = structuredClone(multiOffer);

  const [filled] = applyDraftChoices(multiOffer, { create_bot: { model: ['pi', 'claude'], tools: ['docs', 'search'] } });
  expect(filled!.draft.properties!.model).toEqual({ type: 'string', enum: ['pi', 'claude'] });
  expect(filled!.draft.properties!.tools).toEqual({ type: 'array', maxItems: 16, items: { type: 'string', enum: ['docs', 'search'] } });
  expect(filled!.draft.properties!.requiredTags).toEqual(multiDraft.properties!.requiredTags);
  expect(multiOffer).toEqual(copy);

  const [emptyTools] = applyDraftChoices(multiOffer, { create_bot: { tools: [] } });
  expect(emptyTools!.draft.properties!.tools).toEqual({ type: 'array', maxItems: 0, items: { type: 'string' } });

  // Validate empty vs non-empty against the frozen executor outcome schema.
  const work = ownerThreadId('main', 'work');
  const state = { team: { bots: { main: { id: 'main', name: 'Main', role: 'Owner', mainBot: true, archived: false, readyRevision: '1' } }, notes: [],
    homeOperations: [] }, turns: {},
    threads: { [work]: { id: work, botId: 'main', title: 'Work', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 0 } } } as unknown as ContextState;
  const turn: Turn = { id: 't1', root: 't1', botId: 'main', threadId: work, ordinal: 1, source: 'user', request: 'Make a Bot', status: 'queued', authority: 'owner' };
  const schema = outcomeSchema('main', state, turn, ['default'], [], multiOffer, undefined, { create_bot: { model: ['pi'], tools: [] } });
  const baseDraft = { model: 'pi', requiredTags: ['a'], notes: [], numbers: [] };
  expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, {
    confirmable_action: [{ action: 'create_bot', summary: 'Create', draft: { ...baseDraft, tools: [] } }],
  }).ok).toBe(true);
  expect(validateResultOutcome({ contract: BOT_TURN_OUTCOME_CONTRACT, schema }, {
    confirmable_action: [{ action: 'create_bot', summary: 'Create', draft: { ...baseDraft, tools: ['default'] } }],
  }).ok).toBe(false);

  expect(() => applyDraftChoices(multiOffer, { create_bot: { requiredTags: [] } })).toThrow(`have 1 to ${DRAFT_CHOICE_VALUES_MAX} values`);
  expect(() => applyDraftChoices(multiOffer, { create_bot: { notes: ['a'] } })).toThrow('The create_bot draft declares no top-level string enum notes');
  expect(() => applyDraftChoices(multiOffer, { create_bot: { numbers: ['1'] } })).toThrow('The create_bot draft declares no top-level string enum numbers');
  expect(() => applyDraftChoices(multiOffer, {
    create_bot: { tools: Array.from({ length: DRAFT_CHOICE_VALUES_MAX + 1 }, (_, n) => `t${n}`) },
  })).toThrow(`have 0 to ${DRAFT_CHOICE_VALUES_MAX} values`);
});

it.each<[string, unknown, string]>([
  ['an action that the offer lacks', { desktop_run: { basedOn: ['fresh'] } }, 'Draft choices name desktop_run, which the offer has no branch for'],
  ['a property that the draft does not declare', { browser_run: { origin: ['fresh'] } }, 'The browser_run draft declares no top-level string enum origin'],
  ['a property that is not an enum', { browser_run: { url: ['https://example.com'] } }, 'The browser_run draft declares no top-level string enum url'],
  ['an inherited property name', { browser_run: { toString: ['fresh'] } }, 'The browser_run draft declares no top-level string enum toString'],
  ['no value', { browser_run: { basedOn: [] } }, `Draft choices of browser_run.basedOn have 1 to ${DRAFT_CHOICE_VALUES_MAX} values`],
  ['too many values', { browser_run: { basedOn: Array.from({ length: DRAFT_CHOICE_VALUES_MAX + 1 }, (_, n) => `obs-${n}`) } },
    `Draft choices of browser_run.basedOn have 1 to ${DRAFT_CHOICE_VALUES_MAX} values`],
  ['a value list that is not an array', { browser_run: { basedOn: 'fresh' } }, 'Draft choices of browser_run.basedOn have 1 to'],
  ['a duplicate value', { browser_run: { basedOn: ['fresh', 'fresh'] } }, 'Each draft choice of browser_run.basedOn must be distinct'],
  ['an empty value', { browser_run: { basedOn: [''] } }, `Each draft choice of browser_run.basedOn is a string of 1 to ${DRAFT_CHOICE_MAX_LENGTH} characters`],
  ['a long value', { browser_run: { basedOn: ['x'.repeat(DRAFT_CHOICE_MAX_LENGTH + 1)] } }, 'Each draft choice of browser_run.basedOn is a string'],
  ['a value that is not a string', { browser_run: { basedOn: [7] } }, 'Each draft choice of browser_run.basedOn is a string'],
  ['choices of an action that are not an object', { browser_run: ['fresh'] }, 'Draft choices of browser_run must be a plain object'],
  ['choices that are a promise', Promise.resolve({}), 'Draft choices must be a plain object'],
])('ADR-058 D2: refuses %s', (_name, choices, message) => {
  expect(() => applyDraftChoices(BROWSER_OFFER, choices as DraftChoices)).toThrow(message);
});

it('ADR-058 D2: an executor Turn schema takes the choices in the confirmable_action draft, and keeps the static enum without them', () => {
  const work = ownerThreadId('main', 'work');
  const state = { team: { bots: { main: { id: 'main', name: 'Main', role: 'Owner', mainBot: true, archived: false, readyRevision: '1' } }, notes: [],
    homeOperations: [] }, turns: {},
    threads: { [work]: { id: work, botId: 'main', title: 'Work', origin: 'owner', state: 'open', createdAt: 0, lastTurnOrdinal: 0 } } } as unknown as ContextState;
  const turn: Turn = { id: 't1', root: 't1', botId: 'main', threadId: work, ordinal: 1, source: 'user', request: 'Open', status: 'queued', authority: 'owner' };
  const basedOn = (choices?: DraftChoices) => outcomeSchema('main', state, turn, ['default'], [], BROWSER_OFFER, undefined, choices)
    .properties!.confirmable_action!.items!.oneOf![0]!.properties!.draft!.properties!.basedOn!.enum;
  expect(basedOn({ browser_run: { basedOn: ['obs-7', 'fresh'] } })).toEqual(['obs-7', 'fresh']);
  expect(basedOn()).toEqual(['fresh']);
  expect(() => basedOn({ browser_run: { basedOn: [] as never } })).toThrow('have 1 to');
});

it('ADR-057 D2 / D5: composes role-specific v4 schemas for main, executor threads, and watch hits', () => {
  const bot = (id: string, mainBot: boolean) => ({ id, name: id, role: 'Member', mainBot, archived: false, readyRevision: '1' });
  const state = {
    team: { bots: { main: bot('main', true), peer: bot('peer', false) }, notes: [], homeOperations: [] },
    turns: {}, budgets: {}, threads: {},
  };
  addMainThread(state, 'main', 0);
  addMainThread(state, 'peer', 0);
  const work = addThread(state, { id: ownerThreadId('main', 'w1'), botId: 'main', title: 'Work', origin: 'owner', createdAt: 1 });
  const routineT = addThread(state, { id: routineThreadId('main', 'r1'), botId: 'main', title: 'Daily', origin: 'routine', createdAt: 2 });
  const watchT = addThread(state, { id: watchThreadId('main', 'w1'), botId: 'main', title: 'Price', origin: 'watch', createdAt: 3 });
  const mainTurn = addTurn(state as never, { id: 'm1', root: 'm1', source: 'user', request: 'Plan', botId: 'main', threadId: mainThreadId('main'), authority: 'owner' });

  // Coordinator main Turn with providers
  const mainSchema = outcomeSchema('main', state as unknown as ContextState, mainTurn, ['default'], [], undefined, undefined, undefined, undefined, ['fast', 'deep']);
  const mainProps = mainSchema.properties!;
  expect(mainProps).not.toHaveProperty('confirmable_action');
  expect(mainProps).not.toHaveProperty('continue_thread');
  expect(mainProps.open_thread!.items!.properties!.provider!.enum).toEqual(['fast', 'deep']);
  expect(mainProps.retarget_thread!.items!.properties!.provider!.enum).toEqual(['fast', 'deep']);
  const expectedAllTargets = [watchT.id, routineT.id, work.id];
  expect(mainProps.message_thread!.items!.properties!.threadId!.enum).toEqual(expectedAllTargets);
  expect(mainProps.forward_to_thread!.items!.properties!.threadId!.enum).toEqual(expectedAllTargets);
  expect(mainProps.retitle_thread!.items!.properties!.threadId!.enum).toEqual(expectedAllTargets);
  expect(mainProps.retarget_thread!.items!.properties!.threadId!.enum).toEqual(expectedAllTargets);
  // resolve_thread excludes routine and watch threads
  expect(mainProps.resolve_thread!.items!.properties!.threadId!.enum).toEqual([work.id]);
  expect(mainProps).not.toHaveProperty('create_bot');
  expect(mainProps).not.toHaveProperty('update_bot');
  expect(mainProps).not.toHaveProperty('delete_bot');
  expect(mainProps).toHaveProperty('team_note');
  expect(mainProps).toHaveProperty('team_note');
  expect(mainProps).toHaveProperty('create_routine');

  // Empty provider list omits open_thread and retarget_thread
  const noProviders = outcomeSchema('main', state as unknown as ContextState, mainTurn, ['default'], [], undefined, undefined, undefined, undefined, []);
  expect(noProviders.properties).not.toHaveProperty('open_thread');
  expect(noProviders.properties).not.toHaveProperty('retarget_thread');
  expect(noProviders.properties).toHaveProperty('message_thread');

  // Over PROVIDER_ENUM_MAX throws
  const tooManyProviders = Array.from({ length: PROVIDER_ENUM_MAX + 1 }, (_, i) => `p${i}`);
  expect(() => outcomeSchema('main', state as unknown as ContextState, mainTurn, ['default'], [], undefined, undefined, undefined, undefined, tooManyProviders))
    .toThrow(BotTurnOutcomeSchemaError);

  // Executor owner thread: continue_thread, confirmable_action, own resolve_thread, no coordinator actions or team management
  const workTurn = addTurn(state as never, { id: 'e1', root: 'e1', source: 'user', request: 'Do work', botId: 'main', threadId: work.id, authority: 'owner' });
  const execSchema = outcomeSchema('main', state as unknown as ContextState, workTurn, ['default'], [], undefined, undefined, undefined, undefined, ['fast']);
  const execProps = execSchema.properties!;
  expect(execProps).toHaveProperty('continue_thread');
  expect(execProps).toHaveProperty('confirmable_action');
  expect(execProps.propose_rule!.properties!.action!.enum).toEqual(['send_message']);
  expect(mainProps).not.toHaveProperty('propose_rule');
  expect(execProps.resolve_thread!.items!.properties!.threadId!.enum).toEqual([work.id]);
  for (const forbidden of ['open_thread', 'message_thread', 'forward_to_thread', 'retitle_thread', 'retarget_thread',
    'create_routine', 'update_routine', 'cancel_routine', 'create_bot', 'team_note']) {
    expect(execProps, forbidden).not.toHaveProperty(forbidden);
  }

  // Routine and watch executor threads omit resolve_thread
  const routineTurn = addTurn(state as never, { id: 'rt1', root: 'rt1', source: 'routine', request: 'Check', botId: 'main', threadId: routineT.id, authority: 'bot' });
  expect(outcomeSchema('main', state as unknown as ContextState, routineTurn).properties).not.toHaveProperty('resolve_thread');
  const watchUserTurn = addTurn(state as never, { id: 'wu1', root: 'wu1', source: 'user', request: 'Tune', botId: 'main', threadId: watchT.id, authority: 'owner' });
  expect(outcomeSchema('main', state as unknown as ContextState, watchUserTurn).properties).not.toHaveProperty('resolve_thread');

  // Watch hit Turn: only ask_user, open_thread (when providers non-empty), status_note
  const hitTurn = addTurn(state as never, { id: 'wh1', root: 'wh1', source: 'watch', request: 'Hit', botId: 'main', threadId: watchT.id, authority: 'bot' });
  const hitWithProviders = outcomeSchema('main', state as unknown as ContextState, hitTurn, ['default'], [], undefined, undefined, undefined, undefined, ['fast']);
  expect(Object.keys(hitWithProviders.properties!).sort()).toEqual(['ask_user', 'open_thread', 'status_note']);
  const hitWithoutProviders = outcomeSchema('main', state as unknown as ContextState, hitTurn, ['default'], [], undefined, undefined, undefined, undefined, []);
  expect(Object.keys(hitWithoutProviders.properties!).sort()).toEqual(['ask_user', 'status_note']);
});

it('ADR-057 D7 R5: shared thread-overview enum caps at 16 with needs_you threads prioritized first', () => {
  const state = {
    team: { bots: { main: { id: 'main', name: 'Main', role: 'Owner', mainBot: true, archived: false, readyRevision: '1' } }, notes: [], homeOperations: [] },
    turns: {}, budgets: {}, threads: {},
  };
  addMainThread(state, 'main', 0);
  const meta: Record<string, ThreadOverviewMeta> = {};
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    const id = ownerThreadId('main', `t-${i}`);
    ids.push(id);
    addThread(state, { id, botId: 'main', title: `Topic ${i}`, origin: 'owner', createdAt: i });
    addTurn(state as never, { id: `turn-${i}`, root: `turn-${i}`, source: 'user', request: `Req ${i}`, botId: 'main', threadId: id, authority: 'owner' });
  }
  // Mark two oldest threads as needs_you: they must come ahead of newer idle threads
  meta[ids[0]!] = { status: 'needs_you', reason: { kind: 'question', questionId: 'q0' } };
  meta[ids[1]!] = { status: 'needs_you', reason: { kind: 'card', cardId: 'c1' } };
  const mainTurn = addTurn(state as never, { id: 'm1', root: 'm1', source: 'user', request: 'Route', botId: 'main', threadId: mainThreadId('main'), authority: 'owner' });
  const schema = outcomeSchema('main', state as unknown as ContextState, mainTurn, ['default'], [], undefined, undefined, undefined, undefined, ['fast'], meta);
  const targets = schema.properties!.message_thread!.items!.properties!.threadId!.enum as string[];
  expect(targets).toHaveLength(THREAD_OVERVIEW_MAX);
  expect(targets.slice(0, 2)).toEqual([ids[1], ids[0]]);
  for (const kind of ['forward_to_thread', 'resolve_thread', 'retitle_thread', 'retarget_thread'] as const) {
    expect(schema.properties![kind]!.items!.properties!.threadId!.enum).toEqual(targets);
  }
});

it('ADR-0084: reserves propose_rule in outcomeOffer, gives it a run deadline, and includes prompt guidance on executor only', () => {
  expect(() => outcomeOffer({ confirmable: [{ action: PROPOSE_RULE_ACTION, draft: DEFAULT_CONFIRMABLE[0].draft, runDeadlineMs: 15_000 }] }))
    .toThrow(`The confirmable action ${PROPOSE_RULE_ACTION} is K8's own standing-rule proposal branch`);
  expect(runDeadlineOf(undefined, PROPOSE_RULE_ACTION)).toBe(PROPOSE_RULE_RUN_DEADLINE_MS);
  expect(EXECUTOR_SYSTEM_PROMPT).toContain('propose_rule');
  expect(COORDINATOR_SYSTEM_PROMPT).not.toContain('propose_rule');
  expect(systemPrompt(['confirmable_action'], undefined, 'executor')).not.toContain('propose_rule');
});
