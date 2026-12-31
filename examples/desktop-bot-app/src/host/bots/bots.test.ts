/** The Bots of the desktop over real files. The test plays the device, so nothing is started. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunStore } from '@byok-sdk/store';
import { attemptId } from '@byok-sdk/kernel';
import { type ThreadId, botId, threadId, turnId } from '@byok-sdk/bot-collaboration';
import { DEFAULT_LIMITS, asksOf } from '@byok-sdk/bot-collaboration/rules';
import { BotsStage, greeting } from '../../test/bots-stage.test-support.ts';
import { modelCatalog } from '../conversation/catalog.ts';
import type { ProviderConfiguration } from '../settings/types.ts';
import { DesktopActions, checkExtension } from './action-registry.ts';
import { type EndedTurn, OWNER, mainThread, topicThread } from './contract.ts';

const BOT = botId('writer');
const MAIN = mainThread(BOT);
const HOUR = 60 * 60_000;
/** Two accounts of Claude beside its own login. */
const WORK = '00000000-0000-4000-8000-000000000001';
const HOME = '00000000-0000-4000-8000-000000000002';

let stage: BotsStage;
beforeEach(async () => { stage = await BotsStage.open(); });
afterEach(() => stage.dispose());

/** The model, login and effort of the run that the device has. */
async function placeOf(thread: ThreadId) {
  const { offer: { target } } = await stage.running(thread);
  if (target.lane !== 'harness') throw new Error('not a runtime');
  const { selection, account, effort } = target;
  return { runtime: target.harnessId, model: 'modelId' in selection ? selection.modelId : null, account: account ?? null, effort: effort ?? null };
}

const saves = (configuration: ProviderConfiguration) => stage.bots.providers.setConfiguration(configuration);
const models = async () => (await stage.bots.product.choice(stage.host.tenant, BOT)).models.map(({ id }) => id);

/** The vendor says this about the accounts, and the app has read it. It reads them once in each hour. */
async function says(usage: BotsStage['settings']['usage']): Promise<void> {
  stage.clock.advance(HOUR);
  await stage.changed({ usage });
  await models();
  await stage.changed();
}
const used = (usedRatio: number, more: object = {}) => ({ kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio, ...more }] });

/** The store of the Host that ends the app at one kind of write. */
const crashingAt = (isIt: (method: string, args: readonly unknown[]) => boolean) => (store: RunStore): RunStore => new Proxy(store, {
  get(target, name) {
    const value: unknown = Reflect.get(target, name, target);
    if (typeof value !== 'function') return value;
    return (...args: unknown[]): unknown => isIt(String(name), args) ? Promise.reject(new Error('the app ended here')) : Reflect.apply(value, target, args);
  },
});

