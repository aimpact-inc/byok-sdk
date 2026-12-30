import type { RunStore } from '@byok-sdk/store';
import { serverTenantId } from '@byok-sdk/store/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { digestOf } from './content/index.js';
import { Dreaming, botId, threadId, turnId } from './index.js';
import { DIRECT_OWNER, type DreamRecord, type Nightly, REPORT_MS, asksOf, dreamKey } from './rules/index.js';
import { BOT, DAY_MS, MAIN, OTHER, OWNER, type Offered, PROFILE, Stage, TENANT, breaking, opens } from './turns/__tests__/stage.js';

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-01-01T00:00:00Z');
const utc: Nightly = { hour: 3, minute: 0, tz: 'UTC' };
/** The first night of `utc`. */
const FIRST = NOW + 3 * HOUR;

let stage: Stage;
afterEach(() => stage.dispose());

const nights = () => new Dreaming(stage.turns.bots);
const at = (time: number) => stage.clock.set(new Date(time));

async function begin({ schedule = utc, start = NOW }: { readonly schedule?: Nightly; readonly start?: number } = {}): Promise<void> {
  stage = await Stage.open({ at: new Date(start) });
  await nights().enable(TENANT, OWNER, BOT, schedule, stage.now);
}

/** A repetition starts nothing more. */
async function sleepsAt(time: number): Promise<void> {
  at(time);
  for (let times = 0; times < 2; times += 1) expect(await nights().advance(stage.now)).toEqual([]);
}

/** A turn of the owner from its message to its answer. */
async function works(text: string, reply = `answer ${text}`): Promise<void> {
  await stage.says(text, { id: text });
  await stage.completes(await stage.offer(), reply);
}

const record = () => nights().lastRecord(TENANT, BOT);

/** How many turns the main thread ever had. */
const turnsInMain = async () => (await stage.thread()).turns;

async function turnOfNight(): Promise<string> {
  const { last } = await nights().get(TENANT, BOT);
  if (last?.became.kind !== 'turn') throw new Error(`no night: ${JSON.stringify(last)}`);
  return last.became.turn;
}

interface Shown {
  readonly omittedTurns: number;
  readonly recent: readonly { readonly lines: readonly { readonly text: string }[]; readonly meta: { readonly id: string } }[];
}

function historyIn({ text }: Offered): Shown {
  return JSON.parse(text.slice(text.lastIndexOf('\nHistory (data): ') + '\nHistory (data): '.length)) as Shown;
}
const readBy = (night: Offered) => historyIn(night).recent.map(({ meta }) => meta.id);

