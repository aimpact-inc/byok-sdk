import { Schedule, createWebCrypto } from '@byok-sdk/host';
import { composeFacadeStores, serverTenantId } from '@byok-sdk/store/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { type PersonId, personId, threadId, turnId } from './ids.js';
import { type NewRoutine, Routines } from './routine.js';
import { DIRECT_OWNER, type Routine, toPrompt } from './rules/index.js';
import { BOT, type Host, OWNER, type StoreDatabase, refusedWith, stage, stands } from './store/__tests__/stage.js';
import { OPEN_ROUTINES, TURNS } from './store/rows.js';
import { change, newest } from './store/table.js';
import { PROFILES } from './store/index.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-01-01T00:00:00Z');
/** The first start of `daily`. */
const FIRST = NOW + 12 * HOUR;
const daily = Schedule.of({ minute: 0, hour: 12, tz: 'UTC' });
const R = threadId('r');
const OTHER = personId('other');

const opened: StoreDatabase[] = [];
afterEach(async () => {
  for (const database of opened.splice(0)) await database.dispose();
});

function database(): StoreDatabase {
  const { runs, core, cloud, close } = composeFacadeStores({
    tenant: serverTenantId('bots'), maxBlobSizeBytes: 1_024, storage: { kind: 'sqlite', path: ':memory:' }, crypto: createWebCrypto(), presenceTtlMs: 1_000,
    onRateLimited: () => {},
  });
  const process = { store: runs, devices: cloud.devices, objects: core.objects };
  const made: StoreDatabase = { processes: [process, process], dispose: close };
  opened.push(made);
  return made;
}

/** One process of the Host, with its routines. */
interface Side {
  readonly host: Host;
  readonly routines: Routines;
}

/** Two processes with a Bot that has no routine. */
async function withBot(name = 'tenant', on = database(), owner = OWNER): Promise<readonly [Side, Side]> {
  const [first, second] = await stage(on, name);
  const profile = { bot: BOT, owner, name: 'Bot', instructions: '' };
  await first.store.writeRows(first.tenant, { rows: [change(PROFILES, profile, null)] });
  return [{ host: first, routines: new Routines(first.bots) }, { host: second, routines: new Routines(second.bots) }];
}

const wanted = (id: string, more: Partial<NewRoutine> = {}): NewRoutine =>
  ({ id: threadId(id), bot: BOT, schedule: daily, prompt: 'Daily report\nShort.', ...more });
const makes = ({ host, routines }: Side, id: string, more: Partial<NewRoutine> = {}, now = NOW, by: PersonId = OWNER) =>
  routines.create(host.tenant, by, wanted(id, more), BigInt(now));

/** Two processes with a Bot that has the routine `r`. */
async function withRoutine(more: Partial<NewRoutine> = {}, now = NOW): Promise<readonly [Side, Side]> {
  const sides = await withBot();
  await makes(sides[0], 'r', more, now);
  return sides;
}

const edits = ({ host, routines }: Side, to: Parameters<Routines['edit']>[3], now: number, by: PersonId = OWNER) =>
  routines.edit(host.tenant, by, R, to, BigInt(now));

async function routineOf({ host, routines }: Side): Promise<Routine> {
  const routine = await routines.get(host.tenant, R);
  if (!routine) throw new Error('there is no routine');
  return routine;
}

/** A repetition starts nothing more. */
async function startsAt({ routines }: Side, now: number): Promise<void> {
  for (let times = 0; times < 2; times += 1) expect(await routines.advance(BigInt(now))).toEqual([]);
}

/** What the turns of the routine were asked, the oldest first. */
async function askedIn({ host }: Side): Promise<readonly string[]> {
  const turns = await newest(host.store, host.tenant, TURNS, 'thread', R, 99);
  return turns.map(({ source }) => source.kind === 'event' ? source.request : source.kind);
}

