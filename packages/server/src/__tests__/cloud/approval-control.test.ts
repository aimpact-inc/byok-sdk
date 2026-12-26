/**
 * Host `approveTask` / `rejectTask` over ADR-0019 `HeadApproval`.
 *
 * Each attempt keeps one head approval row in `extension_rows`
 * (`area = 'approvals'`, `key = taskId`). Host decisions commit atomically with
 * the `task.approve` / `task.reject` mailbox message in one transaction;
 * refusals write nothing and allocate no mailbox row.
 */
import type { TenantId } from '@byok-sdk/core';
import { createEnvelope } from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';
import { isCloudError } from '../../../../cloud/src/errors';
import {
  StaleApprovalError,
  validateApprovalAwaitInput,
} from '../../../../cloud/src/head-approval';

const APPROVAL_SUMMARY_MAX_BYTES = 16 * 1024;
import { handleInboundEnvelope } from '../../../../cloud/src/inbound';
import { tenantStoresFor } from '../../../../cloud/src/tenant-stores';
import {
  PRODUCT_ID,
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

interface PausedTask {
  readonly taskId: string;
  readonly seq: number;
}

async function claimedTask(harness: CloudHarness, device: PairedDevice): Promise<PausedTask> {
  await grantAgentHome(harness, TENANT_A, device.deviceId);
  const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
    payload: offerPayload('needs a human'),
  });
  expect((await poll(harness, device, 0)).events.map((event) => event.type)).toEqual(['task.offer']);
  const stores = deviceStores(harness, device);
  expect(
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
    ).then((result) => result.outcome),
  ).toBe('accepted');
  expect(
    await handleInboundEnvelope(
      stores,
      device.deviceId,
      createEnvelope('task.started', {}, { taskId: offer.taskId }),
    ).then((result) => result.outcome),
  ).toBe('accepted');
  return { taskId: offer.taskId, seq: offer.seq };
}

async function awaitApproval(
  harness: CloudHarness,
  device: PairedDevice,
  taskId: string,
  approvalId: string,
  summary = 'delete production',
): Promise<void> {
  expect(
    await handleInboundEnvelope(
      deviceStores(harness, device),
      device.deviceId,
      createEnvelope('task.await_approval', { summary, approvalId }, { taskId }),
    ).then((result) => result.outcome),
  ).toBe('accepted');
}

async function approvalResolved(
  harness: CloudHarness,
  device: PairedDevice,
  taskId: string,
  approvalId: string,
  decision: 'approve' | 'reject' = 'approve',
): Promise<void> {
  expect(
    await handleInboundEnvelope(
      deviceStores(harness, device),
      device.deviceId,
      createEnvelope(
        'task.approval_resolved',
        { approvalId, decision, resolvedBy: 'local', at: new Date().toISOString() },
        { taskId },
      ),
    ).then((result) => result.outcome),
  ).toBe('accepted');
}

async function paused(harness: CloudHarness, device: PairedDevice, approvalId: string) {
  const task = await claimedTask(harness, device);
  await awaitApproval(harness, device, task.taskId, approvalId);
  return task;
}

describe('approveTask (ADR-0019 HeadApproval)', () => {
  it('enqueues exactly one task.approve to the claiming device, targeting the pending approval', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    const enqueued = await harness.cloud.approveTask(TENANT_A, task.taskId);

    expect(enqueued?.envelope.type).toBe('task.approve');
    expect(enqueued?.seq).toBeGreaterThan(task.seq);
    const page = await poll(harness, device, task.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      type: 'task.approve',
      task_id: task.taskId,
      payload: { approvalId: 'approval-a' },
    });
  });

  it('carries a caller-supplied approvalId when it matches the pending one', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    await harness.cloud.approveTask(TENANT_A, task.taskId, { approvalId: 'approval-a' });

    const page = await poll(harness, device, task.seq);
    expect(page.events.map((event) => event.type)).toEqual(['task.approve']);
    expect(page.events[0]?.payload).toMatchObject({ approvalId: 'approval-a' });
  });

  it('refuses a concurrent second await_approval while one is waiting, and rejects a stale approvalId on the next cycle', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    // ADR-0019: only one head approval may wait at a time.
    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope('task.await_approval', { summary: 'concurrent', approvalId: 'approval-b' }, { taskId: task.taskId }),
      ),
    ).toEqual({ outcome: 'rejected', reason: 'approval_state_conflict' });

    // Resolve cycle 1 locally, then open cycle 2.
    await approvalResolved(harness, device, task.taskId, 'approval-a');
    await awaitApproval(harness, device, task.taskId, 'approval-b', 'delete staging');

    const caught = await harness.cloud
      .approveTask(TENANT_A, task.taskId, { approvalId: 'approval-a' })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(StaleApprovalError);
    const stale = caught as StaleApprovalError;
    expect(stale.taskId).toBe(task.taskId);
    expect(stale.requestedApprovalId).toBe('approval-a');
    expect(stale.currentApprovalId).toBe('approval-b');
    expect((await poll(harness, device, task.seq)).events).toHaveLength(0);
  });
});

