/**
 * GAP-2: `steerTask` on the hosted kernel, and the ONE fact it is gated on.
 *
 * Only pi's adapter implements steering; Claude's and Codex's throw on
 * receiving `task.steer`, which stalls that device's redelivery cursor at that
 * seq forever. The refusal therefore has to happen server-side, before an
 * envelope exists, from the capability block the CLAIMING adapter reported for
 * itself on its own `task.claim` — snapshotted at the moment ownership was
 * decided (`stores/ports.ts`, `steer-control.ts`).
 *
 * The structural half of this file is the negative direction: cloud DOES keep a
 * connection-level capability snapshot (`DeviceRecord.capabilities`, written by
 * a bearer-authenticated `conn.hello`), and `conn.hello` carries per-runtime
 * `capabilities.steer` too. This suite drives the connection layer and the claim
 * layer to DISAGREE and asserts the claim wins — the same pin the reference
 * server holds in `steer-runtime-capability-gate.test.ts`. If anyone ever wires
 * the device row (or `conn.hello.runtimes`) into the gate, as a source OR as a
 * fallback for an absent snapshot, these go red at the behavior that matters.
 *
 * Every refusal is also asserted to be a NON-EVENT: a rejected steer allocates
 * no mailbox row, so a mistargeted operator click cannot leave a `task.steer`
 * behind for a runtime that would choke on it later.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { ContentHash, TenantId } from '@byok-sdk/core';
import { sealContent, type SealedContent } from '@byok-sdk/core/sealed-payload';
import {
  PROTOCOL_VERSION,
  createEnvelope,
  steerRefusalEnvelopeId,
  type MessagesSendResponse,
  type RuntimeCapabilities,
  type RuntimeId,
  type TaskSteerSealedPayload,
} from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';
import { isCloudError } from '../../../../cloud/src/errors';
import { handleInboundEnvelope } from '../../../../cloud/src/inbound';
import { DEDUP_RING_CAPACITY } from '@byok-sdk/cloud';
import { SteerRejectedError } from '../../../../cloud/src/steer-control';
import { tenantStoresFor } from '../../../../cloud/src/tenant-stores';
import { TEST_HARNESSES,
  PRODUCT_ID,
  TENANT_A,
  TEST_AGENT_REF,
  createHarness,
  decodeEventsPage,
  grantAgentHome,
  offerPayload,
  type CloudHarness,
  type DecodedEventsPage,
  type PairedDevice,
} from './support/harness';
import { BY_REFERENCE_TEXT_LENGTH, SEALING, inlineMember, referenceMember, uploadCiphertext } from './support/sealed';
import { sealSigner } from '../../../../core/src/__tests__/support/seal-signer';

const SIGNER = await sealSigner();

const SCOPE_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

/**
 * The sealed text of steer `steerId`, sealed now. `sealInput` binds no Agent;
 * a steer binds the Agent of its task's offer, {@link TEST_AGENT_REF}.
 */
function sealSteer(deviceId: string, taskId: string, steerId: string, text: string): Promise<SealedContent> {
  return sealContent({
    scopeKey: SCOPE_KEY,
    scope: { id: SEALING.scopeId, epoch: SEALING.epoch },
    chainHead: { seq: 1, hash: `sha256:${'a'.repeat(64)}` },
    sender: SIGNER,
    category: 'task-input',
    binding: {
      tenantId: TENANT_A,
      family: 'task.steer',
      direction: 'server-to-daemon',
      identity: { taskId, steerId },
      deviceId,
      agentRef: { ...TEST_AGENT_REF },
      categories: [...SEALING.categories],
      notAfter: null,
    },
    plaintext: { text },
    maxContentLength: 2 * 1024 * 1024,
  });
}

function devicePrincipal(tenant: TenantId, deviceId: string) {
  return { kind: 'device', tenantId: tenant, productId: PRODUCT_ID, deviceId } as const;
}