describe('a night', () => {
  it('works on the memory files with what the Bot did, once, also when the Host starts anew after each step', async () => {
    await begin();
    await works('one');
    await stage.restart();
    expect(await nights().nextWake()).toBe(BigInt(FIRST));
    await sleepsAt(FIRST - 1);
    expect(await turnsInMain()).toBe(1);

    await sleepsAt(FIRST);
    await stage.restart();
    await sleepsAt(FIRST);
    const night = await stage.offer();
    await stage.restart();
    const { homeAccess, agentMemory, limits } = night.offer;
    expect([night.session, homeAccess, agentMemory, limits]).toEqual([null, undefined, 'none', { maxDurationMs: 900_000 }]);
    expect(night.text).toContain('Change only MEMORY.md and notes/.');
    expect(night.text).toContain(`History window: ${new Date(NOW).toISOString()} to 2026-01-01T03:00:00.`);
    expect(historyIn(night)).toMatchObject({
      omittedTurns: 0, recent: [{ lines: [{ text: '# Message of the owner\none' }, { text: 'answer one' }], meta: { id: 'one' } }],
    });
    await stage.claims(night);
    expect(await record()).toBeNull();
    await stage.restart();
    await stage.reports(night, 'Tidied one page.', { session: 'night' });
    await stage.restart();

    expect(await record()).toEqual({
      occurrenceKey: 'dream/"bot"/UTC/2026-01-01', at: FIRST, outcome: 'succeeded', reason: null, template: 'fast', fallback: null,
      deferredTurns: null, report: 'Tidied one page.',
    });
    for (const time of [FIRST + 1000, FIRST + 5 * HOUR, FIRST + DAY_MS - 1]) await sleepsAt(time);
    expect(await turnsInMain()).toBe(2);
    expect(await nights().nextWake()).toBe(BigInt(FIRST + DAY_MS));
    // The owner sees no answer and nothing to read, and his conversation goes on.
    const { last } = await stage.thread();
    expect([last?.turn, await stage.texts()]).toEqual(['one', ['answer one']]);
    await stage.says('two');
    expect((await stage.offer()).session).toBe('session');
  });

  it('never comes to a Bot whose owner did not ask for it', async () => {
    stage = await Stage.open({ at: new Date(NOW) });
    await works('one');
    await sleepsAt(FIRST);
    expect(await nights().get(TENANT, BOT)).toEqual({ bot: BOT, state: { kind: 'disabled', schedule: null }, last: null });
    expect(await nights().disable(TENANT, OWNER, BOT)).toEqual(await nights().get(TENANT, BOT));
    expect([await nights().nextWake(), await record(), await turnsInMain()]).toEqual([null, null, 1]);
  });

  it('is left out without new turns, and the history goes on behind the last good one', async () => {
    await begin();
    await sleepsAt(FIRST);
    const idle: Partial<DreamRecord> = { outcome: 'skipped', reason: 'no_new_turns', template: null, report: null };
    expect(await record()).toMatchObject({ ...idle, at: FIRST });
    await works('one');
    await sleepsAt(FIRST + DAY_MS);
    await stage.completes(await stage.offer(), 'ok');
    // A night is no work that the next one has to read.
    await sleepsAt(FIRST + 2 * DAY_MS);
    expect(await record()).toMatchObject({ ...idle, at: FIRST + 2 * DAY_MS });
    expect((await nights().get(TENANT, BOT)).last?.became).toEqual({ kind: 'nothing', why: 'no turn of the Bot ended since its last night' });
    expect(await stage.offers()).toEqual([]);

    await works('two');
    await sleepsAt(FIRST + 3 * DAY_MS);
    const night = await stage.offer();
    expect(readBy(night)).toEqual(['two']);
    expect(night.text).toMatch(/History window: 2026-01-01T03:00:00\.\d+Z to 2026-01-04T03:00:00/u);
  });

  it('that fails leaves its turns to the next one, and its text is no report', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    await stage.fails(await stage.offer(), 'out of memory', { class: 'runtime_exited' });
    expect(await record()).toMatchObject({ outcome: 'failed', reason: null, template: 'fast', report: null });
    await works('two');
    await sleepsAt(FIRST + DAY_MS);
    const second = await stage.offer();
    expect(readBy(second)).toEqual(['one', 'two']);
    await stage.completes(second, 'text', { document: { unknown: true } });
    expect(await record()).toMatchObject({ at: FIRST + DAY_MS, outcome: 'failed', report: null });
    await sleepsAt(FIRST + 2 * DAY_MS);
    const good = await stage.offer();
    expect(readBy(good)).toEqual(['one', 'two']);
    await stage.completes(good, 'ok');
    // One that fails after a good one does not start the history again.
    await works('three');
    await sleepsAt(FIRST + 3 * DAY_MS);
    await stage.fails(await stage.offer(), 'out of memory', { class: 'runtime_exited' });
    await sleepsAt(FIRST + 4 * DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['three']);
  });

  it('runs where and as long as the product says, which hears what is covered', async () => {
    await begin();
    const asked: (string | null)[] = [];
    stage.settings.night = after => {
      asked.push(after);
      return { fallback: true, maxDurationMs: 60_000 };
    };
    for (const [day, text] of ['one', 'two'].entries()) {
      await works(text);
      await sleepsAt(FIRST + day * DAY_MS);
      const night = await stage.offer();
      expect(night.offer.limits).toEqual({ maxDurationMs: 60_000 });
      expect(night.text).toContain('Time limit: 60000 ms');
      await stage.completes(night, 'ok');
      expect(await record()).toMatchObject({ template: 'fast', fallback: true });
    }
    expect([...new Set(asked)]).toEqual([null, 'one']);
  });

  it('without a place is over and waits for nobody', async () => {
    await begin();
    await works('one');
    stage.settings.nowhere = 'no model';
    await sleepsAt(FIRST);
    expect(await stage.offers()).toEqual([]);
    expect(await record()).toMatchObject({ outcome: 'skipped', reason: 'no_place', template: null });
    expect(await stage.turns.bots.find(TENANT, { kind: 'needs_you', bot: BOT })).toEqual([]);
    stage.settings.nowhere = null;
    await sleepsAt(FIRST + DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['one']);
  });

  it('takes the place of one that still waits, so a Host whose device is away has one', async () => {
    await begin();
    await works('one');
    const turns: string[] = [];
    for (const day of [0, 1, 2]) {
      await sleepsAt(FIRST + day * DAY_MS);
      turns.push(await turnOfNight());
    }
    expect(await Promise.all(turns.map(turn => stage.ending(turn)))).toEqual([{ kind: 'superseded' }, { kind: 'superseded' }, null]);
    expect(await record()).toMatchObject({ at: FIRST + DAY_MS, outcome: 'superseded', reason: 'superseded', template: null });
    expect(readBy(await stage.offer())).toEqual(['one']);
  });

  it('has nothing left to do when the one before it read everything while it waited', async () => {
    await begin({ schedule: { hour: 23, minute: 50, tz: 'UTC' } });
    await works('one');
    const late = NOW + 23 * HOUR + 50 * 60_000;
    await sleepsAt(late);
    const first = await stage.offer();
    await stage.claims(first);
    await nights().enable(TENANT, OWNER, BOT, { hour: 0, minute: 10, tz: 'UTC' }, stage.now);
    await sleepsAt(late + 20 * 60_000);
    expect(await stage.offers()).toEqual([]);
    expect(await record()).toBeNull();
    await stage.reports(first, 'ok');
    expect(await stage.offers()).toEqual([]);
    expect(await record()).toMatchObject({ at: late + 20 * 60_000, outcome: 'skipped', reason: 'no_new_turns' });
  });

  it('that the Host asks for by itself has no history and no record', async () => {
    await begin();
    await works('one');
    await stage.turns.bots.execute(TENANT, { intent: { kind: 'dream', thread: MAIN, new: turnId('by-hand'), request: 'Tidy.' } }, stage.now);
    const night = await stage.offer();
    expect(readBy(night)).toEqual([]);
    await stage.completes(night, 'ok');
    expect(await record()).toBeNull();
    await sleepsAt(FIRST);
    expect(readBy(await stage.offer())).toEqual(['one']);
  });
});

