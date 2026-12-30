/** What a steer needs of its content, its blob and its device. The rules for the turn are in the conformance suite. */
import { randomUUID } from 'node:crypto';
import { type AttemptId, type ContentHash, attemptId } from '@byok-sdk/kernel';
import { requiredReceiverCapabilities } from '@byok-sdk/wire';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Work } from '../../runs/work.js';
import {
  type AppHarness, type PairedDevice, TENANT_A, TEST_AGENT_REF, TEST_HARNESSES, claimOf, createAppHarness, grant, nowOf, offerPayload, polled, say,
  startedOf, submitRun,
} from './support/harness';
import { BY_REFERENCE_TEXT_LENGTH, SEALING, inlineMember, referenceMember, sealInput, uploadCiphertext } from './support/sealed';

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
});

/** Starts work whose device can steer it. */
async function steerable(offer: object = offerPayload()): Promise<AttemptId> {
  const capabilities = requiredReceiverCapabilities('task.offer', offer);
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities });
  const id = attemptId(await submitRun(harness, device, 'work', { offer: offer as Work['offer'] }));
  const claim = claimOf(device, id);
  expect(await say(harness, device, { ...claim, payload: { ...claim.payload, capabilities: { steer: true } } } as never, startedOf(id))).toEqual(['accepted', 'accepted']);
  return id;
}

const steer = (id: AttemptId, payload: object) => harness.runs.steer(TENANT_A, id, payload as never, nowOf(harness));
const steers = async () => (await polled(harness, device)).filter(({ type }) => type === 'task.steer').map(({ payload }) => payload);

describe('a steer', () => {
  it('has at most 65536 bytes of UTF-8', async () => {
    const id = await steerable();
    await expect(steer(id, { text: 'é'.repeat(32_769) })).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect(await steers()).toEqual([]);
    await steer(id, { text: 'é'.repeat(32_768) });
    expect(await steers()).toHaveLength(1);
  });

  it('is for work that exists', async () => {
    await expect(steer(attemptId('nothing.1'), { text: 'go left' })).rejects.toThrow();
  });

  it('shows no image that is not well formed or not there', async () => {
    const id = await steerable();
    await grant(harness, device, 'input-images');
    const blob = { blobId: 'nothing', contentHash: `sha256:${'a'.repeat(64)}`, size: 32, contentType: 'image/png' };
    await expect(steer(id, { text: 'look', images: [{ blob, mediaType: 'text/plain' }] })).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    await expect(steer(id, { text: 'look', images: [{ blob, mediaType: 'image/png' }] })).rejects.toMatchObject({ code: 'object_not_here' });
    expect(await steers()).toEqual([]);
  });
});

describe('a sealed steer', () => {
  /** Work that takes one, because its input is sealed too. */
  async function sealedWork() {
    const { instruction: _, ...terms } = offerPayload();
    const seal = (type: 'task.offer' | 'task.steer', identity: Record<string, string>, plaintext: Record<string, string>) =>
      sealInput({ tenant: TENANT_A, deviceId: device.deviceId, type, identity, agentRef: TEST_AGENT_REF, plaintext });
    const id = await steerable({ ...terms, sealing: SEALING, sealed: inlineMember(await seal('task.offer', { taskId: 'work.1' }, { instruction: 'sealed' })) });
    const content = (steerId: string, text: string) => seal('task.steer', { taskId: id, steerId }, { text });
    const byReference = async (steerId: string, text: string) => {
      const sealed = await content(steerId, text);
      return referenceMember(sealed, await uploadCiphertext(harness, device, sealed.ciphertext));
    };
    return { id, content, byReference };
  }
  const refCount = async ({ ciphertextRef }: { ciphertextRef: { contentHash: string } }) =>
    (await harness.core.objects.get(TENANT_A, ciphertextRef.contentHash as ContentHash))?.refCount;

  it('goes once for each id, however often it is sealed', async () => {
    const { id, content } = await sealedWork();
    const [steerId, nextId] = [randomUUID(), randomUUID()];
    const [first, again, next] = [await content(steerId, 'go left'), await content(steerId, 'go left'), await content(nextId, 'go left')];
    expect(again.header.salt).not.toBe(first.header.salt);
    const message = await steer(id, { steerId, sealed: inlineMember(first) });
    expect(await steer(id, { steerId, sealed: inlineMember(again) })).toBe(message);
    await expect(steer(id, { steerId, sealed: inlineMember(await content(steerId, 'go right')) })).rejects.toMatchObject({ name: 'SteerReusedError' });
    await steer(id, { steerId: nextId, sealed: inlineMember(next) });
    expect(await steers()).toEqual([{ steerId, sealed: inlineMember(first) }, { steerId: nextId, sealed: inlineMember(next) }]);
  });

  it('holds its blob, and not the one of a repeated or a refused steer', async () => {
    const { id, byReference } = await sealedWork();
    const steerId = randomUUID();
    const text = 'x'.repeat(BY_REFERENCE_TEXT_LENGTH);
    const [first, again, other] = [await byReference(steerId, text), await byReference(steerId, text), await byReference(steerId, `${text}y`)];
    await steer(id, { steerId, sealed: first });
    await steer(id, { steerId, sealed: again });
    await expect(steer(id, { steerId, sealed: other })).rejects.toMatchObject({ name: 'SteerReusedError' });
    expect(await steers()).toEqual([{ steerId, sealed: first }]);
    expect(await Promise.all([first, again, other].map(refCount))).toEqual([1, 0, 0]);
  });

  it('needs a blob that is there, and a device that can open it', async () => {
    const { id, content, byReference } = await sealedWork();
    const steerId = randomUUID();
    const missing = { ...await byReference(steerId, 'x'.repeat(BY_REFERENCE_TEXT_LENGTH)) };
    const contentHash = `sha256:${'b'.repeat(64)}`;
    await expect(steer(id, { steerId, sealed: { ...missing, ciphertextRef: { ...missing.ciphertextRef, contentHash } } })).rejects.toMatchObject({ code: 'object_not_here' });
    await grant(harness, device);
    await expect(steer(id, { steerId, sealed: inlineMember(await content(steerId, 'go left')) })).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await steers()).toEqual([]);
  });
});