function deviceStores(harness: CloudHarness, device: PairedDevice) {
  return tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
    core: harness.core,
    cloud: harness.stores,
    mailboxWake: harness.mailboxWake,
  });
}

async function poll(harness: CloudHarness, device: PairedDevice, cursor: number): Promise<DecodedEventsPage> {
  const response = await harness.request(`/byok/events?cursor=${cursor}`, {
    headers: device.authorization,
  });
  expect(response.status).toBe(200);
  return decodeEventsPage(await response.json());
}

interface OfferedTask {
  readonly taskId: string;
  /** The delivery seq of the offer — the cursor everything after it is polled from. */
  readonly seq: number;
}

/** An offer this device has actually been handed, so `seq` is a usable cursor. */
async function offered(harness: CloudHarness, device: PairedDevice): Promise<OfferedTask> {
  await grantAgentHome(harness, TENANT_A, device.deviceId);
  const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
    payload: offerPayload('steer me'),
  });
  expect((await poll(harness, device, 0)).events.map((event) => event.type)).toEqual(['task.offer']);
  return { taskId: offer.taskId, seq: offer.seq };
}

interface ClaimReport {
  readonly runtime?: RuntimeId;
  readonly capabilities?: RuntimeCapabilities;
}

async function claim(
  harness: CloudHarness,
  device: PairedDevice,
  taskId: string,
  report: ClaimReport,
): Promise<void> {
  expect(
    await handleInboundEnvelope(
      deviceStores(harness, device),
      device.deviceId,
      createEnvelope(
        'task.claim',
        {
          deviceId: device.deviceId,
          agentRef: TEST_AGENT_REF,
          executor: { id: report.runtime ?? 'pi' },
          ...(report.capabilities === undefined ? {} : { capabilities: report.capabilities }),
        },
        { taskId },
      ),
    ).then((result) => result.outcome),
  ).toBe('accepted');
}

async function started(harness: CloudHarness, device: PairedDevice, taskId: string): Promise<void> {
  expect(
    await handleInboundEnvelope(
      deviceStores(harness, device),
      device.deviceId,
      createEnvelope('task.started', {}, { taskId }),
    ).then((result) => result.outcome),
  ).toBe('accepted');
}

/** Offer -> claim -> started: a task with a live turn to steer. */
async function running(
  harness: CloudHarness,
  device: PairedDevice,
  report: ClaimReport,
): Promise<OfferedTask> {
  const task = await offered(harness, device);
  await claim(harness, device, task.taskId, report);
  await started(harness, device, task.taskId);
  return task;
}

/**
 * The connection-level declaration cloud actually persists: a bearer-
 * authenticated `conn.hello` whose per-runtime block says `steer: true`. It is
 * the value the gate must NOT be able to fall back to.
 */
async function helloAdvertisingSteer(harness: CloudHarness, device: PairedDevice): Promise<void> {
  expect(
    await handleInboundEnvelope(
      deviceStores(harness, device),
      device.deviceId,
      createEnvelope('conn.hello', {
        protocolVersions: [PROTOCOL_VERSION],
        capabilities: ['agent-home-contract'],
        deviceId: device.deviceId,
        productId: PRODUCT_ID,
        harnesses: TEST_HARNESSES.map(harness => ({ ...harness, capabilities: { ...harness.capabilities, steer: true } })),
      }),
    ).then((result) => result.outcome),
  ).toBe('accepted');
}

async function steerRejection(promise: Promise<unknown>): Promise<SteerRejectedError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(SteerRejectedError);
  return caught as SteerRejectedError;
}

