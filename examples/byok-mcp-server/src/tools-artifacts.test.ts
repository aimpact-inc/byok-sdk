import { attemptId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { afterEach, expect, it } from 'vitest';
import { AGENT } from './store.test-support';
import { call, cleanup, connect, openSimulatorHost } from './tools.test-support';

afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

// The real daemon reports files as live `task.artifact` events and sets no
// `artifactRefs` on `task.complete`, so a device terminal with refs comes from the simulator.
it('lists artifacts of a finished task and returns a working download URL only to the owning key', async () => {
  const host = await openSimulatorHost();
  const key = await host.ledger.issueKey({ label: 'Bot A', scopes: ['tasks.dispatch', 'tasks.read', 'artifacts.read'], deviceIds: [host.deviceId], runtimes: ['pi'], agentRef: AGENT });
  const other = await host.ledger.issueKey({ label: 'Bot B', scopes: ['tasks.read', 'artifacts.read'], deviceIds: [host.deviceId], runtimes: ['pi'] });
  const client = await connect(host, key.token);
  const { taskId } = (await call(client, 'byok_task_submit', { runtime: 'pi', instruction: 'Produce a report file.' })).value;
  const content = Buffer.from('# Report\n');
  const ref = await host.uploadBlob(content, 'text/markdown');
  await host.send(createEnvelope('task.claim', { deviceId: host.deviceId, agentRef: AGENT, executor: { id: 'pi' } }, { taskId: `${taskId}.1` }));
  await host.send(createEnvelope('task.started', {}, { taskId: `${taskId}.1` }));
  await host.send(createEnvelope('task.complete', { agentRef: AGENT, executor: { id: 'pi' }, summary: 'done', finalMessage: 'Report attached.', sessionRef: 'sim', artifactRefs: [ref] }, { taskId: `${taskId}.1` }));

  expect((await call(client, 'byok_task_status', { taskId })).value).toEqual({ taskId, state: 'Complete', finalMessage: 'Report attached.',
    artifacts: [{ index: 0, contentType: 'text/markdown', size: content.length }] });
  const artifact = await call(client, 'byok_artifact_url', { taskId, index: 0 });
  expect(artifact.value).toEqual({ taskId, index: 0, url: expect.stringMatching(new RegExp(`^${host.origin}/byok/blobs/`)), contentType: 'text/markdown', size: content.length });
  const download = await fetch(artifact.value.url);
  expect(download.status).toBe(200);
  expect(Buffer.from(await download.arrayBuffer()).equals(content)).toBe(true);

  const missing = await call(client, 'byok_artifact_url', { taskId, index: 1 });
  const foreign = await call(await connect(host, other.token), 'byok_artifact_url', { taskId, index: 0 });
  expect(missing).toEqual({ isError: true, value: { code: 'not_found', message: 'Resource not found' } });
  expect(foreign).toEqual(missing);
});

it('pages this key\'s tasks newest first and filters by state', async () => {
  // Each ledger read of the clock is one millisecond later, so submit order is creation order.
  let clock = Date.now();
  const host = await openSimulatorHost({ now: () => ++clock });
  const key = await host.ledger.issueKey({ label: 'Bot A', scopes: ['tasks.dispatch', 'tasks.read'], deviceIds: [host.deviceId], runtimes: ['pi'], agentRef: AGENT,
    quota: { runningTasks: 3 } });
  const client = await connect(host, key.token);
  const ids: string[] = [];
  for (const name of ['first', 'second', 'third']) {
    ids.push((await call(client, 'byok_task_submit', { runtime: 'pi', instruction: `Task ${name}.`, clientRequestId: name })).value.taskId);
  }
  await host.send(createEnvelope('task.claim', { deviceId: host.deviceId, agentRef: AGENT, executor: { id: 'pi' } }, { taskId: `${ids[0]}.1` }));
  await host.send(createEnvelope('task.complete', { agentRef: AGENT, executor: { id: 'pi' }, summary: 'done', sessionRef: 'sim' }, { taskId: `${ids[0]}.1` }));

  // One task at a time writes in the home of an Agent. The end of the first one starts the second one.
  const first = (await call(client, 'byok_task_list', { limit: 2 })).value;
  expect(first.tasks.map((task: { taskId: string }) => task.taskId)).toEqual([ids[2], ids[1]]);
  expect(first.tasks.map((task: { state: string }) => task.state)).toEqual(['Queued', 'Offered']);
  const second = (await call(client, 'byok_task_list', { limit: 2, cursor: first.nextCursor })).value;
  expect(second).toEqual({ tasks: [{ taskId: ids[0], runtime: 'pi', createdAt: expect.any(String), state: 'Complete' }] });
  expect((await call(client, 'byok_task_list', { state: 'Complete' })).value.tasks.map((task: { taskId: string }) => task.taskId)).toEqual([ids[0]]);
  // The end of a task frees its slot.
  expect((await host.ledger.quota(await host.ledger.authenticate(`Bearer ${key.token}`))).runningTasks).toBe(2);
  const bad = await call(client, 'byok_task_list', { cursor: 'not-a-cursor' });
  expect(bad).toMatchObject({ isError: true, value: { code: 'invalid_input' } });
});

it('offers the toolsets of a task, and returns the same task to a retry', async () => {
  const host = await openSimulatorHost({ capabilities: ['toolset-selection'] });
  const key = await host.ledger.issueKey({ label: 'Bot A', scopes: ['tasks.dispatch', 'tasks.read'], deviceIds: [host.deviceId], runtimes: ['pi'], agentRef: AGENT });
  const client = await connect(host, key.token);
  const args = { runtime: 'pi', instruction: 'Use the docs toolset.', toolsets: ['docs', 'search.web'], clientRequestId: 'toolsets-1' };
  const submitted = (await call(client, 'byok_task_submit', args)).value;
  const { tenant, runs } = host.host;
  expect((await runs.attempt(tenant, attemptId(`${submitted.taskId}.1`)))?.installation).toBe(host.deviceId);
  expect(await runs.offer(tenant, attemptId(`${submitted.taskId}.1`))).toMatchObject({
    instruction: 'Use the docs toolset.', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: AGENT, terminalProjection: { mode: 'none' },
    requiredToolsets: ['docs', 'search.web'], session: { mode: 'fresh' }, egressPolicy: expect.any(Object) });
  expect((await call(client, 'byok_task_submit', args)).value).toEqual({ ...submitted, deduplicated: true });
});

it('charges nothing for a task that the device cannot take', async () => {
  const host = await openSimulatorHost();
  const key = await host.ledger.issueKey({ label: 'Bot A', scopes: ['tasks.dispatch', 'tasks.read'], deviceIds: [host.deviceId], runtimes: ['pi'], agentRef: AGENT });
  const client = await connect(host, key.token);
  const refused = await call(client, 'byok_task_submit', { runtime: 'pi', instruction: 'Needs local tools.', toolsets: ['docs'], clientRequestId: 'no-cap' });
  expect(refused).toEqual({ isError: true, value: { code: 'unavailable', message: 'The device cannot take this task' } });
  expect((await call(client, 'byok_task_list')).value).toEqual({ tasks: [] });
  expect(await host.ledger.quota(await host.ledger.authenticate(`Bearer ${key.token}`))).toMatchObject({ runningTasks: 0, remainingSubmits: 60 });
});
