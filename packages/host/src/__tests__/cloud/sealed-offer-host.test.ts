/** The Host side of a sealed offer. Every blob here goes through the blob routes of a device, and no store is mocked. */
import { type ContentHash, attemptId, runId } from '@byok-sdk/kernel';
import { requiredReceiverCapabilities } from '@byok-sdk/wire';
import { describe, expect, it, vi } from 'vitest';
import type { Work } from '../../runs/work.js';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF, TEST_HARNESSES, createAppHarness, polled, submitRun,
} from './support/harness';
import {
  BY_REFERENCE_TEXT_LENGTH, type CiphertextRef, SEALING, inlineMember, referenceMember, sealInput, sha256Hash, uploadCiphertext,
} from './support/sealed';

const RUN = 'sealed-host';
/** The plaintext fields of the offer. */
const FRESH = {
  target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
  agentRef: TEST_AGENT_REF,
  session: { mode: 'fresh' },
  egressPolicy: {
    policyRevision: 'policy',
    activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262_144 },
    reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4_096, maxPendingBytesPerTenant: 8_192 },
    transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
  },
  terminalProjection: { mode: 'none' },
} as const;

async function sealedDevice(): Promise<{ harness: AppHarness; device: PairedDevice }> {
  const harness = createAppHarness();
  const device = await harness.pairDevice(TENANT_A);
  const capabilities = requiredReceiverCapabilities('task.offer', { ...FRESH, sealing: SEALING, sealed: {} });
  await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities });
  return { harness, device };
}

const seal = ({ deviceId }: PairedDevice, instruction: string) => sealInput({
  tenant: TENANT_A, deviceId, type: 'task.offer', identity: { taskId: `${RUN}.1` }, agentRef: TEST_AGENT_REF, plaintext: { instruction },
});

const submit = (harness: AppHarness, device: PairedDevice, sealed: object, plain: object = {}) =>
  submitRun(harness, device, RUN, { offer: { ...FRESH, ...plain, sealing: SEALING, sealed } as unknown as Work['offer'] });

/** A submission whose commit is lost. */
async function failedSubmit(harness: AppHarness, device: PairedDevice, sealed: object): Promise<void> {
  vi.spyOn(harness.runs.store, 'commit').mockRejectedValueOnce(new Error('no database'));
  await expect(submit(harness, device, sealed)).rejects.toThrow('no database');
  await expectNothing(harness, device);
}

async function expectNothing(harness: AppHarness, device: PairedDevice): Promise<void> {
  expect(await harness.runs.get(TENANT_A, runId(RUN))).toBeNull();
  expect(await harness.runs.offer(TENANT_A, attemptId(`${RUN}.1`))).toBeNull();
  expect(await polled(harness, device)).toEqual([]);
}

const sent = async (harness: AppHarness, device: PairedDevice) => (await polled(harness, device)).map(({ type, payload }) => ({ type, payload }));
const offered = (sealed: object) => ({ type: 'task.offer', payload: { ...FRESH, sealing: SEALING, sealed } });

async function refCount(harness: AppHarness, ref: CiphertextRef): Promise<number | undefined> {
  return (await harness.core.objects.get(TENANT_A, ref.contentHash as ContentHash))?.refCount;
}