describe('a Bot', () => {
  it('answers its owner, and goes on in the same conversation', async () => {
    await stage.bot();
    await stage.say(MAIN, 'Hello');
    const { offer } = await stage.running(MAIN);
    expect(offer.instruction).toContain('Hello');
    expect(offer.session).toEqual({ mode: 'fresh' });
    expect(await stage.finish(MAIN, { text: 'Hi!' })).toMatchObject({ end: { ending: { kind: 'succeeded' } }, answer: { text: 'Hi!' } });

    await stage.say(MAIN, 'And now?');
    expect((await stage.running(MAIN)).offer.session).toEqual({ mode: 'resume', sessionRef: 'session' });
    expect(stage.errors).toEqual([]);
  });

  it('gives its answer after the app started again in the middle of the turn', async () => {
    await stage.bot();
    const turn = await stage.say(MAIN, 'Hello');
    await stage.restart();
    await stage.running(MAIN);
    await stage.restart();
    await stage.finish(MAIN, { text: 'Hi!' });
    await stage.restart();
    expect((await stage.turn(turn)).answer?.text).toBe('Hi!');
  });

  it('stops when the owner cancels its turn', async () => {
    await stage.bot();
    await stage.say(MAIN, 'First');
    await stage.running(MAIN);
    const waits = await stage.say(MAIN, 'Second');
    await stage.host.command({ intent: { kind: 'cancel_turn', thread: MAIN, turn: waits } });
    expect((await stage.turn(waits)).end?.ending.kind).toBe('cancelled');
    await stage.finish(MAIN);
    expect((await stage.state()).running).toBeNull();
  });

  it('takes no message for a thread that is not there, and none after it was archived', async () => {
    await stage.bot();
    await expect(stage.say(threadId('other'), 'Hello')).rejects.toMatchObject({ code: 'not_found' });
    await stage.bots.roster.archive(BOT);
    await expect(stage.say(MAIN, 'Hello')).rejects.toMatchObject({ code: 'refused' });
    await expect(stage.bots.roster.save({ id: BOT, name: 'New', role: '', persona: '', model: 'claude' })).rejects.toThrow('archived');
  });

  it('starts its next turn as the owner edited it, also while that turn is about to start', async () => {
    await stage.bot();
    await stage.say(MAIN, 'Hello');
    await stage.bot('writer', { persona: 'Answer in rhymes.', model: 'codex' });
    const { offer } = await stage.running(MAIN);
    expect(offer.target).toMatchObject({ harnessId: 'codex' });
    const profile = await stage.host.turns.profile(stage.host.tenant, BOT);
    expect(profile?.instructions).toBe('Your role: Writes\n\nAnswer in rhymes.\n\nAnswer in the language of the owner.');
  });

  it('has the tools that are switched on', async () => {
    await stage.bot('writer', { toolsets: ['mail', 'notes'], skills: ['pdf'] });
    await stage.changed({ off: ['notes'] });
    const { place } = await placed(MAIN);
    expect([place.toolsets, place.skills]).toEqual([['mail'], ['pdf']]);
  });

  it('refuses a persona that no device takes, and keeps the old one', async () => {
    await stage.bot();
    await expect(stage.bot('writer', { persona: 'x'.repeat(50_000) })).rejects.toThrow('too long');
    expect(stage.store.bot('writer')?.persona).toBe('Be short.');
  });
});

/** Where the next turn of a thread runs, without starting it. */
async function placed(thread: ThreadId) {
  const found = await stage.bots.product.place(stage.host.tenant, await stage.state(thread));
  if (found.kind === 'nowhere') throw new Error(found.reason);
  return found;
}

describe('a crash between the two files', () => {
  const profile = { id: 'writer', name: 'Writer', role: '', persona: '', model: 'claude' };

  it('leaves a new Bot that only suggests and does not work yet, and the next start finishes it', async () => {
    let modes = 0;
    // The first write of the mode is the second command of a new Bot.
    await stage.restart(crashingAt((method, args) => method === 'writeRows' && JSON.stringify(args, big).includes('observe') && (modes += 1) === 1));
    await expect(stage.bots.roster.save(profile)).rejects.toThrow('the app ended here');
    expect(await stage.bots.product.isReady('writer')).toBe(false);
    expect((await stage.bots.product.choice(stage.host.tenant, BOT)).models).toEqual([]);

    await stage.restart();
    expect(await stage.host.turns.bots.bot(stage.host.tenant, BOT)).toMatchObject({ mode: 'observe' });
    await stage.say(MAIN, 'Hello');
    await stage.finish(MAIN);
    expect(stage.errors).toEqual([]);
  });

  it('keeps the mode that the owner chose when the app starts again', async () => {
    await stage.bots.roster.save(profile);
    expect(await stage.host.turns.bots.bot(stage.host.tenant, BOT)).toMatchObject({ mode: 'observe' });
    await stage.bots.roster.setMode(BOT, 'auto');
    await stage.restart();
    expect(await stage.host.turns.bots.bot(stage.host.tenant, BOT)).toMatchObject({ mode: 'auto' });
  });

  it('brings an edit and the archiving of a Bot to the Host at the next start', async () => {
    await stage.bot();
    await stage.bot('other');
    stage.store.saveBot({ id: 'writer', name: 'Poet', role: '', persona: 'Rhyme.', model: 'codex' });
    stage.store.archiveBot('other');
    await stage.restart();
    expect(await stage.host.turns.profile(stage.host.tenant, BOT)).toMatchObject({ name: 'Poet' });
    expect(await stage.host.turns.bots.bot(stage.host.tenant, botId('other'))).toMatchObject({ standing: 'archived' });
    await stage.say(MAIN, 'Hello');
    expect(await placeOf(MAIN)).toMatchObject({ runtime: 'codex' });
  });
});