/** The turn of the latest start. */
async function latestOf(side: Side): Promise<string> {
  const { last } = await routineOf(side);
  if (last?.became.kind !== 'turn') throw new Error(`nothing started: ${JSON.stringify(last)}`);
  return last.became.turn;
}

const openIn = async ({ host }: Side) => (await host.body(OPEN_ROUTINES.area, BOT) as { readonly routines: readonly string[] }).routines;

describe('a planned time', () => {
  it('starts one turn, and the next time follows', async () => {
    const [side] = await withRoutine();
    expect(await side.routines.nextWake()).toBe(BigInt(FIRST));
    await startsAt(side, FIRST - 1);
    expect(await askedIn(side)).toEqual([]);

    await startsAt(side, FIRST);
    expect(await askedIn(side)).toEqual(['Daily report\nShort.']);
    expect(await side.host.turn(await latestOf(side))).toMatchObject({ thread: 'r', authority: 'owner', audience: DIRECT_OWNER });
    expect(await side.host.thread('r')).toMatchObject({ bot: BOT, origin: { kind: 'routine' }, title: 'Daily report' });
    expect(await side.routines.nextWake()).toBe(BigInt(FIRST + DAY));
  });

  it('tells the Bot when it starts late', async () => {
    const [side] = await withRoutine();
    await startsAt(side, FIRST + 60_001);
    expect(await askedIn(side)).toEqual([
      'Daily report\nShort.\n\n(Planned for 2026-01-01 12:00 UTC. It starts late, and starts that were missed before it are left out.)',
    ]);
  });

  it('is made up for once after a week without the Host, and never when it is older than that', async () => {
    const [side] = await withRoutine();
    await startsAt(side, FIRST + 9 * DAY + HOUR);
    expect(await askedIn(side)).toEqual([expect.stringContaining('2026-01-10 12:00 UTC')]);
    expect((await routineOf(side)).next).toBe(FIRST + 10 * DAY);

    await edits(side, { schedule: Schedule.of({ minute: 0, hour: 12, dayOfMonth: 1, tz: 'UTC' }) }, FIRST + 9 * DAY + HOUR);
    const { next, last } = await routineOf(side);
    expect(next).toBe(Date.parse('2026-02-01T12:00:00Z'));
    await startsAt(side, Date.parse('2026-02-08T12:00:00.001Z'));
    expect(await askedIn(side)).toHaveLength(1);
    expect(await routineOf(side)).toMatchObject({ last, next: Date.parse('2026-03-01T12:00:00Z') });
  });

  it('comes once on a day on which the clock changes', async () => {
    const schedule = Schedule.of({ minute: 30, hour: 2, tz: 'Europe/Berlin' });
    const [spring] = await withRoutine({ schedule }, Date.parse('2026-03-28T12:00:00Z'));
    // There is no 2:30 on that day.
    await startsAt(spring, Date.parse('2026-03-29T01:29:59Z'));
    expect(await askedIn(spring)).toEqual([]);
    await startsAt(spring, Date.parse('2026-03-29T10:00:00Z'));
    expect(await askedIn(spring)).toEqual([expect.stringContaining('Planned for 2026-03-29 03:30 Europe/Berlin.')]);

    const [autumn] = await withRoutine({ schedule }, Date.parse('2026-10-24T12:00:00Z'));
    // The clock shows 2:30 at both times.
    for (const time of ['2026-10-25T00:30:00Z', '2026-10-25T01:30:00Z']) await startsAt(autumn, Date.parse(time));
    expect(await askedIn(autumn)).toHaveLength(1);
    expect((await routineOf(autumn)).next).toBe(Date.parse('2026-10-26T01:30:00Z'));
  });

  it('takes the place of a start that waits, and never of one that runs', async () => {
    const [side] = await withRoutine();
    const { host } = side;
    const turns: string[] = [];
    for (const day of [0, 1, 2]) {
      const now = FIRST + day * DAY;
      await startsAt(side, now);
      turns.push(await latestOf(side));
      if (day === 0) await host.start('r', await latestOf(side), now);
    }
    const ends = await Promise.all(turns.map(turn => host.turnEnd(turn)));
    expect(ends).toMatchObject([null, { ending: { kind: 'superseded' } }, null]);
  });
});