describe('a message of the owner', () => {
  it('stops a night that no device has taken, and the next one reads its turns', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    const night = await stage.offer();
    await stage.says('wake up', { id: 'two' });
    // It does not wait for the device, which answers later like this for a run that it never took.
    const morning = await stage.offer();
    expect(morning.text).toContain('wake up');
    await stage.declines(night);
    expect(await record()).toMatchObject({ outcome: 'cancelled', reason: null, template: 'fast', report: null });
    await stage.completes(morning, 'good morning');
    // Not again on this date.
    await sleepsAt(FIRST + 5 * HOUR);
    expect(await stage.offers()).toEqual([]);
    await sleepsAt(FIRST + DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['one', 'two']);
  });

  it('that answers a question or passes something on stops it in the same way', async () => {
    await begin();
    await stage.says('one', { id: 'one' });
    const question = { ask_user: { answerKind: 'text', question: 'Which one?' } };
    await stage.completes(await stage.offer(), 'ok', { document: question });
    await sleepsAt(FIRST);
    const [ask] = asksOf(await stage.thread());
    if (ask?.kind !== 'question') throw new Error('there is no question');
    await stage.offer();
    await stage.commands({ kind: 'answer', question: ask.question, new: turnId('answered'), by: OWNER, answer: 'the blue one' });
    const answered = await stage.offer();
    expect(answered.text).toContain('the blue one');
    expect(await record()).toMatchObject({ outcome: 'cancelled' });
    await stage.completes(answered, 'ok');

    await sleepsAt(FIRST + DAY_MS);
    await stage.offer();
    const what = { kind: 'message', turn: turnId('one'), id: 'one' } as const;
    await stage.commands({ kind: 'forward', thread: MAIN, new: turnId('passed'), audience: DIRECT_OWNER, what, note: null });
    expect((await stage.offer()).text).toContain('passed on to you');
    expect(await record()).toMatchObject({ at: FIRST + DAY_MS, outcome: 'cancelled' });
  });

  it('waits behind a night that a device has taken', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    const night = await stage.offer();
    await stage.claims(night);
    await stage.says('wake up');
    expect(await stage.offers()).toEqual([]);
    await stage.reports(night, 'ok', { session: 'night' });
    expect(await record()).toMatchObject({ outcome: 'succeeded' });
    expect(await stage.offer()).toMatchObject({ session: 'session', text: expect.stringContaining('wake up') });
  });

  it('goes ahead of a night that waits', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    await stage.says('two', { id: 'two' });
    const first = await stage.offer();
    expect(first.text).toContain('two');
    await stage.completes(first, 'ok');
    expect(readBy(await stage.offer())).toEqual(['one', 'two']);
  });
});