const big = (_key: string, value: unknown) => typeof value === 'bigint' ? String(value) : value;

describe('the model of a main thread', () => {
  it('is that of the Bot, of the app or of the settings of the Bot, whatever is nearest', async () => {
    await stage.bot();
    expect((await placed(MAIN)).place.provider).toBe('claude');
    await saves({ coordinator: 'codex' });
    expect((await placed(MAIN)).place.provider).toBe('codex');
    await saves({ coordinator: 'codex', bots: { writer: { coordinator: 'claude:opus' } } });
    expect((await placed(MAIN)).place.provider).toBe('claude:opus');
  });

  it('can be gone, and the turn waits until the owner chooses another one', async () => {
    await stage.bot();
    await stage.changed({ missing: ['claude'], models: stage.settings.models.filter((model) => model.descriptor().id !== 'claude') });
    await stage.say(MAIN, 'Hello');
    await stage.advance();
    expect(await stage.block()).toEqual({ kind: 'no_offer', reason: 'model_unavailable' });
    await stage.bot('writer', { model: 'codex' });
    expect(await placeOf(MAIN)).toMatchObject({ runtime: 'codex' });
  });

  it('waits for the permission to run without asking, when its runtime uses tools of its own', async () => {
    await stage.bot('writer', { model: 'agy' });
    await stage.say(MAIN, 'Hello');
    await stage.advance();
    expect(await stage.block()).toEqual({ kind: 'no_offer', reason: 'tool_authorization_unsupported' });
    await stage.changed({ runsWithoutAsking: true });
    expect(await placeOf(MAIN)).toMatchObject({ runtime: 'agy' });
  });

  it('goes to another login when one has no quota left, and with none left it runs all the same', async () => {
    await stage.changed({ accounts: [WORK] });
    await stage.bot('writer', { model: 'claude:opus' });
    await stage.say(MAIN, 'Hello');
    expect(await placeOf(MAIN)).toMatchObject({ account: null });
    await stage.fail(MAIN, { class: 'quota', scope: 'account', resetsAt: new Date(stage.now + HOUR).toISOString() });
    await stage.say(MAIN, 'Again');
    expect(await placeOf(MAIN)).toMatchObject({ account: WORK });
    expect((await stage.bots.providers.view()).exhausted).toEqual([]);
    await stage.fail(MAIN, { class: 'quota', scope: 'account' });
    expect((await stage.bots.providers.view()).exhausted.map(({ provider }) => provider)).toContain('claude:opus');
    await stage.say(MAIN, 'And again');
    expect(await placeOf(MAIN)).toMatchObject({ model: 'opus', account: null });
  });
});