describe('two processes and a crash', () => {
  it('start one turn when both see the same time', async () => {
    const [one, two] = await withRoutine();
    one.host.between.before = async () => expect(await two.routines.advance(BigInt(FIRST))).toEqual([]);
    await startsAt(one, FIRST);
    expect(await askedIn(one)).toHaveLength(1);
    expect((await routineOf(one)).next).toBe(FIRST + DAY);
  });

  it('leave nothing half done when the process stops before the commit of a start', async () => {
    const [side] = await withRoutine();
    const before = await routineOf(side);
    side.host.between.before = () => Promise.reject(new Error('gone'));
    expect(await side.routines.advance(BigInt(FIRST))).toMatchObject([{ due: { key: 'r' }, error: { message: 'gone' } }]);
    expect(await routineOf(side)).toEqual(before);
    expect(await askedIn(side)).toEqual([]);
    expect(await side.routines.nextWake()).toBe(BigInt(FIRST));
    await startsAt(side, FIRST);
    expect(await askedIn(side)).toHaveLength(1);
  });

  it('have the turn and the next time when the process stops right after its first commit', async () => {
    const [side] = await withRoutine();
    side.host.between.after = () => Promise.reject(new Error('gone'));
    expect(await side.routines.advance(BigInt(FIRST))).toMatchObject([{ error: { message: 'gone' } }]);
    expect(await askedIn(side)).toHaveLength(1);
    expect(await routineOf(side)).toMatchObject({ next: FIRST + DAY, last: { planned: FIRST, became: { kind: 'turn' } } });
    await startsAt(side, FIRST);
    expect(await askedIn(side)).toHaveLength(1);
  });

  it('make and end a routine in one commit too', async () => {
    const [side] = await withBot();
    const { between } = side.host;
    const gone = () => Promise.reject(new Error('gone'));
    between.after = gone;
    await expect(makes(side, 'r')).rejects.toThrow('gone');
    expect([(await side.host.thread('r'))?.id, (await routineOf(side)).id, await openIn(side)]).toEqual(['r', 'r', ['r']]);
    await makes(side, 'r', {}, NOW + 1);
    expect(await openIn(side)).toEqual(['r']);

    between.after = gone;
    await expect(edits(side, { lifecycle: 'ended' }, NOW)).rejects.toThrow('gone');
    expect([(await routineOf(side)).lifecycle, await openIn(side)]).toEqual(['ended', []]);
  });

  it('keep a change and a start that come at the same time', async () => {
    const [one, two] = await withRoutine();
    one.host.between.before = () => startsAt(two, FIRST);
    await edits(one, { prompt: 'Version 2' }, FIRST);
    expect(await askedIn(one)).toEqual(['Daily report\nShort.']);
    expect(await routineOf(one)).toMatchObject({ prompt: 'Version 2', next: FIRST + DAY, last: { became: { kind: 'turn' } } });

    one.host.between.before = () => edits(two, { lifecycle: 'ended' }, FIRST + DAY);
    await startsAt(one, FIRST + DAY);
    expect(await askedIn(one)).toHaveLength(1);
  });
});

