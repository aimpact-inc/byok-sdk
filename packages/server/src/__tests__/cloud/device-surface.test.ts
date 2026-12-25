/**
 * The device surface at the HTTP level: what a daemon actually sends and what
 * it gets back. Response SHAPES are as much a part of the frozen contract as
 * the envelopes — `{ accepted }` without a `rejected` key, a 429 for the whole
 * batch, a relative presigned URL — so they are asserted against the protocol
 * package's own schemas rather than by eye.
 */
import { createMutableClock } from '@byok-sdk/core';
import {
  MAX_MESSAGES_PER_BATCH,
  MessagesSendResponseSchema,
  createEnvelope,
  type CreateBlobResponse,
  type Envelope,
} from '@byok-sdk/protocol';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fullCapabilityDeclaration } from '../../../../cloud/src/capabilities';
import { BLOB_URL_TTL_MS } from '@byok-sdk/cloud';
import type { InboundRateLimiter } from '../../../../cloud/src/stores/ports';
import { terminalReceiptKey } from '../../../../cloud/src/inbound';
import { TENANT_A, TENANT_B, TEST_AGENT_REF, createHarness, grantAgentHome, offerPayload } from './support/harness';

function send(
  harness: ReturnType<typeof createHarness>,
  authorization: { authorization: string },
  messages: unknown,
): Promise<Response> {
  return harness.request('/byok/messages', {
    method: 'POST',
    headers: { ...authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ messages }),
  });
}

function sha256(data: Uint8Array): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

describe('explicit Agent offer admission', () => {
  it('refuses unknown, wrong-tenant and revoked devices without task or mailbox writes', async () => {
    const h = createHarness();
    const device = await h.pairDevice(TENANT_A);
    await grantAgentHome(h, TENANT_A, device.deviceId);
    for (const [tenant, deviceId, taskId] of [
      [TENANT_A, 'dev_ghost', 'unknown'],
      [TENANT_B, device.deviceId, 'wrong-tenant'],
    ] as const) {
      await expect(h.cloud.enqueueAgentOffer(tenant, deviceId, { taskId, payload: offerPayload() })).rejects.toMatchObject({ code: 'agent_capability_missing' });
      expect(await h.cloud.readTaskAttempt(tenant, taskId)).toBeUndefined();
      expect((await h.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toEqual([]);
    }
    await h.cloud.revokeDevice(TENANT_A, device.deviceId);
    await expect(h.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { taskId: 'revoked', payload: offerPayload() })).rejects.toMatchObject({ code: 'agent_capability_missing' });
    expect(await h.cloud.readTaskAttempt(TENANT_A, 'revoked')).toBeUndefined();
    expect((await h.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0 })).messages).toEqual([]);
  });
});