describe('the gates that refuse before any mailbox row exists', () => {
  it('refuses a task with no pending approval', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await claimedTask(harness, device);

    const caught = await harness.cloud
      .approveTask(TENANT_A, task.taskId)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(isCloudError(caught, 'task_not_awaiting_approval')).toBe(true);
    expect((await poll(harness, device, task.seq)).events).toHaveLength(0);
  });

  it('refuses a task this tenant never offered', async () => {
    const harness = createHarness();
    await harness.pairDevice(TENANT_A);

    const caught = await harness.cloud
      .approveTask(TENANT_A, 'task_does-not-exist')
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(isCloudError(caught, 'task_not_found')).toBe(true);
  });

  it('refuses an unclaimed task and a claimed-but-not-started task', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('never claimed'),
    });
    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope('task.await_approval', { summary: 'delete production', approvalId: 'approval-a' }, { taskId: offer.taskId }),
      ),
    ).toMatchObject({ outcome: 'rejected', reason: 'task_not_claimed' });

    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: offer.taskId }),
      ).then((result) => result.outcome),
    ).toBe('accepted');

    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope('task.await_approval', { summary: 'not running yet', approvalId: 'approval-a' }, { taskId: offer.taskId }),
      ),
    ).toEqual({ outcome: 'rejected', reason: 'task_not_running' });

    const caught = await harness.cloud
      .approveTask(TENANT_A, offer.taskId)
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(isCloudError(caught, 'task_not_awaiting_approval')).toBe(true);
  });

  it('atomically closes head approval when a task reaches a terminal', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');
    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope(
          'task.complete',
          { summary: 'did it anyway', sessionRef: 'resolved-locally', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } },
          { taskId: task.taskId },
        ),
      ).then((result) => result.outcome),
    ).toBe('accepted');

    expect(await harness.cloud.readApproval(TENANT_A, task.taskId)).toMatchObject({ head: { state: 'closed' } });
    const caught = await harness.cloud
      .approveTask(TENANT_A, task.taskId)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(isCloudError(caught, 'task_not_awaiting_approval')).toBe(true);
    expect((await poll(harness, device, task.seq)).events).toHaveLength(0);
  });
});

describe('Host decision and device local resolution convergence (ADR-0019)', () => {
  it('replays a matching host decision after local resolution without enqueueing duplicate mail, and refuses conflict', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    // Cycle 1: Host decides first, device echoes local resolution with matching
    // polarity -> host replay returns the same message without enqueueing again.
    const first = await harness.cloud.approveTask(TENANT_A, task.taskId, { approvalId: 'approval-a' });
    expect(first).toBeDefined();
    await approvalResolved(harness, device, task.taskId, 'approval-a', 'approve');
    await expect(harness.cloud.approveTask(TENANT_A, task.taskId, { approvalId: 'approval-a' })).resolves.toEqual(first);
    await expect(harness.cloud.rejectTask(TENANT_A, task.taskId, { approvalId: 'approval-a' }))
      .rejects.toMatchObject({ code: 'coordination_input_invalid' });

    // Cycle 2: A fresh request re-opens the head slot; old id is now stale.
    await awaitApproval(harness, device, task.taskId, 'approval-b', 'and now this');
    const afterNewRequest = await harness.cloud
      .approveTask(TENANT_A, task.taskId, { approvalId: 'approval-a' })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(afterNewRequest).toBeInstanceOf(StaleApprovalError);
    expect((afterNewRequest as StaleApprovalError).currentApprovalId).toBe('approval-b');

    // Device resolves cycle 2 locally first -> matching host decision returns undefined (no mail).
    await approvalResolved(harness, device, task.taskId, 'approval-b', 'reject');
    await expect(harness.cloud.rejectTask(TENANT_A, task.taskId, { approvalId: 'approval-b', reason: 'no' })).resolves.toBeUndefined();
    await expect(harness.cloud.approveTask(TENANT_A, task.taskId, { approvalId: 'approval-b' }))
      .rejects.toMatchObject({ code: 'coordination_input_invalid' });

    // Exactly one enqueue across both cycles: the cycle 1 approve.
    const page = await poll(harness, device, task.seq);
    expect(page.events.map((event) => event.type)).toEqual(['task.approve']);
  });

  it('rejects a local resolution naming an older approval while a new one is waiting', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');
    await approvalResolved(harness, device, task.taskId, 'approval-a', 'approve');
    await awaitApproval(harness, device, task.taskId, 'approval-b', 'delete staging');

    expect(
      await handleInboundEnvelope(
        deviceStores(harness, device),
        device.deviceId,
        createEnvelope(
          'task.approval_resolved',
          { approvalId: 'approval-a', decision: 'approve', resolvedBy: 'local', at: new Date().toISOString() },
          { taskId: task.taskId },
        ),
      ),
    ).toEqual({ outcome: 'rejected', reason: 'approval_state_conflict' });

    await harness.cloud.approveTask(TENANT_A, task.taskId);
    const page = await poll(harness, device, task.seq);
    expect(page.events[0]?.payload).toMatchObject({ approvalId: 'approval-b' });
  });
});

