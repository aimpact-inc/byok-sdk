import type { AttemptId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, completeOf, createAppHarness, grant, nowOf, polled, runningRun, say,
} from './support/harness';

type Verdict = Parameters<AppHarness['runs']['decideApproval']>[3];

let harness: AppHarness;
let device: PairedDevice;
let task: AttemptId;
const ask = (approvalId: string, summary = 'delete production') =>
  say(harness, device, createEnvelope('task.await_approval', { summary, approvalId }, { taskId: task }));
const resolve = (approvalId: string, decision: 'approve' | 'reject') =>
  say(harness, device, createEnvelope('task.approval_resolved', { approvalId, decision, resolvedBy: 'local', at: '2026-01-01T00:00:00.000Z' }, { taskId: task }));
const decide = (approvalId: string, verdict: Verdict, tenant = TENANT_A, attempt = task) =>
  harness.runs.decideApproval(tenant, attempt, approvalId, verdict, nowOf(harness));
const told = async () => (await polled(harness, device, 1)).map(({ type, payload }) => [type, payload]);

beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
  task = await runningRun(harness, device, 'work');
});

describe('the decision of the user', () => {
  it.each([
    [{ decision: 'approve' }, 'task.approve', {}],
    [{ decision: 'reject', reason: 'not on a Friday' }, 'task.reject', { reason: 'not on a Friday' }],
    [{ decision: 'reject' }, 'task.reject', {}],
  ] as const)('%j reaches the device once', async (verdict, type, more) => {
    await ask('first');
    expect([await decide('first', verdict), await decide('first', verdict)]).toEqual(['committed', 'replayed']);
    expect(await told()).toEqual([[type, { approvalId: 'first', ...more }]]);
  });

  it('cannot be changed, not even its reason', async () => {
    await ask('first');
    await decide('first', { decision: 'reject', reason: 'first reason' });
    await expect(decide('first', { decision: 'reject', reason: 'second reason' })).rejects.toMatchObject({ refusal: 'Conflict' });
    await expect(decide('first', { decision: 'approve' })).rejects.toMatchObject({ refusal: 'Conflict' });
    expect(await told()).toEqual([['task.reject', { approvalId: 'first', reason: 'first reason' }]]);
  });

  it('agrees with the same decision on the device, and is refused against another one', async () => {
    await ask('host-first');
    await decide('host-first', { decision: 'approve' });
    expect(await resolve('host-first', 'approve')).toEqual(['duplicate']);
    expect(await decide('host-first', { decision: 'approve' })).toBe('replayed');
    await expect(decide('host-first', { decision: 'reject' })).rejects.toMatchObject({ name: 'ApprovalRefusedError' });

    expect(await ask('device-first')).toEqual(['accepted']);
    expect(await resolve('host-first', 'approve')).toEqual(['rejected: state_conflict']);
    await expect(decide('host-first', { decision: 'approve' })).rejects.toMatchObject({ name: 'ApprovalRefusedError' });
    expect((await harness.runs.approval(TENANT_A, task))?.request.approvalId).toBe('device-first');
    expect(await resolve('device-first', 'reject')).toEqual(['accepted']);
    expect(await decide('device-first', { decision: 'reject', reason: 'no' })).toBe('replayed');
    await expect(decide('device-first', { decision: 'approve' })).rejects.toMatchObject({ name: 'ApprovalRefusedError' });
    expect((await told()).filter(([, payload]) => (payload as { approvalId: string }).approvalId === 'device-first')).toEqual([]);
  });

  it('needs a question that waits, in work of this tenant', async () => {
    const refused = { name: 'ApprovalRefusedError' };
    await expect(decide('first', { decision: 'approve' })).rejects.toMatchObject(refused);
    await ask('first');
    await expect(decide('first', { decision: 'approve' }, TENANT_B)).rejects.toMatchObject({ name: 'RunNotFoundError' });
    await expect(decide('first', { decision: 'approve' }, TENANT_A, 'unknown.1' as AttemptId)).rejects.toMatchObject({ name: 'RunNotFoundError' });
    expect((await harness.runs.approval(TENANT_A, task))?.request.approvalId).toBe('first');
    await say(harness, device, completeOf(task));
    expect(await harness.runs.approval(TENANT_A, task)).toBeNull();
    await expect(decide('first', { decision: 'approve' })).rejects.toMatchObject(refused);
    expect(await told()).toEqual([]);
  });
});

it('takes a question with an id of at most 200 characters and a text of at most 16 KiB', async () => {
  expect(await ask('  ')).toEqual(['rejected: payload_invalid']);
  expect(await ask('i'.repeat(201))).toEqual(['rejected: payload_invalid']);
  expect(await ask('long', 'é'.repeat(8 * 1_024 + 1))).toEqual(['rejected: payload_invalid']);
  expect(await ask('long', 'é'.repeat(8 * 1_024))).toEqual(['accepted']);
});
