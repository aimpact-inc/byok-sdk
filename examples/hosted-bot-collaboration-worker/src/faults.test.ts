/**
 * What the Worker survives: a pass after a request that is lost or doubled, and an instance that is killed in the middle of
 * its work. A kill is SIGKILL for wrangler and workerd, so nothing of the instance runs after it, and the next one has only
 * Postgres. This shows that no memory of an instance matters. It does not show how Cloudflare ends one.
 */
import { randomUUID } from 'node:crypto';
import { type AttemptId, tenantId } from '@byok-sdk/kernel';
import type { TurnId } from '@byok-sdk/bot-collaboration';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mainThread } from './host-scopes';
import { botOf, configOf, until } from './substrate.test-support';
import { type Home, RUN, openHome } from './worker.test-support';

describe.skipIf(!RUN)('the faults of the Worker on local workerd', () => {
  // A turn that does not end would keep the Bot busy for the next test, so each one has a home of its own. The device has
  // done one turn, so it knows the Bot.
  let h!: Home;
  let close: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    h = await openHome();
    close = () => h.close();
    await h.worker.armClock();
    const turn = await h.input();
    const task = await runs(turn);
    await h.device.finish(task, {});
    await endedOnce(turn, task);
  });
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function runs(turn: TurnId): Promise<AttemptId> {
    const task = await h.task(turn);
    await h.device.waitForStart(task);
    return task;
  }

  /** The turn has one answer, of one attempt, which the device started once. */
  async function endedOnce(turn: TurnId, task: AttemptId) {
    expect((await h.ended(turn)).end?.ending).toMatchObject({ kind: 'succeeded' });
    expect(await h.attempts(turn)).toEqual([task]);
    expect(h.device.started.filter(({ taskId }) => taskId === task)).toHaveLength(1);
  }

  it('does the work at the next alarm when the pass after a request is lost', async () => {
    const worker = await h.restart({ fault: 'drop-request' });
    const turn = await h.input();
    const task = await runs(turn);
    await h.device.finish(task, {});
    await endedOnce(turn, task);
    const passes = worker.lines('[pass] request');
    expect(passes.length).toBeGreaterThan(0);
    expect(passes.every(line => line.includes('dropped'))).toBe(true);
  });

  it('does the work once when two passes come after a request', async () => {
    const worker = await h.restart({ fault: 'double-request' });
    const turn = await h.input();
    const task = await runs(turn);
    await h.device.finish(task, {});
    await endedOnce(turn, task);
    await until(async () => worker.lines('[pass] request').some(line => line.includes(' 2/2')) || undefined);
    // Later passes find nothing to do.
    const before = await h.turns();
    await Promise.all([worker.passes(), worker.passes()]);
    expect(await h.turns()).toEqual(before);
  });

  it('gives a run to the device once when the instance is lost right after it', async () => {
    const worker = await h.restart({ fault: 'hang-after-offer' });
    const turn = await h.input();
    const task = await h.task(turn);
    await worker.waitForOutput(`[fault] hang-after-offer ${task}`);
    await worker.kill();
    await h.restart();
    await h.device.waitForStart(task);
    await h.device.finish(task, {});
    await endedOnce(turn, task);
  });

  it('ends a turn once when the instance is lost right after it stored the end', async () => {
    const worker = await h.restart({ fault: 'hang-after-end' });
    const turn = await h.input();
    const task = await runs(turn);
    await h.device.finish(task, {});
    // The device has no answer to its report, so it sends the report again.
    await worker.waitForOutput('[fault] hang-after-end');
    await worker.kill();
    const before = await h.turn(turn);
    expect(before.end?.ending).toMatchObject({ kind: 'succeeded' });
    await h.restart();
    const next = await h.input('Are you there?');
    const after = await runs(next);
    await h.device.finish(after, {});
    await endedOnce(next, after);
    expect(await h.turn(turn)).toEqual(before);
  });

  it('goes on with the other scopes when the product fails for one', async () => {
    // Only `/host/passes` works here. Any other pass could block the message for want of a device before its scope breaks.
    const worker = await h.restart({ fault: 'drop-request,drop-alarm' });
    const broken = tenantId(`worker-broken-${randomUUID()}`);
    const { pool, hostSchema } = h.substrate;
    const token = await h.substrate.provision(broken, configOf(botOf('main')));
    await worker.admin('/host/bots', { scope: broken });
    expect((await worker.input(token, mainThread('main'), 'k', 'private words')).status).toBe(200);
    // Nobody can read these settings, so the product throws when the message should start.
    await pool.query(`UPDATE "${hostSchema}".host_scope SET config = '{"bots": 1}' WHERE scope = $1`, [broken]);
    const turn = await h.input();
    expect((await worker.passes()).failures).toBeGreaterThan(0);
    const task = await runs(turn);
    await h.device.finish(task, {});
    await endedOnce(turn, task);
    expect(worker.output()).toContain('[host] a turn failed');
    expect(worker.output()).not.toContain('private words');
  });
});
