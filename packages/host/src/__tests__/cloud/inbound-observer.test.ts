import { lane } from '@byok-sdk/kernel';
import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import type { ByokCloudObserver, InboundCommitted } from '../../inbound.js';
import { TENANT_A, TENANT_B, claimOf, createAppHarness, grant, runningRun, say, submitRun } from './support/harness';

async function setup(observer?: ByokCloudObserver) {
  const harness = createAppHarness(observer === undefined ? {} : { observer });
  const device = await harness.pairDevice(TENANT_A);
  await grant(harness, device, 'agent-home-readers');
  return { harness, device };
}

it('is told once about each message that changed something, in the order of the batch', async () => {
  const seen: InboundCommitted[] = [];
  const { harness, device } = await setup({ onInboundCommitted: (input) => { seen.push(input); } });
  const foreign = await harness.pairDevice(TENANT_B);
  await grant(harness, foreign);
  const task = await runningRun(harness, device, 'work');
  const other = await submitRun(harness, device, 'other', { home: { access: 'reader', lane: lane('reader') } });
  const theirs = await submitRun(harness, foreign, 'work');
  seen.length = 0;
  const batch: Envelope[] = [
    createEnvelope('task.progress', { seq: 1, events: [] }, { taskId: task }), claimOf(device, other),
    createEnvelope('task.artifact', { name: 'a', contentType: 'text/plain', inline: 'x' }, { taskId: task }),
  ];
  expect(await say(harness, device, ...batch, createEnvelope('task.cancel', {}, { taskId: task, seq: 1 })))
    .toEqual([...batch.map(() => 'accepted'), 'rejected: unsupported']);
  expect(await say(harness, device, ...batch)).toEqual(batch.map(() => 'duplicate'));
  const claim = claimOf(foreign, theirs);
  await say(harness, foreign, claim);
  expect(seen).toEqual([
    ...batch.map((envelope) => ({ tenantId: TENANT_A, deviceId: device.deviceId, envelope, outcome: 'accepted' })),
    { tenantId: TENANT_B, deviceId: foreign.deviceId, envelope: claim, outcome: 'accepted' },
  ]);
});

it('changes no answer when it throws', async () => {
  let calls = 0;
  const fails = () => {
    calls += 1;
    throw new Error('observer');
  };
  for (const observer of [undefined, { onInboundCommitted: fails, onInboundRefused: fails }]) {
    const { harness, device } = await setup(observer);
    const task = await submitRun(harness, device, 'work');
    const claim = claimOf(device, task);
    expect(await say(harness, device, claim, createEnvelope('task.cancel', {}, { taskId: task, seq: 9 }), claim))
      .toEqual(['accepted', 'rejected: unsupported', 'duplicate']);
  }
  expect(calls).toBe(2);
});
