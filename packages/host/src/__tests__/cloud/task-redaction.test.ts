import { attemptId, runConclusion, runId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import {
  EGRESS_CAPABILITIES, MESSAGE_WORK, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, failOf, grant, messageOf, nowOf,
  runningRun, say, submitRun,
} from './support/harness';

const RUN = runId('work');

describe('Runs.redact', () => {
  it('removes the content of one run of one tenant, and nobody can put it back', async () => {
    const consume = vi.fn(async () => ({ outcome: 'accepted' as const }));
    const harness = createAppHarness({ agentMessage: { consume } });
    const [device, other] = [await harness.pairDevice(TENANT_A), await harness.pairDevice(TENANT_B)];
    for (const owner of [device, other]) await grant(harness, owner, ...EGRESS_CAPABILITIES);
    for (const owner of [device, other]) {
      const task = await runningRun(harness, owner, 'work', MESSAGE_WORK);
      await say(harness, owner, messageOf(task), completeOf(task));
    }
    const neighbor = await runningRun(harness, device, 'neighbor');
    await say(harness, device, completeOf(neighbor));

    const task = attemptId('work.1');
    await expect(harness.runs.redact(TENANT_B, runId('neighbor'))).rejects.toMatchObject({ name: 'RunNotFoundError' });
    expect(await harness.runs.redact(TENANT_A, RUN)).toBe(true);
    const content = (tenant: typeof TENANT_A, attempt: typeof task) => Promise.all([
      harness.runs.offer(tenant, attempt), harness.runs.terminal(tenant, attempt),
    ]);
    expect(await content(TENANT_A, task)).toEqual([null, null]);
    expect(await harness.runs.agentMessage(TENANT_A, task)).toBeNull();
    expect(runConclusion((await harness.runs.get(TENANT_A, RUN))!)?.kind).toBe('completed');
    for (const kept of [await content(TENANT_A, neighbor), await content(TENANT_B, task)]) expect(kept).not.toContain(null);

    const progress = createEnvelope('task.progress', { seq: 9, events: [{ type: 'progress', text: 'late' }] }, { taskId: task });
    expect(await say(harness, device, completeOf(task), completeOf(task, { summary: 'other' }), messageOf(task), progress, claimOf(device, task))).toEqual([
      'duplicate', 'rejected: state_conflict', 'rejected: not_permitted', 'rejected: state_conflict', 'rejected: state_conflict',
    ]);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await content(TENANT_A, task)).toEqual([null, null]);
  });

  it('keeps out the late answer to work that was cancelled before its claim', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grant(harness, device);
    const task = await submitRun(harness, device, 'work');
    await harness.runs.cancel(TENANT_A, RUN, 'private reason', nowOf(harness));
    await harness.runs.apply(TENANT_A, { kind: 'execute', run: RUN, command: { type: 'retire', cause: 'operator' } }, nowOf(harness));
    expect(await harness.runs.redact(TENANT_A, RUN)).toBe(true);
    const agentRef = TEST_AGENT_REF;
    expect(await say(
      harness, device,
      createEnvelope('task.decline', { reason: 'late', agentRef }, { taskId: task }), createEnvelope('task.cancelled', { reason: 'late', agentRef }, { taskId: task }),
      failOf(task),
    )).toEqual(['rejected: state_conflict', 'rejected: state_conflict', 'rejected: state_conflict']);
    expect(await harness.runs.terminal(TENANT_A, attemptId(task))).toBeNull();
    expect(runConclusion((await harness.runs.get(TENANT_A, RUN))!)).toEqual({ kind: 'cancelled', reason: null });
  });
});