describe('the model of another thread', () => {
  beforeEach(() => stage.bot());

  it('is the first one in the order of the owner, without those that he switched off', async () => {
    expect((await models()).slice(0, 2)).toEqual(['claude:opus', 'claude:sonnet']);
    await saves({ overlays: { 'claude:sonnet': { priority: 1 }, 'claude:opus': { enabled: false } } });
    expect((await models())[0]).toBe('claude:sonnet');
    expect(await models()).not.toContain('claude:opus');
    const thread = await stage.thread('work');
    await stage.say(thread, 'Write');
    expect(await placeOf(thread)).toEqual({ runtime: 'claude', model: 'sonnet', account: null, effort: 'high' });
  });

  it('is only the one that the owner picked, with his effort, while it can work', async () => {
    await saves({ bots: { writer: { threadModel: { model: 'claude:haiku', effort: 'low' } } } });
    expect(await models()).toEqual(['claude:haiku']);
    const thread = await stage.thread('work');
    await stage.say(thread, 'Write');
    expect(await placeOf(thread)).toMatchObject({ model: 'haiku', effort: 'low' });
  });

  it.each([
    ['quota', { kind: 'available', rateLimited: false, windows: [{ label: 'week', usedRatio: 1 }] }, 'provider_exhausted'],
    ['a login', { kind: 'reauth_required' }, 'reauth_required'],
    ['an account', { kind: 'unavailable' }, 'unavailable'],
  ])('is another one when the picked one lacks %s, and the thread says why', async (_what, usage, reason) => {
    await saves({ bots: { writer: { threadModel: { model: 'claude:haiku' } } } });
    await says(runtime => runtime === 'claude' ? usage : { kind: 'unsupported' });
    const thread = await stage.thread('work');
    await stage.say(thread, 'Write');
    expect(await placeOf(thread)).toMatchObject({ runtime: 'codex' });
    expect((await stage.state(thread)).replaces).toEqual({ picked: 'claude:haiku', reason });
  });

  it('is also tried when nobody could read its quota', async () => {
    await says(() => { throw new Error('offline'); });
    expect(await models()).toContain('claude:opus');
  });

  it('comes back 30 seconds after a runtime said that it is too much at once', async () => {
    const busy = { ...used(0.3, { resetsAt: new Date(stage.now + 100 * HOUR).toISOString() }), rateLimited: true };
    await says(runtime => runtime === 'claude' ? busy : { kind: 'unsupported' });
    expect(await models()).not.toContain('claude:opus');
    stage.clock.advance(30_000);
    expect(await models()).toContain('claude:opus');
  });

  it('runs on the login with the most quota left, and stays there', async () => {
    const left: Record<string, number> = { [WORK]: 0.2, [HOME]: 0.1 };
    await stage.changed({ accounts: [WORK, HOME] });
    await says((_runtime, account) => used(left[account ?? ''] ?? 0.9));
    const thread = await stage.thread('work', 'claude:opus');
    await stage.say(thread, 'Write');
    expect(await placeOf(thread)).toMatchObject({ account: HOME });
    await stage.finish(thread);
    left[HOME] = 0.8;
    await stage.advance(HOUR);
    await stage.say(thread, 'More');
    expect(await placeOf(thread)).toMatchObject({ account: HOME });
    await stage.finish(thread);
    await stage.changed({ accounts: [WORK] });
    await stage.say(thread, 'More');
    const { offer } = await stage.running(thread);
    expect([offer.target.lane === 'harness' && offer.target.account, offer.session]).toEqual([WORK, { mode: 'fresh' }]);
  });

  it('waits when every login has no quota left, until the vendor gives new quota or the owner wants to try', async () => {
    const thread = await stage.thread('work', 'claude:opus');
    await stage.say(thread, 'Write');
    await stage.running(thread);
    const resetsAt = new Date(stage.now + HOUR).toISOString();
    expect((await stage.fail(thread, { class: 'quota', scope: 'account', resetsAt })).end?.ending).toMatchObject({ failure: { kind: 'quota' } });
    // The same login pays for all models of Claude.
    expect((await models()).some(id => id.startsWith('claude'))).toBe(false);
    await stage.say(thread, 'Again');
    await stage.advance();
    expect(await stage.block(thread)).toEqual({ kind: 'no_offer', reason: 'quota' });

    expect(await stage.bots.providers.nextReset()).toBe(Date.parse(resetsAt));
    await stage.advance(HOUR);
    await stage.changed();
    expect(await placeOf(thread)).toMatchObject({ model: 'opus' });
    await stage.fail(thread, { class: 'quota', scope: 'account', resetsAt: new Date(stage.now + HOUR).toISOString() });
    expect(await models()).not.toContain('claude:opus');
    await stage.bots.providers.clearExhaustion(stage.device, 'claude:opus');
    expect(await models()).toContain('claude:opus');
    expect(await models()).not.toContain('claude:sonnet');
  });

  it('that needs the permission to run without asking is named to the Bot, but not given', async () => {
    const { withheld } = await stage.bots.product.choice(stage.host.tenant, BOT);
    expect(withheld).toContain('agy:agy-opus');
    expect(await models()).not.toContain('agy:agy-opus');
    await stage.changed({ runsWithoutAsking: true });
    expect(await models()).toContain('agy:agy-opus');
  });

  it('works after the owner said what an unknown model is good for', async () => {
    expect(await models()).not.toContain('claude');
    await saves({ overlays: { claude: { note: 'My favorite', classification: { tier: 'deep', capabilities: ['long_context'] } } } });
    const { models: known } = await stage.bots.product.choice(stage.host.tenant, BOT);
    expect(known.find(({ id }) => id === 'claude')?.note).toBe('For hard work; good at long context. The owner says: My favorite');
  });
});

