import { attemptId } from '@byok-sdk/kernel';
import { nextRoutineOccurrence } from '@byok-sdk/wire';
import { afterEach, expect, it, vi } from 'vitest';
import { BotStubAdapter } from '../../basic/goal-btw.test-support';
import type { KeySpec } from './index';
import { AGENT } from './store.test-support';
import { call, cleanup, connect, withDaemon } from './tools.test-support';

afterEach(async () => { vi.useRealTimers(); for (const close of cleanup.splice(0).reverse()) await close(); });
type Client = Awaited<ReturnType<typeof connect>>;
const resultSchema = { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } };
const schedule = { minute: 0, hour: 9, tz: 'Asia/Hong_Kong' };

async function openRoutineHost() {
  const adapter = new BotStubAdapter();
  const opened = await withDaemon(adapter);
  const spec = (rest: Partial<KeySpec> = {}): KeySpec => ({ label: 'Bot A', scopes: ['routines.read', 'routines.write'],
    deviceIds: [opened.deviceId], runtimes: ['pi'], agentRef: AGENT, ...rest });
  return { ...opened, adapter, spec };
}
async function refused(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await call(client, name, args); expect(result.isError).toBe(true); return result.value.code as string;
}
const routinesNow = async (client: Client) => (await call(client, 'byok_whoami')).value.quota.now.routines as number;

it('creates a routine, runs one due time on the real daemon, reports its outcome and cancels it', async () => {
  const { host, ledger, routines, adapter, deviceId, spec, url } = await openRoutineHost();
  const client = await connect({ url }, (await ledger.issueKey(spec())).token);
  expect((await client.listTools()).tools.map(tool => tool.name).sort())
    .toEqual(['byok_routine_cancel', 'byok_routine_create', 'byok_routine_list', 'byok_whoami']);
  // Only the clock is moved. The alarm of the Host looks every five seconds, so the test does not wait for it.
  // The Host took the clock when it opened, so it still sees the real time.
  const clock = Date.now; const now = clock(); vi.setSystemTime(now);
  const due = async (time: number) => { vi.setSystemTime(time); expect(await routines.advance(BigInt(time))).toEqual([]); };
  const firstAt = nextRoutineOccurrence(schedule, now - 1)!;
  const args = { localId: 'daily-report', schedule, task: { runtime: 'pi', instruction: 'Write the daily report.', resultSchema } };

  const created = await call(client, 'byok_routine_create', args);
  expect(created).toEqual({ isError: false, value: { routineId: expect.stringMatching(/^[a-f0-9]{64}$/), lifecycle: 'active',
    nextAt: new Date(firstAt).toISOString(), deduplicated: false } });
  const { routineId } = created.value;
  expect((await call(client, 'byok_routine_create', args)).value).toEqual({ ...created.value, deduplicated: true });
  expect(await refused(client, 'byok_routine_create', { ...args, task: { ...args.task, instruction: 'Something else.' } })).toBe('idempotency_conflict');
  expect(await routinesNow(client)).toBe(1);
  expect(await routines.nextWake()).toBe(BigInt(firstAt));
  const listed = (await call(client, 'byok_routine_list')).value;
  const { createdAt } = listed.routines[0];
  expect(Date.parse(createdAt)).toBeGreaterThanOrEqual(now); expect(Date.parse(createdAt)).toBeLessThanOrEqual(clock());
  expect(listed).toEqual({ routines: [{ routineId, lifecycle: 'active', nextAt: new Date(firstAt).toISOString(),
    localId: 'daily-report', createdAt, schedule, runtime: 'pi' }] });

  await due(firstAt + 1);
  const taskId = `${routineId}-${firstAt}`;
  await vi.waitFor(() => expect(adapter.starts.map(start => start.manifest.taskId)).toEqual([`${taskId}.1`]), { timeout: 5000 });
  expect((await host.runs.attempt(host.tenant, attemptId(`${taskId}.1`)))?.installation).toBe(deviceId);
  expect(await host.runs.offer(host.tenant, attemptId(`${taskId}.1`))).toMatchObject({
    target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, instruction: 'Write the daily report.', agentRef: AGENT,
    session: { mode: 'fresh' }, egressPolicy: expect.any(Object),
    terminalProjection: { mode: 'result-document', contract: 'byok-mcp-routine-v1', schema: resultSchema } });
  await adapter.sessions.get(`${taskId}.1`)!.finish({ text: 'Report sent.' });
  const secondAt = nextRoutineOccurrence(schedule, firstAt + 1)!;
  await vi.waitFor(async () => {
    expect((await call(client, 'byok_routine_list')).value.routines[0]).toEqual({ routineId, lifecycle: 'active',
      nextAt: new Date(secondAt).toISOString(), localId: 'daily-report', createdAt, schedule, runtime: 'pi',
      lastOccurrence: { plannedAt: new Date(firstAt).toISOString(), trigger: 'scheduled', taskId, attempts: 1,
        conclusion: 'completed', document: { text: 'Report sent.' } } });
  }, { timeout: 5000 });

  // The next time starts a run too. The list has the newest run while it works.
  await due(secondAt + 1);
  const secondTask = `${routineId}-${secondAt}`;
  await vi.waitFor(() => expect(adapter.starts).toHaveLength(2), { timeout: 5000 });
  expect(adapter.starts[1]!.manifest.taskId).toBe(`${secondTask}.1`);
  expect((await call(client, 'byok_routine_list')).value.routines[0].lastOccurrence)
    .toEqual({ plannedAt: new Date(secondAt).toISOString(), trigger: 'scheduled', taskId: secondTask, attempts: 1 });

  // A cancel stops new runs. The run that already started still finishes.
  expect((await call(client, 'byok_routine_cancel', { routineId })).value).toEqual({ routineId, state: 'completed' });
  expect((await call(client, 'byok_routine_cancel', { routineId })).value).toEqual({ routineId, state: 'completed' });
  expect(await routinesNow(client)).toBe(0);
  await adapter.sessions.get(`${secondTask}.1`)!.finish({ text: 'Second report.' });
  await vi.waitFor(async () => {
    expect((await call(client, 'byok_routine_list')).value.routines[0].lastOccurrence)
      .toMatchObject({ taskId: secondTask, conclusion: 'completed', document: { text: 'Second report.' } });
  }, { timeout: 5000 });
  expect(await routines.nextWake()).toBeNull();
  expect((await call(client, 'byok_routine_list')).value.routines[0]).toMatchObject({ routineId, lifecycle: 'completed', nextAt: null });
  // A retry of the original create reads the cancelled routine back. It never schedules again.
  expect((await call(client, 'byok_routine_create', args)).value).toEqual({ routineId, lifecycle: 'completed', nextAt: null, deduplicated: true });
  expect(adapter.starts).toHaveLength(2);
}, 30_000);

