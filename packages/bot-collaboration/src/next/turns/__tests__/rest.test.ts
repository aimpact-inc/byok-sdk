/** Whatever is due moves on: a row that stays due keeps the timer of the Host busy without an end. */
import { Schedule } from '@byok-sdk/host';
import type { RunStore } from '@byok-sdk/store';
import { afterEach, describe, expect, it } from 'vitest';
import { Dreaming, Routines, threadId, turnId } from '../../index.js';
import { FakePlatform, Talk, refused, taken } from '../../messaging/__tests__/talk.js';
import { QUEUE_MAX, asksOf, queueOf } from '../../rules/index.js';
import { BOT, DAY_MS, DRAFT, MAIN, OWNER, type Offered, PROFILE, Stage, TENANT, opens, proposes } from './stage.js';

const HOUR_MS = 60 * 60 * 1000;
/** Longer than anything here waits. */
const LONG_MS = BigInt(9 * DAY_MS);
/** So often a source may have something to do at one time. */
const PASSES_MAX = 20;

let talk: Talk;
let stage: Stage;
afterEach(() => stage.dispose());

async function begin(platform = new FakePlatform(taken('p1'))): Promise<void> {
  talk = await Talk.open(platform);
  ({ stage } = talk);
}

interface Source {
  nextWake(): Promise<bigint | null>;
  advance(now: bigint): Promise<readonly unknown[]>;
}

/** All that a Host wakes. It waits here for the actions and the messages too, so that a pass is over when it returns. */
function sources(): Readonly<Record<string, Source>> {
  const { runs, turns } = stage.host;
  const { messaging } = talk;
  const settled = async (work: readonly Promise<unknown>[]) => { await Promise.allSettled(work); };
  return {
    runs: { nextWake: () => runs.nextWake(), advance: now => runs.advance(now) },
    turns: {
      nextWake: () => turns.nextWake(),
      advance: async now => {
        const { failed, approved } = await turns.advance(now);
        await settled(approved.map(card => turns.act(card)));
        return failed;
      },
    },
    actions: { nextWake: () => turns.actions.nextWake(), advance: () => turns.actions.advance() },
    routines: new Routines(turns.bots),
    nights: new Dreaming(turns.bots),
    messaging: {
      nextWake: () => messaging.nextWake(),
      advance: async () => {
        await settled((await messaging.due()).map(due => messaging.send(due)));
        return messaging.advance();
      },
    },
  };
}

/** As the timer of a Host does it: soon again when something was due, and after a pause when something failed. */
async function pass(): Promise<readonly string[]> {
  const due: string[] = [];
  let hasFailed = false;
  for (const [name, source] of Object.entries(sources())) {
    const next = await source.nextWake();
    if (next === null || next > stage.now) continue;
    due.push(name);
    if ((await source.advance(stage.now)).length > 0) hasFailed = true;
  }
  stage.clock.advance(hasFailed ? 5_000 : 10);
  return due;
}

/** Until nothing is due at this time. */
async function settles(): Promise<void> {
  for (let times = 0; ; times += 1) {
    const due = await pass();
    if (due.length === 0) return;
    if (times === PASSES_MAX) throw new Error(`Something stays due in ${due.join(' and ')}`);
  }
}

/** Lets a long time pass, in which nobody does anything but the Host. */
async function rests(): Promise<void> {
  const end = stage.now + LONG_MS;
  for (;;) {
    await settles();
    const wakes = await Promise.all(Object.values(sources()).map(source => source.nextWake()));
    const next = wakes.reduce((first, at) => at !== null && (first === null || at < first) ? at : first, null);
    if (next === null || next > end) return;
    const soonest = stage.now + BigInt(HOUR_MS);
    stage.clock.set(new Date(Number(next > soonest ? next : soonest)));
  }
}