describe('the settings of the models', () => {
  it('offer the usual model of each runtime in the order of the brand, and then what the brand does not name', () => {
    const [claude, codex, agy] = stage.settings.models;
    const keyOnly = { descriptor: () => ({ ...claude!.descriptor(), id: 'opencode', subscription: false, providerKey: false, provider: true }) };
    const labels = { codex: { label: 'Codex' }, claude: { label: 'Claude Code' } };
    const { choices } = modelCatalog(labels, [agy!, keyOnly, claude!, codex!], []);
    expect(choices.map(({ id, label }) => [id, label])).toEqual([['codex', 'Codex'], ['claude', 'Claude Code'], ['agy', 'agy']]);
    expect(() => modelCatalog(labels, [keyOnly], [])).toThrow('No runtime of this app can run its usual model');
  });

  beforeEach(() => stage.bot());

  it('refuse a model that is gone, that cannot lead or that somebody else pays for', async () => {
    const pick = (threadModel: { model: string; effort?: string }) => saves({ bots: { writer: { threadModel } } });
    await expect(saves({ coordinator: 'gone' })).rejects.toThrow('invalid_coordinator_model');
    await expect(pick({ model: 'gone' })).rejects.toThrow('invalid_thread_model');
    await expect(pick({ model: 'codex' })).rejects.toThrow('invalid_thread_model');
    await expect(pick({ model: 'claude:haiku', effort: 'two words' })).rejects.toThrow('invalid_thread_model');
    expect((await stage.bots.providers.view()).configuration).toEqual({});
  });

  it('are still there after a restart, and a turn that waits starts with the new ones', async () => {
    await stage.say(MAIN, 'Hello');
    await saves({ coordinator: 'codex' });
    await stage.restart();
    expect((await stage.bots.providers.view()).configuration).toEqual({ coordinator: 'codex' });
    expect(await placeOf(MAIN)).toMatchObject({ runtime: 'codex' });
  });
});

describe('a turn that ended', () => {
  it('is told once with what it used, also when the app ended while it was told', async () => {
    const told: EndedTurn[] = [];
    let isBroken = true;
    const listen = () => stage.turnLog.onEnded(async ended => {
      if (isBroken) throw new Error('the app ended here');
      told.push(ended);
    });
    await stage.bot();
    listen();
    const turn = await stage.say(MAIN, 'Hello');
    await stage.finish(MAIN, { tokens: 12 });
    expect(stage.store.loggedTurns(MAIN, 0)).toEqual([]);

    isBroken = false;
    await stage.restart();
    listen();
    await stage.advance();
    await stage.advance();
    expect(told).toMatchObject([{ bot: BOT, thread: MAIN, usage: { promptTokens: 12 }, view: { turn: { id: turn } } }]);
    await stage.restart();
    listen();
    await stage.advance();
    expect(told).toHaveLength(1);
    expect(stage.store.loggedTurns(MAIN, 0)).toMatchObject([{ turn, ordinal: 1, attempt: told[0]?.attempt }]);
  });

  it('is told also when it ended before an earlier one, and keeps its list of steps', async () => {
    await stage.bot();
    const first = await stage.say(MAIN, 'First');
    const { attempt } = await stage.running(MAIN);
    stage.live.set(attempt, { todo: { done: 1, total: 2 } });
    const second = await stage.say(MAIN, 'Second');
    await stage.host.command({ intent: { kind: 'cancel_turn', thread: MAIN, turn: second } });
    await stage.advance();
    expect(stage.store.loggedTurns(MAIN, 0)).toMatchObject([{ turn: second, attempt: null }]);
    await stage.finish(MAIN);
    expect(stage.store.loggedTurns(MAIN, 0)).toMatchObject([{ turn: first, todo: { done: 1, total: 2 } }, { turn: second }]);
  });
});

