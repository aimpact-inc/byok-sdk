// The process stops just before or just after a commit. Nothing may be lost, and nothing may happen twice.
import { join } from 'node:path';
import { runConclusion, runId } from '@byok-sdk/kernel';
import type { RunStore } from '@byok-sdk/store';
import { afterEach, expect, it } from 'vitest';
import { BetaLedger, Routines, type KeySpec } from './index';
import { runtimeTarget } from './model';
import { AGENT, AGENT_EXECUTION_CAPABILITIES, TENANT, newDirectory, openStore, policy, stopping, workFor, wrapped } from './store.test-support';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 9, 20, 2);
/** 09:00 in Hong Kong, which has no summer time. */
const schedule = { minute: 0, hour: 9, tz: 'Asia/Hong_Kong' };
const FIRST = Date.UTC(2026, 9, 21, 1);
const spec: KeySpec = { label: 'Bot A', scopes: ['tasks.dispatch', 'tasks.read', 'routines.read', 'routines.write'], deviceIds: ['dev-a'], runtimes: ['pi'], agentRef: AGENT };

async function open(wrap?: (store: RunStore) => RunStore) {
  const path = join(newDirectory(cleanup), 'host.sqlite');
  let store = await openStore(path, wrap); cleanup.push(() => store.close());
  let now = START;
  const parts = () => {
    const ledger = new BetaLedger(store.host, { now: () => now });
    return { ledger, routines: new Routines({ host: store.host, ledger, waitMs: HOUR, lateAfterMs: 60_000 }) };
  };
  let current = parts();
  const { token, key } = await current.ledger.issueKey(spec);
  const caller = () => current.ledger.authenticate(`Bearer ${token}`);
  return {
    keyId: key.keyId, caller,
    get ledger() { return current.ledger; },
    get routines() { return current.routines; },
    get store() { return store; },
    run: (id: string) => store.host.runs.get(TENANT, runId(id)),
    /** A new process opens the same file. */
    async restart() { await store.close(); store = await openStore(path); current = parts(); },
    create: async (localId: string) => current.routines.create(await caller(), { schedule }, { localId, schedule, deviceId: 'dev-a', offer: {
      target: runtimeTarget('pi'), session: { mode: 'fresh' }, instruction: 'Write the daily report.', agentRef: AGENT, egressPolicy: policy, terminalProjection: { mode: 'none' } } }),
    routine: async (localId: string) => (await current.routines.list(await caller(), { limit: 100 })).routines.find(row => row.routine.localId === localId)!.routine,
    quota: async () => current.ledger.quota(await caller()),
    set now(time: number) { now = time; },
    /** What the alarm of the Host does at that time. */
    async at(time: number) { now = time; return current.routines.advance(BigInt(time)); },
  };
}

/** Does `first` just before the next commit, as another call at the same time can. */
function beforeCommit() {
  const race = {
    first: undefined as (() => Promise<unknown>) | undefined,
    wrap: (store: RunStore) => wrapped(store, async (name, call) => {
      if (name === 'commit' && race.first) { const { first } = race; race.first = undefined; await first(); }
      return call();
    }),
  };
  return race;
}

