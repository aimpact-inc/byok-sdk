// This example as a product that installed the packages from npm: `server.ts` on Node with a SQLite file, and one device
// with a stub runtime. scripts/release/packed-examples.mjs installs the packed packages in a clean directory and runs this
// file there. The name keeps it out of the ordinary suite, which runs on the workspace.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type DaemonTaskInfo, type OpenedDevice, openDevice } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { openWorkerEndpoint, type WorkerEndpoint } from '../hosted-bot-collaboration-worker/src/worker.test-endpoint';
import { BotStubAdapter, waitForReady, waitForTaskCleanup } from './goal-btw.test-support';
import { startExampleServer, stopExampleServer } from './quickstart-server.test-support';

// Longer than the capped reconnect backoff of a device with default settings.
const WAIT = { timeout: 90_000, interval: 50 };
const adapter = new BotStubAdapter();
let root: string;
let server: Awaited<ReturnType<typeof startExampleServer>>;
// The device keeps this URL while the server behind it is cut off, killed and started again.
let endpoint: WorkerEndpoint;
let device: OpenedDevice;
let deviceId: string;

async function startServer(): Promise<void> {
  server = await startExampleServer({ BYOK_SQLITE_PATH: path.join(root, 'byok.sqlite') });
  endpoint.connect(Number(new URL(server.url).port));
}

/** The browser side. It talks to the server directly, so a cut device connection does not affect it. */
async function api<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(`${server.url}${route}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${await response.text()}`);
  return await response.json() as T;
}
/** The part of the answer of `server.ts` that the cases read. */
interface Task { taskId: string; deviceId: string; state: string; createdAt: string; result?: { state: string; retryable?: boolean } }
const read = (taskId: string) => api<Task>(`/api/tasks/${taskId}`);
const instructionByTask = new Map<string, string>();
const submit = async (instruction: string) => {
  const { taskId } = await api<{ taskId: string }>('/api/tasks', { deviceId, instruction, runtime: 'pi' });
  instructionByTask.set(taskId, instruction);
  return taskId;
};
const inState = (taskId: string, state: string) => vi.waitFor(async () => {
  const task = await read(taskId);
  expect(task.state).toBe(state);
  return task;
}, WAIT);
const instructionOf = (taskId: string) => {
  const instruction = instructionByTask.get(taskId);
  if (instruction === undefined) throw new Error(`missing instruction for ${taskId}`);
  return instruction;
};
const session = (taskId: string) => vi.waitFor(() => {
  const needle = instructionOf(taskId);
  const index = adapter.starts.findIndex(start => start.instructions?.includes(needle));
  const started = index === -1 ? undefined : adapter.sessionList[index];
  if (!started) throw new Error(`the device did not start ${taskId}`);
  return started;
}, WAIT);
const starts = (taskId: string) => {
  const needle = instructionOf(taskId);
  return adapter.starts.filter(start => start.instructions?.includes(needle)).length;
};
async function finish(taskId: string): Promise<void> {
  const running = await session(taskId);
  running.emit({ kind: 'text', delta: 'stub done' });
  running.emit({ kind: 'turn_ended', end: { kind: 'completed' } });
}
async function completed(taskId: string): Promise<void> {
  await inState(taskId, 'Complete');
  // The next case starts with an idle device.
  await waitForTaskCleanup(device, await session(taskId));
  expect(starts(taskId)).toBe(1);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'packed-'));
  endpoint = await openWorkerEndpoint();
  await startServer();
  const storeDir = path.join(root, 'store');
  device = await openDevice({
    rootPath: storeDir,
    settings: { productId: 'byok-example-basic', deviceName: 'packed-example', serverUrl: endpoint.base },
    runtimes: [{ runtime: adapter }],
    providerSecrets: new InMemoryKeyStore(),
    engine: {
      localAgentRelease: { version: '0.0.0-example-stub' }, productName: 'BYOK Example', deviceName: 'packed-example',
      productId: 'byok-example-basic', serverUrl: endpoint.base, storeDir,
      agentHome: { hostStorageRoot: path.join(root, 'home') },
      agentEgress: {},
    },
    engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend() },
  });
  ({ installation: deviceId } = await device.pair((await api<{ code: string }>('/api/pair', {})).code));
  await device.start();
  await waitForReady(device, WAIT.timeout);
});

afterAll(async () => {
  await device?.close();
  if (server) await stopExampleServer(server.child);
  await endpoint?.dispose();
  if (root) await rm(root, { recursive: true, force: true });
});

it('submit', async () => {
  const taskId = await submit('packed submit');
  await session(taskId);
  expect(adapter.starts.at(-1)?.instructions).toContain('packed submit');
  await finish(taskId);
  await completed(taskId);
});

it('retry', async () => {
  adapter.rejectNext = true;
  const refused = await submit('packed retry');
  // The device says that the refusal is temporary, and the user sends the task again.
  expect((await inState(refused, 'Failed')).result).toMatchObject({ state: 'Failed', retryable: true });
  expect(starts(refused)).toBe(0);
  await vi.waitFor(() => {
    const tasks = device.tasks.list() as readonly DaemonTaskInfo[];
    expect(tasks.filter(t => t.state !== 'Complete' && t.state !== 'Failed' && t.state !== 'Cancelled')).toHaveLength(0);
  }, WAIT);
  const again = await submit('packed retry');
  await finish(again);
  await completed(again);
});

it('cancel', async () => {
  const taskId = await submit('packed cancel');
  const running = await session(taskId);
  await inState(taskId, 'Running');
  await api(`/api/tasks/${taskId}/cancel`, { reason: 'packed cancel' });
  // The task is `Stopping` until the device ends the work and says so.
  expect((await inState(taskId, 'Cancelled')).result).toMatchObject({ state: 'Cancelled' });
  await vi.waitFor(() => { expect(running.closed).toBe(true); }, WAIT);
  await waitForTaskCleanup(device, running);
});

it('lost connection', async () => {
  const taskId = await submit('packed lost connection');
  await inState(taskId, 'Running');
  endpoint.disconnect();
  await vi.waitFor(() => { expect(device.connection.lifecycle()).toEqual({ phase: 'running', connection: 'connecting' }); }, WAIT);
  // The device ends the task while it cannot reach the server.
  await finish(taskId);
  expect((await read(taskId)).state).toBe('Running');
  endpoint.connect(Number(new URL(server.url).port));
  await completed(taskId);
});

it('kill and restart', async () => {
  const taskId = await submit('packed kill');
  const before = await inState(taskId, 'Running');
  const ended = new Promise(resolve => server.child.once('exit', (_code, signal) => resolve(signal)));
  server.child.kill('SIGKILL');
  expect(await ended).toBe('SIGKILL');
  await startServer();
  // The new process has only the SQLite file.
  expect(await read(taskId)).toMatchObject({ taskId, deviceId, state: 'Running', createdAt: before.createdAt });
  const { tasks } = await api<{ tasks: Task[] }>('/api/tasks');
  expect(tasks.filter(task => task.taskId === taskId)).toHaveLength(1);
  // The paired device comes back without a new pairing, and its running task ends as the same task.
  await finish(taskId);
  await completed(taskId);
});
