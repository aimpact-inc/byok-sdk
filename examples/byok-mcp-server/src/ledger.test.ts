import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { runConclusion, runId } from '@byok-sdk/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import { BetaLedger, BetaError, DEFAULT_QUOTA, MAX_INSTRUCTION_BYTES, Routines, WINDOW_MS, canonicalJson,
  type Caller, type KeySpec, type TaskArguments } from './index';
import { AGENT, TENANT, newDirectory, openStore, policy, workFor } from './store.test-support';
import { runtimeTarget } from './model';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const spec: KeySpec = { label: 'local test Bot', scopes: ['tasks.dispatch', 'tasks.read', 'tasks.cancel', 'artifacts.read'], deviceIds: ['dev-a', 'dev-b'], runtimes: ['pi'],
  agentRef: AGENT };
const { agentRef: _agentRef, ...agentless } = spec;
const args: TaskArguments = { runtime: 'pi', instruction: 'test instruction' };

async function fixture(options: { now?: () => number } = {}) {
  const root = newDirectory(cleanup); const path = join(root, 'host.sqlite');
  let store = await openStore(path); cleanup.push(() => store.close());
  const ledger = new BetaLedger(store.host, options);
  const issued = await ledger.issueKey(spec);
  return {
    root, ledger, issued, caller: await ledger.authenticate(`Bearer ${issued.token}`),
    get store() { return store; },
    /** Closes the file, and opens it again as a new process does. */
    async reopen() { await store.close(); store = await openStore(path); return new BetaLedger(store.host, options); },
  };
}
const refuses = (call: Promise<unknown>, code: string) => expect(call).rejects.toMatchObject({ code });
const submit = (ledger: BetaLedger, caller: Caller, input: TaskArguments, deviceId = 'dev-a') => ledger.submitTask(caller, input, deviceId, workFor(deviceId));