const describes = (instructions: string) => stage.turns.describe(TENANT, OWNER, { ...PROFILE, instructions });
const stands = (standing: 'suspended' | 'active') => stage.commands({ kind: 'set_standing', bot: BOT, standing });
const asks = {
  ask_user: {
    question: 'Which one?', answerKind: 'single_choice', recommended: 'a', undoable: true, expires: { default: 'b', minutes: 60 },
    options: [{ id: 'a', label: 'This' }, { id: 'b', label: 'That' }],
  },
};

/** The owner approved an action whose account is gone, in a thread that has a new message. The other worker still runs. */
async function lacksAccount(deviceLimit: number): Promise<void> {
  await begin();
  stage.settings.deviceLimit = deviceLimit;
  await stage.says('go');
  await stage.completes(await stage.offer(), 'ok', { session: 's1', document: opens('a', 'b') });
  const [first] = await stage.offers();
  if (!first) throw new Error('Nobody works');
  await stage.completes(first, 'please', { session: 's2', document: proposes('a', DRAFT) });
  await stage.offers();
  const card = await stage.card();
  await stage.decides(card);
  stage.settings.account = null;
  await stage.says('more', { thread: card.about.thread });
}

it.each<[string, () => Promise<unknown>]>([
  ['a turn that nobody can run', async () => {
    await begin();
    stage.settings.nowhere = 'no model';
    await stage.says('one');
  }],
  ['a blocked turn that is tried again on a device that says nothing', async () => {
    await begin();
    stage.settings.nowhere = 'no model';
    await stage.says('one');
    await settles();
    stage.settings.nowhere = null;
    stage.takes = null;
    await stage.turns.retry(TENANT, BOT, stage.now);
  }],
  ['a device that refuses the new instructions of a Bot too', async () => {
    await begin();
    stage.takes = 'stale';
    await stage.says('one');
    await stage.offers();
    await describes('Be long.');
    await stage.turns.retry(TENANT, BOT, stage.now);
    await stage.reads();
  }],
  ['an action without its account, beside a turn that waits for a full device', () => lacksAccount(2)],
  ['an action without its account, beside a turn that waits for the introduction of its Bot', async () => {
    await lacksAccount(16);
    stage.takes = null;
    await describes('Be long.');
  }],
  ['a question of a Bot that is stopped', async () => {
    await begin();
    await stage.says('one');
    await stage.completes(await stage.offer(), 'which one?', { document: asks });
    await stands('suspended');
    expect(asksOf(await stage.thread())).toHaveLength(1);
  }],
  ['an approved action of a Bot that is stopped', async () => {
    await begin();
    await stage.completes(await stage.worker(), 'please', { session: 's2', document: proposes('a', DRAFT) });
    await stage.decides(await stage.card());
    await stands('suspended');
  }],
  ['news about work whose budget is used up', async () => {
    await begin();
    await stage.says('go', { id: 'm' });
    await stage.completes(await stage.offer(), 'ok', { session: 's1', document: opens('a') });
    const work = await stage.offer();
    await stage.commands({ kind: 'set_limits', root: turnId('m'), limits: { ms: null, tokens: 1 } });
    await stage.completes(work, 'done');
  }],
  ['routines and nights, also of a Bot that is stopped', async () => {
    await begin();
    const { turns: { bots }, now } = stage;
    const schedule = Schedule.of({ hour: 3, minute: 0, tz: 'UTC' });
    await new Routines(bots).create(TENANT, OWNER, { id: threadId('daily'), bot: BOT, schedule, prompt: 'Look around.' }, now);
    await new Dreaming(bots).enable(TENANT, OWNER, BOT, { hour: 4, minute: 0, tz: 'UTC' }, now);
    await stage.says('one');
    await stage.completes(await stage.offer(), 'answer');
    stage.clock.advance(2 * DAY_MS);
    await settles();
    await stands('suspended');
  }],
  ['messages that a platform never takes', async () => {
    await begin(new FakePlatform(refused('busy', 1_000)));
    await talk.allows();
    await talk.answered();
  }],
])('nothing stays due because of %s', async (_, happens) => {
  await happens();
  await rests();
});