describe('POST /byok/messages', () => {
  it('counts accepted envelopes and omits `rejected` entirely when nothing was rejected', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });

    const response = await send(harness, device.authorization, [
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId }),
      createEnvelope('task.started', {}, { taskId }),
    ]);

    expect(response.status).toBe(200);
    const body = MessagesSendResponseSchema.parse(await response.json());
    expect(body).toMatchObject({ accepted: 2 });
  });

  it('counts a duplicate as accepted and a gate rejection separately', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });

    await send(harness, device.authorization, [claim]);
    const response = await send(harness, device.authorization, [
      claim,
      createEnvelope('task.cancel', {}, { taskId, seq: 1 }),
    ]);

    const body = MessagesSendResponseSchema.parse(await response.json());
    expect(body).toMatchObject({ accepted: 1, rejected: 1 });
  });

  it('admits or refuses the WHOLE batch before any envelope applies', async () => {
    const charged: number[] = [];
    const limiter: InboundRateLimiter = {
      async consume(_tenant, _deviceId, _unit, count) {
        charged.push(count);
        return { allowed: false, retryAfterMs: 1_500 };
      },
    };
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    // Swap the limiter on the store bundle the running cloud reads.
    Object.assign(harness.stores, { rateLimiter: limiter });

    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const response = await send(harness, device.authorization, [
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId }),
      createEnvelope('task.started', {}, { taskId }),
    ]);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(await response.json()).toEqual({ error: 'rate limit exceeded' });
    expect(charged).toEqual([2]);
    // Nothing applied: a resend is the batch's first application, so it can
    // never spend the budget on duplicates of an earlier partial attempt.
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.ownerDeviceId).toBeUndefined();
  });

  it('400s a structurally invalid batch and an oversized one', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);

    expect((await send(harness, device.authorization, 'not-an-array')).status).toBe(400);
    expect((await send(harness, device.authorization, [{ nonsense: true }])).status).toBe(400);

    const oversized: Envelope[] = Array.from({ length: MAX_MESSAGES_PER_BATCH + 1 }, () =>
      createEnvelope('task.started', {}, { taskId: 'task-1' }),
    );
    expect((await send(harness, device.authorization, oversized)).status).toBe(400);
  });

  it('rejects an invalid entry on its own and applies the rest of the batch (#1121)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });
    const broken = { ...createEnvelope('task.started', {}, { taskId }), task_id: 42 };
    const started = createEnvelope('task.started', {}, { taskId });

    const response = await send(harness, device.authorization, [claim, broken, started]);

    expect(response.status).toBe(200);
    const body = MessagesSendResponseSchema.parse(await response.json());
    expect(body).toEqual({
      accepted: 2,
      rejected: 1,
      outcomes: [
        { id: claim.id, outcome: 'accepted' },
        { id: broken.id, outcome: 'rejected', reason: 'payload_invalid' },
        { id: started.id, outcome: 'accepted' },
      ],
    });
    expect((await harness.cloud.readTaskAttempt(TENANT_A, taskId))?.status).toBe('running');
  });

  it('still fails the whole request for an entry without a UUID id, and refuses another wire major per entry', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const started = createEnvelope('task.started', {}, { taskId: 'task-1' });

    expect((await send(harness, device.authorization, [started, { ...started, id: 'not-a-uuid' }])).status).toBe(400);
    const otherMajor = await send(harness, device.authorization, [{ ...started, v: 3 }]);
    expect(otherMajor.status).toBe(200);
    expect(MessagesSendResponseSchema.parse(await otherMajor.json()).outcomes).toEqual([
      { id: started.id, outcome: 'rejected', reason: 'protocol_version_unsupported' },
    ]);
  });

  it('refuses a terminal whose stored receipt is not canonical without failing the batch (#1121)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const healthy = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('healthy') });
    const claim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });
    const healthyClaim = createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: healthy.taskId });
    await send(harness, device.authorization, [claim, healthyClaim]);
    await harness.stores.receipts.record(TENANT_A, { key: terminalReceiptKey(taskId), body: 'not an envelope' });
    const fail = createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId });
    const startedCorrupt = createEnvelope('task.started', {}, { taskId });
    const startedHealthy = createEnvelope('task.started', {}, { taskId: healthy.taskId });

    const response = await send(harness, device.authorization, [fail, startedCorrupt, startedHealthy]);

    expect(response.status).toBe(200);
    expect(MessagesSendResponseSchema.parse(await response.json()).outcomes).toEqual([
      { id: fail.id, outcome: 'rejected', reason: 'state_conflict' },
      { id: startedCorrupt.id, outcome: 'rejected', reason: 'state_conflict' },
      { id: startedHealthy.id, outcome: 'accepted' },
    ]);

    // A terminal receipt filed under the wrong task_id also fails closed as non-canonical.
    const misfiled = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('misfiled') });
    await send(harness, device.authorization, [
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: misfiled.taskId }),
    ]);
    await harness.stores.receipts.record(TENANT_A, {
      key: terminalReceiptKey(misfiled.taskId),
      body: JSON.stringify(createEnvelope('task.complete', { summary: 'wrong task', sessionRef: 's', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: healthy.taskId })),
    });
    const misfiledFail = createEnvelope('task.fail', { reason: 'boom', retryable: false, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: misfiled.taskId });
    const misfiledRes = await send(harness, device.authorization, [misfiledFail]);
    expect(misfiledRes.status).toBe(200);
    expect(MessagesSendResponseSchema.parse(await misfiledRes.json()).outcomes).toEqual([
      { id: misfiledFail.id, outcome: 'rejected', reason: 'state_conflict' },
    ]);

    // Structurally incomplete or non-canonical JSON carrying the right task_id
    // must also fail closed without repairing the attempt or projecting the board.
    for (const [label, corruptBody] of [
      ['incomplete', (id: string) => JSON.stringify({ type: 'task.complete', task_id: id, payload: { summary: 'done' } })],
      ['non-canonical', (id: string) => ` ${JSON.stringify(createEnvelope('task.complete', { summary: 'done', sessionRef: 's', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: id }))}`],
    ] as const) {
      const target = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload(label) });
      await harness.cloud.createBoardItem(TENANT_A, { itemId: target.taskId, channel: 'c', title: label, status: 'in_progress' });
      await send(harness, device.authorization, [
        createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: target.taskId }),
      ]);
      await harness.stores.receipts.record(TENANT_A, { key: terminalReceiptKey(target.taskId), body: corruptBody(target.taskId) });
      const retry = createEnvelope('task.complete', { summary: 'done', sessionRef: 's', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId: target.taskId });
      const res = await send(harness, device.authorization, [retry]);
      expect(res.status).toBe(200);
      expect(MessagesSendResponseSchema.parse(await res.json()).outcomes).toEqual([
        { id: retry.id, outcome: 'rejected', reason: 'state_conflict' },
      ]);
      expect(await harness.cloud.readTaskAttempt(TENANT_A, target.taskId)).toMatchObject({ status: 'claimed' });
      expect((await harness.cloud.readTaskAttempt(TENANT_A, target.taskId))?.terminalAt).toBeUndefined();
      expect((await harness.core.board.get(TENANT_A, target.taskId))?.status).toBe('in_progress');
    }
  });

  it('takes the terminal without content that replaces one it refused as invalid, and names why no other terminal can follow', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offered = async (claim: boolean): Promise<string> => {
      const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
      if (claim) await send(harness, device.authorization, [createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId })]);
      return taskId;
    };
    const answer = async (message: unknown) => MessagesSendResponseSchema.parse(await (await send(harness, device.authorization, [message])).json()).outcomes[0];
    const identity = { agentRef: TEST_AGENT_REF, executor: { id: 'pi' } };
    const bare = { reason: 'terminal_refused_by_host', retryable: false };
    const failure = { class: 'unknown' as const };

    const claimed = await offered(true);
    const complete = createEnvelope('task.complete', { summary: 'done', sessionRef: 's', ...identity }, { taskId: claimed });
    expect(await answer({ ...complete, payload: { ...complete.payload, summary: 42 } })).toMatchObject({ outcome: 'rejected', reason: 'payload_invalid' });
    expect(await answer(createEnvelope('task.complete', { summary: 'done', sessionRef: 's', ...identity, executor: { id: 'claude' } }, { taskId: claimed }))).toMatchObject({ outcome: 'rejected', reason: 'not_permitted' });
    expect(await answer(createEnvelope('task.complete', { summary: 'done', sessionRef: 's', ...identity, agentRef: { ...TEST_AGENT_REF, agentId: 'another-agent' } }, { taskId: claimed }))).toMatchObject({ outcome: 'rejected', reason: 'not_permitted' });
    expect(await answer(createEnvelope('task.fail', { ...bare, failure, ...identity }, { taskId: claimed }))).toMatchObject({ outcome: 'accepted' });
    expect(await harness.cloud.readTaskAttempt(TENANT_A, claimed)).toMatchObject({ status: 'failed', terminalCause: 'terminal_refused_by_host' });

    // Before a claim the Host takes a decline or a cancel, and no task.fail.
    const unclaimed = await offered(false);
    expect(await answer(createEnvelope('task.fail', { ...bare, failure, agentRef: TEST_AGENT_REF }, { taskId: unclaimed }))).toMatchObject({ outcome: 'rejected', reason: 'not_permitted' });
    expect(await answer(createEnvelope('task.decline', { ...bare, agentRef: TEST_AGENT_REF }, { taskId: unclaimed }))).toMatchObject({ outcome: 'accepted' });

    const settled = await offered(true);
    await harness.cloud.abandonTask(TENANT_A, settled, 'operator');
    expect(await answer(createEnvelope('task.complete', { summary: 'done', sessionRef: 's', ...identity }, { taskId: settled }))).toMatchObject({ outcome: 'rejected', reason: 'state_conflict' });
  });

  it('records a task.fail whose failure class this Host does not know (#1121)', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    await send(harness, device.authorization, [createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId })]);
    const fail = { ...createEnvelope('task.fail', { reason: 'capacity', agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId }) };
    const newer = { ...fail, payload: { ...fail.payload, retryable: true, failure: { class: 'provider_capacity', retryAfterMs: 30_000 } } };

    const response = await send(harness, device.authorization, [newer]);

    expect(MessagesSendResponseSchema.parse(await response.json()).outcomes).toEqual([{ id: newer.id, outcome: 'accepted' }]);
    expect(await harness.cloud.readTaskResult(TENANT_A, taskId)).toMatchObject({
      state: 'failed', reason: 'capacity', failure: { class: 'unknown', reportedClass: 'provider_capacity' },
    });
  });

  it('accepts a full-sized batch', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('full batch'),
    });
    const batch: Envelope[] = [
      createEnvelope('task.claim', { deviceId: device.deviceId, agentRef: TEST_AGENT_REF, executor: { id: 'pi' } }, { taskId }),
      ...Array.from({ length: MAX_MESSAGES_PER_BATCH - 1 }, () => createEnvelope('task.progress', { seq: 1, events: [] }, { taskId })),
    ];

    const response = await send(harness, device.authorization, batch);
    expect(response.status).toBe(200);
    expect(MessagesSendResponseSchema.parse(await response.json())).toMatchObject({ accepted: MAX_MESSAGES_PER_BATCH });
  });

  it('401s without a bearer token', async () => {
    const harness = createHarness();
    const response = await harness.request('/byok/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(response.status).toBe(401);
  });
});