describe('keys, callers and the identity of a task', () => {
  it('stores no raw key, uses private files and survives reopen with the same grants', async () => {
    const f = await fixture(); const token = f.issued.token; const secret = token.split('.')[1]!;
    expect(f.caller.quota).toEqual(DEFAULT_QUOTA);
    expect(await f.ledger.getKey(f.caller.keyId)).toEqual(f.issued.key);
    expect(JSON.stringify(f.issued.key)).not.toContain(secret);
    expect(readdirSync(f.root)).toContain('host.sqlite');
    for (const name of readdirSync(f.root)) {
      const file = join(f.root, name); const bytes = readFileSync(file);
      expect(bytes.includes(Buffer.from(token))).toBe(false);
      expect(bytes.includes(Buffer.from(secret))).toBe(false);
      if (process.platform !== 'win32') expect(statSync(file).mode & 0o077).toBe(0);
    }
    const reopened = await f.reopen();
    expect(await reopened.authenticate(`bearer ${token}`)).toEqual(f.issued.key);
    expect((await reopened.quota(await reopened.authenticate(`Bearer ${token}`))).runningTasks).toBe(0);
  });

  it('refuses missing, unknown, wrong and revoked credentials and forged caller objects', async () => {
    const f = await fixture();
    const unknown = `Bearer byok_bot_${'0'.repeat(32)}.${'x'.repeat(43)}`;
    const wrong = `Bearer ${f.issued.token.slice(0, -1)}${f.issued.token.endsWith('x') ? 'y' : 'x'}`;
    for (const value of [null, '', 'Basic secret', unknown, wrong, `Bearer ${f.issued.token} extra`]) await refuses(f.ledger.authenticate(value), 'unauthorized');
    await refuses(f.ledger.authorize({ ...f.caller } as Caller, 'tasks.dispatch'), 'unauthorized');
    expect(Object.isFrozen(f.caller.scopes)).toBe(true);
    expect(await f.ledger.revokeKey(f.caller.keyId)).toBe(true);
    expect(await f.ledger.revokeKey(f.caller.keyId)).toBe(false);
    await refuses(f.ledger.authenticate(`Bearer ${f.issued.token}`), 'unauthorized');
    await refuses(submit(f.ledger, f.caller, args), 'unauthorized');
  });

  it('rejects unknown grants and requires AgentRef for memory and routine scopes', async () => {
    const f = await fixture();
    await refuses(f.ledger.issueKey({ ...spec, scopes: ['*'] } as unknown as KeySpec), 'invalid_input');
    await refuses(f.ledger.issueKey({ ...agentless, scopes: ['routines.write'] }), 'invalid_input');
    await refuses(f.ledger.issueKey({ ...agentless, scopes: ['memory.read'] }), 'invalid_input');
    await refuses(f.ledger.issueKey({ ...spec, quota: { runningTasks: 0 } }), 'invalid_input');
    const reader = await f.ledger.issueKey({ ...spec, scopes: ['tasks.read'] });
    const caller = await f.ledger.authenticate(`Bearer ${reader.token}`);
    await refuses(submit(f.ledger, caller, args), 'forbidden');
    await refuses(submit(f.ledger, f.caller, { ...args, runtime: 'codex' }), 'forbidden');
    await refuses(submit(f.ledger, f.caller, args, 'foreign-device'), 'forbidden');
    expect((await f.ledger.quota(f.caller)).runningTasks).toBe(0);
  });

  it('requires AgentRef for tasks.dispatch at issue time, and not for the task read scopes', async () => {
    const f = await fixture();
    await refuses(f.ledger.issueKey(agentless), 'invalid_input');
    await refuses(f.ledger.issueKey({ ...agentless, scopes: ['tasks.dispatch'] }), 'invalid_input');
    const reader = await f.ledger.issueKey({ ...agentless, scopes: ['tasks.read', 'tasks.cancel', 'artifacts.read'] });
    expect(reader.key.agentRef).toBeUndefined();
  });

  it('keeps the task of an explicit identity across reopen', async () => {
    const f = await fixture(); const input = { ...args, clientRequestId: 'request-1', toolsets: ['host-tools'], workspace: 'repo-1', resultSchema: { type: 'object' } };
    const first = await submit(f.ledger, f.caller, input);
    expect(first.deduplicated).toBe(false);
    const again = { ...first, deduplicated: true };
    expect(await submit(f.ledger, f.caller, { ...input }, 'offline-device')).toEqual(again);
    await refuses(submit(f.ledger, f.caller, { ...input, instruction: 'changed' }, 'dev-b'), 'idempotency_conflict');
    expect(await f.ledger.quota(f.caller)).toMatchObject({ runningTasks: 1, remainingSubmits: 59 });
    const reopened = await f.reopen();
    const caller = await reopened.authenticate(`Bearer ${f.issued.token}`);
    expect(await reopened.findTask(caller, input)).toEqual(first.task);
    expect((await reopened.requireTask(caller, first.task.taskId)).deviceId).toBe('dev-a');
  });

  it('anchors fallback windows at first admission and deduplicates reordered arguments across a UTC boundary', async () => {
    let now = 14 * 60_000 + 59_000; const f = await fixture({ now: () => now });
    const input = { ...args, resultSchema: { type: 'object', properties: { value: { type: 'string', description: 'text' } } } };
    const first = await submit(f.ledger, f.caller, input);
    now += 3000;
    const reordered = { instruction: args.instruction, runtime: 'pi' as const,
      resultSchema: { properties: { value: { description: 'text', type: 'string' } }, type: 'object' } };
    expect(await submit(f.ledger, f.caller, reordered, 'dev-b')).toEqual({ ...first, deduplicated: true });
    now = first.task.createdAt + WINDOW_MS;
    expect((await submit(f.ledger, f.caller, input, 'dev-b')).task.taskId).not.toBe(first.task.taskId);
    expect((await submit(f.ledger, f.caller, { ...input, clientRequestId: 'deliberate-rerun' })).task.taskId).not.toBe(first.task.taskId);
  });

  it('isolates task identity and not_found errors between keys', async () => {
    const f = await fixture(); const other = await f.ledger.issueKey(spec); const b = await f.ledger.authenticate(`Bearer ${other.token}`);
    const aTask = (await submit(f.ledger, f.caller, { ...args, clientRequestId: 'same' })).task;
    const bTask = (await submit(f.ledger, b, { ...args, clientRequestId: 'same' })).task;
    expect(aTask.taskId).not.toBe(bTask.taskId);
    for (const id of [aTask.taskId, 'missing']) {
      await refuses(f.ledger.requireTask(b, id), 'not_found');
      await refuses(f.ledger.consumeStatusRead(b, id), 'not_found');
    }
    expect((await f.ledger.quota(b)).remainingStatusReads).toBe(120);
  });
});

