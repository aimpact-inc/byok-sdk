import type { TenantId } from '@byok-sdk/kernel';
import { createEnvelope, decodeEnvelope } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import { ackAndCollectMailbox } from '../../../../conformance/src/cloud/harness';
import { handleInboundEnvelope } from '../../inbound';
import { tenantStoresFor } from '@byok-sdk/store';
import {
  TENANT_A,
  TENANT_B,
  TEST_AGENT_REF,
  createHarness,
  decodeEventsPage,
  grantAgentHome,
  offerPayload,
  type CloudHarness,
  type DecodedEventsPage,
  type PairedDevice,
} from './support/harness';

function devicePrincipal(tenant: TenantId, deviceId: string) {
  return { kind: 'device', tenantId: tenant, productId: 'test-product', deviceId } as const;
}

async function poll(
  harness: CloudHarness,
  device: PairedDevice,
  cursor = 0,
): Promise<DecodedEventsPage> {
  const response = await harness.request(`/byok/events?cursor=${cursor}`, {
    headers: device.authorization,
  });
  expect(response.status).toBe(200);
  return decodeEventsPage(await response.json());
}

describe('host task cancellation', () => {
  it('cancels before lease and never redelivers the original offer to an offline device', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('must never start'),
    });

    const cancelled = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'operator stopped it');

    expect(cancelled).toMatchObject({
      taskId: offer.taskId,
      status: 'cancel_requested',
      cancellation: { reason: 'operator stopped it' },
    });
    expect(cancelled.cancellation?.requestedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const page = await poll(harness, device);
    expect(page.events.map((event) => event.type)).toEqual(['task.cancel']);
    expect(page.events[0]).toMatchObject({
      task_id: offer.taskId,
      payload: { reason: 'operator stopped it' },
    });
  });

  it('marks leased work cancel_requested and durably delivers the existing task.cancel command', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('already running'),
    });
    const delivered = await poll(harness, device);
    expect(delivered.cursor).toBe(offer.seq);
    const stores = tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome);
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.started', {}, { taskId: offer.taskId }),
    ).then((result) => result.outcome);

    // Claimed work is out of reach of a conditional cancel; the single task.cancel below is the forced one's.
    const spared = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'only if idle', { ifUnclaimed: true });
    expect(spared.status).toBe('running');
    expect(spared.cancellation).toBeUndefined();

    const cancellation = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'stop runtime');
    expect(cancellation.status).toBe('cancel_requested');

    const page = await poll(harness, device, offer.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.type).toBe('task.cancel');
    expect(page.events[0]?.seq).toBeGreaterThan(offer.seq);

    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.cancelled', { reason: 'stop runtime', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome);
    await expect(harness.cloud.readTaskAttempt(TENANT_A, offer.taskId)).resolves.toMatchObject({
      status: 'cancelled',
      cancellation: { reason: 'stop runtime' },
    });
    await expect(harness.cloud.readTaskResult(TENANT_A, offer.taskId)).resolves.toMatchObject({
      state: 'cancelled',
      reason: 'stop runtime',
    });
  });

  it('keeps a success accepted before a late host cancellation as the terminal outcome', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('already succeeded'),
    });
    const stores = tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await harness.cloud.createBoardItem(TENANT_A, {
      itemId: offer.taskId,
      channel: 'support',
      title: 'Already succeeded',
      status: 'in_progress',
    });

    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome);
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.started', {}, { taskId: offer.taskId }),
    ).then((result) => result.outcome);
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope(
        'task.complete',
        { summary: 'success won', sessionRef: 'successful-session', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } },
        { taskId: offer.taskId },
      ),
    ).then((result) => result.outcome);

    await expect(harness.cloud.cancelTask(TENANT_A, offer.taskId, 'too late')).rejects.toMatchObject({
      code: 'task_already_settled',
    });
    const afterLateCancel = await harness.cloud.readTaskAttempt(TENANT_A, offer.taskId);
    expect(afterLateCancel).toMatchObject({ taskId: offer.taskId, status: 'complete' });
    expect(afterLateCancel?.cancellation).toBeUndefined();
    await expect(harness.cloud.readTaskResult(TENANT_A, offer.taskId)).resolves.toMatchObject({
      state: 'complete',
      summary: 'success won',
      sessionRef: 'successful-session',
    });
    await expect(harness.core.board.list(TENANT_A, {})).resolves.toMatchObject({
      items: [{ itemId: offer.taskId, status: 'in_review' }],
    });

    const mailbox = await harness.core.mailbox.readAfter(TENANT_A, {
      deviceId: device.deviceId,
      afterSeq: 0,
    });
    expect(mailbox.messages.map((row) => decodeEnvelope(row.body).type)).toEqual(['task.offer']);
  });

  it('keeps accepted cancellation ahead of a racing success receipt and creates no review side effect', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('race success'),
    });
    const stores = tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome);
    const cancellation = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'cancel wins');

    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope(
        'task.complete',
        { summary: 'late success', sessionRef: 'late-session', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } },
        { taskId: offer.taskId },
      ),
    ).then((result) => result.outcome);

    const raw = await harness.cloud.readTerminalReceipt(TENANT_A, offer.taskId);
    expect(raw && decodeEnvelope(raw.body).type).toBe('task.complete');
    await expect(harness.cloud.readTaskResult(TENANT_A, offer.taskId)).resolves.toMatchObject({
      state: 'cancelled',
      reason: 'cancel wins',
      recordedAt: cancellation.cancellation?.requestedAt,
    });
    await expect(harness.core.board.list(TENANT_A, {})).resolves.toMatchObject({ items: [] });
  });

  it('does not project a racing success when cancellation lands between its read and status CAS', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('interleaved success'),
    });
    const stores = tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await harness.cloud.createBoardItem(TENANT_A, {
      itemId: offer.taskId,
      channel: 'support',
      title: 'Interleaved success',
      status: 'in_progress',
    });
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome);

    let releaseStatusMutation!: () => void;
    const statusMutationHeld = new Promise<void>((resolve) => {
      releaseStatusMutation = resolve;
    });
    let statusMutationEntered!: () => void;
    const statusMutationStarted = new Promise<void>((resolve) => {
      statusMutationEntered = resolve;
    });
    const raceStores = {
      ...stores,
      tasks: {
        ...stores.tasks,
        settleAttempt: async (input: Parameters<typeof stores.tasks.settleAttempt>[0]) => {
          // Pause immediately before the attempt's single-tx read-decide-write.
          // Cancellation now lands before the settle command is allowed to run.
          statusMutationEntered();
          await statusMutationHeld;
          return stores.tasks.settleAttempt(input);
        },
      },
    };

    const terminal = handleInboundEnvelope(
      raceStores,
      device.deviceId,
      createEnvelope(
        'task.complete',
        { summary: 'late success', sessionRef: 'late-session', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } },
        { taskId: offer.taskId },
      ),
    ).then((result) => result.outcome);
    await statusMutationStarted;

    const cancellation = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'cancel wins the CAS');
    expect(cancellation.status).toBe('cancel_requested');
    releaseStatusMutation();
    await expect(terminal).resolves.toBe('accepted');

    await expect(harness.cloud.readTaskAttempt(TENANT_A, offer.taskId)).resolves.toMatchObject({
      status: 'cancelled',
      cancellation: { reason: 'cancel wins the CAS' },
    });
    await expect(harness.cloud.readTaskResult(TENANT_A, offer.taskId)).resolves.toMatchObject({
      state: 'cancelled',
      reason: 'cancel wins the CAS',
    });
    await expect(harness.core.board.list(TENANT_A, {})).resolves.toMatchObject({
      items: [{ itemId: offer.taskId, status: 'in_progress' }],
    });
  });

  it('is idempotent and retains the first cancellation reason and one cancel delivery', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload(),
    });

    const first = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'first reason');
    const second = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'different retry reason');

    expect(second).toEqual(first);
    const mailbox = await harness.core.mailbox.readAfter(TENANT_A, {
      deviceId: device.deviceId,
      afterSeq: 0,
    });
    expect(mailbox.messages.map((row) => decodeEnvelope(row.body).type)).toEqual([
      'task.offer',
      'task.cancel',
    ]);
  });

  // #1116: a claimed task stays cancel_requested after its acked task.cancel
  // row is collected; a repeat cancelTask returns the attempt and enqueues nothing.
  it('returns the attempt for a repeat cancel after the claimed delivery row is retired', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('stuck runtime'),
    });
    const stores = tenantStoresFor(devicePrincipal(TENANT_A, device.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await expect(handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome)).resolves.toBe('accepted');
    const first = await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'stuck runtime');
    expect(first.status).toBe('cancel_requested');
    await ackAndCollectMailbox(harness.core.mailbox, TENANT_A, device.deviceId);
    await expect(harness.core.mailbox.readUsage(TENANT_A)).resolves.toEqual({ bytes: 0n });

    await expect(harness.cloud.cancelTask(TENANT_A, offer.taskId, 'ignored retry')).resolves.toEqual(first);
    const mailbox = await harness.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0 });
    expect(mailbox.messages).toEqual([]);
    await expect(harness.core.mailbox.readUsage(TENANT_A)).resolves.toEqual({ bytes: 0n });
  });

  it('coalesces truly concurrent duplicate cancellations into one tombstone and one delivery', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('cancel concurrently'),
    });
    const reasons = Array.from({ length: 32 }, (_, index) => `concurrent-reason-${index}`);

    // Start every host call before awaiting any result. The cancellation
    // port must admit one of them, rather than merely making sequential
    // retries idempotent.
    const cancellations = await Promise.all(
      reasons.map((reason) => harness.cloud.cancelTask(TENANT_A, offer.taskId, reason)),
    );

    expect(new Set(cancellations.map((cancellation) => JSON.stringify(cancellation)))).toHaveLength(1);
    expect(cancellations[0]).toMatchObject({
      taskId: offer.taskId,
      status: 'cancel_requested',
      cancellation: { reason: expect.stringMatching(/^concurrent-reason-\d+$/) },
    });
    const mailbox = await harness.core.mailbox.readAfter(TENANT_A, {
      deviceId: device.deviceId,
      afterSeq: 0,
    });
    expect(mailbox.messages.map((row) => decodeEnvelope(row.body).type)).toEqual([
      'task.offer',
      'task.cancel',
    ]);
  });

  it('does not coalesce a conditional cancel with an unconditional one of a task whose id extends it', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const first = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { taskId: 'yield', payload: offerPayload('first') });
    const second = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      taskId: 'yield:ifUnclaimed', payload: offerPayload('second'),
    });
    const [conditional, unconditional] = await Promise.all([
      harness.cloud.cancelTask(TENANT_A, first.taskId, 'idle', { ifUnclaimed: true }),
      harness.cloud.cancelTask(TENANT_A, second.taskId, 'forced'),
    ]);
    expect(conditional).toMatchObject({ taskId: first.taskId, status: 'cancel_requested', cancellation: { reason: 'idle' } });
    expect(unconditional).toMatchObject({ taskId: second.taskId, status: 'cancel_requested', cancellation: { reason: 'forced' } });
  });

  it('refuses a task id with a NUL byte before it stores a task', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const taskId = 'yield\u0000ifUnclaimed';
    await expect(harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { taskId, payload: offerPayload() }))
      .rejects.toMatchObject({ code: 'id_invalid' });
    await expect(harness.cloud.readTaskAttempt(TENANT_A, taskId)).resolves.toBeUndefined();
  });

  it('fails closed for unknown and cross-tenant task ids without changing the real task', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload(),
    });

    await expect(harness.cloud.cancelTask(TENANT_B, offer.taskId, 'guess')).rejects.toMatchObject({
      code: 'task_not_found',
    });
    await expect(harness.cloud.cancelTask(TENANT_A, 'missing-task', 'guess')).rejects.toMatchObject({
      code: 'task_not_found',
    });
    await expect(harness.cloud.readTaskAttempt(TENANT_A, offer.taskId)).resolves.toMatchObject({
      status: 'offered',
    });
  });
});
