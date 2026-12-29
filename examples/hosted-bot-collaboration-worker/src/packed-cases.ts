/**
 * This example as a product that installed the packages from npm: the Worker on local workerd, Postgres, object storage and
 * one device process with a stub runtime. `scripts/release/packed-examples.mjs` installs the packed packages in a clean
 * directory and runs this file there. The name keeps it out of the ordinary suite, which runs on the workspace.
 */
import { createHash } from 'node:crypto';
import type { AttemptId } from '@byok-sdk/kernel';
import type { TurnId } from '@byok-sdk/bot-collaboration/next';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mainThread } from './host-scopes';
import { until } from './substrate.test-support';
import { type Home, openHome } from './worker.test-support';

let h: Home;
beforeAll(async () => { h = await openHome(); });
afterAll(async () => { await h?.close(); });

/** A new turn that runs on the device. */
async function running() {
  const turn = await h.input();
  const task = await h.task(turn);
  await h.device.waitForStart(task);
  return { turn, task };
}

/** The turn succeeded with one attempt, which the device started once. */
async function succeededOnce(turn: TurnId, task: AttemptId) {
  expect((await h.ended(turn)).end?.ending).toMatchObject({ kind: 'succeeded' });
  expect(await h.attempts(turn)).toEqual([task]);
  expect(h.device.started.filter(({ taskId }) => taskId === task)).toHaveLength(1);
}

it('submit', async () => {
  const readObject = await h.substrate.openObjects();
  const { turn, task } = await running();
  // Over the inline limit of 64 KiB, so the device uploads it to object storage with a URL that the Worker signed.
  const content = `packed ${task} ${'.'.repeat(70_000)}`;
  await h.device.finish(task, {}, { name: 'notes.txt', content });
  await succeededOnce(turn, task);
  const stored = await readObject(h.home, createHash('sha256').update(content).digest('hex'));
  expect(stored.toString()).toBe(content);
});

it('retry', async () => {
  // The Host stops right after it gave the run to the device, and the owner sends the same message again.
  const worker = await h.restart({ fault: 'hang-after-offer' });
  const send = async () => {
    const response = await worker.input(h.token, mainThread('main'), 'retry', 'Hello again');
    expect(response.status).toBe(200);
    return (await response.json() as { turnId: TurnId }).turnId;
  };
  const turn = await send();
  await worker.waitForOutput('[fault] hang-after-offer');
  expect(await send()).toBe(turn);
  await worker.passes();
  const task = await h.task(turn);
  await h.device.waitForStart(task);
  await h.device.finish(task, {});
  await succeededOnce(turn, task);
});

it('cancel', async () => {
  const worker = await h.restart();
  const { turn } = await running();
  const response = await worker.cancel(h.token, turn);
  expect([response.status, await response.json()]).toEqual([200, { turnId: turn, result: 'cancelled' }]);
  // The answer says that the Host has stored the stop. The turn ends when the device has stopped.
  expect((await h.ended(turn)).end?.ending).toEqual({ kind: 'cancelled' });
});

it('lost connection', async () => {
  const { turn, task } = await running();
  h.worker.disconnect();
  await expect(fetch(h.worker.base)).rejects.toThrow();
  // The device ends the task while it cannot reach the Worker.
  await h.device.finish(task, {});
  expect((await h.turn(turn)).end).toBeNull();
  h.worker.reconnect();
  await succeededOnce(turn, task);
});

it('kill and restart', async () => {
  const { turn, task } = await running();
  await h.restart();
  // The new instance has only Postgres.
  expect((await h.turn(turn)).end).toBeNull();
  await h.device.finish(task, {});
  await until(async () => (await h.worker.passes(), (await h.turn(turn)).end ?? undefined));
  await succeededOnce(turn, task);
});
