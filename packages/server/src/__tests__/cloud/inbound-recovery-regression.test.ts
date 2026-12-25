/**
 * Fault-injected recovery guards for inbound lifecycle envelopes.
 *
 * The transport marker is deliberately made fallible AFTER each authoritative
 * write. A retry of the same envelope must finish the remaining work and only
 * then become a duplicate; it must never be stranded behind an early dedup
 * marker.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMutableClock, type TenantId } from '@byok-sdk/core';
import { createEnvelope, encodeEnvelope, PROTOCOL_VERSION, type Envelope } from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';
import { handleInboundEnvelope, terminalReceiptKey } from '../../../../cloud/src/inbound';
import { createWebCrypto } from '../../../../cloud/src/auth/web-crypto';
import { attemptReportFromEnvelopeJson } from '../../../../cloud/src/terminal-result';
import { isCloudError } from '../../../../cloud/src/errors';
import { tenantStoresFor, type TenantStores } from '../../../../cloud/src/tenant-stores';
import { createSqliteEmbeddedStores } from '../../stores/sqlite/index';
import { openSqliteByokCloud } from './support/open-sqlite-cloud';
import { TENANT_A, TEST_AGENT_REF, createHarness, grantAgentHome, offerPayload, TEST_HARNESSES } from './support/harness';

function devicePrincipal(tenant: TenantId, deviceId: string) {
  return { kind: 'device', tenantId: tenant, productId: 'test-product', deviceId } as const;
}

function storesFor(harness: ReturnType<typeof createHarness>, deviceId: string): TenantStores {
  return tenantStoresFor(devicePrincipal(TENANT_A, deviceId), {
    core: harness.core,
    cloud: harness.stores,
    mailboxWake: harness.mailboxWake,
  });
}

const EXECUTOR = { id: 'pi' } as const;

function claim(taskId: string, deviceId: string): Envelope {
  return createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
}

function complete(taskId: string): Envelope {
  return createEnvelope('task.complete', { summary: 'completed', sessionRef: 'session-recovery', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
}

async function offeredTask() {
  const harness = createHarness();
  const device = await harness.pairDevice(TENANT_A);
  const stores = storesFor(harness, device.deviceId);
  await grantAgentHome(harness, TENANT_A, device.deviceId);
  const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
  return { harness, device, stores, taskId: offer.taskId };
}

describe('inbound lifecycle recovery', () => {
  it('does not complete conn.hello dedup before its capability snapshot converges', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const stores = storesFor(harness, device.deviceId);
    const envelope = createEnvelope('conn.hello', {
      deviceId: device.deviceId,
      productId: 'test-product',
      clientVersion: '0.0.0-test',
      protocolVersions: [PROTOCOL_VERSION],
      harnesses: [],
      capabilities: ['recovered-capability'],
    });
    let fault = true;
    const recoveryStores: TenantStores = {
      ...stores,
      devices: {
        ...stores.devices,
        recordCapabilities: async (input) => {
          if (fault) {
            fault = false;
            throw new Error('fault before capability snapshot');
          }
          return stores.devices.recordCapabilities(input);
        },
      },
    };

    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).rejects.toThrow(
      'fault before capability snapshot',
    );
    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('accepted');
    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('duplicate');
    expect((await stores.devices.get(device.deviceId))?.capabilities).toEqual(['recovered-capability']);
  });

  it('completes a claim after its authoritative write succeeds but the delivery faults, then observes only the completed commit', async () => {
    const { harness, device, stores, taskId } = await offeredTask();
    const envelope = claim(taskId, device.deviceId);
    let fault = true;
    const recoveryStores: TenantStores = {
      ...stores,
      tasks: {
        ...stores.tasks,
        applyCommand: async (input) => {
          const applied = await stores.tasks.applyCommand(input);
          if (input.type === 'claim' && fault) {
            fault = false;
            throw new Error('fault after claim');
          }
          return applied;
        },
      },
    };
    const observed: string[] = [];
    const observer = { onInboundCommitted: ({ envelope: committed }: { readonly envelope: Envelope }) => observed.push(committed.id) };

    await expect(
      handleInboundEnvelope(recoveryStores, device.deviceId, envelope, undefined, undefined, observer).then((result) => result.outcome),
    ).rejects.toThrow('fault after claim');
    expect(observed).toEqual([]);

    await expect(
      handleInboundEnvelope(recoveryStores, device.deviceId, envelope, undefined, undefined, observer).then((result) => result.outcome),
    ).resolves.toBe('accepted');
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('claimed');
    expect(observed).toEqual([envelope.id]);
    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('duplicate');
  });

  it('replays a status write, activity batch, and approval observation after their post-write faults', async () => {
    const { harness, device, stores, taskId } = await offeredTask();
    await handleInboundEnvelope(stores, device.deviceId, claim(taskId, device.deviceId)).then((result) => result.outcome);
    const started = createEnvelope('task.started', {}, { taskId });
    const progress = createEnvelope(
      'task.progress',
      { seq: 1, events: [{ type: 'progress', text: 'recover me' }] },
      { taskId },
    );
    const approval = createEnvelope(
      'task.await_approval',
      { approvalId: 'approval-recovery', summary: 'continue?' },
      { taskId },
    );
    const faults = { status: true, activity: true, approval: true };
    const recoveryStores: TenantStores = {
      ...stores,
      tasks: {
        ...stores.tasks,
        applyCommand: async (input) => {
          const applied = await stores.tasks.applyCommand(input);
          if (input.type === 'start' && faults.status) {
            faults.status = false;
            throw new Error('fault after status');
          }
          return applied;
        },
      },
      activity: {
        ...stores.activity,
        append: async (input) => {
          const tail = await stores.activity.append(input);
          if (faults.activity) {
            faults.activity = false;
            throw new Error('fault after activity');
          }
          return tail;
        },
      },
      approvals: {
        ...stores.approvals,
        append: async (input) => {
          const tail = await stores.approvals.append(input);
          if (faults.approval) {
            faults.approval = false;
            throw new Error('fault after approval');
          }
          return tail;
        },
      },
    };

    for (const [envelope, fault] of [
      [started, 'fault after status'],
      [progress, 'fault after activity'],
      [approval, 'fault after approval'],
    ] as const) {
      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).rejects.toThrow(fault);
      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('accepted');
      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('duplicate');
    }
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('running');
    expect((await harness.cloud.readActivity(TENANT_A, taskId))?.entries).toHaveLength(1);
    expect((await harness.cloud.readApprovalTimeline(TENANT_A, taskId))?.entries).toHaveLength(1);
  });

  it('replays an already-terminalized agent message without invoking its consumer again', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const stores = storesFor(harness, device.deviceId);
    const agentRef = { agentId: 'recovery-agent', profileRevision: 'recovery-profile' } as const;
    await stores.devices.recordCapabilities({
      harnesses: TEST_HARNESSES,
      capabilities: [
        'agent-home-contract',
        'agent-egress-policy',
        'agent-egress-reliable-ack',
        'agent-message-egress',
        'terminal-projection-selection',
      ],
    });
    const offered = await harness.cloud.enqueueAgentEgressOffer(TENANT_A, device.deviceId, {
      taskId: 'task-agent-message-recovery',
      payload: {
        instruction: 'send one message',
        agentRef,
        session: { mode: 'resume', sessionRef: 'recovery-session' },
        target: { lane: 'auto' },
        egressPolicy: {
          policyRevision: 'recovery-policy',
          activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
          reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
          transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
        },
        messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 100 },
        terminalProjection: { mode: 'none' },
      },
      agentMessageContext: { destinationBinding: 'recovery/conversation' },
    });
    const envelope = createEnvelope('agent.message.publish', {
      agentRef,
      sessionRef: 'recovery-session',
      contract: 'example.chat.v1',
      messageId: '10000000-0000-4000-8000-000000001138',
      cursor: 1,
      contentType: 'text/markdown',
      body: 'recover',
      contentHash: 'sha256:ec3915f542e0f8cb6c1832fbb0389a011fe48b6a82e37f7940e274bf23020776',
      byteCount: 7,
    }, { taskId: offered.taskId });
    let fault = true;
    let consumed = 0;
    const recoveryStores: TenantStores = {
      ...stores,
      tasks: {
        ...stores.tasks,
        finalizeAgentMessage: async (input) => {
          const admission = await stores.tasks.finalizeAgentMessage(input);
          if (fault) {
            fault = false;
            throw new Error('fault after agent message terminal');
          }
          return admission;
        },
      },
    };
    const consume = async () => {
      consumed += 1;
      return { outcome: 'accepted' as const };
    };

    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope, undefined, { consume }).then((result) => result.outcome)).rejects.toThrow(
      'fault after agent message terminal',
    );
    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope, undefined, { consume }).then((result) => result.outcome)).resolves.toBe('accepted');
    expect(consumed).toBe(1);
    await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope, undefined, { consume }).then((result) => result.outcome)).resolves.toBe('duplicate');
  });

  it('keeps two exact AgentRefs on one device isolated by their task attempts and terminal receipts', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const stores = storesFor(harness, device.deviceId);
    const first = { taskId: 'task-placement-first', agentRef: { agentId: 'agent-first', profileRevision: 'profile-first' } } as const;
    const second = { taskId: 'task-placement-second', agentRef: { agentId: 'agent-second', profileRevision: 'profile-second' } } as const;
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    for (const { taskId, agentRef } of [first, second]) {
      await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { taskId, payload: { ...offerPayload(), agentRef } });
    }
    for (const { taskId, agentRef } of [first, second]) {
      const claimed = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef, executor: EXECUTOR }, { taskId });
      await expect(handleInboundEnvelope(stores, device.deviceId, claimed).then((result) => result.outcome)).resolves.toBe('accepted');
    }

    const crossAgentTerminal = createEnvelope(
      'task.fail',
      { reason: 'wrong Agent must not write this task', agentRef: second.agentRef, executor: EXECUTOR },
      { taskId: first.taskId, id: '10000000-0000-4000-8000-000000001139' },
    );
    await expect(handleInboundEnvelope(stores, device.deviceId, crossAgentTerminal).then((result) => result.outcome)).resolves.toBe('rejected');

    const terminals = [first, second].map(({ taskId, agentRef }, index) =>
      createEnvelope(
        'task.complete',
        { summary: `completed by ${agentRef.agentId}`, sessionRef: `session-${agentRef.agentId}`, agentRef, executor: EXECUTOR },
        { taskId, id: `10000000-0000-4000-8000-00000000114${index}` },
      ),
    );
    await expect(handleInboundEnvelope(stores, device.deviceId, terminals[0]!).then((result) => result.outcome)).resolves.toBe('accepted');
    await expect(handleInboundEnvelope(stores, device.deviceId, terminals[0]!).then((result) => result.outcome)).resolves.toBe('duplicate');
    await expect(handleInboundEnvelope(stores, device.deviceId, terminals[1]!).then((result) => result.outcome)).resolves.toBe('accepted');

    await expect(harness.cloud.readTaskAttempt(TENANT_A, first.taskId)).resolves.toMatchObject({
      deviceId: device.deviceId,
      agentRef: first.agentRef,
      status: 'complete',
    });
    await expect(harness.cloud.readTaskAttempt(TENANT_A, second.taskId)).resolves.toMatchObject({
      deviceId: device.deviceId,
      agentRef: second.agentRef,
      status: 'complete',
    });
    await expect(harness.cloud.readTerminalReceipt(TENANT_A, first.taskId)).resolves.toMatchObject({
      key: terminalReceiptKey(first.taskId),
    });
    await expect(harness.cloud.readTerminalReceipt(TENANT_A, second.taskId)).resolves.toMatchObject({
      key: terminalReceiptKey(second.taskId),
    });
  });

  it.each(['attempt', 'board'] as const)(
    'resumes the winning terminal receipt through the %s projection fault',
    async (faultPoint) => {
      const { harness, device, stores, taskId } = await offeredTask();
      await harness.cloud.createBoardItem(TENANT_A, {
        itemId: taskId,
        channel: 'recovery',
        title: 'Terminal recovery',
        status: 'in_progress',
      });
      await handleInboundEnvelope(stores, device.deviceId, claim(taskId, device.deviceId)).then((result) => result.outcome);
      let fault = true;
      const recoveryStores: TenantStores = {
        ...stores,
        tasks: {
          ...stores.tasks,
          settleAttempt: async (input) => {
            const applied = await stores.tasks.settleAttempt(input);
            if (faultPoint === 'attempt' && fault) {
              fault = false;
              throw new Error('fault after terminal attempt');
            }
            return applied;
          },
        },
        board: {
          ...stores.board,
          updateStatus: async (input) => {
            const item = await stores.board.updateStatus(input);
            if (faultPoint === 'board' && fault) {
              fault = false;
              throw new Error('fault after terminal board');
            }
            return item;
          },
        },
      };
      const envelope = complete(taskId);

      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).rejects.toThrow(`fault after terminal ${faultPoint}`);
      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('accepted');
      expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('complete');
      await expect(stores.board.list({})).resolves.toMatchObject({
        items: [{ itemId: taskId, status: 'in_review' }],
      });
      await expect(handleInboundEnvelope(recoveryStores, device.deviceId, envelope).then((result) => result.outcome)).resolves.toBe('duplicate');
    },
  );

  it('projects the exact first terminal binding and rejects unknown terminals before receipts or dedup', async () => {
    const { harness, device, stores, taskId } = await offeredTask();
    await handleInboundEnvelope(stores, device.deviceId, claim(taskId, device.deviceId)).then((result) => result.outcome);
    const winning = complete(taskId);
    await expect(handleInboundEnvelope(stores, device.deviceId, winning).then((result) => result.outcome)).resolves.toBe('accepted');
    const losing = createEnvelope('task.fail', { reason: 'must not win', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });

    await expect(handleInboundEnvelope(stores, device.deviceId, losing)).resolves.toEqual({
      outcome: 'rejected',
      reason: 'attempt_already_settled',
    });
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('complete');
    expect((await harness.cloud.readTaskResult(TENANT_A, taskId))?.state).toBe('complete');

    // A pre-upgrade crash could have written the terminal receipt before
    // updating `task_attempt`. A conflicting terminal must still be refused,
    // and retrying the winning terminal must repair status, terminalAt, and board.
    const stranded = await offeredTask();
    await stranded.harness.cloud.createBoardItem(TENANT_A, {
      itemId: stranded.taskId,
      channel: 'recovery',
      title: 'Stranded receipt-only settlement',
      status: 'in_progress',
    });
    await handleInboundEnvelope(stranded.stores, stranded.device.deviceId, claim(stranded.taskId, stranded.device.deviceId));
    const strandedWinner = complete(stranded.taskId);
    await stranded.stores.receipts.record({
      key: terminalReceiptKey(stranded.taskId),
      body: encodeEnvelope(strandedWinner),
    });
    const strandedConflict = createEnvelope('task.fail', { reason: 'must not overwrite', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId: stranded.taskId });
    await expect(handleInboundEnvelope(stranded.stores, stranded.device.deviceId, strandedConflict)).resolves.toEqual({
      outcome: 'rejected',
      reason: 'attempt_already_settled',
    });
    await expect(handleInboundEnvelope(stranded.stores, stranded.device.deviceId, strandedWinner)).resolves.toEqual({
      outcome: 'accepted',
    });
    await expect(stranded.harness.cloud.readTaskAttempt(TENANT_A, stranded.taskId)).resolves.toMatchObject({
      status: 'complete',
      terminalAt: expect.any(String),
    });
    await expect(stranded.stores.board.list({})).resolves.toMatchObject({
      items: [{ itemId: stranded.taskId, status: 'in_review' }],
    });
    await expect(handleInboundEnvelope(stranded.stores, stranded.device.deviceId, strandedWinner)).resolves.toEqual({
      outcome: 'duplicate',
    });

    // Same pre-upgrade stranded-receipt recovery for a host-cancelled task:
    // retrying the winning terminal closes `cancel_requested` -> `cancelled`
    // with `terminalAt` stamped and without emitting a review projection.
    const strandedCancelled = await offeredTask();
    await strandedCancelled.harness.cloud.createBoardItem(TENANT_A, {
      itemId: strandedCancelled.taskId,
      channel: 'recovery',
      title: 'Stranded host-cancelled settlement',
      status: 'in_progress',
    });
    await handleInboundEnvelope(
      strandedCancelled.stores,
      strandedCancelled.device.deviceId,
      claim(strandedCancelled.taskId, strandedCancelled.device.deviceId),
    );
    await strandedCancelled.harness.cloud.cancelTask(TENANT_A, strandedCancelled.taskId, 'host stopped');
    const cancelledWinner = complete(strandedCancelled.taskId);
    await strandedCancelled.stores.receipts.record({
      key: terminalReceiptKey(strandedCancelled.taskId),
      body: encodeEnvelope(cancelledWinner),
    });
    await expect(
      handleInboundEnvelope(strandedCancelled.stores, strandedCancelled.device.deviceId, cancelledWinner),
    ).resolves.toEqual({ outcome: 'accepted' });
    await expect(
      strandedCancelled.harness.cloud.readTaskAttempt(TENANT_A, strandedCancelled.taskId),
    ).resolves.toMatchObject({
      status: 'cancelled',
      terminalAt: expect.any(String),
      cancellation: { reason: 'host stopped' },
    });
    await expect(strandedCancelled.stores.board.list({})).resolves.toMatchObject({
      items: [{ itemId: strandedCancelled.taskId, status: 'in_progress' }],
    });

    // Device revocation and abandonment also reconcile pre-upgrade stranded
    // receipt-only settlements instead of leaving them non-terminal or overwriting them.
    const strandedRevoke = await offeredTask();
    await handleInboundEnvelope(
      strandedRevoke.stores,
      strandedRevoke.device.deviceId,
      claim(strandedRevoke.taskId, strandedRevoke.device.deviceId),
    );
    const revokeWinner = complete(strandedRevoke.taskId);
    await strandedRevoke.stores.receipts.record({
      key: terminalReceiptKey(strandedRevoke.taskId),
      body: encodeEnvelope(revokeWinner),
    });
    await strandedRevoke.harness.cloud.revokeDevice(TENANT_A, strandedRevoke.device.deviceId);
    await expect(
      strandedRevoke.harness.cloud.readTaskAttempt(TENANT_A, strandedRevoke.taskId),
    ).resolves.toMatchObject({
      status: 'complete',
      terminalAt: expect.any(String),
    });
    await expect(
      strandedRevoke.harness.cloud.readTaskResult(TENANT_A, strandedRevoke.taskId),
    ).resolves.toMatchObject({ state: 'complete', summary: 'completed' });

    const strandedAbandon = await offeredTask();
    await handleInboundEnvelope(
      strandedAbandon.stores,
      strandedAbandon.device.deviceId,
      claim(strandedAbandon.taskId, strandedAbandon.device.deviceId),
    );
    const failWinner = createEnvelope(
      'task.fail',
      { reason: 'boom', retryable: false, agentRef: TEST_AGENT_REF, executor: EXECUTOR },
      { taskId: strandedAbandon.taskId },
    );
    await strandedAbandon.stores.receipts.record({
      key: terminalReceiptKey(strandedAbandon.taskId),
      body: encodeEnvelope(failWinner),
    });
    await expect(
      strandedAbandon.harness.cloud.abandonTask(TENANT_A, strandedAbandon.taskId, 'operator'),
    ).resolves.toMatchObject({
      status: 'failed',
      terminalCause: 'boom',
      terminalAt: expect.any(String),
    });

    // Receipt-backed repair preserves the winning receipt's exact cause (including
    // absence of a reason), never substituting a retry envelope's reason.
    for (const [winningReason, expectedCause] of [
      ['winner', 'winner'],
      [undefined, undefined],
    ] as const) {
      const cancelled = await offeredTask();
      await handleInboundEnvelope(cancelled.stores, cancelled.device.deviceId, claim(cancelled.taskId, cancelled.device.deviceId));
      const winningCancel = createEnvelope(
        'task.cancelled',
        {
          ...(winningReason === undefined ? {} : { reason: winningReason }),
          agentRef: TEST_AGENT_REF,
          executor: EXECUTOR,
        },
        { taskId: cancelled.taskId },
      );
      await cancelled.stores.receipts.record({
        key: terminalReceiptKey(cancelled.taskId),
        body: encodeEnvelope(winningCancel),
      });
      const retryCancel = createEnvelope(
        'task.cancelled',
        { reason: 'retry-must-not-win', agentRef: TEST_AGENT_REF, executor: EXECUTOR },
        { taskId: cancelled.taskId },
      );
      await expect(
        handleInboundEnvelope(cancelled.stores, cancelled.device.deviceId, retryCancel),
      ).resolves.toEqual({ outcome: 'accepted' });
      const repaired = await cancelled.harness.cloud.readTaskAttempt(TENANT_A, cancelled.taskId);
      expect(repaired?.status).toBe('cancelled');
      expect(repaired?.terminalAt).toEqual(expect.any(String));
      expect(repaired?.terminalCause).toBe(expectedCause);
    }

    // Unsupported wire major, non-canonical JSON, and malformed wire-v9 payloads
    // (`retryable: "false"`, bad UUID, bad executor) fail closed across cancel,
    // abandon, recordStatus, and device revocation without needing a per-call parser.
    const futureEnvelope = {
      ...complete('task-version-check'),
      v: PROTOCOL_VERSION + 1,
    };
    expect(attemptReportFromEnvelopeJson(`${JSON.stringify(futureEnvelope)}\n`, 'task-version-check')).toBeUndefined();
    const badReceiptCases = [
      ['unsupported-version', (id: string) => `${JSON.stringify({ ...complete(id), v: PROTOCOL_VERSION + 1 })}\n`],
      ['non-canonical-json', (id: string) => ` ${encodeEnvelope(complete(id))}`],
      [
        'string-retryable',
        (id: string) =>
          `${JSON.stringify({
            ...createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId: id }),
            payload: { reason: 'boom', retryable: 'false', agentRef: TEST_AGENT_REF, executor: EXECUTOR },
          })}\n`,
      ],
      ['bad-uuid', (id: string) => `${JSON.stringify({ ...complete(id), id: 'not-a-uuid' })}\n`],
      [
        'bad-executor',
        (id: string) =>
          `${JSON.stringify({
            ...complete(id),
            payload: { summary: 'ok', sessionRef: 's', agentRef: TEST_AGENT_REF, executor: { id: '' } },
          })}\n`,
      ],
    ] as const;
    for (const [kind, makeBadBody] of badReceiptCases) {
      const target = await offeredTask();
      await handleInboundEnvelope(target.stores, target.device.deviceId, claim(target.taskId, target.device.deviceId));
      await target.stores.receipts.record({
        key: terminalReceiptKey(target.taskId),
        body: makeBadBody(target.taskId),
      });
      await expect(target.harness.cloud.cancelTask(TENANT_A, target.taskId, `cancel-${kind}`)).rejects.toSatisfy(
        (error: unknown) => isCloudError(error, 'task_already_settled'),
      );
      const afterRecordStatus = await target.harness.stores.tasks.recordStatus(TENANT_A, {
        taskId: target.taskId,
        status: 'complete',
        agentRef: TEST_AGENT_REF,
      });
      expect(afterRecordStatus?.status).toBe('claimed');
      expect(afterRecordStatus?.terminalAt).toBeUndefined();
      const afterAbandon = await target.harness.cloud.abandonTask(TENANT_A, target.taskId, 'operator');
      expect(afterAbandon.status).toBe('claimed');
      expect(afterAbandon.terminalAt).toBeUndefined();
      await target.harness.cloud.revokeDevice(TENANT_A, target.device.deviceId);
      const afterRevoke = await target.harness.cloud.readTaskAttempt(TENANT_A, target.taskId);
      expect(afterRevoke?.status).toBe('claimed');
      expect(afterRevoke?.terminalAt).toBeUndefined();
    }

    // A raw SQLite store constructed without injecting `parseTerminalReceipt`
    // has no shadow parser fallback and fails closed on stored receipts.
    const rawSqlite = createSqliteEmbeddedStores(
      { path: ':memory:' },
      { clock: createMutableClock(), crypto: createWebCrypto() },
    );
    try {
      await rawSqlite.cloud.devices.register(TENANT_A, {
        productId: 'test-product',
        deviceId: 'raw-dev',
        deviceName: 'raw-dev',
        devicePublicKey: 'raw-pk',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        expectedDeviceDigest: null,
      });
      await rawSqlite.cloud.tasks.reserveAgentOffer(TENANT_A, {
        taskId: 'raw-bad-receipt',
        deviceId: 'raw-dev',
        agentRef: TEST_AGENT_REF,
      });
      await rawSqlite.cloud.tasks.claim(TENANT_A, {
        taskId: 'raw-bad-receipt',
        deviceId: 'raw-dev',
        executor: EXECUTOR,
      });
      await rawSqlite.cloud.receipts.record(TENANT_A, {
        key: terminalReceiptKey('raw-bad-receipt'),
        body: badReceiptCases[2][1]('raw-bad-receipt'),
      });
      const rawAbandon = await rawSqlite.cloud.cancellations.abandon(TENANT_A, {
        taskId: 'raw-bad-receipt',
        cause: 'operator',
      });
      expect(rawAbandon?.status).toBe('claimed');
      expect(rawAbandon?.terminalAt).toBeUndefined();
      await rawSqlite.cloud.devices.revoke(TENANT_A, 'raw-dev');
      const rawAfterRevoke = await rawSqlite.cloud.tasks.get(TENANT_A, 'raw-bad-receipt');
      expect(rawAfterRevoke?.status).toBe('claimed');
      expect(rawAfterRevoke?.terminalAt).toBeUndefined();
    } finally {
      await rawSqlite.close();
    }

    // Legacy pre-D1 unclaimed Host-cancelled row (`status='cancelled'`,
    // `cancellation` set, `terminalAt` set, `terminalCause=undefined`, no
    // device receipt): preserves Host outcome/timestamps, refuses claims,
    // replays cancel, and records the first valid device terminal atomically.
    for (const firstTerminalKind of ['task.cancelled', 'task.decline'] as const) {
      const legacy = await offeredTask();
      await legacy.harness.cloud.cancelTask(TENANT_A, legacy.taskId, 'legacy-stop');
      // Simulate exact pre-D1 base-store unclaimed cancel row: status='cancelled'
      // with terminalAt stamped, no terminalCause, and no terminal receipt.
      const legacyRow = await legacy.harness.stores.tasks.recordStatus(TENANT_A, {
        taskId: legacy.taskId,
        status: 'cancelled',
        agentRef: TEST_AGENT_REF,
      });
      expect(legacyRow).toMatchObject({
        status: 'cancelled',
        cancellation: { reason: 'legacy-stop' },
        terminalAt: expect.any(String),
      });
      expect(legacyRow?.terminalCause).toBeUndefined();
      expect(await legacy.harness.cloud.readTerminalReceipt(TENANT_A, legacy.taskId)).toBeUndefined();

      const originalTerminalAt = legacyRow!.terminalAt!;
      const replayedCancel = await legacy.harness.cloud.cancelTask(TENANT_A, legacy.taskId, 'ignored-retry');
      expect(replayedCancel.status).toBe('cancelled');
      expect(replayedCancel.terminalAt).toBe(originalTerminalAt);

      await expect(
        handleInboundEnvelope(legacy.stores, legacy.device.deviceId, claim(legacy.taskId, legacy.device.deviceId)),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'attempt_cancelled' });

      const firstTerminal =
        firstTerminalKind === 'task.cancelled'
          ? createEnvelope('task.cancelled', { reason: 'device-ack', agentRef: TEST_AGENT_REF }, { taskId: legacy.taskId })
          : createEnvelope('task.decline', { reason: 'too-busy', retryable: true, agentRef: TEST_AGENT_REF }, { taskId: legacy.taskId });
      await expect(
        handleInboundEnvelope(legacy.stores, legacy.device.deviceId, firstTerminal),
      ).resolves.toEqual({ outcome: 'accepted' });

      const afterFirst = await legacy.harness.cloud.readTaskAttempt(TENANT_A, legacy.taskId);
      expect(afterFirst?.status).toBe('cancelled');
      expect(afterFirst?.terminalCause).toBeUndefined();
      expect(afterFirst?.terminalAt).toBe(originalTerminalAt);
      expect(await legacy.harness.cloud.readTerminalReceipt(TENANT_A, legacy.taskId)).toMatchObject({
        body: encodeEnvelope(firstTerminal),
      });
      expect(await legacy.harness.cloud.readDeviceTerminal(TENANT_A, legacy.taskId)).toMatchObject({
        envelope: { type: firstTerminalKind },
      });
      expect(await legacy.harness.cloud.readTaskResult(TENANT_A, legacy.taskId)).toMatchObject({
        state: 'cancelled',
        reason: 'legacy-stop',
      });

      const secondConflicting =
        firstTerminalKind === 'task.cancelled'
          ? createEnvelope('task.decline', { reason: 'late-conflict', retryable: false, agentRef: TEST_AGENT_REF }, { taskId: legacy.taskId })
          : createEnvelope('task.cancelled', { reason: 'late-conflict', agentRef: TEST_AGENT_REF }, { taskId: legacy.taskId });
      await expect(
        handleInboundEnvelope(legacy.stores, legacy.device.deviceId, secondConflicting),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'attempt_already_settled' });
    }

    // Receipt-less terminal installation rows (`failed`, `cancelled` without
    // retirement cause, `complete` set via `recordStatus` with no terminal
    // receipt) fail closed on `settle` (`terminal_receipt_not_canonical` ->
    // wire `state_conflict`) instead of synthesizing a report and returning
    // `accepted` while leaving `readTaskResult === undefined`.
    for (const [status, cause, incoming] of [
      [
        'failed',
        'boom',
        (id: string) =>
          createEnvelope(
            'task.fail',
            { reason: 'boom', retryable: false, agentRef: TEST_AGENT_REF, executor: EXECUTOR },
            { taskId: id },
          ),
      ],
      [
        'cancelled',
        undefined,
        (id: string) =>
          createEnvelope(
            'task.cancelled',
            { agentRef: TEST_AGENT_REF, executor: EXECUTOR },
            { taskId: id },
          ),
      ],
      ['complete', undefined, (id: string) => complete(id)],
    ] as const) {
      const receiptless = await offeredTask();
      await handleInboundEnvelope(
        receiptless.stores,
        receiptless.device.deviceId,
        claim(receiptless.taskId, receiptless.device.deviceId),
      );
      await receiptless.harness.stores.tasks.recordStatus(TENANT_A, {
        taskId: receiptless.taskId,
        status,
        agentRef: TEST_AGENT_REF,
        ...(cause === undefined ? {} : { terminalCause: cause }),
      });
      await expect(
        handleInboundEnvelope(receiptless.stores, receiptless.device.deviceId, incoming(receiptless.taskId)),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'terminal_receipt_not_canonical' });
      expect(await receiptless.harness.cloud.readTaskResult(TENANT_A, receiptless.taskId)).toBeUndefined();
      expect(await receiptless.harness.cloud.readTerminalReceipt(TENANT_A, receiptless.taskId)).toBeUndefined();
    }

    // Markerless `cancel_requested`: `recordStatus` refuses creating one without
    // a cancellation marker, and a pre-existing markerless `cancel_requested`
    // row in SQLite still lets the first `cancelTask` commit the cancellation
    // marker + `task.cancel` mailbox row, then settle cleanly on late `task.complete`.
    const dir = mkdtempSync(join(tmpdir(), 'byok-markerless-cancel-'));
    const dbPath = join(dir, 'stores.sqlite');
    const clock = createMutableClock();
    try {
      const firstOpen = openSqliteByokCloud(dbPath, { clock });
      await firstOpen.core.quota.writeEntitlement(TENANT_A, {
        version: 1n,
        hardLimitBytes: 1_000_000_000n,
        maxObjectBytes: 100_000_000n,
        maxInlineBytes: 100_000_000n,
        mailboxLimitBytes: 100_000_000n,
        retentionPolicyId: 'test',
      });
      await firstOpen.stores.devices.register(TENANT_A, {
        productId: 'test-product',
        deviceId: 'dev-markerless',
        deviceName: 'dev-markerless',
        devicePublicKey: 'pk-markerless',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        expectedDeviceDigest: null,
      });
      await firstOpen.stores.devices.recordCapabilities(TENANT_A, {
        deviceId: 'dev-markerless',
        capabilities: ['agent-home-contract'],
        harnesses: TEST_HARNESSES,
      });
      const offer = await firstOpen.cloud.enqueueAgentOffer(TENANT_A, 'dev-markerless', { payload: offerPayload() });
      const devStores1 = tenantStoresFor(devicePrincipal(TENANT_A, 'dev-markerless'), {
        core: firstOpen.core,
        cloud: firstOpen.stores,
        mailboxWake: firstOpen.mailboxWake,
      });
      await expect(handleInboundEnvelope(devStores1, 'dev-markerless', claim(offer.taskId, 'dev-markerless'))).resolves.toEqual({
        outcome: 'accepted',
      });
      // `recordStatus` refuses transitioning to markerless `cancel_requested`.
      expect(await firstOpen.stores.tasks.recordStatus(TENANT_A, {
        taskId: offer.taskId,
        status: 'cancel_requested',
        agentRef: TEST_AGENT_REF,
      })).toMatchObject({ status: 'claimed' });
      await firstOpen.close();

      // Plant a markerless `cancel_requested` row directly in SQLite.
      const db = new DatabaseSync(dbPath);
      db.prepare(
        `UPDATE task_attempt SET status = 'cancel_requested', cancellation_requested_at = NULL WHERE tenant_id = ? AND task_id = ?`,
      ).run(TENANT_A, offer.taskId);
      db.close();

      const reopened = openSqliteByokCloud(dbPath, { clock });
      try {
        const cancelled = await reopened.cloud.cancelTask(TENANT_A, offer.taskId, 'real-cancel');
        expect(cancelled).toMatchObject({
          status: 'cancel_requested',
          cancellation: { reason: 'real-cancel' },
        });
        const mailboxPage = await reopened.core.mailbox.readAfter(TENANT_A, { deviceId: 'dev-markerless', afterSeq: 0 });
        expect(mailboxPage.messages.some((m) => m.body.includes('"type":"task.cancel"'))).toBe(true);
        const devStores2 = tenantStoresFor(devicePrincipal(TENANT_A, 'dev-markerless'), {
          core: reopened.core,
          cloud: reopened.stores,
          mailboxWake: reopened.mailboxWake,
        });
        await expect(handleInboundEnvelope(devStores2, 'dev-markerless', complete(offer.taskId))).resolves.toEqual({
          outcome: 'accepted',
        });
        await expect(reopened.cloud.readTaskAttempt(TENANT_A, offer.taskId)).resolves.toMatchObject({
          status: 'cancelled',
          cancellation: { reason: 'real-cancel' },
          terminalAt: expect.any(String),
        });
        await expect(reopened.cloud.readTaskResult(TENANT_A, offer.taskId)).resolves.toMatchObject({
          state: 'cancelled',
          reason: 'real-cancel',
        });
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    let dedupCalls = 0;
    let receiptCalls = 0;
    const guardedStores: TenantStores = {
      ...stores,
      dedup: {
        ...stores.dedup,
        checkAndRecord: async (...input) => {
          dedupCalls += 1;
          return stores.dedup.checkAndRecord(...input);
        },
      },
      receipts: {
        ...stores.receipts,
        record: async (input) => {
          receiptCalls += 1;
          return stores.receipts.record(input);
        },
      },
    };
    const unknownTerminals = [
      createEnvelope('task.complete', { summary: 'unknown', sessionRef: 'unknown-session', executor: EXECUTOR }, { taskId: 'task-unknown-complete' }),
      createEnvelope('task.fail', { reason: 'unknown' }, { taskId: 'task-unknown-fail' }),
      createEnvelope('task.cancelled', {}, { taskId: 'task-unknown-cancelled' }),
      createEnvelope('task.decline', { reason: 'unknown' }, { taskId: 'task-unknown-decline' }),
    ];
    for (const terminal of unknownTerminals) {
      await expect(handleInboundEnvelope(guardedStores, device.deviceId, terminal).then((result) => result.outcome)).resolves.toBe('rejected');
    }
    expect(dedupCalls).toBe(0);
    expect(receiptCalls).toBe(0);
  });

  it('clears a racing agent.message.draft across the settleAttempt commit Dekker barrier', async () => {
    const harness = createHarness({ agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
    const device = await harness.pairDevice(TENANT_A);
    const stores = storesFor(harness, device.deviceId);
    const agentRef = { agentId: 'dekker-agent', profileRevision: 'dekker-v1' } as const;
    await stores.devices.recordCapabilities({
      harnesses: TEST_HARNESSES,
      capabilities: [
        'agent-home-contract',
        'agent-egress-policy',
        'agent-egress-reliable-ack',
        'agent-message-egress',
        'terminal-projection-selection',
      ],
    });
    const offered = await harness.cloud.enqueueAgentEgressOffer(TENANT_A, device.deviceId, {
      taskId: 'task-dekker-draft-race',
      payload: {
        instruction: 'stream draft while settling',
        agentRef,
        session: { mode: 'resume', sessionRef: 'dekker-session' },
        target: { lane: 'auto' },
        egressPolicy: {
          policyRevision: 'dekker-policy',
          activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
          reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
          transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
        },
        messageEgress: { mode: 'required', contract: 'example.chat.v1', contentType: 'text/markdown', maxBytes: 256 },
        terminalProjection: { mode: 'none' },
      },
      agentMessageContext: { destinationBinding: 'dekker/conversation' },
    });
    await expect(
      handleInboundEnvelope(
        stores,
        device.deviceId,
        createEnvelope('task.claim', { deviceId: device.deviceId, agentRef, executor: EXECUTOR }, { taskId: offered.taskId }),
      ),
    ).resolves.toEqual({ outcome: 'accepted' });

    const draftEnvelope = createEnvelope(
      'agent.message.draft',
      { agentRef, revision: 1, offset: 0, text: 'stale-racing-draft' },
      { taskId: offered.taskId },
    );
    const terminalEnvelope = createEnvelope(
      'task.complete',
      { summary: 'done', sessionRef: 'dekker-session', agentRef, executor: EXECUTOR },
      { taskId: offered.taskId },
    );

    // Simulate the Postgres READ COMMITTED window where an in-tx 0-row DELETE
    // runs before a concurrent `agent.message.draft` applies and completes its
    // pre-commit receipt check, and the draft lands right as `settleAttempt`
    // commits: `recordTerminal`'s post-commit Dekker delete must still clear it.
    let draftInjected = false;
    const racingStores: TenantStores = {
      ...stores,
      tasks: {
        ...stores.tasks,
        settleAttempt: async (input) => {
          const applied = await stores.tasks.settleAttempt(input);
          if (!draftInjected) {
            draftInjected = true;
            await stores.agentMessageDraft.apply({
              taskId: offered.taskId,
              deviceId: device.deviceId,
              agentRef,
              revision: 1,
              offset: 0,
              text: 'stale-racing-draft',
              maxBytes: 256,
              now: harness.clock.now().toISOString(),
            });
          }
          return applied;
        },
      },
    };
    // Pre-verify the draft handler itself works when the terminal is not yet committed.
    await expect(handleInboundEnvelope(stores, device.deviceId, draftEnvelope)).resolves.toEqual({ outcome: 'accepted' });
    expect((await harness.cloud.readTaskAgentMessageDraft(TENANT_A, device.deviceId, offered.taskId, agentRef))?.text).toBe('stale-racing-draft');

    await expect(handleInboundEnvelope(racingStores, device.deviceId, terminalEnvelope)).resolves.toEqual({ outcome: 'accepted' });
    expect(draftInjected).toBe(true);
    expect(await stores.agentMessageDraft.read(offered.taskId)).toBeUndefined();
    expect(await harness.cloud.readTaskAgentMessageDraft(TENANT_A, device.deviceId, offered.taskId, agentRef)).toEqual({
      revision: 0,
      offset: 0,
      text: '',
      byteCount: 0,
      state: 'discarded',
    });
  });

  it('validates first-claim harness inventory for both offered and unowned markerless cancel_requested attempts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'byok-claim-inventory-'));
    const path = join(root, 'server.sqlite');
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const openDb = () => openSqliteByokCloud(path, { clock, crypto });
    let opened = openDb();
    try {
      await opened.core.quota.writeEntitlement(TENANT_A, {
        version: 1n,
        hardLimitBytes: 1_000_000_000n,
        maxObjectBytes: 100_000_000n,
        maxInlineBytes: 1_000_000n,
        mailboxLimitBytes: 100_000_000n,
        retentionPolicyId: 'test',
      });
      const deviceId = 'dev-claim-inventory';
      await opened.stores.devices.register(TENANT_A, {
        deviceId,
        productId: 'test-product',
        deviceName: 'inventory-device',
        devicePublicKey: 'pk-inventory',
        proofKeyId: 'proof-inventory',
        proofKeyEpoch: 1,
        expectedDeviceDigest: null,
      });
      const piHarness = TEST_HARNESSES.find((h) => h.id === 'pi')!;
      const codexHarness = TEST_HARNESSES.find((h) => h.id === 'codex')!;
      await opened.stores.devices.recordCapabilities(TENANT_A, {
        deviceId,
        harnesses: [piHarness],
        capabilities: ['agent-home-contract'],
      });

      const offered = await opened.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
        taskId: 'task-offered-inv',
        payload: offerPayload(),
      });
      const markerlessCancel = await opened.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
        taskId: 'task-markerless-cancel-inv',
        payload: offerPayload(),
      });
      const durablyCancelled = await opened.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
        taskId: 'task-durable-cancel-inv',
        payload: offerPayload(),
      });
      await opened.cloud.cancelTask(TENANT_A, durablyCancelled.taskId, 'host-cancelled');

      // Put `markerlessCancel` into unowned markerless `cancel_requested` (no cancel_requested_at).
      await opened.close();
      const direct = new DatabaseSync(path);
      try {
        direct
          .prepare("UPDATE task_attempt SET status = 'cancel_requested', cancellation_requested_at = NULL WHERE tenant_id = ? AND task_id = ?")
          .run(TENANT_A, markerlessCancel.taskId);
      } finally {
        direct.close();
      }
      opened = openDb();
      const stores = tenantStoresFor(devicePrincipal(TENANT_A, deviceId), {
        core: opened.core,
        cloud: opened.stores,
        mailboxWake: opened.mailboxWake,
      });

      // First claim with unadvertised `claude` fails closed with `claim_harness_unavailable` in BOTH states.
      await expect(
        handleInboundEnvelope(
          stores,
          deviceId,
          createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'claude' } }, { taskId: offered.taskId }),
        ),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'claim_harness_unavailable' });
      expect((await stores.tasks.get(offered.taskId))?.ownerDeviceId).toBeUndefined();

      await expect(
        handleInboundEnvelope(
          stores,
          deviceId,
          createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'claude' } }, { taskId: markerlessCancel.taskId }),
        ),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'claim_harness_unavailable' });
      expect((await stores.tasks.get(markerlessCancel.taskId))?.ownerDeviceId).toBeUndefined();

      // First claim with advertised `pi` succeeds on unowned markerless `cancel_requested`.
      await expect(
        handleInboundEnvelope(
          stores,
          deviceId,
          createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: markerlessCancel.taskId }),
        ),
      ).resolves.toEqual({ outcome: 'accepted' });
      expect(await stores.tasks.get(markerlessCancel.taskId)).toMatchObject({
        status: 'claimed',
        ownerDeviceId: deviceId,
        claimedExecutor: { id: 'pi' },
      });

      // After device removes `pi` from its inventory, replay of the already-claimed
      // executor still succeeds, and a durably cancelled attempt still refuses with
      // `attempt_cancelled` rather than `claim_harness_unavailable`.
      await opened.stores.devices.recordCapabilities(TENANT_A, {
        deviceId,
        harnesses: [codexHarness],
        capabilities: ['agent-home-contract'],
      });
      await expect(
        handleInboundEnvelope(
          stores,
          deviceId,
          createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: markerlessCancel.taskId }),
        ),
      ).resolves.toEqual({ outcome: 'accepted' });
      await expect(
        handleInboundEnvelope(
          stores,
          deviceId,
          createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'claude' } }, { taskId: durablyCancelled.taskId }),
        ),
      ).resolves.toEqual({ outcome: 'rejected', reason: 'attempt_cancelled' });
    } finally {
      await opened.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
