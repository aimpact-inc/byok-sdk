import { type AttemptId, runId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import {
  type AppHarness, EGRESS_CAPABILITIES, MESSAGE_WORK, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, grant, messageOf,
  nowOf, polled, runningRun, say, startedOf, submitRun,
} from './support/harness';

const MESSAGE = '10000000-0000-4000-8000-000000000099';
const OTHER_MESSAGE = '10000000-0000-4000-8000-000000000100';

type Consume = NonNullable<NonNullable<Parameters<typeof createAppHarness>[0]>['agentMessage']>['consume'];

async function setup(consume: Consume) {
  const consumed = vi.fn(consume);
  const harness = createAppHarness(consume === undefined ? {} : { agentMessage: { consume: consumed } });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES);
  return { harness, device, consumed };
}

/** The store refuses the nth commit from now. */
function failCommit({ runs: { store } }: AppHarness, nth: number): void {
  const commit = store.commit.bind(store);
  let left = nth;
  vi.spyOn(store, 'commit').mockImplementation(async (...args) => {
    left -= 1;
    if (left === 0) throw new Error('the store is away');
    return commit(...args);
  });
}

const decisions = async (harness: AppHarness, device: Parameters<typeof polled>[1]) =>
  (await polled(harness, device)).filter(({ type }) => type === 'agent.message.disposition');

