import { createHash } from 'node:crypto';
import { attemptId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { BLOB_URL_TTL_MS } from '@byok-sdk/store/internal';
import { type CapabilityDeclaration, type CreateBlobResponse, type Envelope, MAX_MESSAGES, createEnvelope } from '@byok-sdk/wire';
import { MessagesSendResponseSchema, readTaskFailure } from '@byok-sdk/wire/internal';
import { beforeEach, describe, expect, it } from 'vitest';
import { fullCapabilityDeclaration } from '../../capabilities';
import {
  type AppHarness, type PairedDevice, TENANT_A, TENANT_B, TEST_AGENT_REF, claimOf, completeOf, createAppHarness, failOf, grant, nowOf, say, startedOf, submitRun,
} from './support/harness';

const sha256 = (data: Uint8Array) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

let harness: AppHarness;
let device: PairedDevice;
beforeEach(async () => {
  harness = createAppHarness();
  device = await harness.pairDevice(TENANT_A);
  await grant(harness, device);
});

it('gives work to a device of the same tenant only', async () => {
  await expect(submitRun(harness, { tenant: TENANT_B, deviceId: device.deviceId }, 'work')).rejects.toMatchObject({ code: 'not_registered' });
  expect(await harness.runs.get(TENANT_B, runId('work'))).toBeNull();
  expect(await harness.runs.store.deliveries(TENANT_B, installationId(device.deviceId), 0, 1)).toEqual([]);
});

describe('POST /byok/messages', () => {
  const send = (messages: unknown) => harness.request('/byok/messages', {
    method: 'POST', headers: { ...device.authorization, 'content-type': 'application/json' }, body: JSON.stringify({ messages }),
  });
  const answer = async (...messages: unknown[]) => {
    const response = await send(messages);
    expect(response.status).toBe(200);
    return MessagesSendResponseSchema.parse(await response.json());
  };

  it('counts a repeated message as accepted, and tells of refusals only when there are some', async () => {
    const task = await submitRun(harness, device, 'work');
    const [claim, started] = [claimOf(device, task), startedOf(task)];
    expect(await answer(claim, started)).toEqual({
      accepted: 2, outcomes: [{ id: claim.id, outcome: 'accepted' }, { id: started.id, outcome: 'accepted' }],
    });
    const cancel = createEnvelope('task.cancel', {}, { taskId: task, seq: 1 });
    expect(await answer(claim, cancel)).toEqual({
      accepted: 1, rejected: 1, outcomes: [{ id: claim.id, outcome: 'duplicate' }, { id: cancel.id, outcome: 'rejected', reason: 'unsupported' }],
    });
  });

  it.each([
    ['no list', 'not-an-array'], ['an entry that is no envelope', [{ nonsense: true }]],
    ['an entry without a UUID', [{ ...startedOf('work.1') }, { ...startedOf('work.1'), id: 'not-a-uuid' }]],
    ['too many entries', Array.from({ length: MAX_MESSAGES + 1 }, () => startedOf('work.1'))],
  ])('refuses the whole request for %s', async (_, messages) => {
    expect((await send(messages)).status).toBe(400);
  });

  it('takes as many messages as a request can have', async () => {
    const task = await submitRun(harness, device, 'work');
    const progress = Array.from({ length: MAX_MESSAGES - 1 }, () => createEnvelope('task.progress', { seq: 1, events: [] }, { taskId: task }));
    expect(await answer(claimOf(device, task), ...progress)).toMatchObject({ accepted: MAX_MESSAGES });
  });

  it('refuses an invalid entry alone, and applies the others', async () => {
    const task = await submitRun(harness, device, 'work');
    const [claim, started, older] = [claimOf(device, task), startedOf(task), { ...startedOf(task), v: 3 }];
    const broken = { ...startedOf(task), task_id: 42 };
    expect(await answer(claim, broken, older, started)).toEqual({
      accepted: 2, rejected: 2, outcomes: [
        { id: claim.id, outcome: 'accepted' }, { id: broken.id, outcome: 'rejected', reason: 'payload_invalid' },
        { id: older.id, outcome: 'rejected', reason: 'protocol_version_unsupported' }, { id: started.id, outcome: 'accepted' },
      ],
    });
    expect((await harness.runs.attempt(TENANT_A, attemptId(task)))?.phase.phase).toBe('running');
  });

  it('takes a last report without content in place of one that it refused', async () => {
    const bare = { reason: 'terminal_refused_by_host', retryable: false, failure: { class: 'unknown' } } as const;
    const complete = completeOf('refused.1');
    await submitRun(harness, device, 'refused');
    expect(await say(harness, device, claimOf(device, 'refused.1'), { ...complete, payload: { ...complete.payload, summary: 42 } } as unknown as Envelope, failOf('refused.1', bare)))
      .toEqual(['accepted', 'rejected: payload_invalid', 'accepted']);
    expect(runConclusion((await harness.runs.get(TENANT_A, runId('refused')))!)).toEqual({ kind: 'failed', reason: 'terminal_refused_by_host' });

    // Before a claim a device can only decline.
    const unclaimed = await submitRun(harness, device, 'unclaimed');
    const decline = createEnvelope('task.decline', { reason: bare.reason, retryable: false, agentRef: TEST_AGENT_REF }, { taskId: unclaimed });
    expect(await say(harness, device, failOf(unclaimed, { ...bare, executor: undefined }), decline)).toEqual(['rejected: not_permitted', 'accepted']);

    const retired = await submitRun(harness, device, 'retired');
    await say(harness, device, claimOf(device, retired));
    await harness.runs.apply(TENANT_A, { kind: 'execute', run: runId('retired'), command: { type: 'retire', cause: 'operator' } }, nowOf(harness));
    expect(await say(harness, device, completeOf(retired))).toEqual(['rejected: state_conflict']);
  });

  it('keeps a failure whose class it does not know', async () => {
    const task = await submitRun(harness, device, 'work');
    await say(harness, device, claimOf(device, task));
    const failed = failOf(task, { reason: 'capacity', retryable: true });
    const newer = { ...failed, payload: { ...failed.payload, failure: { class: 'provider_capacity', retryAfterMs: 30_000 } } } as unknown as Envelope;
    expect(await say(harness, device, newer)).toEqual(['accepted']);
    const kept = (await harness.runs.terminal(TENANT_A, attemptId(task)))?.envelope;
    if (kept?.type !== 'task.fail') throw new Error('no failure');
    expect(kept.payload).toEqual(newer.payload);
    expect(readTaskFailure(kept.payload.failure!)).toEqual({ class: 'unknown', reportedClass: 'provider_capacity' });
  });
});

describe('the blobs of a device', () => {
  const declare = (bytes: Uint8Array, key: string | undefined, more: object = {}, on = harness, by = device) => on.json('/byok/blobs', {
    method: 'POST',
    headers: { ...by.authorization, 'content-type': 'application/json', ...(key === undefined ? {} : { 'idempotency-key': key }) },
    body: JSON.stringify({ size: bytes.length, contentType: 'text/plain', contentHash: sha256(bytes), ...more }),
  });
  const upload = async (bytes: Uint8Array, key: string) => (await declare(bytes, key)).body as CreateBlobResponse;
  const put = async (url: string, body: Uint8Array) => (await harness.request(url, { method: 'PUT', body: body.slice() })).status;
  const finalize = async (blobId: string, key: string) => (await harness.json(`/byok/blobs/${blobId}/finalize`, {
    method: 'POST', headers: { ...device.authorization, 'idempotency-key': key },
  }));
  const text = (value: string) => new TextEncoder().encode(value);

  it('come back as they were sent, once the device finished them', async () => {
    const bytes = text('hello blob');
    const { blobId, uploadUrl } = await upload(bytes, 'one');
    expect(uploadUrl.startsWith(`/byok/blobs/${blobId}/content?sig=`)).toBe(true);
    expect(await put(uploadUrl, bytes)).toBe(204);
    const urlOf = () => harness.json(`/byok/blobs/${blobId}/url`, { headers: device.authorization });
    expect((await urlOf()).status).toBe(404);
    expect([(await finalize(blobId, 'one')).status, (await finalize(blobId, 'one')).status]).toEqual([204, 204]);
    const { status, body } = await urlOf();
    expect(status).toBe(200);
    const content = await harness.request((body as { downloadUrl: string }).downloadUrl);
    expect([content.status, await content.text()]).toEqual([200, 'hello blob']);
  });

  it('need a signature that is whole, in time and for this action', async () => {
    const clock = createMutableClock();
    harness = createAppHarness({ clock });
    device = await harness.pairDevice(TENANT_A);
    const bytes = text('x');
    const { uploadUrl } = await upload(bytes, 'one');
    expect(await put(uploadUrl.replace('sig=', 'sig=A'), bytes)).toBe(401);
    expect((await harness.request(uploadUrl)).status).toBe(401);
    clock.advance(BLOB_URL_TTL_MS + 1);
    expect(await put(uploadUrl, bytes)).toBe(401);
  });

  it('have no more bytes than the device declared', async () => {
    const { uploadUrl } = await upload(text('declared'), 'one');
    expect(await put(uploadUrl, text('different'))).toBe(413);
  });

  it('belong to one request, and a wrong end of it gives the space back', async () => {
    const bytes = text('bound');
    expect((await declare(bytes, undefined)).status).toBe(400);
    const { blobId, uploadUrl } = await upload(bytes, 'one');
    expect(await put(uploadUrl, bytes)).toBe(204);
    expect(await finalize('blob_wrong', 'one')).toEqual({ status: 422, body: { error: 'storage_integrity_mismatch' } });
    expect((await harness.core.quota.readUsage(TENANT_A)).reservedBytes).toBe(0n);
    expect((await harness.core.quota.readReservation(TENANT_A, 'one'))?.state).toBe('aborted');
    expect((await finalize(blobId, 'one')).status).toBe(409);
  });

  it('are refused before the upload when they are too large or named wrongly', async () => {
    expect((await declare(text('x'), 'hash', { contentHash: 'SHA256:ABCDEF' })).status).toBe(400);
    await harness.core.quota.writeEntitlement(TENANT_A, {
      version: 2n, hardLimitBytes: 10n, maxObjectBytes: 1n, maxInlineBytes: 1n, mailboxLimitBytes: 10n, retentionPolicyId: 'small',
    });
    expect(await declare(text('too large'), 'quota')).toEqual({ status: 413, body: { error: 'storage_object_too_large' } });
    const small = createAppHarness({ maxBlobSizeBytes: 8 });
    expect((await declare(new Uint8Array(9), 'ceiling', {}, small, await small.pairDevice(TENANT_A))).status).toBe(413);
  });
});

it('tells everybody what this deployment can do, and serves only that', async () => {
  expect(await harness.json('/byok/capabilities')).toEqual({ status: 200, body: fullCapabilityDeclaration() });
  const capabilities = { schema: 'byok-capabilities-v1', version: 3, capabilities: ['events.longpoll'] } satisfies CapabilityDeclaration;
  const narrow = createAppHarness({ capabilities });
  expect(await narrow.json('/byok/capabilities')).toEqual({ status: 200, body: capabilities });
  const paths = narrow.app.routes.map(({ method, path }) => `${method} ${path}`);
  expect(paths).toContain('GET /byok/events');
  expect(paths.filter((path) => path.includes('/byok/messages') || path.includes('/byok/blobs'))).toEqual([]);
});