describe('quota', () => {
  /** Each look at the clock is one millisecond later, as when calls overlap. */
  const ticking = () => { let now = Date.now(); return { now: () => ++now }; };

  it('bounds a burst of submits and does not charge duplicates at the cap', async () => {
    const f = await fixture(ticking());
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => submit(f.ledger, f.caller, { ...args, clientRequestId: `call-${i}` })));
    const admitted = results.flatMap((result, i) => result.status === 'fulfilled' ? [i] : []);
    expect(admitted).toHaveLength(4);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'quota_exceeded', retryAfterSeconds: 1 });
    expect((await submit(f.ledger, f.caller, { ...args, clientRequestId: `call-${admitted[0]}` }, 'dev-b')).deduplicated).toBe(true);
    expect(await f.ledger.quota(f.caller)).toMatchObject({ runningTasks: 4, remainingSubmits: 56 });
    await f.ledger.revokeKey(f.caller.keyId);
    expect((await (await f.reopen()).getKey(f.caller.keyId))?.revokedAt).toBeTypeOf('number');
  });

  it('starts one task for the same request at the same time', async () => {
    const f = await fixture(ticking());
    const results = await Promise.all(Array.from({ length: 5 }, () => submit(f.ledger, f.caller, args)));
    expect(new Set(results.map(result => result.task.taskId)).size).toBe(1);
    expect(results.filter(result => !result.deduplicated)).toHaveLength(1);
    expect(await f.ledger.quota(f.caller)).toMatchObject({ runningTasks: 1, remainingSubmits: 59 });
  });

  it('keeps the slot of a cancelled task until the device says that it stopped', async () => {
    const f = await fixture(); const { runs } = f.store.host;
    const { taskId } = (await submit(f.ledger, f.caller, args)).task;
    await f.store.claim(taskId);
    await runs.cancel(TENANT, runId(taskId), 'Host cancellation', BigInt(Date.now()));
    await runs.cancel(TENANT, runId(taskId), 'Another reason', BigInt(Date.now()));
    expect((await runs.get(TENANT, runId(taskId)))?.phase.phase).toBe('stopping');
    expect((await f.ledger.quota(f.caller)).runningTasks).toBe(1);
    await f.store.finish(taskId, 'cancelled');
    expect(runConclusion((await runs.get(TENANT, runId(taskId)))!)).toEqual({ kind: 'cancelled', reason: 'Host cancellation' });
    expect(await f.ledger.quota(f.caller)).toMatchObject({ runningTasks: 0, remainingSubmits: 59 });
  });

  it('revokes a key without stopping its task', async () => {
    const f = await fixture(); const { runs } = f.store.host;
    const { taskId } = (await submit(f.ledger, f.caller, args)).task;
    await f.store.claim(taskId);
    await f.ledger.revokeKey(f.caller.keyId);
    expect((await runs.get(TENANT, runId(taskId)))?.phase.phase).toBe('working');
    await f.store.finish(taskId);
    expect((await runs.get(TENANT, runId(taskId)))?.phase).toMatchObject({ phase: 'ended', conclusion: { kind: 'completed' } });
  });

  it('enforces an hourly sliding window independently of running slots', async () => {
    let now = 1_000_000; const f = await fixture({ now: () => now });
    const key = await f.ledger.issueKey({ ...spec, quota: { runningTasks: 10, submitsPerHour: 2 } });
    const caller = await f.ledger.authenticate(`Bearer ${key.token}`);
    for (const id of ['one', 'two']) await submit(f.ledger, caller, { ...args, clientRequestId: id });
    await refuses(submit(f.ledger, caller, { ...args, clientRequestId: 'three' }), 'quota_exceeded');
    expect((await submit(f.ledger, caller, { ...args, clientRequestId: 'one' })).deduplicated).toBe(true);
    now += 3_600_000;
    expect((await submit(f.ledger, caller, { ...args, clientRequestId: 'three' })).deduplicated).toBe(false);
    expect(await f.ledger.quota(caller)).toMatchObject({ runningTasks: 3, remainingSubmits: 1 });
  });

  it('counts status reads at the same time', async () => {
    const f = await fixture(ticking());
    const { taskId } = (await submit(f.ledger, f.caller, args)).task;
    await Promise.all(Array.from({ length: 5 }, () => f.ledger.consumeStatusRead(f.caller, taskId)));
    expect((await f.ledger.quota(f.caller)).remainingStatusReads).toBe(115);
  });

  it('persists the status rate limit and recovers at its exact minute boundary', async () => {
    let now = 1_000_000; const f = await fixture({ now: () => now });
    const key = await f.ledger.issueKey({ ...spec, quota: { statusPerMinute: 2 } });
    let caller = await f.ledger.authenticate(`Bearer ${key.token}`);
    const { taskId } = (await submit(f.ledger, caller, args)).task;
    await f.ledger.consumeStatusRead(caller, taskId); await f.ledger.consumeStatusRead(caller, taskId);
    await refuses(f.ledger.consumeStatusRead(caller, taskId), 'rate_limited');
    const next = await f.reopen();
    caller = await next.authenticate(`Bearer ${key.token}`);
    await refuses(next.consumeStatusRead(caller, taskId), 'rate_limited');
    now += 60_000; await next.consumeStatusRead(caller, taskId);
    expect((await next.quota(caller)).remainingStatusReads).toBe(1);
  });

  it('rechecks revocation after lookup and does not persist a future clock after repair', async () => {
    let now = 1_000_000; const f = await fixture({ now: () => now });
    expect(await f.ledger.findTask(f.caller, args)).toBeUndefined();
    await f.ledger.revokeKey(f.caller.keyId);
    await refuses(submit(f.ledger, f.caller, args), 'unauthorized');
    const key = await f.ledger.issueKey({ ...spec, quota: { statusPerMinute: 1 } });
    const caller = await f.ledger.authenticate(`Bearer ${key.token}`);
    const { taskId } = (await submit(f.ledger, caller, args)).task;
    now += 86_400_000; await f.ledger.consumeStatusRead(caller, taskId);
    await refuses(f.ledger.consumeStatusRead(caller, taskId), 'rate_limited');
    now -= 86_400_000; await f.ledger.consumeStatusRead(caller, taskId);
    now += 60_000; await f.ledger.consumeStatusRead(caller, taskId);
    expect((await f.ledger.quota(caller)).runningTasks).toBe(1);
  });

  it('validates instructions, registered workspace IDs and JSON before charging slots', async () => {
    const f = await fixture();
    for (const input of [{ ...args, instruction: 'x'.repeat(MAX_INSTRUCTION_BYTES + 1) }, { ...args, instruction: '界'.repeat(11_000) },
      { ...args, workspace: '/etc' }, { ...args, clientRequestId: 'contains space' }, { ...args, caller: 'forged' }]) {
      await refuses(submit(f.ledger, f.caller, input), 'invalid_input');
    }
    expect((await f.ledger.quota(f.caller)).runningTasks).toBe(0);
    expect((await submit(f.ledger, f.caller, { ...args, instruction: 'x'.repeat(MAX_INSTRUCTION_BYTES) })).deduplicated).toBe(false);
  });
});

