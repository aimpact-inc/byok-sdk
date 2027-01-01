/** What an interface reads: the right rows, in their order, only for the owner, and at the same cost after a long past. */
import { Schedule } from '@byok-sdk/host';
import { attemptId, tenantId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { afterEach, describe, expect, it } from 'vitest';
import { type BotId, type Cursor, type Listed, type Page, Routines, UNCLEAR_MS, Views, type Which, botId, threadId, turnId } from './index.js';
import { DELIVERIES } from './messaging/rows.js';
import { type ActionKind, type Card, DIRECT_OWNER, type Delivery, type DeliveryState, asksOf, isUnread, toTitle } from './rules/index.js';
import { PROFILES } from './store/index.js';
import { change } from './store/table.js';
import { BOT, DRAFT, MAIN, OTHER, OWNER, PROFILE, Stage, TENANT, opens, proposes } from './turns/__tests__/stage.js';

let stage: Stage;
afterEach(() => stage.dispose());

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const NOT_FOUND = { name: 'BotError', code: 'not_found' };
const ASKS = { ask_user: { question: 'Which one?', answerKind: 'text' } };

const views = (store: RunStore = stage.host.runs.store) => new Views(store);
const thread = async (id: string = MAIN) => views().thread(TENANT, OWNER, threadId(id));
/** The next step happens at a later time. */
const pass = () => stage.clock.advance(1);

/** All pages of a list with two entries on each. */
async function pages<T>(read: (page: { readonly after?: Cursor; readonly limit: number }) => Promise<Page<T>>): Promise<readonly (readonly T[])[]> {
  const all: (readonly T[])[] = [];
  let page = await read({ limit: 2 });
  for (all.push(page.items); page.next; all.push(page.items)) page = await read({ after: page.next, limit: 2 });
  return all;
}

const listed = async (which: Listed) =>
  (await pages(page => views().threads(TENANT, OWNER, BOT, which, page))).map(items => items.map(shown => shown.thread.id));

async function open(...names: readonly string[]): Promise<void> {
  for (const name of names) {
    pass();
    await stage.commands({ kind: 'open_thread', bot: BOT, id: threadId(name), forRoutine: false, title: toTitle(name), provider: null, availability: 'available' });
  }
}

/** The owner writes, and the Bot answers. */
async function talk(to: string, text: string, document?: unknown): Promise<string> {
  const turn = await stage.says('go', { thread: to });
  await stage.completes(await stage.offer(), text, { session: to, document });
  return turn;
}

/** Work that the Bot starts by itself. */
const triggers = (turn: string) => stage.turns.bots.execute(TENANT, {
  intent: { kind: 'trigger', thread: MAIN, new: turnId(turn), request: 'It is time.', authority: 'bot', audience: DIRECT_OWNER },
}, stage.now);

const kind = (name: string): ActionKind => ({ name, contract: '1', repeatable: true });
const allow = (name: string) => stage.commands({ kind: 'allow', by: OWNER, scope: { kind: 'bot', bot: BOT }, action: kind(name), target: { kind: 'no_account' } });
const revoke = (name: string) => stage.commands({ kind: 'revoke', by: OWNER, scope: { kind: 'bot', bot: BOT }, action: name, connection: null });

const daily = Schedule.of({ minute: 0, hour: 12, tz: 'UTC' });
async function routine(...names: readonly string[]): Promise<Routines> {
  const routines = new Routines(stage.turns.bots);
  for (const name of names) {
    pass();
    await routines.create(TENANT, OWNER, { id: threadId(name), bot: BOT, schedule: daily, prompt: `Report ${name}` }, stage.now);
  }
  return routines;
}

/** The owner stops an action after it went out, so that nobody knows whether it happened. */
async function unclear(name: string): Promise<Card> {
  await open(name);
  await talk(name, 'please', proposes('a', DRAFT));
  const [ask] = asksOf(await stage.thread(name));
  const card = ask?.kind === 'card' ? await stage.turns.bots.card(TENANT, ask.card) : null;
  if (!card) throw new Error('There is no card');
  await stage.decides(card);
  const [approved] = await stage.advance();
  if (!approved) throw new Error('No card is approved');
  stage.mails.isMute = true;
  const isSent = new Promise<void>(sent => { stage.mails.afterwards = sent; });
  const acts = stage.turns.act(approved);
  await isSent;
  await stage.commands({ kind: 'cancel_action', card: card.id, new: turnId(`stopped-${name}`), by: OWNER });
  expect((await stage.turns.advance(stage.now)).failed).toEqual([]);
  await acts;
  return card;
}

/** Stores a message to a platform, as `Messaging` does. */
async function deliver(id: string, createdAt: bigint, state: DeliveryState): Promise<void> {
  const delivery: Delivery = {
    id, bot: BOT, turn: turnId('t'), createdAt: Number(createdAt), platform: 'chat', content: { kind: 'answer', text: 'hi' }, again: null,
    route: { kind: 'push', id: 'p' }, state, attempts: 1, isReplaced: false,
  };
  await stage.host.runs.store.writeRows(TENANT, { rows: [change(DELIVERIES, delivery, null)] });
}

describe('the Bots of a person', () => {
  it('show what goes on in them', async () => {
    stage = await Stage.open();
    const read = async () => (await views().bots(TENANT, OWNER, stage.now)).items;
    expect(await read()).toEqual([{
      profile: PROFILE, bot: await stage.turns.bots.bot(TENANT, BOT),
      main: { thread: await stage.thread(), status: { kind: 'idle', idle: { kind: 'quiet' } }, words: null, nextRunAt: null },
      latest: null, hasWork: false, needsYou: false, hasResults: false,
    }]);

    // A result in the main thread is unread, and it is no result to review.
    await talk(MAIN, 'ü'.repeat(300).replace(/^ü/, '😀'));
    let [shown] = await read();
    expect(shown?.main.words).toBe(`😀${'ü'.repeat(199)}`);
    expect(shown?.main.status).toEqual({ kind: 'idle', idle: { kind: 'quiet' } });
    expect(shown && isUnread(shown.main.thread)).toBe(true);
    expect(shown).toMatchObject({ latest: { turn: { id: 'm1' }, end: { ending: { kind: 'succeeded' } } }, hasWork: false, hasResults: false });

    await open('work');
    await talk('work', 'done');
    await stage.says('and?');
    [shown] = await read();
    expect(shown).toMatchObject({ main: { status: { kind: 'waiting', turn: 'm3', full: null } }, latest: { turn: { id: 'm3' }, end: null, answer: null } });
    expect(shown).toMatchObject({ hasWork: true, needsYou: false, hasResults: true });

    const offer = await stage.offer();
    [shown] = await read();
    expect(shown).toMatchObject({ main: { status: { kind: 'working', turn: 'm3' } }, latest: { turn: { id: 'm3' }, end: null, answer: null }, hasWork: true });
    await stage.completes(offer, 'I have to know', { session: MAIN, document: ASKS });
    [shown] = await read();
    expect(shown).toMatchObject({ hasWork: false, needsYou: true, latest: { questions: [{ question: { text: 'Which one?' }, end: null }], cards: [] } });
  });

  it('come by their ids, without one whose creation a crash stopped, and with those that he stopped', async () => {
    stage = await Stage.open();
    const create = (id: string, owner = OWNER) => stage.turns.create(TENANT, { ...PROFILE, bot: botId(id), owner }, threadId(`main-${id}`), 'Main', stage.now);
    for (const id of ['d', 'c', 'a']) await create(id);
    await create('b', OTHER);
    await stage.host.runs.store.writeRows(TENANT, { rows: [change(PROFILES, { ...PROFILE, bot: botId('aa') }, null)] });
    await stage.commands({ kind: 'set_standing', bot: botId('c'), standing: 'suspended' });
    const ids = async (person: typeof OWNER) => (await pages(page => views().bots(TENANT, person, stage.now, page))).map(items => items.map(({ bot }) => bot.id));
    // The crash is on the first page.
    expect(await ids(OWNER)).toEqual([['a'], ['bot', 'c'], ['d']]);
    expect(await ids(OTHER)).toEqual([['b']]);
  });
});

describe('a thread shows', () => {
  it('its work and its result until the owner has seen it', async () => {
    stage = await Stage.open();
    await open('work');
    const status = async () => (await thread('work')).status;
    expect(await status()).toEqual({ kind: 'idle', idle: { kind: 'quiet' } });
    const turn = await stage.says('do it', { thread: 'work' });
    expect(await status()).toEqual({ kind: 'waiting', turn, full: null });
    const offer = await stage.offer();
    expect(await status()).toEqual({ kind: 'working', turn });
    await stage.completes(offer, 'done', { document: { status_note: 'half' } });
    expect(await thread('work')).toMatchObject({ status: { kind: 'ready_for_review', turn }, words: 'done' });
    await stage.commands({ kind: 'view_thread', thread: threadId('work'), result: turn });
    expect(await status()).toEqual({ kind: 'idle', idle: { kind: 'note', note: 'half' } });
    pass();
    await stage.commands({ kind: 'close_thread', thread: threadId('work') });
    expect(await thread('work')).toMatchObject({ status: { kind: 'resolved', closedAt: Number(stage.now) }, words: 'done' });
  });

  it.each([
    ['a question', { kind: 'question' }, () => talk('work', 'x', ASKS)],
    ['a card', { kind: 'card' }, () => talk('work', 'x', proposes('a', DRAFT))],
    ['a turn that has no place', { kind: 'blocked', turn: 'm1', block: { kind: 'no_offer', reason: 'Sign in again' } }, async () => {
      stage.settings.nowhere = 'Sign in again';
      await stage.says('x', { thread: 'work' });
      expect(await stage.offers()).toEqual([]);
    }],
    ['a failure', { kind: 'failed', turn: 'm1', failure: { kind: 'run', class: 'overloaded', reason: 'busy' } }, async () => {
      await stage.says('x', { thread: 'work' });
      await stage.fails(await stage.offer(), 'busy', { class: 'overloaded' });
    }],
    ['an empty quota', { kind: 'quota', quota: { resetsAt: null, scope: 'account' } }, async () => {
      await stage.says('x', { thread: 'work' });
      await stage.fails(await stage.offer(), 'limit', { class: 'quota', scope: 'account' });
    }],
  ])('that %s needs its owner', async (_, need, happens: () => Promise<unknown>) => {
    stage = await Stage.open();
    await open('work');
    expect(await listed('needs_you')).toEqual([[]]);
    await happens();
    expect((await thread('work')).status).toMatchObject({ kind: 'needs_you', need });
    expect(await listed('needs_you')).toEqual([['work']]);
    expect((await views().bots(TENANT, OWNER, stage.now)).items).toMatchObject([{ needsYou: true, hasResults: false }]);
  });

  it('an action from the word of the owner to its end', async () => {
    stage = await Stage.open();
    await open('work');
    await talk('work', 'please', proposes('a', DRAFT));
    const card = await stage.card();
    await stage.decides(card);
    expect((await thread('work')).status).toEqual({ kind: 'acting', card: card.id });
  });
});

describe('the threads of a Bot', () => {
  it('stand by what happened last, also those that wait for their owner or have a result', async () => {
    stage = await Stage.open();
    await open('new', 'a', 'b', 'c', 'x', 'y', 'z');
    for (const name of ['b', 'c', 'a']) await talk(name, `did ${name}`);
    for (const name of ['z', 'x', 'y']) await talk(name, 'x', ASKS);
    pass();
    await stage.commands({ kind: 'close_thread', thread: threadId('new') });
    expect(await listed('all')).toEqual([['new', 'y'], ['x', 'z'], ['a', 'c'], ['b']]);
    expect(await listed('unseen')).toEqual([['a', 'c'], ['b']]);
    expect(await listed('needs_you')).toEqual([['y', 'x'], ['z']]);
    // The main one is only among those that need the owner.
    await talk(MAIN, 'x', ASKS);
    expect(await listed('needs_you')).toEqual([[MAIN, 'y'], ['x', 'z']]);
    expect((await listed('all')).flat()).toHaveLength(7);
  });

  it('come 50 at a time at most', async () => {
    stage = await Stage.open();
    await open(...Array.from({ length: 51 }, (_, number) => `t${number}`));
    const read = (limit?: number, after?: Cursor) =>
      views().threads(TENANT, OWNER, BOT, 'all', { ...(limit === undefined ? {} : { limit }), ...(after ? { after } : {}) });
    for (const limit of [undefined, 50, 51, 1_000]) expect((await read(limit)).items).toHaveLength(50);
    expect((await read(0)).items).toHaveLength(1);
    const { next } = await read();
    if (!next) throw new Error('There is one more');
    expect(await read(50, next)).toMatchObject({ items: [{ thread: { id: 't0' } }], next: null });
  });
});

describe('a Bot has', () => {
  it('routines, the newest first, with those that ended', async () => {
    stage = await Stage.open();
    const routines = await routine('r1', 'r2', 'r3');
    await routines.edit(TENANT, OWNER, threadId('r2'), { lifecycle: 'ended' }, stage.now);
    const next = Number(daily.next(stage.now));
    const scheduled = { nextRunAt: next, status: { kind: 'idle', idle: { kind: 'scheduled', nextRunAt: next } } };
    expect(await pages(page => views().routines(TENANT, OWNER, BOT, page))).toMatchObject([
      [
        { routine: { id: 'r3', prompt: 'Report r3', next }, thread: { thread: { title: 'Report r3' }, ...scheduled } },
        { routine: { id: 'r2', lifecycle: 'ended' }, thread: { nextRunAt: null, status: { kind: 'idle', idle: { kind: 'quiet' } } } },
      ],
      [{ routine: { id: 'r1' }, thread: scheduled }],
    ]);
  });

  it('turns that wanted more than to observe, the newest first', async () => {
    stage = await Stage.open();
    await stage.commands({ kind: 'set_mode', bot: BOT, mode: 'observe' });
    for (const turn of ['one', 'two', 'three']) {
      await triggers(turn);
      await stage.completes(await stage.offer(), '', { document: opens('Work') });
    }
    await talk(MAIN, 'this one wants nothing');
    const found = await pages(page => views().observed(TENANT, OWNER, BOT, page));
    expect(found.map(items => items.map(({ turn }) => turn.id))).toEqual([['three', 'two'], ['one']]);
    expect(found[0]?.[0]?.end?.refused).toMatchObject([{ why: 'only_observes', wanted: { kind: 'deed', deed: { kind: 'open', title: 'Work' } } }]);
  });

  it('actions whose end nobody knows, for 30 days or until somebody learns it', async () => {
    stage = await Stage.open();
    const cards: Card[] = [];
    for (const name of ['a', 'b', 'c']) {
      cards.unshift(await unclear(name));
      const told = await stage.offer();
      expect(told.text).toContain('it may have happened');
      await stage.completes(told, 'I wait', { session: name });
      pass();
    }
    const read = async (now: bigint) => (await pages(page => views().unclear(TENANT, OWNER, BOT, now, page))).map(items => items.map(({ card }) => card.id));
    const [c, b, a] = cards.map(({ id }) => id);
    expect(await read(stage.now)).toEqual([[c, b], [a]]);
    const [newest] = (await views().unclear(TENANT, OWNER, BOT, stage.now)).items;
    expect(newest?.end?.ending).toMatchObject({ kind: 'approved', outcome: { kind: 'unknown', later: { kind: 'open' } } });
    const needsYou = async (now: bigint) => (await views().bots(TENANT, OWNER, now)).items[0]?.needsYou;
    expect(await needsYou(stage.now)).toBe(true);

    // The oldest leaves the list, and no page is announced for it.
    const endOf = async (card: string | undefined) => {
      const end = cards.find(({ id }) => id === card);
      return BigInt((end && await stage.turns.bots.cardEnd(TENANT, end.id))?.at ?? 0) + BigInt(UNCLEAR_MS);
    };
    expect(await read(await endOf(a))).toEqual([[c, b], [a]]);
    expect(await read(await endOf(a) + 1n)).toEqual([[c, b]]);
    expect(await read(await endOf(b) + 1n)).toEqual([[c]]);
    expect(await needsYou(await endOf(c))).toBe(true);
    expect(await needsYou(await endOf(c) + 1n)).toBe(false);

    stage.clock.advance(MINUTE_MS);
    expect(await stage.turns.actions.advance()).toEqual([]);
    expect(await read(stage.now)).toEqual([[]]);
    expect(await needsYou(stage.now)).toBe(false);
  });

  it('messages that he can send again, from the time on from which he can', async () => {
    stage = await Stage.open();
    const { now } = stage;
    const read = async (at: bigint) => (await pages(page => views().undelivered(TENANT, OWNER, BOT, at, page))).map(items => items.map(({ id }) => id));
    const needsYou = async (at: bigint) => (await views().bots(TENANT, OWNER, at)).items[0]?.needsYou;
    await deliver('waits', now, { kind: 'waiting', at: Number(now) });
    await deliver('arrived', now, { kind: 'arrived', message: null });
    await deliver('sending', now, { kind: 'sending', until: Number(now) + MINUTE_MS });
    expect([await read(now), await needsYou(now)]).toEqual([[[]], false]);
    for (const [number, id] of ['one', 'two', 'three'].entries()) await deliver(id, now - 10n + BigInt(number), { kind: 'refused', why: { kind: 'lost' } });
    expect([await read(now), await needsYou(now)]).toEqual([[['three', 'two'], ['one']], true]);
    expect(await read(now + BigInt(MINUTE_MS) - 1n)).toEqual([['three', 'two'], ['one']]);
    expect(await read(now + BigInt(MINUTE_MS))).toEqual([['sending', 'three'], ['two', 'one']]);
  });
});

it('A person has the rules that hold, the newest first', async () => {
  stage = await Stage.open();
  for (const action of ['one', 'two', 'gone', 'three']) {
    pass();
    await allow(action);
  }
  await revoke('gone');
  const actions = async (person: typeof OWNER) => (await pages(page => views().rules(TENANT, person, page))).map(items => items.map(({ action }) => action));
  expect(await actions(OWNER)).toEqual([['three', 'two'], ['one']]);
  expect(await actions(OTHER)).toEqual([[]]);
});

describe('the turns of a thread', () => {
  it('can be read in both directions, always the oldest first', async () => {
    stage = await Stage.open();
    const read = async (which: Which, limit?: number) => {
      const { items, next } = await views().turns(TENANT, OWNER, MAIN, which, limit);
      return [items.map(({ turn }) => turn.ordinal), next];
    };
    for (const which of ['newest', { before: 3 }, { after: 0 }] as const) expect(await read(which, 2)).toEqual([[], null]);
    for (let number = 1; number <= 5; number += 1) await talk(MAIN, `answer ${number}`);
    for (const [which, limit, ordinals, next] of [
      ['newest', 2, [4, 5], { before: 4 }],
      [{ before: 4 }, 2, [2, 3], { before: 2 }],
      [{ before: 2 }, 2, [1], null],
      [{ before: 1 }, 2, [], null],
      [{ before: Number.MAX_SAFE_INTEGER }, undefined, [1, 2, 3, 4, 5], null],
      [{ after: 0 }, 2, [1, 2], { after: 2 }],
      [{ after: -3 }, 2, [1, 2], { after: 2 }],
      [{ after: 3 }, 2, [4, 5], null],
      [{ after: Number.MAX_SAFE_INTEGER }, 2, [], null],
    ] as const) expect(await read(which, limit)).toEqual([ordinals, next]);
  });

  it('have what was answered, asked and decided', async () => {
    stage = await Stage.open();
    await open('work');
    await stage.says('look', { thread: 'work' });
    const offer = await stage.offer();
    await stage.completes(offer, 'please', { session: 's', document: { ...proposes('a', DRAFT), ...ASKS, react: [{ messageRef: '1', emoji: '👍' }] } });
    const newest = async () => (await views().turns(TENANT, OWNER, threadId('work'), 'newest', 1)).items[0];
    const before = await newest();
    expect(before).toMatchObject({
      turn: { id: 'm1', ordinal: 1 }, end: { ending: { kind: 'succeeded' } }, answer: { text: 'please' }, reactions: { turn: 'm1', to: [{ message: 'm1', emojis: ['👍'] }] },
      cards: [{ card: { proposal: { summary: 'Greet' } }, end: null }], questions: [{ question: { text: 'Which one?' }, end: null }],
    });
    const [card, question] = [before?.cards[0]?.card, before?.questions[0]?.question];
    if (!card || !question) throw new Error('Something is missing');
    await stage.decides(card, OWNER, 'reject');
    await stage.commands({ kind: 'answer', question: question.id, new: turnId('answered'), answer: 'this', by: OWNER });
    const { items: [first] } = await views().turns(TENANT, OWNER, threadId('work'), { after: 0 }, 1);
    expect(first?.cards[0]?.end?.ending).toEqual({ kind: 'rejected' });
    expect(first?.questions[0]?.end?.ending).toEqual({ kind: 'answered', answer: 'this', by: 'owner' });
  });
});

describe('an attempt', () => {
  it('leads to its turn, also after the next one and after the end', async () => {
    stage = await Stage.open();
    const attempt = () => views().attempt(TENANT, OWNER, MAIN);
    expect(await attempt()).toBeNull();
    const turn = await stage.says('one');
    expect(await attempt()).toBeNull();
    const first = await stage.offer();
    expect(await attempt()).toBe(first.attempt);
    // The device cannot take it now, so the Host waits before it offers the run again.
    await stage.declines(first, { retryable: true });
    expect([await attempt(), (await thread()).status]).toEqual([null, { kind: 'working', turn }]);
    stage.clock.advance(5 * MINUTE_MS);
    const second = await stage.offer();
    expect(second.attempt).not.toBe(first.attempt);
    expect(await attempt()).toBe(second.attempt);
    await stage.completes(second, 'done');
    expect(await attempt()).toBeNull();
    for (const known of [{ turn }, { attempt: attemptId(first.attempt) }, { attempt: attemptId(second.attempt) }]) {
      expect(await views().locate(TENANT, OWNER, known)).toEqual({ bot: BOT, thread: MAIN, turn });
    }
  });

  it('is in the list of its turn, the oldest first, also after another run and after the end', async () => {
    stage = await Stage.open();
    const attempts = (turn: string) => views().attempts(TENANT, OWNER, turnId(turn));
    const first = await stage.says('one');
    expect(await attempts(first)).toEqual([]);
    const only = await stage.offer();
    await stage.completes(only, 'done');

    const turn = await stage.says('two');
    const resumed = await stage.offer();
    await stage.declines(resumed, { retryable: true });
    stage.clock.advance(5 * MINUTE_MS);
    const again = await stage.offer();
    // The device lost the session, so the turn gets another run.
    await stage.declines(again, { code: 'reader_session_unavailable' });
    pass();
    const fresh = await stage.offer();
    const runs = await Promise.all([resumed, again, fresh].map(async ({ attempt }) => (await stage.host.runs.attempt(TENANT, attemptId(attempt)))?.run));
    expect(runs[1]).toBe(runs[0]);
    expect(runs[2]).not.toBe(runs[0]);
    const all = [resumed.attempt, again.attempt, fresh.attempt];
    expect(await attempts(turn)).toEqual(all);
    await stage.completes(fresh, 'done');
    expect(await attempts(turn)).toEqual(all);
    expect(await attempts(first)).toEqual([only.attempt]);
  });
});

it('Nobody but the owner sees anything', async () => {
  stage = await Stage.open();
  const turn = await stage.says('one');
  const attempt = attemptId((await stage.offer()).attempt);
  const reads = (tenant: typeof TENANT, person: typeof OWNER, bot: BotId, main: typeof MAIN) => {
    const { now } = stage;
    const all = views();
    return [
      () => all.thread(tenant, person, main), () => all.turns(tenant, person, main, 'newest'), () => all.attempt(tenant, person, main),
      () => all.threads(tenant, person, bot, 'all'), () => all.unclear(tenant, person, bot, now), () => all.undelivered(tenant, person, bot, now),
      () => all.routines(tenant, person, bot), () => all.observed(tenant, person, bot),
      () => all.locate(tenant, person, { turn }), () => all.locate(tenant, person, { attempt }),
      () => all.attempts(tenant, person, turn),
    ];
  };
  for (const read of reads(TENANT, OWNER, BOT, MAIN)) await read();
  const elsewhere = tenantId('elsewhere');
  for (const [tenant, person] of [[TENANT, OTHER], [elsewhere, OWNER]] as const) {
    for (const read of reads(tenant, person, BOT, MAIN)) await expect(read()).rejects.toMatchObject(NOT_FOUND);
    expect(await views().bots(tenant, person, stage.now)).toEqual({ items: [], next: null });
  }
  for (const read of reads(TENANT, OWNER, botId('no'), threadId('no')).slice(0, 8)) await expect(read()).rejects.toMatchObject(NOT_FOUND);
  await expect(views().locate(TENANT, OWNER, { turn: turnId('no') })).rejects.toMatchObject(NOT_FOUND);
  await expect(views().locate(TENANT, OWNER, { attempt: attemptId('no') })).rejects.toMatchObject(NOT_FOUND);
  await expect(views().attempts(TENANT, OWNER, turnId('no'))).rejects.toMatchObject(NOT_FOUND);
});

it('Whoever listens before he reads hears of every change', async () => {
  stage = await Stage.open();
  const { store } = stage.host.runs;
  const seen: string[] = [];
  const steps = [
    async () => { await stage.says('one'); },
    async () => { await stage.host.turns.advance(stage.now); },
    async () => { await stage.completes(await stage.offer(), 'done', { document: ASKS }); },
    async () => { await stage.commands({ kind: 'rename_thread', thread: threadId('work'), title: toTitle('Other') }); },
  ];
  await open('work');
  for (const step of steps) {
    const news = await store.listenTenant(TENANT);
    const before = await thread();
    let hasNews = false;
    void news.arrived.then(() => { hasNews = true; });
    await Promise.resolve();
    expect(hasNews).toBe(false);
    await step();
    await news.arrived;
    seen.push(`${before.status.kind} ${(await thread()).status.kind}`);
  }
  expect(seen).toEqual(['idle waiting', 'waiting waiting', 'waiting needs_you', 'needs_you needs_you']);
});

describe('what a read costs', () => {
  /** How often it asks the store, and how many entries of an index it gets. */
  async function costOf(read: (from: Views) => Promise<unknown>): Promise<{ readonly calls: number; readonly entries: number }> {
    let [calls, entries] = [0, 0];
    const counting = new Proxy(stage.host.runs.store, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]): Promise<unknown> => {
          calls += 1;
          const result: unknown = await Reflect.apply(value, target, args);
          if (Array.isArray(result)) entries += result.length;
          return result;
        };
      },
    });
    await read(views(counting));
    return { calls, entries };
  }

  it('does not grow with the past', async () => {
    stage = await Stage.open();
    const lives = async (from: number, to: number) => {
      const routines = new Routines(stage.turns.bots);
      for (let number = from; number < to; number += 1) {
        // Keep each batch in its own rate window while measuring reads over a growing history.
        stage.clock.advance(MINUTE_MS);
        await open(`t${number}`);
        await talk(`t${number}`, 'done');
        await stage.commands({ kind: 'close_thread', thread: threadId(`t${number}`) });
        await talk(MAIN, 'done');
        await routine(`r${number}`);
        await routines.edit(TENANT, OWNER, threadId(`r${number}`), { lifecycle: 'ended' }, stage.now);
        await allow(`a${number}`);
        if (number > 1) await revoke(`a${number}`);
        await stage.commands({ kind: 'set_mode', bot: BOT, mode: 'observe' });
        await triggers(`o${number}`);
        await stage.completes(await stage.offer(), '', { session: MAIN, document: opens('Work') });
        await stage.commands({ kind: 'set_mode', bot: BOT, mode: 'auto' });
      }
    };
    const costs = async () => {
      const { now } = stage;
      const page = { limit: 2 };
      return {
        bots: await costOf(all => all.bots(TENANT, OWNER, now, page)),
        threads: await costOf(all => all.threads(TENANT, OWNER, BOT, 'all', page)),
        newest: await costOf(all => all.turns(TENANT, OWNER, MAIN, 'newest', 2)),
        older: await costOf(all => all.turns(TENANT, OWNER, MAIN, { before: 3 }, 2)),
        newer: await costOf(all => all.turns(TENANT, OWNER, MAIN, { after: 1 }, 2)),
        routines: await costOf(all => all.routines(TENANT, OWNER, BOT, page)),
        rules: await costOf(all => all.rules(TENANT, OWNER, page)),
        observed: await costOf(all => all.observed(TENANT, OWNER, BOT, page)),
        unclear: await costOf(all => all.unclear(TENANT, OWNER, BOT, now, page)),
        undelivered: await costOf(all => all.undelivered(TENANT, OWNER, BOT, now, page)),
      };
    };
    await lives(0, 3);
    const short = await costs();
    await lives(3, 12);
    expect(await costs()).toEqual(short);
  });

  it('is at most two rows for each thread and six reads for each turn of a list', async () => {
    stage = await Stage.open();
    await open(...Array.from({ length: 50 }, (_, number) => `t${number}`));
    // The owner of the Bot, the index, and each thread. None has an answer yet.
    expect(await costOf(all => all.threads(TENANT, OWNER, BOT, 'all'))).toEqual({ calls: 52, entries: 50 });
    await talk('t0', 'done');
    expect(await costOf(all => all.threads(TENANT, OWNER, BOT, 'all'))).toEqual({ calls: 53, entries: 50 });
    // The thread, the owner of its Bot, the index, and for the turn what it asked, itself, its end, answer and reactions.
    expect(await costOf(all => all.turns(TENANT, OWNER, threadId('t0'), 'newest'))).toEqual({ calls: 9, entries: 1 });
    // The index; the profile, the Bot, its main thread; three groups of threads, what is unclear and what is undelivered.
    expect(await costOf(all => all.bots(TENANT, OWNER, stage.now))).toEqual({ calls: 9, entries: 2 });
  });
});