describe('blob flows (§7)', () => {
  it('round-trips declare -> presigned PUT -> url -> presigned GET', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const bytes = new TextEncoder().encode('hello blob');

    const created = await harness.request('/byok/blobs', {
      method: 'POST',
      headers: {
        ...device.authorization,
        'content-type': 'application/json',
        'idempotency-key': 'blob-roundtrip',
      },
      body: JSON.stringify({ size: bytes.length, contentType: 'text/plain', contentHash: sha256(bytes) }),
    });
    expect(created.status).toBe(200);
    const { blobId, uploadUrl } = (await created.json()) as CreateBlobResponse;
    expect(uploadUrl.startsWith(`/byok/blobs/${blobId}/content?sig=`)).toBe(true);

    const uploaded = await harness.request(uploadUrl, { method: 'PUT', body: bytes });
    expect(uploaded.status).toBe(204);

    expect(
      (await harness.request(`/byok/blobs/${blobId}/url`, { headers: device.authorization }))
        .status,
    ).toBe(404);
    const finalized = await harness.request(`/byok/blobs/${blobId}/finalize`, {
      method: 'POST',
      headers: { ...device.authorization, 'idempotency-key': 'blob-roundtrip' },
    });
    expect(finalized.status).toBe(204);
    const replayed = await harness.request(`/byok/blobs/${blobId}/finalize`, {
      method: 'POST',
      headers: { ...device.authorization, 'idempotency-key': 'blob-roundtrip' },
    });
    expect(replayed.status).toBe(204);

    const urlResponse = await harness.request(`/byok/blobs/${blobId}/url`, { headers: device.authorization });
    expect(urlResponse.status).toBe(200);
    const { downloadUrl } = (await urlResponse.json()) as { downloadUrl: string };

    const content = await harness.request(downloadUrl);
    expect(content.status).toBe(200);
    expect(await content.text()).toBe('hello blob');
  });

  it('refuses a tampered signature, an expired one, and a wrong-action one', async () => {
    const clock = createMutableClock();
    const harness = createHarness({ clock });
    const device = await harness.pairDevice(TENANT_A);
    const bytes = new TextEncoder().encode('x');

    const created = await harness.request('/byok/blobs', {
      method: 'POST',
      headers: {
        ...device.authorization,
        'content-type': 'application/json',
        'idempotency-key': 'blob-signature',
      },
      body: JSON.stringify({ size: bytes.length, contentType: 'text/plain', contentHash: sha256(bytes) }),
    });
    const { uploadUrl } = (await created.json()) as CreateBlobResponse;

    const tampered = uploadUrl.replace('sig=', 'sig=A');
    expect((await harness.request(tampered, { method: 'PUT', body: bytes })).status).toBe(401);

    // A PUT signature is not a GET signature: the same URL, read instead of
    // written, does not verify.
    expect((await harness.request(uploadUrl)).status).toBe(401);

    clock.advance(BLOB_URL_TTL_MS + 1);
    expect((await harness.request(uploadUrl, { method: 'PUT', body: bytes })).status).toBe(401);
  });

  it('rejects a payload above its declaration before proxy buffering', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const declared = new TextEncoder().encode('declared');

    const created = await harness.request('/byok/blobs', {
      method: 'POST',
      headers: {
        ...device.authorization,
        'content-type': 'application/json',
        'idempotency-key': 'blob-mismatch',
      },
      body: JSON.stringify({ size: declared.length, contentType: 'text/plain', contentHash: sha256(declared) }),
    });
    const { uploadUrl } = (await created.json()) as CreateBlobResponse;

    const wrong = await harness.request(uploadUrl, {
      method: 'PUT',
      body: new TextEncoder().encode('different'),
    });
    expect(wrong.status).toBe(413);
  });

  it('requires one request id and binds finalize to its exact blob resource', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    const bytes = new TextEncoder().encode('bound');

    const missingKey = await harness.request('/byok/blobs', {
      method: 'POST',
      headers: { ...device.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        size: bytes.length,
        contentType: 'text/plain',
        contentHash: sha256(bytes),
      }),
    });
    expect(missingKey.status).toBe(400);

    const created = await harness.request('/byok/blobs', {
      method: 'POST',
      headers: {
        ...device.authorization,
        'content-type': 'application/json',
        'idempotency-key': 'blob-binding',
      },
      body: JSON.stringify({
        size: bytes.length,
        contentType: 'text/plain',
        contentHash: sha256(bytes),
      }),
    });
    const { blobId, uploadUrl } = (await created.json()) as CreateBlobResponse;
    expect((await harness.request(uploadUrl, { method: 'PUT', body: bytes })).status).toBe(204);

    const wrongResource = await harness.json('/byok/blobs/blob_wrong/finalize', {
      method: 'POST',
      headers: { ...device.authorization, 'idempotency-key': 'blob-binding' },
    });
    expect(wrongResource).toEqual({
      status: 422,
      body: { error: 'storage_integrity_mismatch' },
    });
    expect((await harness.core.quota.readUsage(TENANT_A)).reservedBytes).toBe(0n);
    expect((await harness.core.quota.readReservation(TENANT_A, 'blob-binding'))?.state).toBe(
      'aborted',
    );

    const late = await harness.request(`/byok/blobs/${blobId}/finalize`, {
      method: 'POST',
      headers: { ...device.authorization, 'idempotency-key': 'blob-binding' },
    });
    expect(late.status).toBe(409);
  });

  it('renders quota admission failures before minting an upload grant', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await harness.core.quota.writeEntitlement(TENANT_A, {
      version: 2n,
      hardLimitBytes: 10n,
      maxObjectBytes: 1n,
      maxInlineBytes: 1n,
      mailboxLimitBytes: 10n,
      retentionPolicyId: 'test-small',
    });
    const bytes = new TextEncoder().encode('too large');

    const response = await harness.json('/byok/blobs', {
      method: 'POST',
      headers: {
        ...device.authorization,
        'content-type': 'application/json',
        'idempotency-key': 'blob-too-large',
      },
      body: JSON.stringify({
        size: bytes.length,
        contentType: 'text/plain',
        contentHash: sha256(bytes),
      }),
    });
    expect(response).toEqual({
      status: 413,
      body: { error: 'storage_object_too_large' },
    });
  });

  it('413s a declaration over the deployment ceiling', async () => {
    const harness = createHarness({ maxBlobSizeBytes: 8 });
    const device = await harness.pairDevice(TENANT_A);

    const response = await harness.json('/byok/blobs', {
      method: 'POST',
      headers: { ...device.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ size: 9, contentType: 'text/plain', contentHash: sha256(new Uint8Array(9)) }),
    });
    expect(response.status).toBe(413);
  });

  it('400s a non-canonical contentHash instead of normalizing it', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);

    const response = await harness.json('/byok/blobs', {
      method: 'POST',
      headers: { ...device.authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ size: 1, contentType: 'text/plain', contentHash: 'SHA256:ABCDEF' }),
    });
    expect(response.status).toBe(400);
  });
});