for (const moment of ['before', 'after'] as const) {
  it.each([['with an id', { clientRequestId: 'request-1' }], ['without an id', {}]])(`starts a submit %s once when the process stops ${moment} its commit`, async (_name, identity) => {
    const crash = stopping('commit', moment);
    const f = await open(crash.wrap);
    const input = { runtime: 'pi' as const, instruction: 'Write the answer.', ...identity };
    const caller = await f.caller();
    crash.arm();
    await expect(f.ledger.submitTask(caller, input, 'dev-a', workFor('dev-a'))).rejects.toThrow('The process stopped.');

    await f.restart();
    const stored = moment === 'after';
    expect((await f.ledger.listTasks(await f.caller(), { limit: 10 })).tasks).toHaveLength(stored ? 1 : 0);
    expect(await f.quota()).toMatchObject({ runningTasks: stored ? 1 : 0, remainingSubmits: stored ? 59 : 60 });
    // The caller got no answer, so it sends the same request again.
    const retry = await f.ledger.submitTask(await f.caller(), input, 'dev-a', workFor('dev-a'));
    expect(retry.deduplicated).toBe(stored);
    expect((await f.ledger.listTasks(await f.caller(), { limit: 10 })).tasks).toEqual([retry.task]);
    expect(await f.run(retry.task.taskId)).toMatchObject({ attempts: 1 });
    expect(await f.quota()).toMatchObject({ runningTasks: 1, remainingSubmits: 59 });
  });

  it(`creates a routine once when the process stops ${moment} its commit`, async () => {
    const crash = stopping('writeRows', moment);
    const f = await open(crash.wrap);
    crash.arm();
    await expect(f.create('daily')).rejects.toThrow('The process stopped.');

    await f.restart();
    const stored = moment === 'after';
    expect((await f.quota()).routines).toBe(stored ? 1 : 0);
    expect(await f.routines.nextWake()).toBe(stored ? BigInt(FIRST) : null);
    expect((await f.create('daily')).deduplicated).toBe(stored);
    expect((await f.quota()).routines).toBe(1);
    expect(await f.routines.nextWake()).toBe(BigInt(FIRST));
  });

  it(`starts a planned run once when the process stops ${moment} its commit`, async () => {
    const crash = stopping('commit', moment);
    const f = await open(crash.wrap);
    const { routineId } = await f.create('daily');
    const taskId = `${routineId}-${FIRST}`;
    crash.arm();
    await expect(f.at(FIRST)).rejects.toThrow('The process stopped.');

    await f.restart();
    const stored = moment === 'after';
    expect(await f.run(taskId) !== null).toBe(stored);
    expect(await f.routines.nextWake()).toBe(BigInt(stored ? FIRST + DAY : FIRST));
    expect(await f.at(FIRST + 1000)).toEqual([]);
    expect(await f.run(taskId)).toMatchObject({ attempts: 1 });
    expect(await f.routine('daily')).toMatchObject({ next: FIRST + DAY, last: { plannedAt: FIRST, trigger: 'scheduled', taskId } });
    expect(await f.routines.nextWake()).toBe(BigInt(FIRST + DAY));
  });

  it(`cancels a routine together with its slot when the process stops ${moment} the commit`, async () => {
    const crash = stopping('writeRows', moment);
    const f = await open(crash.wrap);
    const { routineId } = await f.create('daily');
    const caller = await f.caller();
    crash.arm();
    await expect(f.routines.cancel(caller, routineId)).rejects.toThrow('The process stopped.');

    await f.restart();
    const stored = moment === 'after';
    expect((await f.quota()).routines).toBe(stored ? 0 : 1);
    expect(await f.routines.nextWake()).toBe(stored ? null : BigInt(FIRST));
    await f.routines.cancel(await f.caller(), routineId);
    expect((await f.quota()).routines).toBe(0);
    expect(await f.at(FIRST)).toEqual([]);
    expect(await f.run(`${routineId}-${FIRST}`)).toBeNull();
    expect((await f.create('daily')).deduplicated).toBe(true);
    expect(await f.routines.nextWake()).toBeNull();
  });
}

it('starts one run for all the times that it missed', async () => {
  const f = await open();
  const { routineId } = await f.create('daily');
  expect(await f.at(FIRST - 1)).toEqual([]);
  expect(await f.routine('daily')).not.toHaveProperty('last');
  const later = FIRST + 2 * DAY + HOUR;
  expect(await f.at(later)).toEqual([]);
  const taskId = `${routineId}-${FIRST}`;
  expect(await f.run(taskId)).toMatchObject({ attempts: 1 });
  expect(await f.routine('daily')).toMatchObject({ next: FIRST + 3 * DAY, last: { plannedAt: FIRST, trigger: 'catch_up', taskId } });
  for (const missed of [FIRST + DAY, FIRST + 2 * DAY]) expect(await f.run(`${routineId}-${missed}`)).toBeNull();
});

it('starts nothing for a revoked key, and frees the slot of its routine', async () => {
  const f = await open();
  const { routineId } = await f.create('daily');
  await f.ledger.revokeKey(f.keyId);
  expect(await f.at(FIRST)).toEqual([]);
  expect(await f.run(`${routineId}-${FIRST}`)).toBeNull();
  expect(await f.routines.nextWake()).toBeNull();
  expect((await f.ledger.usage(f.keyId)).value.routines).toEqual([]);
});

