import { runConclusion, runId } from '@byok-sdk/kernel';
import { type Envelope, VERSION, createEnvelope } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type AppHarness, type PairedDevice, TENANT_A, claimOf, completeOf, createAppHarness, grant, say, startedOf, submitRun } from './support/harness';

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
});

/** The device gets no answer, and sends the same message again. */
async function sendTwice(message: Envelope): Promise<readonly string[]> {
  await expect(say(harness, device, message)).rejects.toThrow('HTTP 500');
  return say(harness, device, message);
}

describe('a message that a device sends again after an error of the Host', () => {
  it('stores what the device can do', async () => {
    const hello = createEnvelope('conn.hello', {
      deviceId: device.deviceId, productId: 'test-product', protocolVersions: [VERSION], harnesses: [], capabilities: ['recovered'],
    });
    vi.spyOn(harness.stores.devices, 'recordCapabilities').mockRejectedValueOnce(new Error('no database'));
    expect(await sendTwice(hello)).toEqual(['accepted']);
    expect((await harness.stores.devices.get(TENANT_A, device.deviceId))?.capabilities).toEqual(['recovered']);
  });

  it('is a duplicate when it was stored before the error', async () => {
    const task = await submitRun(harness, device, 'work');
    const { store } = harness.runs;
    const commit = store.commit.bind(store);
    const lose = () => vi.spyOn(store, 'commit').mockImplementationOnce(async (...args) => {
      await commit(...args);
      throw new Error('no answer of the database');
    });
    for (const message of [claimOf(device, task), startedOf(task)]) {
      lose();
      expect(await sendTwice(message)).toEqual(['duplicate']);
    }
    expect((await harness.runs.attempt(TENANT_A, task as never))?.phase.phase).toBe('running');
    lose();
    expect(await sendTwice(completeOf(task))).toEqual(['duplicate']);
    expect(runConclusion((await harness.runs.get(TENANT_A, runId('work')))!)?.kind).toBe('completed');
  });

  it('moves the item of the board that the error left behind', async () => {
    const { board } = harness.core;
    await board.create(TENANT_A, { itemId: 'work', channel: 'channel', title: 'title', status: 'in_progress' });
    const task = await submitRun(harness, device, 'work');
    await say(harness, device, claimOf(device, task));
    vi.spyOn(board, 'updateStatus').mockRejectedValueOnce(new Error('no database'));
    expect(await sendTwice(completeOf(task))).toEqual(['duplicate']);
    expect((await board.get(TENANT_A, 'work'))?.status).toBe('in_review');
  });
});
