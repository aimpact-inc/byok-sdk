/**
 * The clock on local workerd: the alarm of `HostClock` alone does what is due. Passes after a request are lost in every test,
 * and nobody calls `/host/passes`. Each test has its own scope, device and instance, and sets the clock going once with the
 * cron. A restart keeps the storage of the instance, so the clock keeps its alarm.
 */
import { botId } from '@byok-sdk/bot-collaboration/next';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNER, until } from './substrate.test-support';
import { type Home, RUN, openHome } from './worker.test-support';

/** The default of `H_CLOCK_MS`. */
const CLOCK_MS = 10_000;
/** A start is at least this far from the turn that plans it, so that the restart in between is over before. */
const LEAD_MS = 30_000;
/** A routine starts at most this late. */
const LATE_MS = 60_000;
/** Up to a minute to the next whole minute after the lead, and then the time that it may be late. */
const START_WAIT_MS = LEAD_MS + 60_000 + LATE_MS;
const ROUTINE_TEST_MS = START_WAIT_MS + 120_000;
const MAIN_BOT = botId('main');

let h: Home | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const alarms = (home: Home) => home.worker.lines('[pass] alarm').length;

/** Lets the Bot plan a routine for the next whole minute after the lead. The clock runs from here on. */
async function planned(home: Home) {
  await home.worker.armClock();
  const turn = await home.input('Tell me every day');
  const task = await home.task(turn);
  await home.device.waitForStart(task);
  const at = Math.ceil((Date.now() + LEAD_MS) / 60_000) * 60_000, date = new Date(at);
  const schedule = { minute: date.getUTCMinutes(), hour: date.getUTCHours(), tz: 'UTC' };
  await home.device.finish(task, { create_routine: [{ localId: 'daily', schedule, prompt: 'Clock report' }] });
  await home.ended(turn);
  const { items: [view] } = await home.substrate.views.routines(home.home, OWNER, MAIN_BOT);
  expect(view?.routine).toMatchObject({ prompt: 'Clock report', next: at });
  return { at, thread: view!.routine.id };
}

const turnsOf = async (home: Home, thread: Awaited<ReturnType<typeof planned>>['thread']) =>
  (await home.substrate.views.turns(home.home, OWNER, thread, 'newest')).items;

/** The turn that the routine has started. */
const started = (home: Home, thread: Awaited<ReturnType<typeof planned>>['thread']) =>
  until(async () => (await turnsOf(home, thread))[0], START_WAIT_MS);

describe.skipIf(!RUN)('the clock on local workerd', () => {
  it('starts a routine on time from an alarm', async () => {
    h = await openHome();
    const { at, thread } = await planned(h);
    await h.restart({ fault: 'drop-request' });
    const { turn } = await started(h, thread);
    expect(Date.now() - at).toBeLessThan(LATE_MS);
    const task = await h.task(turn.id);
    await h.device.waitForStart(task);
    // The next start is a day later.
    const { items: [view] } = await h.substrate.views.routines(h.home, OWNER, MAIN_BOT);
    expect(view?.routine.next).toBe(at + 24 * 60 * 60_000);
  }, ROUTINE_TEST_MS);

  it('makes one turn when two alarms work at once', async () => {
    h = await openHome();
    const { thread } = await planned(h);
    const worker = await h.restart({ fault: 'drop-request,double-alarm' });
    const { turn } = await started(h, thread);
    const task = await h.task(turn.id);
    await h.device.waitForStart(task);
    // Two more alarms with two passes each.
    const before = alarms(h);
    await until(async () => alarms(h!) >= before + 4 || undefined, 5 * CLOCK_MS);
    expect(await turnsOf(h, thread)).toHaveLength(1);
    expect(await h.attempts(turn.id)).toEqual([task]);
    expect(h.device.started.filter(({ taskId }) => taskId === task)).toHaveLength(1);
    expect(worker.lines('[pass] alarm').some(line => line.includes(' 2/2'))).toBe(true);
  }, ROUTINE_TEST_MS);

  it('goes on after an instance was lost in the alarm, right after it gave the run to the device', async () => {
    h = await openHome();
    const { thread } = await planned(h);
    const worker = await h.restart({ fault: 'drop-request,hang-after-offer' });
    await worker.waitForOutput('[fault] hang-after-offer', START_WAIT_MS);
    await worker.kill();
    const [view] = await turnsOf(h, thread);
    const task = await h.task(view!.turn.id);
    await h.restart({ fault: 'drop-request' });
    await h.device.waitForStart(task);
    // The alarm of the lost instance is still set, and no cron sets it again.
    await until(async () => alarms(h!) >= 2 || undefined, 4 * CLOCK_MS);
    expect(await turnsOf(h, thread)).toHaveLength(1);
    expect(await h.attempts(view!.turn.id)).toEqual([task]);
    expect(h.device.started.filter(({ taskId }) => taskId === task)).toHaveLength(1);
  }, ROUTINE_TEST_MS);

  it('answers two messages to a busy Bot with one turn, which an alarm starts after others were lost', async () => {
    h = await openHome();
    await h.worker.armClock();
    const busy = await h.input('Keep running');
    const task = await h.task(busy);
    await h.device.waitForStart(task);
    const waiting = await h.input('First');
    expect(await h.input('Second')).toBe(waiting);
    const worker = await h.restart({ fault: 'drop-request,drop-alarm' });
    await h.device.finish(task, {});
    await h.ended(busy);
    const dropped = () => worker.lines('[pass] alarm dropped').length;
    const before = dropped();
    await until(async () => dropped() >= before + 2 || undefined, 4 * CLOCK_MS);
    expect(await h.attempts(waiting)).toEqual([]);
    await h.restart({ fault: 'drop-request' });
    await h.device.waitForStart(await h.task(waiting));
    expect((await h.turn(waiting)).turn.source).toMatchObject({ kind: 'owner', messages: [{ text: 'First' }, { text: 'Second' }] });
    expect(await h.turns()).toHaveLength(2);
  }, 240_000);
});
