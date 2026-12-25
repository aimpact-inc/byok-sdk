/**
 * The inbound gate, one negative per step.
 *
 * The gate's ORDER is as load-bearing as its steps: an unowned task must not
 * be rejected, and a duplicate must not be counted a rejection. Rate admission
 * happens before the gate, on the whole batch (`device-route-admission`). Each test below fixes one of
 * those, and `handleInboundEnvelope` is exercised directly (rather than only
 * through `POST /byok/messages`) so the outcome — not just the HTTP status it
 * maps to — is what is asserted.
 */
import { readFileSync } from 'node:fs';
import { tenantId, type TenantId } from '@byok-sdk/core';
import { DAEMON_TO_SERVER_TYPES, UnknownMessageTypeError, createEnvelope, encodeEnvelope, isSealedPayload, parseMessage, type Envelope } from '@byok-sdk/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { handleInboundEnvelope, terminalReceiptKey } from '../../../../cloud/src/inbound';
import { decideStoredAttempt } from '../../../../cloud/src/attempt-transition';
import { parseCanonicalTerminalReceipt } from '../../../../cloud/src/terminal-result';
import { agentReliabilityKey } from '../../../../cloud/src/offer-identity';
import { tenantStoresFor, type TenantStores } from '../../../../cloud/src/tenant-stores';
import { TEST_HARNESSES, TENANT_A, TENANT_B, TEST_AGENT_REF, createHarness, grantAgentHome, offerPayload, type CloudHarness } from './support/harness';

const AGENT_REF = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;
const EXECUTOR = { id: 'pi' } as const;

function devicePrincipal(tenant: TenantId, deviceId: string) {
  return { kind: 'device', tenantId: tenant, productId: 'test-product', deviceId } as const;
}

function claim(taskId: string, deviceId: string): Envelope {
  return createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
}

function progress(taskId: string): Envelope {
  return createEnvelope('task.progress', { seq: 1, events: [] }, { taskId });
}