describe('routines of a key', () => {
  const definition = { schedule: { minute: 0, hour: 9, tz: 'UTC' }, task: args };
  const fields = (localId: string) => ({ localId, schedule: definition.schedule, deviceId: 'dev-a', offer: {
    target: runtimeTarget('pi'), session: { mode: 'fresh' as const }, instruction: 'test', agentRef: AGENT, egressPolicy: policy, terminalProjection: { mode: 'none' as const } } });
  async function routineFixture(options: { now?: () => number } = {}) {
    const f = await fixture(options);
    const issued = await f.ledger.issueKey({ ...spec, scopes: ['routines.read', 'routines.write'] });
    const caller = await f.ledger.authenticate(`Bearer ${issued.token}`);
    return { ...f, caller, taskCaller: f.caller, routines: new Routines({ host: f.store.host, ledger: f.ledger, waitMs: 60_000, lateAfterMs: 60_000 }) };
  }

  it('keeps routine ownership and idempotency apart from the eight-slot cap', async () => {
    const f = await routineFixture();
    const create = (localId: string, value: unknown = definition) => f.routines.create(f.caller, value, fields(localId));
    const rows = await Promise.all(Array.from({ length: 8 }, (_, i) => create(`r-${i}`)));
    await refuses(create('ninth'), 'quota_exceeded');
    expect(await create('r-0')).toEqual({ ...rows[0], deduplicated: true });
    await refuses(create('r-0', { different: true }), 'idempotency_conflict');
    const id = rows[0]!.routineId;
    await refuses(f.routines.cancel(f.taskCaller, id), 'forbidden');
    const other = await f.ledger.issueKey({ ...spec, scopes: ['routines.write'], agentRef: { agentId: 'other', profileRevision: '1' } });
    const otherCaller = await f.ledger.authenticate(`Bearer ${other.token}`);
    for (const routineId of [id, 'missing']) await refuses(f.routines.cancel(otherCaller, routineId), 'not_found');
    await f.routines.cancel(f.caller, id);
    expect((await create('ninth')).deduplicated).toBe(false);
    expect((await f.ledger.quota(f.caller)).routines).toBe(8);
  });

  it('pages the routines of one key, newest first', async () => {
    let now = Date.UTC(2026, 9, 20); const f = await routineFixture({ now: () => now });
    expect(await f.routines.find(f.caller.keyId, 'r-0', definition)).toBeUndefined();
    expect((await f.ledger.quota(f.caller)).routines).toBe(0);
    const rows = [];
    for (const localId of ['r-0', 'r-1', 'r-2']) { now += 1; rows.push(await f.routines.create(f.caller, definition, fields(localId))); }
    const { deduplicated: _new, ...oldest } = rows[0]!;
    expect(await f.routines.find(f.caller.keyId, 'r-0', definition)).toEqual(oldest);
    const first = await f.routines.list(f.caller, { limit: 2 });
    expect(first.routines.map(row => row.routine.localId)).toEqual(['r-2', 'r-1']);
    expect(await f.routines.list(f.caller, { limit: 2, cursor: first.nextCursor! })).toEqual({ routines: [oldest] });
    for (const limit of [0, 101]) await refuses(f.routines.list(f.caller, { limit }), 'invalid_input');
    await refuses(f.routines.list(f.caller, { limit: 1, cursor: 'not-a-cursor' }), 'invalid_input');
    await refuses(f.routines.list(f.taskCaller, { limit: 1 }), 'forbidden');
  });
});

it('rejects lossy, cyclic, accessor and excessively deep canonical identities', () => {
  const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
  let deep: unknown = 1; for (let i = 0; i < 40; i++) deep = { value: deep };
  let invoked = false; const getter = { get value() { invoked = true; return 1; } };
  for (const value of [undefined, NaN, Infinity, 1n, new Date(), cyclic, deep, getter, [undefined], Array(2)]) {
    expect(() => canonicalJson(value)).toThrow(BetaError);
  }
  expect(invoked).toBe(false);
  expect(canonicalJson({ b: [2, 1], a: { y: true, x: null } })).toBe('{"a":{"x":null,"y":true},"b":[2,1]}');
});