describe('steerTask (GAP-2)', () => {
  it('enqueues exactly one task.steer to the claiming device when the claim reports steer support', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });

    const enqueued = await harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' });

    expect(enqueued.envelope.type).toBe('task.steer');
    expect(enqueued.seq).toBeGreaterThan(task.seq);
    const page = await poll(harness, device, task.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      type: 'task.steer',
      task_id: task.taskId,
      payload: { text: 'go left' },
    });
  });

  it('refuses invalid or unavailable image refs before enqueuing a steer', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { capabilities: { steer: true } });
    await deviceStores(harness, device).devices.recordCapabilities({ harnesses: TEST_HARNESSES, capabilities: ['agent-home-contract', 'input-images'] });
    const image = { mediaType: 'image/png' as const, blob: { blobId: 'missing', contentHash: `sha256:${'a'.repeat(64)}`, size: 1, contentType: 'image/png' } };
    for (const images of [[], Array<typeof image>(17).fill(image), [{ ...image, blob: { ...image.blob, size: -1 } }]]) {
      await expect(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'look', images }))
        .rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });
    }
    await expect(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'look', images: [image] }))
      .rejects.toMatchObject({ code: 'coordination_input_invalid' });
    const textOnly = await harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'continue' });
    expect((await poll(harness, device, task.seq)).events.map(({ id }) => id)).toEqual([textOnly.envelope.id]);
  });

  it('enqueues a plaintext steer with a committed image when the device advertises input-images', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { capabilities: { steer: true } });
    const mediaType = 'image/png';
    const blob = await uploadCiphertext(harness, device, Uint8Array.of(137, 80, 78, 71), { contentType: mediaType });
    const payload = { text: 'look', images: [{ blob, mediaType }] } as const;

    await deviceStores(harness, device).devices.recordCapabilities({ harnesses: TEST_HARNESSES, capabilities: ['agent-home-contract', 'input-images'] });
    const enqueued = await harness.cloud.steerTask(TENANT_A, task.taskId, payload);
    expect((await poll(harness, device, task.seq)).events).toEqual([enqueued.envelope]);
    expect(enqueued.envelope).toMatchObject({ type: 'task.steer', task_id: task.taskId, payload });
  });

  it('steerSealedTask delivers the sealed task.steer only to a device that advertised sealed-content-v2, and steerTask refuses sealed fields (#654)', async () => {
    const corpus = readFileSync(new URL('../../../../protocol/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8');
    const sealedSteer = corpus.trimEnd().split('\n').map((raw) => JSON.parse(raw) as { type: string; payload: TaskSteerSealedPayload })
      .find((line) => line.type === 'task.steer' && line.payload.sealed?.v === 2)!.payload;
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });

    await expect(harness.cloud.steerSealedTask(TENANT_A, task.taskId, sealedSteer)).rejects.toMatchObject({
      code: 'agent_capability_missing',
      message: expect.stringContaining('sealed-content-v2'),
    });
    expect((await poll(harness, device, task.seq)).events).toEqual([]);

    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: ['sealed-content-v2'] });
    // The plaintext lane never strips a sealed member or a steer id.
    const sealing = { scopeId: 'scope-golden-device-1', epoch: 2, categories: ['task-input'] };
    for (const payload of [{ ...sealedSteer, text: 'plaintext' }, { text: 'plaintext', steerId: sealedSteer.steerId }, { text: 'plaintext', sealing }]) {
      await expect(harness.cloud.steerTask(TENANT_A, task.taskId, payload as never)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    }
    await expect(harness.cloud.steerSealedTask(TENANT_A, task.taskId, { ...sealedSteer, text: 'plaintext' } as never), 'no plaintext next to the sealed member').rejects.toThrow();
    await expect(harness.cloud.steerSealedTask(TENANT_A, task.taskId, { ...sealedSteer, images: [] } as never), 'no plaintext images next to the sealed member')
      .rejects.toMatchObject({ name: 'ByokCloudError', code: 'coordination_input_invalid' });
    expect((await poll(harness, device, task.seq)).events).toEqual([]);
    await harness.cloud.steerSealedTask(TENANT_A, task.taskId, sealedSteer);
    const page = await poll(harness, device, task.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ type: 'task.steer', task_id: task.taskId, payload: sealedSteer });
  });

  it('steerSealedTask refuses a sealed steer by ciphertextRef to a blob that is not committed, and writes no mailbox row (#654)', async () => {
    const corpus = readFileSync(new URL('../../../../protocol/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8');
    const byReference = corpus.trimEnd().split('\n').map((raw) => JSON.parse(raw) as { type: string; payload: TaskSteerSealedPayload })
      .find((line) => line.type === 'task.steer' && line.payload.sealed?.v === 2 && 'ciphertextRef' in line.payload.sealed)!.payload;
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: ['sealed-content-v2'] });

    await expect(harness.cloud.steerSealedTask(TENANT_A, task.taskId, byReference)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('steerSealedTask is one steer per steerId: a reseal keeps the first ciphertext, other content is a conflict (#654 E3b)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: ['sealed-content-v2'] });
    const seal = (steerId: string, text: string) => sealSteer(device.deviceId, task.taskId, steerId, text);
    const steerId = randomUUID();
    const first = await seal(steerId, 'go left');
    const again = await seal(steerId, 'go left');
    expect(again.header.salt).not.toBe(first.header.salt);

    const enqueued = await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: inlineMember(first) });
    const retried = await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: inlineMember(again) });
    expect(retried).toEqual(enqueued);
    await expect(
      harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: inlineMember(await seal(steerId, 'go right')) }),
    ).rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect((await poll(harness, device, task.seq)).events.map((event) => event.payload))
      .toEqual([{ steerId, sealed: inlineMember(first) }]);

    const nextId = randomUUID();
    const next = inlineMember(await seal(nextId, 'go left'));
    await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId: nextId, sealed: next });
    expect((await poll(harness, device, task.seq)).events.map((event) => event.payload))
      .toEqual([{ steerId, sealed: inlineMember(first) }, { steerId: nextId, sealed: next }]);
  });

  it('steerSealedTask accepts a steer by ciphertextRef to a committed blob, and the task holds one reference to it (#654 E3b)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: ['sealed-content-v2'] });
    const steerId = randomUUID();
    const content = await sealSteer(device.deviceId, task.taskId, steerId, 'x'.repeat(BY_REFERENCE_TEXT_LENGTH));
    const ref = await uploadCiphertext(harness, device, content.ciphertext);

    await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: referenceMember(content, ref) });

    expect((await poll(harness, device, task.seq)).events.map((event) => event.payload))
      .toEqual([{ steerId, sealed: referenceMember(content, ref) }]);
    expect((await harness.core.objects.get(TENANT_A, ref.contentHash as ContentHash))?.refCount).toBe(1);
  });

  it('steerSealedTask holds no reference to the new blob of a by-reference retry or conflict (#654 E3b)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    await harness.stores.devices.recordCapabilities(TENANT_A, { deviceId: device.deviceId, harnesses: TEST_HARNESSES, capabilities: ['sealed-content-v2'] });
    const steerId = randomUUID();
    const byReference = async (text: string) => {
      const content = await sealSteer(device.deviceId, task.taskId, steerId, text);
      return referenceMember(content, await uploadCiphertext(harness, device, content.ciphertext));
    };
    const refCount = async (sealed: { ciphertextRef: { contentHash: string } }) =>
      (await harness.core.objects.get(TENANT_A, sealed.ciphertextRef.contentHash as ContentHash))?.refCount;
    const text = 'x'.repeat(BY_REFERENCE_TEXT_LENGTH);
    const first = await byReference(text);
    const again = await byReference(text);
    const other = await byReference('y'.repeat(BY_REFERENCE_TEXT_LENGTH));

    await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: first });
    await harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: again });
    await expect(harness.cloud.steerSealedTask(TENANT_A, task.taskId, { steerId, sealed: other })).rejects.toMatchObject({
      code: 'coordination_input_invalid',
    });

    expect((await poll(harness, device, task.seq)).events.map((event) => event.payload)).toEqual([{ steerId, sealed: first }]);
    expect([await refCount(first), await refCount(again), await refCount(other)]).toEqual([1, 0, 0]);
  });

  it('refuses a claim that reported steer: false, and allocates no mailbox row', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, {
      runtime: 'claude',
      capabilities: { steer: false },
    });

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('steer_unsupported_runtime');
    expect(error.executor).toEqual({ id: 'claude' });
    expect(error.status).toBe('running');

    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('refuses a claim that carried no capability block at all: unknown is not supported', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi' });

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('steer_unsupported_runtime');
    expect(error.executor).toEqual({ id: 'pi' });

    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('conn.hello advertising steer does not flip a claim that reported steer: false', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await helloAdvertisingSteer(harness, device);
    const task = await running(harness, device, {
      runtime: 'codex',
      capabilities: { steer: false },
    });

    // The connection layer recorded a hello whose runtime said `steer: true`...
    expect((await harness.stores.devices.get(TENANT_A, device.deviceId))?.capabilities).toEqual(['agent-home-contract']);
    // ...and the claim still decides.
    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('steer_unsupported_runtime');
    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('conn.hello advertising steer does not open the gate for a claim that carried nothing', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await helloAdvertisingSteer(harness, device);
    const task = await running(harness, device, { runtime: 'pi' });

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('steer_unsupported_runtime');
    // Nothing was harvested from the connection into the attempt, either.
    const attempt = await harness.cloud.readTaskAttempt(TENANT_A, task.taskId);
    expect(attempt?.claimedRuntimeCapabilities).toBeUndefined();
    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('refuses an unclaimed offer as task_not_running before the capability gate is reached', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await offered(harness, device);

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('task_not_running');
    expect(error.status).toBe('offered');
    expect(error.executor).toBeUndefined();

    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('refuses a claimed-but-not-started task as task_not_running even when the claim reported steer support', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await offered(harness, device);
    await claim(harness, device, task.taskId, { runtime: 'pi', capabilities: { steer: true } });

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('task_not_running');
    expect(error.status).toBe('claimed');

    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('reports a terminal task as task_terminal, ahead of the running and capability gates', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope(
          'task.complete',
          { agentRef: TEST_AGENT_REF, executor: { id: 'pi' }, summary: 'done', sessionRef: 'session-1' },
          { taskId: task.taskId },
        ),
      ).then((result) => result.outcome),
    ).toBe('accepted');

    const error = await steerRejection(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' }));
    expect(error.code).toBe('task_terminal');
    expect(error.status).toBe('complete');

    expect((await poll(harness, device, task.seq)).events).toEqual([]);
  });

  it('reports an unknown task as a task_not_found ByokCloudError, not a steer rejection', async () => {
    const harness = createHarness();
    await harness.pairDevice(TENANT_A);

    const caught = await harness.cloud.steerTask(TENANT_A, 'task-nope', { text: 'go left' }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isCloudError(caught, 'task_not_found')).toBe(true);
  });

  it('refuses a plaintext text over 65,536 UTF-8 bytes before a mailbox row exists (#1757 C1)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });

    await expect(harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'é'.repeat(32_769) }))
      .rejects.toMatchObject({ code: 'coordination_input_invalid' });
    expect((await poll(harness, device, task.seq)).events).toEqual([]);
    await harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'é'.repeat(32_768) });
    expect((await poll(harness, device, task.seq)).events).toHaveLength(1);
  });
});

