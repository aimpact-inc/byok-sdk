/** From a proposal of a Bot over the word of its owner to the action, which happens at most once. */
import { ExtensionError } from '@byok-sdk/host/extensions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_OUTCOME_OFFER, Turns, turnId } from '../../index.js';
import { APPROVAL_MS, type Card, DEFAULT_ANSWER_MIN_MS, REPORT_MS, asksOf } from '../../rules/index.js';
import { refusedWith } from '../../store/__tests__/stage.js';
import { BOT, DAY_MS, DRAFT, MAIN, OTHER, OWNER, SEND, Stage, TENANT, breaking, opens, proposes } from './stage.js';

let stage: Stage;
afterEach(() => stage.dispose());

const MINUTE_MS = 60_000;
const DONE = { kind: 'done', result: 'mail 1' };

/** A worker proposed to send the mail, and the owner sees the card. */
async function proposed(): Promise<Card> {
  stage = await Stage.open();
  await stage.completes(await stage.worker(), 'please', { session: 's2', document: proposes('a', DRAFT) });
  return stage.card();
}

/** The owner approved the card, and its action can start. */
async function approved() {
  const card = await proposed();
  await stage.decides(card);
  const [found, ...others] = await stage.advance();
  if (!found || others.length > 0) throw new Error('Not one card is approved');
  return { card, approved: found };
}

/** Another process of the Host over the same store. */
const another = () => new Turns({ runs: stage.host.runs, clock: stage.clock, keepMs: BigInt(7 * DAY_MS) });