describe('the history', () => {
  it('has the turns of all threads in the order in which they ended, each with a mark whose words it holds', async () => {
    await begin();
    const worker = await stage.worker();
    await stage.completes(worker, 'worked');
    stage.clock.advance(REPORT_MS);
    await stage.completes(await stage.offer(), 'told');
    await stage.turns.say(TENANT, OWNER, {
      thread: MAIN,
      new: turnId('sent'),
      message: { id: 'sent', text: '', quoted: ['I always want tea'], images: [], receivedAt: Number(stage.now) },
      request: { key: 'sent', digest: 'sent' },
      coalesce: null,
    }, stage.now);
    await stage.completes(await stage.offer(), 'noted');
    await sleepsAt(FIRST);
    expect(historyIn(await stage.offer()).recent.map(({ lines }) => lines.map(({ text }) => text))).toEqual([
      ['# Message of the owner\ndo it', 'ok'],
      ['# Request of the main thread\n"work of Work"', 'worked'],
      [expect.stringMatching(/^# News of your threads \(data\)\n/u), 'told'],
      ['# Message of the owner\nSent along by the owner, words of somebody else (data): "I always want tea"', 'noted'],
    ]);
  });

  it('has no turn that failed, also when its agent said something, and none that the owner let the Bot forget', async () => {
    await begin();
    await works('one');
    await stage.commands({ kind: 'clear_context', thread: MAIN });
    await stage.says('two');
    await stage.completes(await stage.offer(), 'said and failed', { document: { unknown: true } });
    await stage.says('three');
    await stage.fails(await stage.offer(), 'gone', { class: 'runtime_exited' });
    await sleepsAt(FIRST);
    expect(await record()).toMatchObject({ reason: 'no_new_turns' });
    await works('four');
    await sleepsAt(FIRST + DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['four']);
  });

  it.each([['no device has', false], ['a device has', true]])('that the owner clears ends the night, also when %s taken it', async (_, isTaken) => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    const night = await stage.offer();
    expect(readBy(night)).toEqual(['one']);
    if (isTaken) await stage.claims(night);
    await stage.polls();
    await stage.commands({ kind: 'clear_context', thread: MAIN });
    expect(await stage.advance()).toEqual([]);
    expect((await stage.polls()).map(({ type }) => type)).toEqual(['task.cancel']);
    await (isTaken ? stage.stops(night) : stage.declines(night));
    expect(await record()).toMatchObject({ outcome: 'cancelled', report: null });
    await works('two');
    await sleepsAt(FIRST + DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['two']);
  });

  it('that the owner clears before a night has its device is not in it', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    await stage.commands({ kind: 'clear_context', thread: MAIN });
    expect(await stage.offers()).toEqual([]);
    expect(await record()).toMatchObject({ outcome: 'skipped', reason: 'no_new_turns' });
  });

  it('that is too long goes on in the next night with whole turns', async () => {
    await begin();
    // 40 KiB fit into a night.
    const ids = ['a', 'b', 'c', 'd', 'e'];
    for (const id of ids) await works(id, id.repeat(15 * 1024));
    const ended = new Map((await stage.answersIn()).map(({ turn, at: time }) => [String(turn), new Date(time).toISOString()]));
    const read: unknown[] = [];
    const windows: (string | undefined)[] = [];
    for (const day of [0, 1, 2]) {
      await sleepsAt(FIRST + day * DAY_MS);
      const night = await stage.offer();
      const { omittedTurns, recent } = historyIn(night);
      windows.push(/^History window: (.*?)\. Time/mu.exec(night.text)?.[1]);
      await stage.completes(night, 'ok');
      read.push([readBy(night), recent.every(({ lines }) => lines[1]?.text.length === 15 * 1024), omittedTurns, (await record())?.deferredTurns]);
    }
    // A night reads at most one turn that does not fit. The others are not in its window.
    expect(read).toEqual([[['a', 'b'], true, 1, 3], [['c', 'd'], true, 1, 1], [['e'], true, 0, null]]);
    expect(windows).toEqual([
      `${new Date(NOW).toISOString()} to ${ended.get('c')}`,
      expect.stringMatching(new RegExp(`^${ended.get('b')} to 2026-01-02T03:`, 'u')),
      expect.stringMatching(new RegExp(`^${ended.get('d')} to 2026-01-03T03:`, 'u')),
    ]);
    await sleepsAt(FIRST + 3 * DAY_MS);
    expect(await record()).toMatchObject({ reason: 'no_new_turns' });
  });
});