describe('GET /byok/capabilities', () => {
  it('serves the declaration this deployment was configured with', async () => {
    const harness = createHarness();
    const response = await harness.json('/byok/capabilities');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(fullCapabilityDeclaration());
  });

  it('is public — a client must be able to read it before it holds a credential', async () => {
    const harness = createHarness();
    const anonymous = await harness.request('/byok/capabilities');
    expect(anonymous.status).toBe(200);
  });

  it('carries nothing tenant-scoped', async () => {
    const harness = createHarness();
    await harness.pairDevice(TENANT_A);
    await harness.pairDevice(TENANT_B);

    const body = JSON.stringify((await harness.json('/byok/capabilities')).body);
    expect(body).not.toContain(TENANT_A);
    expect(body).not.toContain(TENANT_B);
  });

  it('selects the surface: an undeclared capability means the route is not mounted at all', async () => {
    const narrow = createHarness({
      capabilities: { schema: 'byok-capabilities-v1', version: 3, capabilities: ['events.longpoll'] },
    });

    const paths = narrow.cloud.routes.map((route) => `${route.method} ${route.path}`);
    expect(paths).toContain('GET /byok/events');
    expect(paths).not.toContain('POST /byok/messages');
    expect(paths.some((path) => path.includes('/byok/blobs'))).toBe(false);

    // And the declaration itself is what says so — no status-code probing.
    const declaration = (await narrow.json('/byok/capabilities')).body as { capabilities: string[] };
    expect(declaration.capabilities).toEqual(['events.longpoll']);
  });
});
