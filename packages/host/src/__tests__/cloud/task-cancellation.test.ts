import { attemptId, runConclusion, runId, tenantId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, failOf, grant, nowOf, polled,
  runningRun, say, startedOf, submitRun,
} from './support/harness';

const RUN = runId('work');
const agentRef = TEST_AGENT_REF;
const executor = { id: 'pi' };

let harness: AppHarness;
let device: PairedDevice;
const conclusion = async () => runConclusion((await harness.runs.get(TENANT_A, RUN))!);
const cancel = (reason: string, tenant = TENANT_A, run = RUN) => harness.runs.cancel(tenant, run, reason, nowOf(harness));
const retire = (cause: string) => harness.runs.apply(TENANT_A, { kind: 'execute', run: RUN, command: { type: 'retire', cause } }, nowOf(harness));
const boardStatus = async () => (await harness.core.board.get(TENANT_A, 'work'))?.status;

beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
  await harness.core.board.create(TENANT_A, { itemId: 'work', channel: 'support', title: 'Work', status: 'in_progress' });
});

describe('a cancellation', () => {
  it('ends running work with its own reason, whatever the device answers', async () => {
    const task = await runningRun(harness, device, 'work');
    await cancel('stop runtime');
    expect(await polled(harness, device, 1)).toMatchObject([{ type: 'task.cancel', task_id: task, payload: { reason: 'stop runtime' } }]);
    const late = completeOf(task, { summary: 'late success' });
    expect(await say(harness, device, late)).toEqual(['accepted']);
    expect(await conclusion()).toEqual({ kind: 'cancelled', reason: 'stop runtime' });
    // What the device did stays readable, and nobody has to review it.
    expect((await harness.runs.terminal(TENANT_A, task))?.envelope).toEqual(late);
    expect(await boardStatus()).toBe('in_progress');
  });

  it('that comes after a success changes nothing', async () => {
    const task = await runningRun(harness, device, 'work');
    await say(harness, device, completeOf(task));
    const done = await conclusion();
    await expect(cancel('too late')).rejects.toMatchObject({ refusal: 'Ended' });
    expect(await conclusion()).toEqual(done);
    expect(done).toMatchObject({ kind: 'completed' });
    expect(await polled(harness, device, 1)).toEqual([]);
    expect(await boardStatus()).toBe('in_review');
  });

  it('counts once, and the first reason stays', async () => {
    const task = await runningRun(harness, device, 'work');
    await cancel('first reason');
    expect(await cancel('another reason')).toBe('replayed');
    const told = await polled(harness, device, 1);
    expect(told).toMatchObject([{ type: 'task.cancel', payload: { reason: 'first reason' } }]);
    expect(await polled(harness, device, told[0]!.seq!)).toEqual([]);
    expect(await cancel('a third reason')).toBe('replayed');
    expect(await polled(harness, device, told[0]!.seq!)).toEqual([]);
    await say(harness, device, createEnvelope('task.cancelled', { reason: 'stopped', agentRef, executor }, { taskId: task }));
    expect(await conclusion()).toEqual({ kind: 'cancelled', reason: 'first reason' });
  });

  it('keeps its reason when the device declines the offer, or when the Host gives the work up', async () => {
    const task = await submitRun(harness, device, 'work');
    await cancel('stop');
    expect(await say(harness, device, createEnvelope('task.decline', { reason: 'busy', retryable: true, agentRef }, { taskId: task }))).toEqual(['accepted']);
    expect((await harness.runs.terminal(TENANT_A, attemptId(task)))?.envelope.type).toBe('task.decline');
    expect(await retire('operator')).toBe('replayed');
    expect(await conclusion()).toEqual({ kind: 'cancelled', reason: 'stop' });
  });

  it('reaches no work of another tenant and no unknown work', async () => {
    const task = await submitRun(harness, device, 'work');
    await expect(cancel('guess', TENANT_B)).rejects.toMatchObject({ name: 'RunNotFoundError' });
    await expect(cancel('guess', tenantId('tenant-a'), runId('missing'))).rejects.toMatchObject({ name: 'RunNotFoundError' });
    expect(await conclusion()).toBeNull();
    expect(await polled(harness, device)).toMatchObject([{ type: 'task.offer', task_id: task }]);
  });
});

describe('work that the Host gives up', () => {
  it.each(['at once', 'after a cancellation'] as const)('takes no report any more (%s), and the device goes on', async (when) => {
    const task = attemptId(await submitRun(harness, device, 'work'));
    if (when === 'after a cancellation') {
      await say(harness, device, claimOf(device, task));
      await cancel('stop');
    }
    await retire('operator');
    const ended = await conclusion();
    expect(ended).toEqual({ kind: 'cancelled', reason: when === 'at once' ? 'operator' : 'stop' });

    const reports = [
      claimOf(device, task), startedOf(task), completeOf(task), failOf(task),
      createEnvelope('task.decline', { reason: 'busy', retryable: true, agentRef }, { taskId: task }),
      createEnvelope('task.cancelled', { reason: 'stopped', agentRef, executor }, { taskId: task }),
    ];
    expect(new Set(await say(harness, device, ...reports))).toEqual(new Set(['rejected: state_conflict']));
    expect(await harness.runs.terminal(TENANT_A, task)).toBeNull();
    expect(await conclusion()).toEqual(ended);
    expect((await polled(harness, device)).map(({ type }) => type)).not.toContain('task.offer');
    await submitRun(harness, device, 'next');
    expect((await polled(harness, device)).at(-1)).toMatchObject({ type: 'task.offer', task_id: 'next.1' });
  });
});