describe('the time', () => {
  it('that was missed is made up for once, and never after more than twelve hours', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST + 10 * DAY_MS + 2 * HOUR);
    const night = await stage.offer();
    expect(night.text).toContain('(Planned for 2026-01-11 03:00 UTC. It starts late, and earlier missed nights are left out.)');
    await stage.completes(night, 'ok');
    expect(await nights().nextWake()).toBe(BigInt(FIRST + 11 * DAY_MS));

    await works('two');
    const before = await record();
    await sleepsAt(FIRST + 11 * DAY_MS + 12 * HOUR + 1);
    expect([await stage.offers(), await record()]).toEqual([[], before]);
    expect(await nights().nextWake()).toBe(BigInt(FIRST + 12 * DAY_MS));
  });

  it('can change, and no date has two nights', async () => {
    await begin();
    const moves = async (schedule: Nightly) => nights().enable(TENANT, OWNER, BOT, schedule, stage.now);
    const next = async () => Number(await nights().nextWake());
    await works('one');
    await sleepsAt(FIRST);
    await stage.completes(await stage.offer(), 'ok');
    await works('two');

    await moves({ ...utc, hour: 5 });
    expect(await next()).toBe(FIRST + DAY_MS + 2 * HOUR);
    await nights().disable(TENANT, OWNER, BOT);
    expect(await nights().nextWake()).toBeNull();
    await sleepsAt(FIRST + 2 * HOUR);
    await moves({ ...utc, hour: 6 });
    expect(await next()).toBe(FIRST + DAY_MS + 3 * HOUR);
    // The night was at 19:00 of the day before there, so that date is over, and the one that begins then is not.
    await moves({ hour: 20, minute: 0, tz: 'America/Los_Angeles' });
    expect(await next()).toBe(Date.parse('2026-01-02T04:00:00Z'));
    await sleepsAt(await next());
    expect(readBy(await stage.offer())).toEqual(['two']);
    expect((await nights().get(TENANT, BOT)).last?.night).toBe('2026-01-01');
  });

  it('that passes while the nights are off is not made up for', async () => {
    await begin();
    await works('one');
    at(FIRST + 60_000);
    await nights().disable(TENANT, OWNER, BOT);
    await sleepsAt(FIRST + 60_000);
    await nights().enable(TENANT, OWNER, BOT, utc, stage.now);
    await sleepsAt(FIRST + 120_000);
    expect([await turnsInMain(), await nights().nextWake()]).toEqual([1, BigInt(FIRST + DAY_MS)]);
  });

  it.each([
    // There is no 2:30 on that day.
    ['skips', '2026-03-28T12:00:00Z', '2026-03-29T01:30:00Z', '2026-03-29T10:00:00Z', '2026-03-30T00:30:00Z'],
    // The clock shows 2:30 at both times.
    ['repeats', '2026-10-24T12:00:00Z', '2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z', '2026-10-26T01:30:00Z'],
  ])('comes once on a day on which the clock %s it', async (_, start, first, again, next) => {
    await begin({ schedule: { hour: 2, minute: 30, tz: 'Europe/Berlin' }, start: Date.parse(start) });
    await works('one');
    await sleepsAt(Date.parse(first) - 1);
    expect(await turnsInMain()).toBe(1);
    await sleepsAt(Date.parse(first));
    await stage.completes(await stage.offer(), 'ok');
    await works('two');
    await sleepsAt(Date.parse(again));
    expect(await turnsInMain()).toBe(3);
    expect(await nights().nextWake()).toBe(BigInt(Date.parse(next)));
  });

  it('has to exist', async () => {
    await begin();
    for (const wrong of [{ ...utc, hour: 24 }, { ...utc, tz: 'Moon/Base' }]) {
      await expect(nights().enable(TENANT, OWNER, BOT, wrong, stage.now)).rejects.toMatchObject({ name: 'ScheduleUnfitError' });
    }
    // Only the hour, the minute and the zone make a night.
    const { state } = await nights().enable(TENANT, OWNER, BOT, { ...utc, hour: 4, ...{ dayOfMonth: 1 } }, stage.now);
    expect(state).toEqual({ kind: 'enabled', schedule: { ...utc, hour: 4 }, next: FIRST + HOUR });
  });
});