function complete(taskId: string, summary: string): Envelope {
  return createEnvelope('task.complete', { summary, sessionRef: 'session-1', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
}

describe('the inbound gate', () => {
  let harness: CloudHarness;
  let stores: TenantStores;
  let deviceId: string;

  beforeEach(async () => {
    harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    deviceId = device.deviceId;
    await grantAgentHome(harness, TENANT_A, deviceId);
    stores = tenantStoresFor(devicePrincipal(TENANT_A, deviceId), { core: harness.core, cloud: harness.stores, mailboxWake: harness.mailboxWake });
  });

  it('step 1: rejects every server -> daemon type arriving inbound', async () => {
    const inbound = [
      createEnvelope('task.approve', { approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 }),
      createEnvelope('task.cancel', {}, { taskId: 'task-1', seq: 2 }),
    ];
    for (const envelope of inbound) {
      expect(await handleInboundEnvelope(stores, deviceId, envelope).then((result) => result.outcome)).toBe('rejected');
    }
  });

  it('step 1: refuses a type wire v4 does not define, such as the removed conn.ack', async () => {
    const removed = {
      ...createEnvelope('task.cancel', {}, { taskId: 'task-1', seq: 3 }),
      type: 'conn.ack',
      payload: { protocolVersion: 3, capabilities: [], serverTime: new Date().toISOString() },
    };
    expect(() => parseMessage(removed)).toThrow(UnknownMessageTypeError);
    expect(await handleInboundEnvelope(stores, deviceId, removed as unknown as Envelope)).toEqual({ outcome: 'rejected', reason: 'type_not_allowed' });
  });

  it('step 1: accepts every generic daemon -> server type', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    await stores.devices.recordCapabilities({
      harnesses: TEST_HARNESSES,
      capabilities: [
        'agent-home-contract',
        'agent-egress-policy',
        'agent-egress-reliable-ack',
        'agent-content-workspace-read',
      ],
    });
    const accepted: string[] = [];
    // A single attempt admits at most one terminal, and `task.decline` is only
    // valid before claim, so each terminal type runs against a fresh task in
    // its legal phase while non-terminals share `taskId`.
    const terminal = (type: string) => ['task.decline', 'task.complete', 'task.fail', 'task.cancelled'].includes(type);
    const sent = [...DAEMON_TO_SERVER_TYPES.filter((type) => !terminal(type)), ...DAEMON_TO_SERVER_TYPES.filter(terminal)];
    for (const type of sent) {
      let targetTaskId = taskId;
      if (terminal(type)) {
        const offered = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
        targetTaskId = offered.taskId;
        if (type !== 'task.decline') {
          expect(await handleInboundEnvelope(stores, deviceId, claim(targetTaskId, deviceId)).then((result) => result.outcome)).toBe('accepted');
        }
      }
      const envelope = envelopeOfType(type, targetTaskId, deviceId);
      if (envelope.type === 'agent.content.receipt') {
        await stores.receipts.record({
          key: agentReliabilityKey(
            'agent-content-request',
            deviceId,
            envelope.payload.agentRef,
            envelope.payload.requestId,
          ),
          body: JSON.stringify({
            requestId: envelope.payload.requestId,
            surface: envelope.payload.surface,
            actor: envelope.payload.actor,
            agentRef: envelope.payload.agentRef,
            sessionRef: envelope.payload.sessionRef,
            runtime: envelope.payload.runtime,
            cwd: envelope.payload.cwd,
            policyRevision: envelope.payload.policyRevision,
            target: envelope.payload.target,
            mimeType: envelope.payload.mimeType,
            decodeAs: envelope.payload.decodeAs,
            policy: { maxBytes: envelope.payload.byteCount, allowedMimeTypes: [envelope.payload.mimeType] },
          }),
        });
      }
      const outcome = await handleInboundEnvelope(stores, deviceId, envelope).then((result) => result.outcome);
      if (type === 'agent.message.draft') expect(outcome).toBe('rejected'); // No frozen message requirement in this generic fixture.
      if (type === 'task.steer_refused') expect(outcome).toBe('rejected'); // The cloud sent no steer in this generic fixture.
      if (outcome === 'accepted') accepted.push(type);
    }
    for (const [type, payload] of sealedGoldenPayloads) {
      const sealed = createEnvelope(type as Envelope['type'], payload as never, { taskId }) as Envelope;
      // #654 E3a: this kernel does not open sealed output yet.
      expect(await handleInboundEnvelope(stores, deviceId, sealed).then((result) => result.outcome), type).toBe('rejected');
    }
    // `agent.message.publish` has its own exact task/Agent binding and product
    // consumer contract; its common dedup admission is covered by the
    // issue regression rather than this generic lifecycle fixture.
    expect(accepted).toEqual(sent.filter((type) => type !== 'agent.message.publish' && type !== 'agent.message.draft' && type !== 'task.steer_refused'));
  });

  it('step 2: rejects an envelope from a device other than the immutable offer target before claim', async () => {
    const other = await harness.pairDevice(TENANT_A);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });

    const intruderStores = tenantStoresFor(devicePrincipal(TENANT_A, other.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    expect(await handleInboundEnvelope(intruderStores, other.deviceId, claim(taskId, other.deviceId)).then((result) => result.outcome)).toBe('rejected');
    expect(await handleInboundEnvelope(intruderStores, other.deviceId, complete(taskId, 'stolen')).then((result) => result.outcome)).toBe('rejected');
    await expect(harness.stores.tasks.claim(TENANT_A, {
      taskId,
      deviceId: other.deviceId,
      executor: EXECUTOR,
    })).resolves.toMatchObject({
      deviceId,
      status: 'offered',
    });

    const attempt = await harness.cloud.readTaskAttempt(TENANT_A, taskId);
    expect(attempt?.ownerDeviceId).toBeUndefined();
    expect(attempt?.status).toBe('offered');
    expect(await harness.cloud.readTerminalReceipt(TENANT_A, taskId)).toBeUndefined();
  });

  it('step 2: rejects a claim whose device echo differs from its authenticated principal', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    const spoofed = createEnvelope('task.claim', { deviceId: 'device-spoofed', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });

    expect(await handleInboundEnvelope(stores, deviceId, spoofed).then((result) => result.outcome)).toBe('rejected');
    await expect(harness.cloud.readTaskAttempt(TENANT_A, taskId)).resolves.toMatchObject({
      deviceId,
      status: 'offered',
    });
  });

  it('step 2: rejects an envelope for a task another device already owns, and does not disturb it', async () => {
    const other = await harness.pairDevice(TENANT_A);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });

    expect(await handleInboundEnvelope(stores, deviceId, claim(taskId, deviceId)).then((result) => result.outcome)).toBe('accepted');

    const intruderStores = tenantStoresFor(devicePrincipal(TENANT_A, other.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    expect(await handleInboundEnvelope(intruderStores, other.deviceId, complete(taskId, 'stolen')).then((result) => result.outcome)).toBe('rejected');

    const attempt = await harness.cloud.readTaskAttempt(TENANT_A, taskId);
    expect(attempt?.ownerDeviceId).toBe(deviceId);
    expect(attempt?.status).toBe('claimed');
    expect(await harness.cloud.readTerminalReceipt(TENANT_A, taskId)).toBeUndefined();
  });

  it('step 2: rejects an unknown task before task-scoped projections or dedup', async () => {
    expect(await handleInboundEnvelope(stores, deviceId, progress('task-nobody-offered')).then((result) => result.outcome)).toBe('rejected');
    expect(await harness.cloud.readTaskAttempt(TENANT_A, 'task-nobody-offered')).toBeUndefined();
  });

  it('rejects malformed activity order before recording the envelope in dedup', async () => {
    const malformed = createEnvelope(
      'task.progress',
      { seq: -1, events: [{ type: 'turn_end' }] },
      { taskId: 'task-invalid-progress' },
    );
    expect(await handleInboundEnvelope(stores, deviceId, malformed).then((result) => result.outcome)).toBe('rejected');
    expect(await handleInboundEnvelope(stores, deviceId, malformed).then((result) => result.outcome)).toBe('rejected');
  });

  it('step 3: a repeated envelope id is a duplicate, not a rejection, and re-runs nothing', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    const envelope = claim(taskId, deviceId);

    expect(await handleInboundEnvelope(stores, deviceId, envelope).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(stores, deviceId, envelope).then((result) => result.outcome)).toBe('duplicate');
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.ownerDeviceId).toBe(deviceId);
  });

  it('persists head approval lifecycle after the real ownership and dedup gate', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, {
      payload: offerPayload(),
    });
    expect(await handleInboundEnvelope(stores, deviceId, claim(taskId, deviceId)).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(stores, deviceId, createEnvelope('task.started', {}, { taskId })).then((result) => result.outcome)).toBe('accepted');
    const requested = createEnvelope(
      'task.await_approval',
      { summary: 'Allow write', approvalId: 'approval-1' },
      { taskId },
    );
    const resolved = createEnvelope(
      'task.approval_resolved',
      {
        approvalId: 'approval-1',
        decision: 'approve',
        resolvedBy: 'local',
        at: '2026-08-16T12:00:00.000Z',
      },
      { taskId },
    );

    expect(await handleInboundEnvelope(stores, deviceId, requested).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(stores, deviceId, requested).then((result) => result.outcome)).toBe('duplicate');
    expect(await harness.cloud.readApproval(TENANT_A, taskId)).toMatchObject({
      revision: 1,
      head: { state: 'waiting', approvalId: 'approval-1' },
      request: { approvalId: 'approval-1', summary: 'Allow write' },
    });
    expect(await handleInboundEnvelope(stores, deviceId, resolved).then((result) => result.outcome)).toBe('accepted');

    expect(await harness.cloud.readApproval(TENANT_A, taskId)).toMatchObject({
      revision: 2,
      head: { state: 'resolved', approvalId: 'approval-1', verdict: { decision: 'approve' } },
    });
    expect(await harness.cloud.readApproval(TENANT_B, taskId)).toBeUndefined();
  });

  it('rejects blank approval identity before recording the envelope in dedup', async () => {
    const malformed = createEnvelope(
      'task.approval_resolved',
      {
        approvalId: '   ',
        decision: 'approve',
        resolvedBy: 'local',
        at: '2026-08-16T12:00:00.000Z',
      },
      { taskId: 'task-invalid-approval' },
    );
    expect(await handleInboundEnvelope(stores, deviceId, malformed).then((result) => result.outcome)).toBe('rejected');
    expect(await handleInboundEnvelope(stores, deviceId, malformed).then((result) => result.outcome)).toBe('rejected');
    expect(
      await harness.cloud.readApproval(TENANT_A, 'task-invalid-approval'),
    ).toBeUndefined();
  });

  it('step 3: dedup is per device — the same id from another device is not a duplicate', async () => {
    const other = await harness.pairDevice(TENANT_A);
    const otherStores = tenantStoresFor(devicePrincipal(TENANT_A, other.deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await harness.stores.tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-first-device', deviceId, agentRef: AGENT_REF });
    await harness.stores.tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-other-device', deviceId: other.deviceId, agentRef: AGENT_REF });
    await harness.stores.tasks.claim(TENANT_A, { taskId: 'task-first-device', deviceId, executor: { id: 'pi' } });
    await harness.stores.tasks.claim(TENANT_A, { taskId: 'task-other-device', deviceId: other.deviceId, executor: { id: 'pi' } });
    const envelopeId = '10000000-0000-4000-8000-000000000123';
    const first = createEnvelope('task.progress', { seq: 1, events: [] }, {
      id: envelopeId,
      taskId: 'task-first-device',
    });
    const second = createEnvelope('task.progress', { seq: 1, events: [] }, {
      id: envelopeId,
      taskId: 'task-other-device',
    });

    expect(await handleInboundEnvelope(stores, deviceId, first).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(otherStores, other.deviceId, second).then((result) => result.outcome)).toBe('accepted');
  });

  it('step 3: dedup is per tenant — the same device id in another tenant has its own ring', async () => {
    const foreign = tenantStoresFor(devicePrincipal(TENANT_B, deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });
    await harness.stores.tasks.reserveAgentOffer(TENANT_A, { taskId: 'task-shared', deviceId, agentRef: AGENT_REF });
    await harness.stores.tasks.reserveAgentOffer(TENANT_B, { taskId: 'task-shared', deviceId, agentRef: AGENT_REF });
    for (const tenant of [TENANT_A, TENANT_B]) await harness.stores.tasks.claim(tenant, { taskId: 'task-shared', deviceId, executor: { id: 'pi' } });
    const envelope = progress('task-shared');

    expect(await handleInboundEnvelope(stores, deviceId, envelope).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(foreign, deviceId, envelope).then((result) => result.outcome)).toBe('accepted');
  });

  it('step 4: the first terminal is the fact; a retried terminal records nothing new', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    await handleInboundEnvelope(stores, deviceId, claim(taskId, deviceId)).then((result) => result.outcome);

    expect(await handleInboundEnvelope(stores, deviceId, complete(taskId, 'first')).then((result) => result.outcome)).toBe('accepted');
    // A replay of the exact same terminal under a new envelope id is accepted;
    // a conflicting second terminal is refused with `attempt_already_settled`.
    expect(await handleInboundEnvelope(stores, deviceId, complete(taskId, 'first')).then((result) => result.outcome)).toBe('accepted');
    expect(await handleInboundEnvelope(stores, deviceId, complete(taskId, 'second'))).toEqual({
      outcome: 'rejected',
      reason: 'attempt_already_settled',
    });

    const receipt = await harness.cloud.readTerminalReceipt(TENANT_A, taskId);
    expect(receipt?.key).toBe(terminalReceiptKey(taskId));
    expect(receipt?.body).toContain('"first"');
    expect(receipt?.body).not.toContain('"second"');
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('complete');

    // Structured result document participates in completion replay identity:
    // same summary with reordered document keys replays, while a changed or
    // omitted document is refused with `attempt_already_settled`.
    const docTask = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    await handleInboundEnvelope(stores, deviceId, claim(docTask.taskId, deviceId));
    const withDoc = (document: unknown) =>
      createEnvelope(
        'task.complete',
        { summary: 'same summary', sessionRef: 'session-1', agentRef: TEST_AGENT_REF, executor: EXECUTOR, ...(document === undefined ? {} : { document }) },
        { taskId: docTask.taskId },
      );
    expect(await handleInboundEnvelope(stores, deviceId, withDoc({ a: 1, b: 2 }))).toEqual({ outcome: 'accepted' });
    expect(await handleInboundEnvelope(stores, deviceId, withDoc({ b: 2, a: 1 }))).toEqual({ outcome: 'accepted' });
    expect(await handleInboundEnvelope(stores, deviceId, withDoc({ a: 1, b: 3 }))).toEqual({
      outcome: 'rejected',
      reason: 'attempt_already_settled',
    });
    expect(await handleInboundEnvelope(stores, deviceId, withDoc(undefined))).toEqual({
      outcome: 'rejected',
      reason: 'attempt_already_settled',
    });
  });

  it('fails closed on inconsistent offered rows carrying ownership and refuses regressing claimed rows to offered', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    expect(await handleInboundEnvelope(stores, deviceId, claim(taskId, deviceId))).toEqual({ outcome: 'accepted' });
    // `recordStatus` must not regress a claimed attempt back to `offered`.
    const regressed = await harness.stores.tasks.recordStatus(TENANT_A, {
      taskId,
      status: 'offered',
      agentRef: TEST_AGENT_REF,
    });
    expect(regressed).toMatchObject({ status: 'claimed', ownerDeviceId: deviceId, claimedExecutor: EXECUTOR });

    const claimedAttempt = (await harness.cloud.readTaskAttempt(TENANT_A, taskId))!;
    // Even if a corrupt row had `status: 'offered'` beside an existing owner,
    // `decideStoredAttempt` refuses overwriting the claimed executor or owner.
    expect(
      decideStoredAttempt({ ...claimedAttempt, status: 'offered' }, undefined, {
        type: 'claim',
        by: deviceId,
        executor: 'codex',
      }),
    ).toEqual({ decision: 'refuse', refusal: 'ExecutorMismatch' });
    expect(
      decideStoredAttempt({ ...claimedAttempt, status: 'offered', claimedExecutor: undefined }, undefined, {
        type: 'claim',
        by: deviceId,
        executor: 'codex',
      }),
    ).toEqual({ decision: 'refuse', refusal: 'AlreadyClaimed' });

    // `recordStatus` checks persisted terminal receipt evidence inside one
    // transaction: a conflicting status is refused, a matching status repairs
    // using the winning receipt's cause, and corrupt/tombstone receipts refuse.
    const receipted = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload('receipt-guard') });
    expect(await handleInboundEnvelope(stores, deviceId, claim(receipted.taskId, deviceId))).toEqual({ outcome: 'accepted' });
    await harness.stores.receipts.record(TENANT_A, {
      key: terminalReceiptKey(receipted.taskId),
      body: encodeEnvelope(createEnvelope('task.fail', {
        reason: 'boom',
        retryable: false,
        agentRef: TEST_AGENT_REF,
        executor: EXECUTOR,
      }, { taskId: receipted.taskId })),
    });
    const wrongStatus = await harness.stores.tasks.recordStatus(TENANT_A, {
      taskId: receipted.taskId,
      status: 'complete',
      agentRef: TEST_AGENT_REF,
    });
    expect(wrongStatus).toMatchObject({ status: 'claimed' });
    expect(wrongStatus?.terminalAt).toBeUndefined();
    const repaired = await harness.stores.tasks.recordStatus(TENANT_A, {
      taskId: receipted.taskId,
      status: 'failed',
      agentRef: TEST_AGENT_REF,
      terminalCause: 'wrong-caller-cause',
    });
    expect(repaired).toMatchObject({
      status: 'failed',
      terminalCause: 'boom',
      terminalAt: expect.any(String),
    });

    for (const badBody of ['not an envelope', JSON.stringify({ byokRedacted: 1, absent: true })]) {
      const guarded = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload('bad-receipt') });
      expect(await handleInboundEnvelope(stores, deviceId, claim(guarded.taskId, deviceId))).toEqual({ outcome: 'accepted' });
      await harness.stores.receipts.record(TENANT_A, { key: terminalReceiptKey(guarded.taskId), body: badBody });
      const untouched = await harness.stores.tasks.recordStatus(TENANT_A, {
        taskId: guarded.taskId,
        status: 'complete',
        agentRef: TEST_AGENT_REF,
      });
      expect(untouched).toMatchObject({ status: 'claimed' });
      expect(untouched?.terminalAt).toBeUndefined();
    }

    // `applyCommand(settle)` verifies proposed `terminalReceiptBody` matches
    // `report`, `executor`, and `terminalCause` before writing anything.
    const consistent = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload('settle-consistency') });
    expect(await handleInboundEnvelope(stores, deviceId, claim(consistent.taskId, deviceId))).toEqual({ outcome: 'accepted' });
    const failBody = encodeEnvelope(createEnvelope('task.fail', {
      reason: 'boom',
      retryable: false,
      agentRef: TEST_AGENT_REF,
      executor: EXECUTOR,
    }, { taskId: consistent.taskId }));
    const parsedFail = parseCanonicalTerminalReceipt(consistent.taskId, failBody)!;
    // Report contradicts body (`completed` report paired with `task.fail` body).
    expect(await harness.stores.tasks.applyCommand(TENANT_A, {
      taskId: consistent.taskId,
      type: 'settle',
      by: deviceId,
      executor: EXECUTOR.id,
      report: { kind: 'completed', result: '{"kind":"plain","summary":"fake"}' },
      terminalReceiptBody: failBody,
      terminalCause: 'boom',
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
    })).toMatchObject({ decision: 'corrupt_receipt', attempt: { status: 'claimed' } });
    // Executor contradicts body.
    expect(await harness.stores.tasks.applyCommand(TENANT_A, {
      taskId: consistent.taskId,
      type: 'settle',
      by: deviceId,
      executor: 'codex',
      report: parsedFail.report,
      terminalReceiptBody: failBody,
      terminalCause: 'boom',
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
    })).toMatchObject({ decision: 'corrupt_receipt', attempt: { status: 'claimed' } });
    // terminalCause contradicts body.
    expect(await harness.stores.tasks.applyCommand(TENANT_A, {
      taskId: consistent.taskId,
      type: 'settle',
      by: deviceId,
      executor: EXECUTOR.id,
      report: parsedFail.report,
      terminalReceiptBody: failBody,
      terminalCause: 'different-cause',
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
    })).toMatchObject({ decision: 'corrupt_receipt', attempt: { status: 'claimed' } });
    expect(await harness.stores.receipts.get(TENANT_A, terminalReceiptKey(consistent.taskId))).toBeUndefined();
    expect(await harness.cloud.readTaskAttempt(TENANT_A, consistent.taskId)).toMatchObject({ status: 'claimed' });
  });

  it('records the lifecycle a daemon actually reports', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('offered');

    await handleInboundEnvelope(stores, deviceId, claim(taskId, deviceId)).then((result) => result.outcome);
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('claimed');

    await handleInboundEnvelope(stores, deviceId, createEnvelope('task.started', {}, { taskId })).then((result) => result.outcome);
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('running');

    await handleInboundEnvelope(stores, deviceId, complete(taskId, 'done')).then((result) => result.outcome);
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('complete');
  });

  it('never writes into a tenant it was not bound to', async () => {
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, deviceId, { payload: offerPayload() });
    const foreign = tenantStoresFor(devicePrincipal(TENANT_B, deviceId), {
      core: harness.core,
      cloud: harness.stores,
      mailboxWake: harness.mailboxWake,
    });

    expect(await handleInboundEnvelope(foreign, deviceId, claim(taskId, deviceId)).then((result) => result.outcome)).toBe('rejected');

    // Tenant A's attempt is untouched, and tenant B gained no row for the id
    // it guessed.
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.ownerDeviceId).toBeUndefined();
    expect(await harness.cloud.readTaskAttempt(TENANT_B, taskId)).toBeUndefined();
    expect(await harness.cloud.readTerminalReceipt(tenantId('tenant-b'), taskId)).toBeUndefined();
  });
});