it.each([['with an id', { clientRequestId: 'request-1' }], ['without an id', {}]])('starts one task %s when the same request commits a moment later, while the first one is under way', async (_name, identity) => {
  const race = beforeCommit();
  const f = await open(race.wrap);
  const caller = await f.caller();
  const submit = () => f.ledger.submitTask(caller, { runtime: 'pi', instruction: 'Write the answer.', ...identity }, 'dev-a', workFor('dev-a'));
  let other: Awaited<ReturnType<typeof submit>> | undefined;
  race.first = async () => { f.now = START + 1; other = await submit(); };
  expect(await submit()).toEqual({ task: other!.task, deduplicated: true });
  expect((await f.ledger.listTasks(caller, { limit: 10 })).tasks).toEqual([other!.task]);
  expect(await f.quota()).toMatchObject({ runningTasks: 1, remainingSubmits: 59 });
});

it('starts no task when the key is revoked while the submit is under way', async () => {
  const race = beforeCommit();
  const f = await open(race.wrap);
  const caller = await f.caller();
  race.first = () => f.ledger.revokeKey(f.keyId);
  await expect(f.ledger.submitTask(caller, { runtime: 'pi', instruction: 'Write the answer.' }, 'dev-a', workFor('dev-a'))).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await f.store.host.runs.store.openRun(TENANT, workFor('dev-a')('any').installation)).toBeNull();
});

it.each(['cancel', 'revoke'])('starts nothing when a %s commits while the start is under way', async (change) => {
  const race = beforeCommit();
  const f = await open(race.wrap);
  const { routineId } = await f.create('daily');
  const caller = await f.caller();
  race.first = () => change === 'cancel' ? f.routines.cancel(caller, routineId) : f.ledger.revokeKey(f.keyId);
  await f.at(FIRST);
  await f.at(FIRST + 1000);
  expect(race.first).toBeUndefined();
  expect(await f.run(`${routineId}-${FIRST}`)).toBeNull();
  expect(await f.routines.nextWake()).toBeNull();
});

it('tells of a routine that failed, starts the other one, and tries the first one again', async () => {
  let failures = 0;
  const f = await open(store => wrapped(store, async (name, call) => {
    if (name === 'commit' && failures-- > 0) throw new Error('The disk is full.');
    return call();
  }));
  const ids = [(await f.create('one')).routineId, (await f.create('two')).routineId];
  const started = async () => (await Promise.all(ids.map(id => f.run(`${id}-${FIRST}`)))).filter(run => run !== null).length;
  failures = 1;
  expect(await f.at(FIRST)).toEqual([{ error: new Error('The disk is full.') }]);
  expect(await started()).toBe(1);
  expect(await f.at(FIRST + 5000)).toEqual([]);
  expect(await started()).toBe(2);
});

it('leaves out the times after its device was revoked, and says why', async () => {
  const f = await open();
  const { routineId } = await f.create('daily');
  await f.store.devices.revoke(TENANT, 'dev-a');
  expect(await f.at(FIRST)).toEqual([]);
  expect(await f.run(`${routineId}-${FIRST}`)).toBeNull();
  expect(await f.routine('daily')).toMatchObject({ next: FIRST + DAY, last: { plannedAt: FIRST, trigger: 'scheduled', refused: expect.stringContaining('dev-a') } });
});

it('leaves out the times at which the device cannot take the work, and says why', async () => {
  const f = await open();
  const { routineId } = await f.create('daily');
  const harnesses = [{ id: 'pi', capabilities: { selectionModes: ['device-default' as const], effort: false, steer: false, resume: false, approvalInteractive: false } }];
  await f.store.devices.recordCapabilities(TENANT, { deviceId: 'dev-a', capabilities: [], harnesses });
  expect(await f.at(FIRST)).toEqual([]);
  expect(await f.run(`${routineId}-${FIRST}`)).toBeNull();
  expect(await f.routine('daily')).toMatchObject({ next: FIRST + DAY, last: { plannedAt: FIRST, trigger: 'scheduled', refused: expect.stringContaining('dev-a') } });

  await f.store.devices.recordCapabilities(TENANT, { deviceId: 'dev-a', capabilities: AGENT_EXECUTION_CAPABILITIES, harnesses });
  expect(await f.at(FIRST + DAY)).toEqual([]);
  expect(runConclusion((await f.run(`${routineId}-${FIRST + DAY}`))!)).toBeNull();
  expect((await f.routine('daily')).next).toBe(FIRST + 2 * DAY);
});