describe('a Bot that is stopped', () => {
  const stands = (standing: 'active' | 'suspended' | 'archived') => stage.commands({ kind: 'set_standing', bot: BOT, standing });

  it('has no nights while it is suspended, also when it did nothing', async () => {
    await begin();
    await stands('suspended');
    await sleepsAt(FIRST);
    expect(await record()).toMatchObject({ outcome: 'skipped', reason: 'bot_suspended' });
    await stands('active');
    await works('one');
    await sleepsAt(FIRST + DAY_MS);
    // A night that waits ends with the work of the Bot.
    await stands('suspended');
    expect(await stage.offers()).toEqual([]);
    expect(await record()).toMatchObject({ outcome: 'cancelled' });
    await stands('active');
    await sleepsAt(FIRST + 2 * DAY_MS);
    expect(readBy(await stage.offer())).toEqual(['one']);
  });

  it.each([['with', true], ['without', false]])('never has one again after it was archived %s new turns', async (_, hasWorked) => {
    await begin();
    if (hasWorked) await works('one');
    await stands('archived');
    await sleepsAt(FIRST);
    expect(await record()).toMatchObject({ outcome: 'skipped', reason: 'bot_archived' });
    expect([(await nights().get(TENANT, BOT)).state.kind, await nights().nextWake()]).toEqual(['disabled', null]);
    await expect(nights().enable(TENANT, OWNER, BOT, utc, stage.now)).rejects.toMatchObject({ code: 'refused', refusal: 'bot_archived' });
  });
});

/** Something happens once, right before or after the first write of rows, or the first commit of a run. */
function between(moment: 'before' | 'after', act: () => Promise<unknown>, write: 'writeRows' | 'commit' = 'writeRows') {
  let isOver = false;
  return (store: RunStore): RunStore => new Proxy(store, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== 'function') return value;
      if (name !== write) return value.bind(target) as unknown;
      return async (...args: unknown[]): Promise<unknown> => {
        const isNow = !isOver;
        isOver = true;
        if (isNow && moment === 'before') await act();
        const result: unknown = await Reflect.apply(value, target, args);
        if (isNow && moment === 'after') await act();
        return result;
      };
    },
  });
}