it('a question whose default does not fit in the full queue is looked at each hour, and keeps its default', async () => {
  await begin();
  await stage.says('one');
  await stage.completes(await stage.offer(), 'which one?', { session: 's1', document: asks });
  await stage.says('two');
  const offer = await stage.offer();
  // The question has a place in the queue too.
  for (let index = 1; index < QUEUE_MAX; index += 1) {
    stage.clock.advance(11_000);
    await stage.says(`more ${index}`);
  }
  // The device lost the session, so the turn comes back into the full queue, and no other place is found for it.
  stage.settings.nowhere = 'no model';
  await stage.declines(offer);
  await settles();
  stage.clock.advance(HOUR_MS);
  await settles();
  expect(asksOf(await stage.thread())).toHaveLength(1);
  const next = await stage.host.turns.nextWake();
  expect(Number(next! - stage.now)).toBeGreaterThan(HOUR_MS - 60_000);

  // There is room again.
  const [queued] = queueOf(await stage.thread());
  await stage.commands({ kind: 'cancel_turn', thread: MAIN, turn: queued!.turn });
  await settles();
  expect(asksOf(await stage.thread())).toEqual([]);
});

describe('a crash', () => {
  /** Plays a talk over a piece of work and an action to its end, with a Host that dies at one of its writes. */
  async function plays(diesAt: number | null): Promise<{ readonly writes: number; readonly end: unknown }> {
    let writes = 0;
    const dies = (store: RunStore) => new Proxy(store, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          const isWrite = name === 'commit' || name === 'writeRows';
          if (isWrite && writes++ === diesAt) return Promise.reject(new Error('the Host is gone'));
          return Reflect.apply(value, target, args);
        };
      },
    });
    await begin();
    await talk.restart(dies);
    /** The device, the owner and the platform try again when they get no answer. */
    const surely = async (act: () => Promise<unknown>): Promise<void> => {
      try {
        await act();
      } catch {
        await talk.restart(dies);
        await act();
      }
    };
    // The device repeats its answer by itself, so it does not give it while it reads.
    stage.takes = null;
    const introduced = new Set<string>();
    const hears = async (): Promise<readonly Offered[]> => {
      const { offers } = await stage.reads();
      const { requestId } = stage.introduction();
      if (!introduced.has(requestId)) await surely(() => stage.answers('applied'));
      introduced.add(requestId);
      return offers;
    };
    const done = new Set<string>();
    const answers = async (offer: Offered): Promise<void> => {
      if (done.has(offer.attempt)) return;
      done.add(offer.attempt);
      const { isCoordinator, text } = offer;
      const isNews = text.startsWith('# How your request ended');
      const document = isCoordinator ? text.includes('do it') ? opens('Work') : undefined : isNews ? undefined : proposes('a', DRAFT);
      await surely(() => stage.claims(offer));
      await surely(() => stage.reports(offer, isNews ? 'sent' : 'done', { session: isCoordinator ? 'main' : 'work', ...(document ? { document } : {}) }));
    };

    await surely(() => stage.says('do it', { id: 'm' }));
    let isDecided = false;
    for (let round = 0; round < 8; round += 1) {
      await surely(settles);
      for (const offer of await hears()) await answers(offer);
      const card = isDecided ? null : await stage.card().catch(() => null);
      if (card) {
        await surely(() => stage.decides(card));
        isDecided = true;
      }
      // An action that nobody took is offered again after a minute.
      stage.clock.advance(30_000);
    }
    await rests();
    const [work] = await stage.open();
    const threads = [MAIN, ...(work ? [work.id] : [])];
    return { writes, end: { sent: stage.mails.sent, texts: await Promise.all(threads.map(id => stage.texts(id))) } };
  }

  it('at any write changes nothing about what happens, and leaves nothing that stays due', async () => {
    const { writes, end } = await plays(null);
    await stage.dispose();
    expect(end).toMatchObject({ sent: [DRAFT] });
    expect(writes).toBeGreaterThan(20);
    for (let at = 0; at < writes; at += 1) {
      expect([at, (await plays(at)).end]).toEqual([at, end]);
      await stage.dispose();
    }
  });
});