describe('a change', () => {
  it('holds for the next start and not for the turn that runs', async () => {
    const [side] = await withRoutine();
    await startsAt(side, FIRST);
    const running = await latestOf(side);
    await side.host.start('r', running, FIRST);
    await edits(side, { prompt: 'Version 2', schedule: Schedule.of({ minute: 0, hour: 20, tz: 'UTC' }) }, FIRST);
    expect(await side.host.turnEnd(running)).toBeNull();
    await startsAt(side, FIRST + 8 * HOUR);
    expect(await askedIn(side)).toEqual(['Daily report\nShort.', 'Version 2']);
  });

  it('writes nothing when it comes again', async () => {
    const [side] = await withRoutine();
    const version = async () => (await side.host.store.loadRow(side.host.tenant, 'bot.routine', 'r'))?.revision;
    await edits(side, { prompt: 'Version 2', lifecycle: 'paused' }, NOW);
    expect(await version()).toBe(2);
    await edits(side, { prompt: 'Version 2', lifecycle: 'paused' }, NOW + 1);
    expect(await version()).toBe(2);
  });

  it('pauses, and what was missed until the routine goes on is over', async () => {
    const [side] = await withRoutine();
    await edits(side, { lifecycle: 'paused' }, NOW);
    expect(await side.routines.nextWake()).toBeNull();
    const back = FIRST + 3 * DAY + HOUR;
    await startsAt(side, back);
    await edits(side, { lifecycle: 'active', schedule: Schedule.of({ minute: 0, hour: 9, tz: 'UTC' }) }, back);
    await startsAt(side, back);
    expect(await askedIn(side)).toEqual([]);
    expect((await routineOf(side)).next).toBe(NOW + 4 * DAY + 9 * HOUR);
  });

  it('ends the routine, whose thread closes only then', async () => {
    const [side] = await withRoutine();
    const { host } = side;
    await startsAt(side, FIRST);
    const running = await latestOf(side);
    await host.start('r', running, FIRST);
    const close = () => host.call({ kind: 'close_thread', thread: R }, FIRST);
    await expect(close()).rejects.toMatchObject(refusedWith('routine_active'));

    for (let times = 0; times < 2; times += 1) await edits(side, { lifecycle: 'ended' }, FIRST);
    expect(await side.routines.nextWake()).toBeNull();
    await startsAt(side, FIRST + 2 * DAY);
    expect(await askedIn(side)).toHaveLength(1);
    expect(await host.turnEnd(running)).toBeNull();
    await expect(edits(side, { lifecycle: 'active' }, FIRST)).rejects.toMatchObject(refusedWith('routine_ended'));
    await close();
    expect((await host.thread('r'))?.state.kind).toBe('closed');
  });
});

