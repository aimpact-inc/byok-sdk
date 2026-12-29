import { lane } from '@byok-sdk/kernel';
import { type Envelope, VERSION, createEnvelope } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import type { InboundRefused } from '../../observer.js';
import {
  EGRESS_CAPABILITIES, TENANT_A, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, failOf, grant, messageOf, runningRun, say, startedOf, submitRun,
} from './support/harness';

async function setup(options: Parameters<typeof createAppHarness>[0] = {}) {
  const refused: InboundRefused[] = [];
  const harness = createAppHarness({
    ...options, observer: { onInboundCommitted: () => {}, onInboundRefused: (input) => { refused.push(input); } },
  });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, 'agent-home-readers');
  return { harness, device, refused };
}

/** Two events that are small enough, in a batch that is too large. */
const large = (taskId: string) => {
  const event = { type: 'x-bulk', blob: 'x'.repeat(40 * 1_024) } as const;
  return createEnvelope('task.progress', { seq: 1, events: [event, event] }, { taskId });
};

it('tells the operator the exact reason, and the device only a coarse one', async () => {
  const { harness, device, refused } = await setup();
  const { deviceId } = device;
  const task = await runningRun(harness, device, 'work');
  const offered = await submitRun(harness, device, 'offered', { home: { access: 'reader', lane: lane('reader') } });
  const neighbor = await harness.pairDevice(TENANT_A);
  await grant(harness, neighbor);
  const foreign = await submitRun(harness, neighbor, 'foreign');
  const hello = (more: object) => createEnvelope('conn.hello', {
    deviceId, productId: 'test-product', protocolVersions: [VERSION], capabilities: [], harnesses: [], ...more,
  });
  const claim = (taskId: string, more: object) =>
    createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' }, ...more }, { taskId });
  const [ghost, stranger] = [{ executor: { id: 'ghost' } }, { agentRef: { agentId: 'stranger', profileRevision: 'rev-1' } }];
  const cases: ReadonlyArray<readonly [InboundRefused['reason'], string, Envelope]> = [
    ['type_not_allowed', 'unsupported', createEnvelope('task.cancel', {}, { taskId: task, seq: 1 })],
    ['hello_device_mismatch', 'not_permitted', hello({ deviceId: 'someone-else' })],
    ['hello_product_mismatch', 'not_permitted', hello({ productId: 'another-product' })],
    ['hello_protocol_version_unsupported', 'unsupported', hello({ protocolVersions: [VERSION + 1] })],
    // The device cannot learn whether the work of another device exists.
    ['task_not_found_for_device', 'not_permitted', startedOf('unknown.1')],
    ['task_not_found_for_device', 'not_permitted', startedOf(foreign)],
    ['task_not_found_for_device', 'not_permitted', createEnvelope('task.await_approval', { summary: 'ok?', approvalId: 'asked' }, { taskId: foreign })],
    ['task_not_found_for_device', 'not_permitted', createEnvelope('task.steer_refused', { steerMessageId: crypto.randomUUID(), reason: 'steer_unsupported' }, { taskId: foreign })],
    ['claim_device_mismatch', 'not_permitted', claim(task, { deviceId: 'someone-else' })],
    ['claim_executor_mismatch', 'not_permitted', claim(task, ghost)],
    ['claim_harness_unavailable', 'not_permitted', claim(offered, ghost)],
    ['agent_identity_mismatch', 'not_permitted', claim(offered, stranger)],
    ['agent_identity_mismatch', 'not_permitted', completeOf(task, stranger)],
    ['terminal_executor_mismatch', 'not_permitted', completeOf(task, ghost)],
    ['recovery_report_invalid', 'payload_invalid', failOf(task, { recovery: { kind: 'daemon_interrupted', offerId: crypto.randomUUID() } } as never)],
    ['activity_batch_too_large', 'limit_exceeded', large(task)],
    ['activity_batch_invalid', 'payload_invalid', createEnvelope('task.progress', { seq: -1, events: [{ type: 'turn_end' }] }, { taskId: task })],
    ['device_not_eligible', 'not_permitted', messageOf(task)],
  ];
  for (const [reason, told, envelope] of cases) {
    refused.length = 0;
    expect(await say(harness, device, envelope), reason).toEqual([`rejected: ${told}`]);
    expect(refused).toEqual([{ tenantId: TENANT_A, deviceId, envelopeId: envelope.id, type: envelope.type, reason }]);
  }
  refused.length = 0;
  expect(await say(harness, device, claimOf(device, task))).toEqual(['duplicate']);
  expect(refused).toEqual([]);
  await grant(harness, device, ...EGRESS_CAPABILITIES);
  expect(await say(harness, device, messageOf(task), messageOf(foreign))).toEqual(['rejected: not_permitted', 'rejected: not_permitted']);
  expect(refused.map(({ reason }) => reason)).toEqual(['agent_message_offer_binding_missing', 'task_not_found_for_device']);
});

it('tells the device the bounds of this deployment, and applies them', async () => {
  const { harness, device } = await setup({ activityBounds: { maxEvents: 2, maxBytes: 4_096 } });
  const task = await runningRun(harness, device, 'work');
  const { body } = await harness.json('/byok/events?cursor=0', { headers: device.authorization });
  expect(body).toMatchObject({ ingress: { activityMaxEvents: 2, activityMaxBytes: 4_096 } });
  const progress = (count: number) =>
    createEnvelope('task.progress', { seq: 1, events: Array.from({ length: count }, () => ({ type: 'turn_end' as const })) }, { taskId: task });
  expect(await say(harness, device, progress(2), progress(3))).toEqual(['accepted', 'rejected: limit_exceeded']);
});