describe('a tool of the app', () => {
  it('knows the turn that calls it, until the turn ends', async () => {
    await stage.bot();
    const turn = await stage.say(MAIN, 'Hello');
    const { attempt, offer: { agentRef } } = await stage.running(MAIN);
    expect(await stage.callers.running(attempt, agentRef)).toEqual({
      bot: BOT, thread: MAIN, turn, ordinal: 1, source: 'owner', authority: 'owner', clearedAt: null,
    });
    expect(await stage.callers.running(attempt, { ...agentRef, agentId: 'other' })).toBeNull();
    expect(await stage.callers.running(attemptId('other'), agentRef)).toBeNull();
    await stage.finish(MAIN);
    expect(await stage.callers.running(attempt, agentRef)).toBeNull();
  });

  it('knows no turn of a Bot from the moment that the Bot is archived', async () => {
    await stage.bot();
    await stage.say(MAIN, 'Hello');
    const { attempt, offer: { agentRef } } = await stage.running(MAIN);
    await stage.bots.roster.archive(BOT);
    expect(await stage.callers.running(attempt, agentRef)).toBeNull();
  });
});

describe('an action that a Bot can propose', () => {
  it('knows its turn when the owner has approved it, and the Bot can only choose what is offered', async () => {
    const ran: unknown[] = [];
    await stage.dispose();
    stage = await BotsStage.open(deps => [greeting(['acme/greet'], { ran: ({ input }, asker) => { ran.push([JSON.parse(input), asker]); } })(deps)]);
    await stage.bot();
    expect((await stage.host.turns.profile(stage.host.tenant, BOT))?.instructions).toContain('Greet people.');
    const thread = await stage.thread('work');
    const turn = await stage.say(thread, 'Greet Ada');
    expect(JSON.stringify((await stage.running(thread)).offer)).toContain('["Ada","Bob"]');
    await stage.finish(thread, { result: { confirmable_action: [{ action: 'acme/greet', summary: 'Greet Ada', draft: { who: 'Ada' } }] } });
    const [ask] = asksOf(await stage.state(thread));
    if (ask?.kind !== 'card') throw new Error('The Bot proposed nothing');
    const card = await stage.host.turns.bots.card(stage.host.tenant, ask.card);
    if (card === null) throw new Error('The card is gone');
    await stage.host.command({
      intent: { kind: 'decide_card', card: card.id, new: turnId('after'), by: OWNER, shown: card.digest, verdict: 'approve' },
    });
    await stage.advance();
    expect(ran).toEqual([[{ who: 'Ada' }, { bot: BOT, thread, turn }]]);
  });

  it('is refused at the start when there are more than 16, or when a product takes a name that is not its own', () => {
    const groupOf = (names: readonly string[]) => greeting(names)({ askedBy: async () => null });
    expect(() => new DesktopActions([groupOf(Array.from({ length: 17 }, (_, index) => `acme/${index}`))])).toThrow('at most 16');
    expect(() => checkExtension('acme', groupOf(['acme/greet']))).not.toThrow();
    for (const [id, name] of [['acme', 'other/greet'], ['acme', 'acme/Greet'], ['acme', 'acme'], ['rule', 'rule/greet'], ['host-tools', 'host-tools/greet']] as const) {
      expect(() => checkExtension(id, groupOf([name]))).toThrow();
    }
    // The owner decides about an action of a product each time.
    const { actions: [greet] } = groupOf(['acme/greet']);
    if (greet === undefined) throw new Error('The group has no action');
    const always = { ...greet, definition: { ...greet.definition, repeatable: true } };
    expect(() => checkExtension('acme', { actions: [always] })).toThrow('repeatable');
  });

  it('of a product is refused at the start when its drafts have no limit, because no turn could offer it', () => {
    const withSchema = (inputSchema: object) => {
      const { actions: [greet] } = greeting(['acme/greet'])({ askedBy: async () => null });
      if (greet === undefined) throw new Error('The group has no action');
      const { definition } = greet;
      return { actions: [{ ...greet, definition: { ...definition, about: { ...definition.about, inputSchema: JSON.stringify(inputSchema) } } }] };
    };
    const schemaOf = (who: object) => ({ type: 'object', additionalProperties: false, required: ['who'], properties: { who } });
    const text = { type: 'string', maxLength: 100 };
    expect(() => checkExtension('acme', withSchema(schemaOf(text)))).not.toThrow();
    for (const wrong of [
      schemaOf({ type: 'string' }), schemaOf({ type: 'array', items: text }), schemaOf({ type: 'string', maxLength: 1_000_000 }),
      { type: 'object', required: ['who'], properties: { who: text } },
    ]) expect(() => checkExtension('acme', withSchema(wrong)), JSON.stringify(wrong)).toThrow('The input schema of acme/greet has to be closed and bounded');
  });
});