describe('a Bot', () => {
  it('has at most eight routines that have not ended, also those that it made itself', async () => {
    const [one, two] = await withBot();
    const { host, routines } = one;
    const plan = { kind: 'plan', thread: threadId('own'), schedule: daily.fields, prompt: toPrompt('Report') } as const;
    expect(await host.directs('m1', [plan], NOW)).toEqual([]);
    for (const id of ['r', 'r2', 'r3', 'r4', 'r5', 'r6']) await makes(one, id);
    // Both processes see seven.
    host.between.before = () => makes(two, 'r7');
    await expect(makes(one, 'r8')).rejects.toMatchObject({ name: 'BotError', code: 'too_many' });
    expect(await host.thread('r8')).toBeNull();
    // A repetition is no ninth one.
    await makes(one, 'r7', {}, NOW + 1);

    await edits(one, { lifecycle: 'ended' }, NOW + 1);
    await makes(one, 'r8', {}, NOW + 2);
    expect(await openIn(one)).toEqual(['own', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']);
    const all = await routines.list(host.tenant, BOT, 99);
    expect([all.length, all[0]?.id]).toEqual([9, 'r8']);
    expect(await routines.list(host.tenant, BOT, 1)).toEqual(all.slice(0, 1));
  });

  it('gets both when two processes make its first routines at the same time', async () => {
    const [one, two] = await withBot();
    one.host.between.before = () => makes(two, 'r2');
    await makes(one, 'r');
    expect(await openIn(one)).toEqual(['r2', 'r']);
  });

  it('gives an id to one thing only', async () => {
    const [side] = await withRoutine();
    const taken = { name: 'BotError', code: 'id_taken' };
    await expect(makes(side, 'r', { prompt: 'Else' })).rejects.toMatchObject(taken);
    await expect(makes(side, 'main')).rejects.toMatchObject(taken);
    expect([(await routineOf(side)).prompt, await openIn(side)]).toEqual(['Daily report\nShort.', ['r']]);
  });

  it('obeys its owner only, and a start has the lowest authority of all who wrote the routine', async () => {
    const [side] = await withRoutine();
    const { host } = side;
    const hidden = { name: 'BotError', code: 'not_found' };
    await expect(makes(side, 'x', {}, NOW, OTHER)).rejects.toMatchObject(hidden);
    await expect(edits(side, { lifecycle: 'paused' }, NOW, OTHER)).rejects.toMatchObject(hidden);
    expect([await host.thread('x'), (await routineOf(side)).lifecycle]).toEqual([null, 'active']);

    await host.call({ kind: 'trigger', thread: threadId('main'), new: turnId('t'), request: 'news', authority: 'bot', audience: DIRECT_OWNER }, NOW);
    await host.works('main', 't', { deeds: [{ kind: 'edit_routine', thread: R, edit: { kind: 'change', schedule: null, prompt: toPrompt('Else') } }] }, NOW);
    await edits(side, { schedule: Schedule.of({ minute: 0, hour: 13, tz: 'UTC' }) }, NOW);
    await startsAt(side, FIRST + HOUR);
    expect(await askedIn(side)).toEqual(['Else']);
    expect((await host.turn(await latestOf(side)))?.authority).toBe('bot');
  });

  it('starts nothing while it is suspended, and its routines end with it', async () => {
    const [side] = await withRoutine();
    const { host } = side;
    await host.call(stands('suspended'), NOW);
    await startsAt(side, FIRST);
    const why = 'the Bot is suspended';
    expect(await routineOf(side)).toMatchObject({ next: FIRST + DAY, last: { planned: FIRST, became: { kind: 'nothing', why } } });
    await host.call(stands('active'), FIRST);
    await startsAt(side, FIRST + DAY);
    expect(await askedIn(side)).toHaveLength(1);

    await host.call(stands('archived'), FIRST + DAY);
    await startsAt(side, FIRST + 2 * DAY);
    expect(await askedIn(side)).toHaveLength(1);
    expect(await routineOf(side)).toMatchObject({ lifecycle: 'ended', next: null });
    expect(await openIn(side)).toEqual([]);
    await expect(makes(side, 'r2')).rejects.toMatchObject(refusedWith('bot_archived'));
  });
});

it('keeps tenants apart, and one that fails holds no other one up', async () => {
  const shared = database();
  const [one] = await withBot('one', shared);
  const [two] = await withBot('two', shared, OTHER);
  await makes(one, 'r');
  await makes(two, 'r', { prompt: 'Of two' }, NOW, OTHER);
  await expect(edits(two, { prompt: 'Mine' }, NOW)).rejects.toMatchObject({ code: 'not_found' });
  expect((await one.routines.list(one.host.tenant, BOT, 9)).map(({ prompt }) => prompt)).toEqual(['Daily report\nShort.']);

  // One process works for all tenants, and its first commit fails.
  one.host.between.before = () => Promise.reject(new Error('gone'));
  const failed = await one.routines.advance(BigInt(FIRST));
  expect(failed).toMatchObject([{ due: { tenantId: 'one', key: 'r' }, error: { message: 'gone' } }]);
  expect([await askedIn(one), await askedIn(two)]).toEqual([[], ['Of two']]);
  expect(await one.routines.nextWake()).toBe(BigInt(FIRST));
  await startsAt(two, FIRST);
  expect([await askedIn(one), await askedIn(two)]).toEqual([['Daily report\nShort.'], ['Of two']]);
});