describe('rejectTask (ADR-0019 HeadApproval)', () => {
  it('mirrors approveTask with task.reject and carries the reason verbatim', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    const enqueued = await harness.cloud.rejectTask(TENANT_A, task.taskId, {
      approvalId: 'approval-a',
      reason: 'not on a Friday',
    });

    expect(enqueued?.envelope.type).toBe('task.reject');
    const page = await poll(harness, device, task.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      type: 'task.reject',
      task_id: task.taskId,
      payload: { approvalId: 'approval-a', reason: 'not on a Friday' },
    });
  });

  it('leaves the reason absent on the wire when the caller supplies none', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    await harness.cloud.rejectTask(TENANT_A, task.taskId);

    const page = await poll(harness, device, task.seq);
    expect(page.events[0]?.payload).toEqual({ approvalId: 'approval-a' });
  });

  it('replays an identical host decision idempotently and refuses a conflicting reason or opposite polarity', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-reason');

    const first = await harness.cloud.rejectTask(TENANT_A, task.taskId, {
      approvalId: 'approval-reason',
      reason: 'first reason',
    });
    const replay = await harness.cloud.rejectTask(TENANT_A, task.taskId, {
      approvalId: 'approval-reason',
      reason: 'first reason',
    });
    expect(replay?.seq).toBe(first?.seq);
    expect(replay?.envelope.id).toBe(first?.envelope.id);

    await expect(
      harness.cloud.rejectTask(TENANT_A, task.taskId, {
        approvalId: 'approval-reason',
        reason: 'second reason',
      }),
    ).rejects.toMatchObject({ code: 'coordination_input_invalid' });

    await expect(
      harness.cloud.approveTask(TENANT_A, task.taskId, { approvalId: 'approval-reason' }),
    ).rejects.toMatchObject({ code: 'coordination_input_invalid' });

    const page = await poll(harness, device, task.seq);
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({
      type: 'task.reject',
      task_id: task.taskId,
      payload: { approvalId: 'approval-reason', reason: 'first reason' },
    });
  });

  it('refuses a task with no pending approval', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await claimedTask(harness, device);

    const caught = await harness.cloud
      .rejectTask(TENANT_A, task.taskId, { reason: 'nope' })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(isCloudError(caught, 'task_not_awaiting_approval')).toBe(true);
    expect((await poll(harness, device, task.seq)).events).toHaveLength(0);
  });
});

describe('tenant closure & summary validation', () => {
  it('does not resolve another tenant approval by task id', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const task = await paused(harness, device, 'approval-a');

    const caught = await harness.cloud
      .approveTask(TENANT_B, task.taskId)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(isCloudError(caught, 'task_not_found')).toBe(true);
    expect((await poll(harness, device, task.seq)).events).toHaveLength(0);
  });

  it('refuses an approval summary past its UTF-8 byte bound', () => {
    expect(() =>
      validateApprovalAwaitInput({
        taskId: 'task',
        sourceEnvelopeId: 'env-1',
        approvalId: 'a',
        summary: 'x'.repeat(APPROVAL_SUMMARY_MAX_BYTES),
      }),
    ).not.toThrow();
    expect(() =>
      validateApprovalAwaitInput({
        taskId: 'task',
        sourceEnvelopeId: 'env-1',
        approvalId: 'a',
        summary: 'x'.repeat(APPROVAL_SUMMARY_MAX_BYTES + 1),
      }),
    ).toThrow(expect.objectContaining({ code: 'coordination_input_invalid' }));
  });
});