describe('the work of a topic', () => {
  it('has the budget that the rest of the topic left', async () => {
    await stage.bot();
    await stage.bot('other');
    stage.store.saveChannel({ id: 'news', name: 'News', announcement: '' });
    const { topicId } = stage.store.recordTopicPost({
      actionId: 'post', author: 'user', text: 'Go', mentions: [], targets: ['writer', 'other'], tags: [], channelId: 'news', title: 'One',
    });
    stage.store.joinTopic(topicId, 'writer', 'user');
    stage.store.joinTopic(topicId, 'other', 'user');
    const mine = await stage.thread(topicThread(topicId, BOT));
    const theirs = await stage.thread(topicThread(topicId, botId('other')), null, botId('other'));
    expect((await placed(mine)).place.limits).toEqual(DEFAULT_LIMITS);

    stage.store.setTopicBudget(topicId, 100);
    await stage.say(theirs, 'Work');
    await stage.finish(theirs, { tokens: 70 });
    expect((await stage.bots.product.spending.of(topicId)).tokens).toBe(70);
    await stage.say(mine, 'Work');
    expect((await placed(mine)).place.limits.tokens).toBe(30);
    await stage.finish(mine, { tokens: 30 });
    await stage.say(mine, 'More');
    await stage.advance();
    expect(await stage.block(mine)).toEqual({ kind: 'budget_exhausted' });
  });
});

describe('the night of a Bot', () => {
  it('tidies its memory with the model for the night, or with its own when that one cannot work', async () => {
    await stage.bot();
    const { dreaming, tenant, now } = stage.host;
    const at = new Date(stage.now + HOUR);
    await dreaming.enable(tenant, OWNER, BOT, { hour: at.getUTCHours(), minute: at.getUTCMinutes(), tz: 'UTC' }, now());
    await stage.say(MAIN, 'Hello');
    await stage.finish(MAIN);
    await stage.changed({ nightModels: ['claude:haiku'] });
    await stage.advance(HOUR);
    expect(await placeOf(MAIN)).toMatchObject({ model: 'haiku' });
    await stage.finish(MAIN, { text: 'Tidied one page.' });
    expect(await dreaming.lastRecord(tenant, BOT)).toMatchObject({ outcome: 'succeeded', template: 'claude:haiku', fallback: false, report: 'Tidied one page.' });

    await stage.say(MAIN, 'More');
    await stage.finish(MAIN);
    await stage.changed({ nightModels: ['gone'] });
    await stage.advance(24 * HOUR);
    await stage.finish(MAIN);
    expect(await dreaming.lastRecord(tenant, BOT)).toMatchObject({ template: 'claude', fallback: true });
  });
});