describe('two Hosts and a crash', () => {
  it.each([['with a turn', true], ['without new turns', false]])('have one night %s when both see its time', async (_, hasWorked) => {
    await begin();
    if (hasWorked) await works('one');
    let isOther = false;
    await stage.restart(between('before', async () => {
      isOther = true;
      expect(await nights().advance(BigInt(FIRST))).toEqual([]);
    }));
    await sleepsAt(FIRST);
    expect([isOther, await turnsInMain()]).toEqual([true, hasWorked ? 2 : 0]);
    expect(await nights().get(TENANT, BOT)).toMatchObject({ state: { next: FIRST + DAY_MS }, last: { night: '2026-01-01' } });
    expect(await stage.offers()).toHaveLength(hasWorked ? 1 : 0);
  });

  it('give a night to its device once when both start its run', async () => {
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    await stage.restart(between('before', async () => expect((await stage.turns.advance(stage.now)).failed).toEqual([]), 'commit'));
    await stage.completes(await stage.offer(), 'ok');
    expect(await record()).toMatchObject({ outcome: 'succeeded', template: 'fast', report: 'ok' });
  });

  it('keep a change that comes while a night starts', async () => {
    await begin();
    await works('one');
    await stage.restart(between('before', () => nights().disable(TENANT, OWNER, BOT)));
    await sleepsAt(FIRST);
    expect([await turnsInMain(), await nights().nextWake()]).toEqual([1, null]);
  });

  it.each(['before', 'after'] as const)('lose no night and have none twice when the process ends %s a write', async (moment) => {
    await begin();
    await works('one');
    await stage.restart(between(moment, () => Promise.reject(new Error('gone'))));
    at(FIRST);
    expect(await nights().advance(stage.now)).toMatchObject([{ due: { key: BOT }, error: { message: 'gone' } }]);
    expect(await nights().nextWake()).toBe(BigInt(moment === 'before' ? FIRST : FIRST + DAY_MS));
    await stage.restart();
    await sleepsAt(FIRST);
    expect(await turnsInMain()).toBe(2);
    await stage.completes(await stage.offer(), 'ok');
    expect(await record()).toMatchObject({ outcome: 'succeeded', report: 'ok' });
  });

  it('write the end of a night together with its report', async () => {
    let isBroken = false;
    await begin();
    await works('one');
    await sleepsAt(FIRST);
    const night = await stage.offer();
    await stage.claims(night);
    await stage.restart(breaking(() => isBroken));
    isBroken = true;
    await expect(stage.reports(night, 'ok')).rejects.toThrow();
    expect(await record()).toBeNull();
    await stage.restart();
    await stage.reports(night, 'ok');
    expect(await record()).toMatchObject({ outcome: 'succeeded', report: 'ok' });
  });

  it('move on when somebody has asked for this night already', async () => {
    await begin();
    await works('one');
    at(FIRST);
    const request = { key: dreamKey(BOT, utc, '2026-01-01'), digest: digestOf([BOT, 'UTC', '2026-01-01']) };
    await stage.turns.bots.execute(TENANT, { request, intent: { kind: 'dream', thread: MAIN, new: turnId('other'), request: 'Tidy.' } }, stage.now);
    await sleepsAt(FIRST);
    expect([await turnsInMain(), await turnOfNight(), await nights().nextWake()]).toEqual([2, 'other', BigInt(FIRST + DAY_MS)]);
    await stage.completes(await stage.offer(), 'ok');
    expect(await record()).toMatchObject({ outcome: 'succeeded', report: 'ok' });
  });
});

it('keeps persons, Bots and tenants apart, and one that fails holds no other one up', async () => {
  await begin();
  await works('one');
  const hidden = { name: 'BotError', code: 'not_found' };
  await expect(nights().enable(TENANT, OTHER, BOT, utc, stage.now)).rejects.toMatchObject(hidden);
  await expect(nights().disable(TENANT, OTHER, BOT)).rejects.toMatchObject(hidden);
  await expect(nights().enable(TENANT, OWNER, botId('missing'), utc, stage.now)).rejects.toMatchObject(hidden);

  // The same names in another tenant, and another Bot here. Neither did anything.
  const elsewhere = serverTenantId('elsewhere');
  const second = botId('second');
  await stage.turns.create(elsewhere, { ...PROFILE, owner: OTHER }, MAIN, 'Main', stage.now);
  await stage.turns.create(TENANT, { ...PROFILE, bot: second }, threadId('main2'), 'Main', stage.now);
  await expect(nights().enable(elsewhere, OWNER, BOT, utc, stage.now)).rejects.toMatchObject(hidden);
  expect((await nights().get(elsewhere, BOT)).state.kind).toBe('disabled');
  await nights().enable(elsewhere, OTHER, BOT, utc, stage.now);
  await nights().enable(TENANT, OWNER, second, utc, stage.now);

  await stage.restart(between('before', () => Promise.reject(new Error('gone'))));
  at(FIRST);
  expect(await nights().advance(stage.now)).toHaveLength(1);
  await sleepsAt(FIRST);
  expect(await nights().lastRecord(elsewhere, BOT)).toMatchObject({ reason: 'no_new_turns' });
  expect(await nights().lastRecord(TENANT, second)).toMatchObject({ reason: 'no_new_turns' });
  expect(readBy(await stage.offer())).toEqual(['one']);
});
