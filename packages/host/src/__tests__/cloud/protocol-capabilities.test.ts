import { VERSION, createEnvelope } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import { PRODUCT_ID, TENANT_A, TEST_HARNESSES, createAppHarness, grant, submitRun } from './support/harness';

// The wire has no field for what a Host can do, and a daemon must not find one.
it('tells a device the bounds of its output, and no capabilities', async () => {
  const harness = createAppHarness();
  const device = await harness.pairDevice(TENANT_A);
  const ingress = { activityMaxEvents: expect.any(Number), activityMaxBytes: expect.any(Number) };
  const hello = createEnvelope('conn.hello', {
    protocolVersions: [VERSION], harnesses: [...TEST_HARNESSES], capabilities: [], deviceId: device.deviceId, productId: PRODUCT_ID,
  });
  expect((await harness.json('/byok/messages', {
    method: 'POST', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ messages: [hello] }),
  })).body).toEqual({ accepted: 1, outcomes: [{ id: hello.id, outcome: 'accepted' }], ingress });
  const poll = async () => (await harness.json('/byok/events?cursor=0', { headers: device.authorization })).body;
  expect(await poll()).toEqual({ events: [], cursor: 0, ingress });
  await grant(harness, device);
  await submitRun(harness, device, 'work');
  expect(await poll()).toEqual({ events: [expect.objectContaining({ type: 'task.offer' })], cursor: 1, ingress });
});