/** The first sealed golden line of each daemon type with a sealed branch (#654). */
const sealedGoldenPayloads = new Map<string, unknown>();
for (const raw of readFileSync(new URL('../../../../protocol/src/__tests__/golden/v9.envelopes.ndjson', import.meta.url), 'utf8').trimEnd().split('\n')) {
  const line = JSON.parse(raw) as { type: string; payload: unknown };
  // Version 1 sealed contents are release evidence that no decoder reads.
  if ((line.payload as { sealed?: { v?: unknown } }).sealed?.v === 1) continue;
  if ((DAEMON_TO_SERVER_TYPES as readonly string[]).includes(line.type) && isSealedPayload(line.type, line.payload)
    && !sealedGoldenPayloads.has(line.type)) sealedGoldenPayloads.set(line.type, line.payload);
}

function envelopeOfType(type: (typeof DAEMON_TO_SERVER_TYPES)[number], taskId: string, deviceId: string): Envelope {
  switch (type) {
    case 'task.claim':
      return createEnvelope('task.claim', { deviceId, agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
    case 'task.started':
      return createEnvelope('task.started', {}, { taskId });
    case 'task.decline':
      return createEnvelope('task.decline', { reason: 'no runtime', agentRef: TEST_AGENT_REF }, { taskId });
    case 'task.progress':
      return createEnvelope('task.progress', { seq: 1, events: [] }, { taskId });
    case 'task.artifact':
      return createEnvelope('task.artifact', { name: 'a', contentType: 'text/plain', inline: 'x' }, { taskId });
    case 'task.await_approval':
      return createEnvelope('task.await_approval', { summary: 'may I', approvalId: 'ap-1' }, { taskId });
    case 'task.complete':
      return createEnvelope('task.complete', { summary: 'ok', sessionRef: 's', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
    case 'task.fail':
      return createEnvelope('task.fail', { reason: 'nope', agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
    case 'task.cancelled':
      return createEnvelope('task.cancelled', { agentRef: TEST_AGENT_REF, executor: EXECUTOR }, { taskId });
    case 'task.approval_resolved':
      return createEnvelope(
        'task.approval_resolved',
        { approvalId: 'ap-1', decision: 'approve', resolvedBy: 'local', at: new Date().toISOString() },
        { taskId },
      );
    case 'task.steer_refused':
      return createEnvelope('task.steer_refused', { steerMessageId: '10000000-0000-4000-8000-000000000004', reason: 'task_not_active' }, { taskId });
    case 'agent.message.draft':
      return createEnvelope(type, { agentRef: { agentId: 'agent-inbound', profileRevision: 'profile-inbound' }, revision: 1, offset: 0, text: 'draft' }, { taskId });
    case 'agent.egress.reliable':
      return createEnvelope('agent.egress.reliable', {
        agentRef: { agentId: 'agent-inbound', profileRevision: 'profile-inbound' },
        sessionRef: 'session-inbound',
        policyRevision: 'policy-inbound',
        eventId: '10000000-0000-4000-8000-000000000001',
        cursor: 1,
        payload: { status: 'ok' },
        contentHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        byteCount: 15,
      });
    case 'agent.content.receipt':
      return createEnvelope('agent.content.receipt', {
        requestId: '10000000-0000-4000-8000-000000000002',
        eventId: '10000000-0000-4000-8000-000000000002',
        cursor: 2,
        surface: 'workspace',
        actor: { kind: 'user', id: 'actor-inbound-1' },
        agentRef: { agentId: 'agent-inbound', profileRevision: 'profile-inbound' },
        sessionRef: 'session-inbound',
        runtime: 'codex',
        cwd: '/workspace',
        policyRevision: 'policy-inbound',
        target: 'README.md',
        mimeType: 'text/plain',
        decodeAs: 'utf8',
        decision: 'allowed',
        byteCount: 15,
        contentHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        blobRef: {
          blobId: 'blob-inbound-1',
          contentHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          size: 15,
          contentType: 'text/plain',
        },
      });
    case 'agent.message.publish':
      return createEnvelope('agent.message.publish', {
        agentRef: { agentId: 'agent-inbound', profileRevision: 'profile-inbound' },
        sessionRef: 'session-inbound',
        contract: 'example.message.v1',
        messageId: '10000000-0000-4000-8000-000000000003',
        cursor: 1,
        contentType: 'text/markdown',
        body: 'hello',
        contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
        byteCount: 5,
      }, { taskId });
  }
}