describe('an action', () => {
  it('happens once, as the owner saw it, also when two processes start it', async () => {
    const card = await proposed();
    expect(await stage.advance()).toEqual([]);
    if (card.proposal.kind !== 'action') throw new Error('It proposes no action');
    expect(card.proposal.draft).toBe(DRAFT);
    await expect(stage.decides(card, OTHER)).rejects.toMatchObject({ code: 'not_found' });
    await stage.decides(card);
    const [found] = await stage.advance();
    if (!found) throw new Error('No card is approved');

    await Promise.all([stage.turns.act(found), another().act(found), stage.turns.act(found)]);
    expect(stage.mails.sent).toEqual([DRAFT]);
    expect(await stage.outcome(card)).toEqual(DONE);
    // The thread goes on with it.
    const next = await stage.offer();
    expect(next.session).toBe('s2');
    expect(next.text.startsWith('# How your request ended (data)')).toBe(true);
    expect(next.text).toContain('mail 1');
    await stage.turns.act(found);
    expect(stage.mails.sent).toHaveLength(1);
  });

  it('happens once when the Host ends between the word of the owner and the action', async () => {
    const card = await proposed();
    await stage.decides(card);
    await stage.restart();
    const [found] = await stage.advance();
    if (!found) throw new Error('No card is approved');
    // This process took it and ends before it did anything.
    await stage.restart();
    stage.clock.advance(MINUTE_MS);
    expect(await stage.advance()).toEqual([found]);
    await stage.turns.act(found);
    expect(stage.mails.sent).toHaveLength(1);
    expect(await stage.outcome(card)).toEqual(DONE);
  });

  it('happens once when the Host ends between the action and its receipt', async () => {
    const card = await proposed();
    let isBroken = false;
    await stage.restart(breaking(() => isBroken));
    await stage.decides(card);
    const [found] = await stage.advance();
    if (!found) throw new Error('No card is approved');
    stage.mails.afterwards = () => { isBroken = true; };
    await expect(stage.turns.act(found)).rejects.toThrow('the store is gone');
    expect(stage.mails.sent).toHaveLength(1);

    await stage.restart();
    // Nobody can claim it a second time.
    await stage.turns.act(found);
    expect(await stage.outcome(card)).toBeNull();
    stage.clock.advance(MINUTE_MS);
    expect(await stage.turns.actions.advance()).toEqual([]);
    expect(stage.mails.sent).toHaveLength(1);
    expect(await stage.outcome(card)).toEqual(DONE);
    expect((await stage.workerOffer()).text).toContain('mail 1');
  });

  it('whose end is learned late is told once, in the next message', async () => {
    const { card, approved: found } = await approved();
    stage.mails.isMute = true;
    const { turns } = stage;
    // The owner stops it after the mail went out.
    const isSent = new Promise<void>(sent => { stage.mails.afterwards = sent; });
    const acts = turns.act(found);
    await isSent;
    await stage.commands({ kind: 'cancel_action', card: card.id, new: turnId('stopped'), by: OWNER });
    expect((await turns.advance(stage.now)).failed).toEqual([]);
    await acts;
    expect(await stage.outcome(card)).toMatchObject({ kind: 'unknown' });
    const next = await stage.offer();
    expect(next.text).toContain('it may have happened');

    // The turn has started when the Host learns how the action ended.
    stage.clock.advance(MINUTE_MS);
    expect(await stage.turns.actions.advance()).toEqual([]);
    expect(await stage.outcome(card)).toMatchObject({ kind: 'unknown', later: { kind: 'learned', report: DONE } });
    await stage.completes(next, 'I wait', { session: 's2' });
    // The main thread hears of the end of the work.
    const main = await stage.offer();
    expect(main.text).toContain('# News of your threads');
    await stage.completes(main, 'it is done', { session: 's1' });
    expect(await stage.offers()).toEqual([]);

    for (const isTold of [true, false]) {
      await stage.says('and?', { thread: card.about.thread });
      const offer = await stage.offer();
      expect(offer.text.includes('# What became of your earlier requests')).toBe(isTold);
      expect(offer.text.includes('mail 1')).toBe(isTold);
      await stage.completes(offer, 'good', { session: 's2' });
    }
    expect(stage.mails.sent).toHaveLength(1);
  });

  it('that ends after a stop of its Bot is told in the next message', async () => {
    const card = await proposed();
    let isBroken = false;
    await stage.restart(breaking(() => isBroken));
    await stage.decides(card);
    const [found] = await stage.advance();
    if (!found) throw new Error('No card is approved');
    stage.mails.afterwards = () => { isBroken = true; };
    await expect(stage.turns.act(found)).rejects.toThrow();
    await stage.restart();
    await stage.commands({ kind: 'set_standing', bot: BOT, standing: 'suspended' });
    stage.clock.advance(MINUTE_MS);
    expect(await stage.offers()).toEqual([]);
    expect(await stage.turns.actions.advance()).toEqual([]);
    expect(await stage.outcome(card)).toMatchObject(DONE);
    await stage.commands({ kind: 'set_standing', bot: BOT, standing: 'active' });
    expect(await stage.offers()).toEqual([]);
    await stage.says('and?', { thread: card.about.thread });
    expect((await stage.offer()).text).toContain('mail 1');
  });

  it('that waits for the owner is known to a new session of its thread', async () => {
    const card = await proposed();
    stage.settings.toolsVersion = '2';
    await stage.says('and?', { thread: card.about.thread });
    const next = await stage.workerOffer();
    expect(next.session).toBeNull();
    expect(next.text).toMatch(/"openRequests":\[\{[^\]]*"Greet"/);
  });

  it('without its account waits, holds up nobody, and starts when the account is back', async () => {
    const { card, approved: found } = await approved();
    stage.settings.account = null;
    await expect(stage.turns.act(found)).rejects.toBeInstanceOf(ExtensionError);
    // It is no use to ask for the account each minute.
    stage.clock.advance(2 * MINUTE_MS);
    expect(await stage.advance()).toEqual([]);
    // The owner does not wait for the account.
    await stage.says('and?', { thread: card.about.thread });
    await stage.advance();
    const next = (await stage.reads()).offers.find(({ isCoordinator }) => !isCoordinator);
    if (!next) throw new Error('The message waits');
    expect(next.text.endsWith('and?')).toBe(true);
    await stage.completes(next, 'I wait', { session: 's2' });
    stage.settings.account = 'a';
    stage.clock.advance(11 * MINUTE_MS);
    const [again] = await stage.advance();
    if (!again) throw new Error('The card is lost');
    await stage.turns.act(again);
    expect(stage.mails.sent).toHaveLength(1);
  });

  it('without its account takes no place from a message that waits for a full device', async () => {
    stage = await Stage.open();
    stage.settings.deviceLimit = 2;
    await stage.says('go');
    await stage.completes(await stage.offer(), 'ok', { session: 's1', document: opens('a', 'b') });
    await stage.completes(await stage.offer(), 'please', { session: 's2', document: proposes('a', DRAFT) });
    const other = await stage.workerOffer();
    const card = await stage.card();
    await stage.decides(card);
    await stage.says('more', { thread: card.about.thread });
    const [found] = await stage.advance();
    if (!found) throw new Error('No card is approved');
    stage.settings.account = null;
    await expect(stage.turns.act(found)).rejects.toBeInstanceOf(ExtensionError);
    expect(await stage.offers()).toEqual([]);
    await stage.completes(other, 'done', { session: 's3' });
    await stage.advance();
    const next = (await stage.reads()).offers.find(({ isCoordinator }) => !isCoordinator);
    expect(next?.text).toContain('more');
  });

  it('that the owner stops before it started never happens', async () => {
    const { card, approved: found } = await approved();
    stage.settings.meanwhile.account = async () => {
      await stage.commands({ kind: 'cancel_action', card: card.id, new: turnId('stopped'), by: OWNER });
      expect((await stage.turns.advance(stage.now)).failed).toEqual([]);
    };
    await stage.turns.act(found);
    expect(stage.mails.sent).toEqual([]);
    expect(asksOf(await stage.thread(card.about.thread))).toEqual([]);
  });

  it('whose account is looked up when the Host stops starts soon after the next start of the Host', async () => {
    const { card, approved: found } = await approved();
    stage.settings.meanwhile.account = () => {
      stage.host.stop.abort();
      return new Promise(() => {});
    };
    await stage.turns.act(found);
    await stage.restart();
    stage.clock.advance(MINUTE_MS);
    expect(await stage.advance()).toEqual([found]);
    await stage.turns.act(found);
    expect(stage.mails.sent).toHaveLength(1);
    expect(await stage.outcome(card)).toEqual(DONE);
  });

  it('that nobody starts in time never happens, and the Bot hears of it', async () => {
    const { card, approved: found } = await approved();
    stage.clock.advance(APPROVAL_MS);
    const next = await stage.workerOffer();
    expect(next.text.startsWith('# How your request ended (data)')).toBe(true);
    await stage.turns.act(found);
    expect(stage.mails.sent).toEqual([]);
    expect(await stage.outcome(card)).not.toMatchObject({ kind: 'done' });
  });

  it('starts by itself on the timer of the Host', async () => {
    const card = await proposed();
    await stage.decides(card);
    stage.clock.advance(1);
    const onError = vi.fn();
    expect(await stage.turns.waking(onError).advance(stage.now)).toEqual([]);
    await vi.waitFor(async () => expect(await stage.outcome(card)).toEqual(DONE));
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('a rule of the owner', () => {
  it('that the Bot proposed and he approved lets the next action start without a card', async () => {
    stage = await Stage.open();
    const rule = { propose_rule: { action: SEND, account: 'a', reason: 'You always agree' } };
    await stage.completes(await stage.worker(), 'may I?', { session: 's2', document: rule });
    const card = await stage.card();
    expect(card.proposal).toMatchObject({ kind: 'rule', reason: 'You always agree', target: { kind: 'connection', id: 'a', label: 'Ada\'s mail' } });
    await stage.decides(card);
    await stage.completes(await stage.offer(), 'please', { session: 's2', document: proposes('a', DRAFT) });
    const [found] = await stage.advance();
    if (!found) throw new Error('The rule does not hold');
    await stage.turns.act(found);
    expect(stage.mails.sent).toEqual([DRAFT]);
  });

  it('stands for his word until he takes it back', async () => {
    stage = await Stage.open();
    const work = await stage.worker();
    await stage.completes(work, 'please', { session: 's2', document: proposes('a', DRAFT) });
    const card = await stage.card();
    if (card.proposal.kind !== 'action') throw new Error('It proposes no action');
    const { action, target } = card.proposal;
    const scope = { kind: 'bot', bot: BOT } as const;
    await stage.commands({ kind: 'allow', by: OWNER, scope, action, target });
    await stage.decides(card);
    await Promise.all((await stage.advance()).map(found => stage.turns.act(found)));

    await stage.completes(await stage.offer(), 'again', { session: 's2', document: proposes('a', '{"text":"Second"}') });
    const [found, ...others] = await stage.advance();
    expect(others).toEqual([]);
    if (!found) throw new Error('The rule does not hold');
    await stage.turns.act(found);
    expect(stage.mails.sent).toEqual([DRAFT, '{"text":"Second"}']);

    await stage.commands({ kind: 'revoke', by: OWNER, scope, action: SEND, connection: 'a' });
    await stage.completes(await stage.offer(), 'and again', { session: 's2', document: proposes('a', '{"text":"Third"}') });
    expect(await stage.advance()).toEqual([]);
    expect(stage.mails.sent).toHaveLength(2);
  });
});

describe('a proposal', () => {
  it.each([
    ['its input is wrong', 'a', '{}', 'a mail needs `text`'],
    ['nobody has its account', 'b', DRAFT, 'no account'],
    // The device would repeat its report for ever if this error came through.
    ['the check of the product breaks', 'a', '{"text":"broken"}', 'the Host cannot check this draft'],
  ])('is no card when %s, and the Bot hears why', async (_, account, draft, why) => {
    stage = await Stage.open();
    await stage.completes(await stage.worker(), 'please', { session: 's2', document: proposes(account, draft) });
    expect(await stage.offers()).toEqual([]);
    const [thread] = (await stage.open()).filter(({ id }) => id !== MAIN);
    if (!thread) throw new Error('The thread is closed');
    expect(asksOf(thread)).toEqual([]);
    await stage.says('and?', { thread: thread.id });
    expect((await stage.offer()).text).toContain(why);
  });

  it('of an action that the Host lost in the meantime is no card, and the Bot hears why', async () => {
    stage = await Stage.open();
    const work = await stage.worker();
    await stage.restartWithoutAction();
    await stage.completes(work, 'please', { session: 's2', document: proposes('a', DRAFT) });
    stage.settings.actions = [];
    const [thread] = (await stage.open()).filter(({ id }) => id !== MAIN);
    if (!thread) throw new Error('The thread is closed');
    expect(asksOf(thread)).toEqual([]);
    await stage.says('and?', { thread: thread.id });
    expect((await stage.workerOffer()).text).toContain('the Host does not offer this action any more');
  });

  it('is checked against what the agent was offered, not against what the product offers now', async () => {
    stage = await Stage.open();
    const { definition } = stage.mails;
    stage.mails.definition = {
      ...definition,
      about: {
        ...definition.about,
        inputSchema: JSON.stringify({
          type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string', enum: ['x'] } },
        }),
      },
    };
    await stage.restart();
    const allows = (text: string) => { stage.settings.outcome = { ...DEFAULT_OUTCOME_OFFER, draftChoices: { [SEND]: { text: [text] } } }; };
    allows('Hello');
    const work = await stage.worker();
    allows('Later');
    await stage.completes(work, 'please', { session: 's2', document: proposes('a', '{"text":"Hello"}') });
    const card = await stage.card();
    await stage.decides(card);
    await Promise.all((await stage.advance()).map(found => stage.turns.act(found)));
    expect(stage.mails.sent).toEqual(['{"text":"Hello"}']);
    // Another contract of the result needs a session of its own.
    expect((await stage.offer()).session).toBeNull();
  });
});

it('answers a question by itself when the owner is silent for so long as the Bot said', async () => {
  stage = await Stage.open();
  await stage.says('one');
  await stage.completes(await stage.offer(), 'which one?', {
    document: {
      ask_user: {
        question: 'Which one?', answerKind: 'single_choice', recommended: 'a', undoable: true,
        expires: { default: 'b', minutes: DEFAULT_ANSWER_MIN_MS / MINUTE_MS },
        options: [{ id: 'a', label: 'This' }, { id: 'b', label: 'That' }],
      },
    },
  });
  expect(asksOf(await stage.thread())).toHaveLength(1);
  stage.clock.advance(DEFAULT_ANSWER_MIN_MS - MINUTE_MS);
  expect(await stage.offers()).toEqual([]);
  stage.clock.advance(MINUTE_MS + REPORT_MS);
  const next = await stage.offer();
  expect(next.text).toContain('That');
  expect(asksOf(await stage.thread())).toEqual([]);
});

it('takes what belongs to the Host from no person', async () => {
  const card = await proposed();
  await expect(stage.commands({
    kind: 'end_action', card: card.id, new: turnId('x'), report: { kind: 'done', result: null },
  })).rejects.toMatchObject(refusedWith('not_the_owner'));
});