describe('a sealed offer', () => {
  it('can be sealed again after a submission that failed, and then its run id is taken', async () => {
    const { harness, device } = await sealedDevice();
    const [first, again] = [await seal(device, 'review the patch'), await seal(device, 'review the patch')];
    expect(again.header.salt).not.toBe(first.header.salt);
    expect(again.header.contentMac).toBe(first.header.contentMac);

    await failedSubmit(harness, device, inlineMember(first));
    await submit(harness, device, inlineMember(again));
    expect(await sent(harness, device)).toEqual([offered(inlineMember(again))]);

    await submit(harness, device, inlineMember(again));
    const codex = { target: { ...FRESH.target, harnessId: 'codex' } };
    await expect(submit(harness, device, inlineMember(await seal(device, 'delete the branch')))).rejects.toMatchObject({ name: 'RunIdReusedError' });
    await expect(submit(harness, device, inlineMember(again), codex)).rejects.toMatchObject({ name: 'RunIdReusedError' });
    expect(await sent(harness, device)).toEqual([offered(inlineMember(again))]);
  });

  it('means its own copy, so a payload that the caller changes during the submission has no effect', async () => {
    const { harness, device } = await sealedDevice();
    const sealed = inlineMember(await seal(device, 'review the patch'));
    const given: Record<string, unknown> = { ...structuredClone(FRESH), sealing: structuredClone(SEALING), sealed: structuredClone(sealed) };
    const read = harness.stores.devices.get.bind(harness.stores.devices);
    vi.spyOn(harness.stores.devices, 'get').mockImplementation(async (...args) => {
      given.session = { mode: 'resume', sessionRef: 'changed' };
      (given.target as Record<string, unknown>).harnessId = 'codex';
      return read(...args);
    });
    await submitRun(harness, device, RUN, { offer: given as unknown as Work['offer'] });
    expect(await sent(harness, device)).toEqual([offered(sealed)]);
  });
});

describe('a sealed offer with a blob', () => {
  it('holds the one that it names, and none of a submission that failed', async () => {
    const { harness, device } = await sealedDevice();
    const text = 'x'.repeat(BY_REFERENCE_TEXT_LENGTH);
    const [first, again] = [await seal(device, text), await seal(device, text)];
    const [firstRef, againRef] = [await uploadCiphertext(harness, device, first.ciphertext), await uploadCiphertext(harness, device, again.ciphertext)];
    const counts = async () => [await refCount(harness, firstRef), await refCount(harness, againRef)];

    await failedSubmit(harness, device, referenceMember(first, firstRef));
    expect(await counts()).toEqual([0, 0]);
    await submit(harness, device, referenceMember(again, againRef));
    expect(await sent(harness, device)).toEqual([offered(referenceMember(again, againRef))]);
    expect(await counts()).toEqual([0, 1]);
    await expect(submit(harness, device, referenceMember(first, firstRef))).rejects.toMatchObject({ name: 'RunIdReusedError' });
    expect(await counts()).toEqual([0, 1]);
  });

  type Refusal = (harness: AppHarness, device: PairedDevice, ciphertext: Uint8Array) => Promise<{ ref: CiphertextRef; uploaded?: CiphertextRef }>;
  it.each<[string, Refusal]>([
    ['is not finalized', async (harness, device, ciphertext) => ({ ref: await uploadCiphertext(harness, device, ciphertext, { finalize: false }) })],
    ['is of another tenant', async (harness, _device, ciphertext) => ({ ref: await uploadCiphertext(harness, await harness.pairDevice(TENANT_B), ciphertext) })],
    ['has another hash', async (harness, device, ciphertext) => {
      const uploaded = await uploadCiphertext(harness, device, ciphertext);
      return { ref: { ...uploaded, contentHash: await sha256Hash(ciphertext.subarray(1)) }, uploaded };
    }],
    ['has another size', async (harness, device, ciphertext) => {
      const uploaded = await uploadCiphertext(harness, device, ciphertext.subarray(1));
      return { ref: { ...uploaded, size: ciphertext.byteLength }, uploaded };
    }],
  ])('is refused and leaves nothing when the blob %s', async (_, prepare) => {
    const { harness, device } = await sealedDevice();
    const content = await seal(device, 'x'.repeat(BY_REFERENCE_TEXT_LENGTH));
    const { ref, uploaded } = await prepare(harness, device, content.ciphertext);
    await expect(submit(harness, device, referenceMember(content, ref))).rejects.toMatchObject({ code: 'object_not_here' });
    await expectNothing(harness, device);
    if (uploaded !== undefined) expect(await refCount(harness, uploaded)).toBe(0);
  });
});
