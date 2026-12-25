/**
 * This example as a product that installed the packages from npm: the Worker on local workerd, Postgres, object storage and
 * one device process with a stub runtime. scripts/release/packed-examples.mjs installs the packed packages in a clean
 * directory and runs this file there. The name keeps it out of the ordinary suite, which runs on the workspace.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openHome, until, type Home } from './worker.test-support';

const OFFER = { type: 'task.offer', session: 'fresh', egress: true };
let h: Home;
beforeAll(async () => { h = await openHome(); });
afterAll(async () => { await h?.close(); });

/** One new Turn that runs on the device. */
async function running() {
  const { token } = await h.bot();
  const { turnId, task } = await h.input(token);
  await until(async () => (await h.worker.passes(), (await h.intent(turnId))?.submission === 'delivered' || undefined));
  await h.device.waitForStart(task);
  await until(async () => await h.taskStatus(task) === 'running' || undefined);
  return { token, turnId, task };
}
/** The Turn succeeded, and its task was offered, started and applied once. */
async function succeededOnce(turnId: string, task: string) {
  await until(async () => (await h.worker.passes(), (await h.turn(turnId))?.status === 'succeeded' || undefined));
  expect(await h.intent(turnId)).toMatchObject({ conclusion: 'succeeded' });
  expect(await h.mailbox(task)).toEqual([OFFER]);
  expect(h.device.started.filter(entry => entry.taskId === task)).toHaveLength(1);
  expect((await h.commands()).filter(id => id === task)).toHaveLength(1);
}

it('submit', async () => {
  const readObject = await h.substrate.openObjects();
  const { turnId, task } = await running();
  // Over the 64 KiB inline limit, so the device uploads it to object storage through a URL that the Worker signed.
  const content = `packed ${task} ${'.'.repeat(70_000)}`;
  await h.device.finish(task, {}, { name: 'notes.txt', content });
  await succeededOnce(turnId, task);
  const stored = await readObject(h.home, createHash('sha256').update(content).digest('hex'));
  expect(stored.toString()).toBe(content);
});

it('retry', async () => {
  // The first try reaches the SDK and never returns to the Host, so the Host tries again after the lease.
  const worker = await h.restart({ fault: 'hang-after-submit', vars: { H_SUBMIT_LEASE_MS: '2000' } });
  const { token } = await h.bot();
  const { turnId, task } = await h.input(token);
  await worker.waitForOutput(`[h-fault] hang-after-submit ${task}`);
  await until(async () => (await worker.passes(), (await h.intent(turnId))?.submission === 'delivered' || undefined));
  expect((await h.intent(turnId))!.tries).toBeGreaterThanOrEqual(2);
  await h.device.waitForStart(task);
  await h.device.finish(task, {});
  await succeededOnce(turnId, task);
});

it('cancel', async () => {
  const worker = await h.restart();
  const { token, turnId, task } = await running();
  const response = await worker.cancel(token, turnId);
  expect([response.status, await response.json()]).toEqual([200, { turnId, result: 'cancelled' }]);
  // The answer says that the Host stored the cancel. The attempt is `cancel_requested` until the device ends the task.
  await until(async () => (await worker.passes(), await h.taskStatus(task) === 'cancelled' || undefined));
  await until(async () => (await worker.passes(), (await h.turn(turnId))?.conclusion === 'cancelled' || undefined));
  expect(await h.intent(turnId)).toMatchObject({ conclusion: 'cancelled' });
});

it('lost connection', async () => {
  const { turnId, task } = await running();
  h.worker.disconnect();
  await expect(fetch(h.worker.base)).rejects.toThrow();
  // The device ends the task while it cannot reach the Worker.
  await h.device.finish(task, {});
  expect(await h.taskStatus(task)).toBe('running');
  h.worker.reconnect();
  await succeededOnce(turnId, task);
});

it('kill and restart', async () => {
  const { turnId, task } = await running();
  await h.restart();
  // The new instance has only Postgres.
  expect(await h.taskStatus(task)).toBe('running');
  await h.device.finish(task, {});
  await succeededOnce(turnId, task);
});
