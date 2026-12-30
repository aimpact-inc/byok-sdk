import { VERSION, createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import {
  PRODUCT_ID, TENANT_A, TEST_AGENT_REF, TEST_HARNESSES, claimOf, completeOf, createAppHarness, grant, say, submitRun,
} from './support/harness';

describe('what a device says about its agents', () => {
  it('can take work after its hello, and not because of its presence', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    await harness.core.presence.publish(TENANT_A, {
      deviceId: device.deviceId, level: 'online', protocolVersions: [VERSION], configuredToolsets: ['agent-home-contract'], ttlMs: 60_000, minimumIntervalMs: 0,
    });
    await expect(submitRun(harness, device, 'early')).rejects.toMatchObject({ code: 'agent_capability_missing' });

    const hello = createEnvelope('conn.hello', {
      protocolVersions: [VERSION], harnesses: [...TEST_HARNESSES], capabilities: ['agent-home-contract'], deviceId: device.deviceId, productId: PRODUCT_ID,
    });
    expect(await say(harness, device, hello)).toEqual(['accepted']);
    await submitRun(harness, device, 'work');
  });

  it('ends no work in the name of another agent', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grant(harness, device);
    const task = await submitRun(harness, device, 'work');
    for (const agentRef of [{ ...TEST_AGENT_REF, agentId: 'other' }, { ...TEST_AGENT_REF, profileRevision: 'older' }]) {
      expect(await say(harness, device, createEnvelope('task.decline', { reason: 'busy', retryable: false, agentRef }, { taskId: task })))
        .toEqual(['rejected: not_permitted']);
    }
    expect(await say(harness, device, claimOf(device, task))).toEqual(['accepted']);
    expect(await say(harness, device, completeOf(task, { agentRef: { ...TEST_AGENT_REF, agentId: 'other' } }), completeOf(task)))
      .toEqual(['rejected: not_permitted', 'accepted']);
  });
});