describe('task.steer_refused (wire v7, #2009)', () => {
  const PI = { id: 'pi' } as const;
  const refusal = async (steerMessageId: string, reason: string, taskId: string) =>
    createEnvelope('task.steer_refused', { steerMessageId, reason }, { id: await steerRefusalEnvelopeId(steerMessageId), taskId });

  it('records the first refusal of a steer it sent, in any task state, and answers a replay duplicate', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    const steer = await harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' });
    expect(await handleInboundEnvelope(deviceStores(harness, device), device.deviceId, createEnvelope('task.complete',
      { agentRef: TEST_AGENT_REF, executor: PI, summary: 'done', sessionRef: 'session-1' }, { taskId: task.taskId })))
      .toEqual({ outcome: 'accepted' });

    const inbound = async (reason: string) => handleInboundEnvelope(deviceStores(harness, device), device.deviceId,
      await refusal(steer.envelope.id, reason, task.taskId));
    expect(await inbound('task_not_active')).toEqual({ outcome: 'accepted' });
    expect(await inbound('input_too_large')).toEqual({ outcome: 'duplicate' });

    const recorded = await harness.cloud.readSteerRefusal(TENANT_A, task.taskId, steer.envelope.id);
    expect(recorded).toMatchObject({ steerMessageId: steer.envelope.id, reason: 'task_not_active', deviceId: device.deviceId, revision: 1 });
    expect(await harness.cloud.listSteerRefusals(TENANT_A, { taskId: task.taskId, afterRevision: 0, limit: 10 })).toEqual([recorded]);
    expect((await harness.cloud.readTaskAttempt(TENANT_A, task.taskId))?.status).toBe('complete');
  });

  it('answers duplicate from the recorded refusal, not the bounded dedup ring, and commits once', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    const [evicted, unacked] = await Promise.all([1, 2].map(() => harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' })));
    let commits = 0;
    const observer = { onInboundCommitted() { commits += 1; } };
    const inbound = async (steerMessageId: string) => (await handleInboundEnvelope(deviceStores(harness, device), device.deviceId,
      await refusal(steerMessageId, 'steer_unsupported', task.taskId), undefined, undefined, observer)).outcome;

    // The ring forgot the first refusal's envelope.
    expect(await inbound(evicted!.envelope.id)).toBe('accepted');
    for (let index = 0; index < DEDUP_RING_CAPACITY; index += 1) {
      await harness.stores.dedup.checkAndRecordAgent(TENANT_A, device.deviceId, TEST_AGENT_REF, randomUUID());
    }
    expect(await inbound(evicted!.envelope.id)).toBe('duplicate');
    // The refusal committed and the dedup write never happened.
    await harness.stores.steerRefusals.record(TENANT_A,
      { taskId: task.taskId, steerMessageId: unacked!.envelope.id, reason: 'task_not_active', deviceId: device.deviceId });
    expect(await inbound(unacked!.envelope.id)).toBe('duplicate');

    expect(commits).toBe(1);
    expect((await harness.cloud.readSteerRefusal(TENANT_A, task.taskId, unacked!.envelope.id))?.reason).toBe('task_not_active');
  });

  it('rejects a refusal whose id is not derived from the steer, or that names no steer sent to this task', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await running(harness, device, { runtime: 'pi', capabilities: { steer: true } });
    const steer = await harness.cloud.steerTask(TENANT_A, task.taskId, { text: 'go left' });
    const wrongId = createEnvelope('task.steer_refused', { steerMessageId: steer.envelope.id, reason: 'steer_unsupported' }, { taskId: task.taskId });
    const unknownSteer = await refusal(randomUUID(), 'steer_unsupported', task.taskId);
    // The offer is a row on this device's stream, but not a task.steer.
    const notASteer = await refusal((await harness.cloud.readTaskOffer(TENANT_A, task.taskId))!.messageId, 'steer_unsupported', task.taskId);

    const response = await harness.json('/byok/messages', {
      method: 'POST',
      headers: { ...device.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [wrongId, unknownSteer, notASteer] }),
    });
    expect((response.body as MessagesSendResponse).outcomes).toEqual([
      { id: wrongId.id, outcome: 'rejected', reason: 'payload_invalid' },
      { id: unknownSteer.id, outcome: 'rejected', reason: 'not_permitted' },
      { id: notASteer.id, outcome: 'rejected', reason: 'not_permitted' },
    ]);
    expect(await harness.cloud.listSteerRefusals(TENANT_A, { taskId: task.taskId, afterRevision: 0, limit: 10 })).toEqual([]);
  });
});