describe('the message of an agent to the product', () => {
  it.each(['accepted', 'held', 'refused'] as const)('is %s once, also when the decision was not stored at first', async (outcome) => {
    const { harness, device, consumed } = await setup(async () => ({ outcome }));
    const task = await runningRun(harness, device, 'message', MESSAGE_WORK);
    const message = messageOf(task);
    expect(await harness.runs.agentMessage(TENANT_A, task)).toBeNull();

    failCommit(harness, 2);
    await expect(say(harness, device, message)).rejects.toThrow('HTTP 500');
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(await harness.runs.agentMessage(TENANT_A, task)).toEqual({ payload: message.payload });

    expect(await say(harness, device, message, { ...message, id: crypto.randomUUID() })).toEqual(['accepted', 'duplicate']);
    expect(consumed).toHaveBeenCalledTimes(2);
    const told = await decisions(harness, device);
    expect(told).toMatchObject([{ task_id: task, payload: { outcome, messageId: MESSAGE, agentRef: TEST_AGENT_REF } }]);
    const stored = await harness.runs.agentMessage(TENANT_A, task);
    expect(stored).toMatchObject({ payload: message.payload, disposition: told[0]!.payload });
    expect(await harness.runs.agentMessage(TENANT_B, task)).toBeNull();
    await harness.runs.cancel(TENANT_A, runId('message'), 'stop', nowOf(harness));
    expect(await harness.runs.agentMessage(TENANT_A, task)).toEqual(stored);
  });

  it.each([1, 2])('is held for the device without a consumer, also when write %i of the store fails', async (nth) => {
    const { harness, device } = await setup(undefined);
    const task = await runningRun(harness, device, 'mute', MESSAGE_WORK);
    failCommit(harness, nth);
    await say(harness, device, messageOf(task)).catch(() => {});
    await say(harness, device, messageOf(task));
    expect(await decisions(harness, device)).toMatchObject([{ task_id: task, payload: { outcome: 'held', reasonCode: 'consumer_unavailable' } }]);
  });

  it.each([
    ['reasonCode', { outcome: 'held', reasonCode: 'not a code' }],
    ['outcome', { outcome: 'later' }],
    ['outcome', undefined],
  ])('is not decided by an invalid answer, and the product reads what is wrong: %s', async (wrong, answer) => {
    const { harness, device, consumed } = await setup(async () => answer as never);
    const task = await runningRun(harness, device, 'invalid', MESSAGE_WORK);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(say(harness, device, messageOf(task))).rejects.toThrow('HTTP 500');
    expect(String(log.mock.lastCall)).toContain('agentMessage.consume returned an invalid decision');
    expect(String(log.mock.lastCall)).toContain(wrong);
    log.mockRestore();
    expect(await decisions(harness, device)).toEqual([]);
    consumed.mockResolvedValue({ outcome: 'accepted', reasonCode: 'posted' });
    expect(await say(harness, device, messageOf(task))).toEqual(['accepted']);
    expect(await decisions(harness, device)).toMatchObject([{ payload: { outcome: 'accepted', reasonCode: 'posted' } }]);
  });

  it('is stored and answered as the device sent it, also when the consumer changes what it was given', async () => {
    const { harness, device } = await setup(async ({ payload, context }) => {
      payload.contentHash = payload.contentHash.slice('sha256:'.length);
      payload.agentRef.agentId = 'other';
      context.destinationBinding = 'other';
      return { outcome: 'accepted' };
    });
    const task = await runningRun(harness, device, 'changed', MESSAGE_WORK);
    const { payload } = messageOf(task);
    expect(await say(harness, device, messageOf(task))).toEqual(['accepted']);
    expect(await decisions(harness, device)).toMatchObject([{ payload: { contentHash: `sha256:${'a'.repeat(64)}`, agentRef: TEST_AGENT_REF } }]);
    expect((await harness.runs.agentMessage(TENANT_A, task))?.payload).toEqual(payload);
    expect(await say(harness, device, messageOf(task))).toEqual(['duplicate']);
  });

  it('leaves the work before it in a batch as it is, when it cannot be stored', async () => {
    const { harness, device, consumed } = await setup(async () => ({ outcome: 'accepted' }));
    const task = await submitRun(harness, device, 'batch', MESSAGE_WORK) as AttemptId;
    const batch = [claimOf(device, task), startedOf(task), messageOf(task)];
    failCommit(harness, 3);
    await expect(say(harness, device, ...batch)).rejects.toThrow('HTTP 500');
    expect(consumed).not.toHaveBeenCalled();
    expect((await harness.runs.attempt(TENANT_A, task))?.phase.phase).toBe('running');
    expect(await harness.runs.agentMessage(TENANT_A, task)).toBeNull();
    expect(await say(harness, device, ...batch)).toEqual(['duplicate', 'duplicate', 'accepted']);
    expect(consumed).toHaveBeenCalledTimes(1);
  });

  it.each(['completed', 'cancelled'] as const)('is new only for work that is not %s, and an earlier one still gets its decision', async (end) => {
    let isDown = true;
    const { harness, device, consumed } = await setup(async () => {
      if (isDown) throw new Error('the product is away');
      return { outcome: 'accepted' };
    });
    const finish = (task: AttemptId, run: string) => (end === 'completed'
      ? say(harness, device, completeOf(task))
      : harness.runs.cancel(TENANT_A, runId(run), 'stop', nowOf(harness)));
    const pending = await runningRun(harness, device, 'pending', MESSAGE_WORK);
    await expect(say(harness, device, messageOf(pending))).rejects.toThrow('HTTP 500');
    await finish(pending, 'pending');
    isDown = false;
    expect(await say(harness, device, messageOf(pending, 'other'), messageOf(pending, 'hello', { messageId: OTHER_MESSAGE }), messageOf(pending)))
      .toEqual(['rejected: state_conflict', 'rejected: state_conflict', 'accepted']);
    expect(consumed).toHaveBeenCalledTimes(2);
    if (end === 'cancelled') await say(harness, device, createEnvelope('task.cancelled', { agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: pending }));

    const silent = await runningRun(harness, device, 'silent', MESSAGE_WORK);
    await finish(silent, 'silent');
    expect(await say(harness, device, messageOf(silent))).toEqual(['rejected: state_conflict']);
    expect(consumed).toHaveBeenCalledTimes(2);
  });

  it('gets one decision when the device sends it twice at the same time', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { harness, device, consumed } = await setup(async () => {
      if (consumed.mock.calls.length === 1) await gate;
      return { outcome: 'accepted' };
    });
    const task = await runningRun(harness, device, 'twice', MESSAGE_WORK);
    const first = say(harness, device, messageOf(task));
    await vi.waitFor(() => expect(consumed).toHaveBeenCalledTimes(1));
    // The product recognizes the message, because both calls name it alike.
    expect(await say(harness, device, messageOf(task))).toEqual(['accepted']);
    release();
    expect(await first).toEqual(['duplicate']);
    expect(consumed.mock.calls[1]).toEqual(consumed.mock.calls[0]);
    expect(await decisions(harness, device)).toHaveLength(1);
  });

  it('belongs to its attempt, also when two agents use the same message id', async () => {
    const { harness, device, consumed } = await setup(async () => ({ outcome: 'accepted' }));
    const other = { ...TEST_AGENT_REF, agentId: 'other-agent' };
    const tasks = [
      await runningRun(harness, device, 'one', MESSAGE_WORK),
      await runningRun(harness, device, 'two', { ...MESSAGE_WORK, offer: { ...MESSAGE_WORK.offer, agentRef: other } }),
    ] as const;
    expect(await say(harness, device, messageOf(tasks[1]))).toEqual(['rejected: not_permitted']);
    expect(await say(harness, device, messageOf(tasks[0]), messageOf(tasks[1], 'hello', { agentRef: other }))).toEqual(['accepted', 'accepted']);
    expect(consumed.mock.calls.map(([{ taskId }]) => taskId)).toEqual([...tasks]);
    expect((await decisions(harness, device)).map(({ task_id }) => task_id)).toEqual([...tasks]);
  });
});
