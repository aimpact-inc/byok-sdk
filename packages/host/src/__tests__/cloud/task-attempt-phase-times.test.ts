import { attemptId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store/internal';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import { EGRESS_CAPABILITIES, MESSAGE_WORK, TENANT_A, claimOf, createAppHarness, draftOf, grant, say, startedOf, submitRun } from './support/harness';

async function setup() {
  const clock = createMutableClock(new Date('2026-10-27T00:00:00.000Z'));
  const harness = createAppHarness({ clock });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, ...EGRESS_CAPABILITIES);
  const task = attemptId(await submitRun(harness, device, 'work', MESSAGE_WORK));
  return { clock, harness, device, task, facts: () => harness.runs.facts(TENANT_A, task) };
}

describe('the time of the first output', () => {
  it('is the first draft with text after the claim', async () => {
    const { clock, harness, device, task, facts } = await setup();
    const silent = [
      draftOf(task, 'before the claim', 0, 1), claimOf(device, task), startedOf(task), draftOf(task, '', 0, 2),
      createEnvelope('task.progress', { seq: 1, events: [{ type: 'progress', text: 'working' }] }, { taskId: task }),
    ];
    for (const message of silent) {
      expect(await say(harness, device, message)).toEqual(['accepted']);
      expect(await facts()).not.toHaveProperty('firstOutputAt');
      clock.advance(1_000);
    }
    await say(harness, device, draftOf(task, 'hello', 0, 3));
    clock.advance(1_000);
    await say(harness, device, draftOf(task, 'hello again', 0, 4));
    expect(await facts()).toEqual({
      offeredAt: '2026-10-27T00:00:00.000Z', claimedAt: '2026-10-27T00:00:01.000Z', firstOutputAt: '2026-10-27T00:00:05.000Z',
    });
  });

  it('is no draft that came before the claim, also when the claim is stored first', async () => {
    const { harness, device, task, facts } = await setup();
    const { agentMessageDraft } = harness.stores;
    const apply = agentMessageDraft.apply.bind(agentMessageDraft);
    vi.spyOn(agentMessageDraft, 'apply').mockImplementation(async (...args) => {
      const applied = await apply(...args);
      expect(await say(harness, device, claimOf(device, task))).toEqual(['accepted']);
      return applied;
    });
    expect(await say(harness, device, draftOf(task, 'early'))).toEqual(['accepted']);
    expect(await facts()).toMatchObject({ claimedAt: expect.any(String) });
    expect(await facts()).not.toHaveProperty('firstOutputAt');
  });
});