it('refuses bad or ungranted routines, enforces the routine cap and hides foreign routines', async () => {
  const { ledger, routines, spec, url } = await openRoutineHost();
  const client = await connect({ url }, (await ledger.issueKey(spec({ quota: { routines: 1 } }))).token);
  const task = { runtime: 'pi', instruction: 'Check the build.' };
  const create = (localId: string, rest: Record<string, unknown> = {}) => call(client, 'byok_routine_create', { localId, schedule, task, ...rest });
  for (const bad of [{ schedule: { ...schedule, hour: 24 } }, { schedule: { ...schedule, tz: 'Mars/Olympus' } },
    { schedule: { ...schedule, month: 2, dayOfMonth: 29 } }, { task: { ...task, clientRequestId: 'run-1' } },
    { task: { ...task, workspace: 'repo-a' } }, { task: { ...task, toolsets: ['docs', 'docs'] } },
    { task: { ...task, resultSchema: { type: 'string' } } }, { task: { ...task, extra: true } }, { extra: true }]) {
    expect((await create('bad', bad)).value.code).toBe('invalid_input');
  }
  expect((await create('bad id with spaces')).value.code).toBe('invalid_input');
  expect((await create('codex', { task: { ...task, runtime: 'codex' } })).value.code).toBe('forbidden');
  expect(await routinesNow(client)).toBe(0);
  expect((await call(client, 'byok_routine_list')).value).toEqual({ routines: [] });

  const { routineId } = (await create('first')).value;
  expect((await create('second')).value).toEqual({ code: 'quota_exceeded', message: 'Routine slots are full', retryAfterSeconds: 1 });

  const other = await connect({ url }, (await ledger.issueKey(spec({ label: 'Bot B', agentRef: { agentId: 'other', profileRevision: '1' } }))).token);
  const foreign = await call(other, 'byok_routine_cancel', { routineId });
  expect(foreign).toEqual({ isError: true, value: { code: 'not_found', message: 'Resource not found' } });
  expect(await call(other, 'byok_routine_cancel', { routineId: 'f'.repeat(64) })).toEqual(foreign);
  expect((await call(other, 'byok_routine_list')).value).toEqual({ routines: [] });
  expect(await routines.nextWake()).not.toBeNull();
  const tasksOnly = await connect({ url }, (await ledger.issueKey({ label: 'Bot C', scopes: ['tasks.read'], deviceIds: ['dev'], runtimes: ['pi'] })).token);
  expect((await tasksOnly.listTools()).tools.map(tool => tool.name).sort()).toEqual(['byok_runtimes', 'byok_task_list', 'byok_task_status', 'byok_whoami']);

  // Cancel frees the slot for a new routine.
  await call(client, 'byok_routine_cancel', { routineId });
  expect((await create('second')).value).toMatchObject({ lifecycle: 'active', deduplicated: false });
});
