import { createInProcessMailboxWake } from '@byok-sdk/cloud';
/**
 * Mailbox cursor semantics as the device surface exposes them.
 *
 * The core contract's load-bearing rule is "reading is not acknowledging", and
 * a long-poll route is the easiest place in the system to break it: answering
 * a poll by advancing the cursor to whatever was just handed out would look
 * correct in every happy-path test and would silently drop work the instant a
 * daemon crashed between receiving an envelope and journaling it.
 */
import { createMutableClock, isCoreConflictError, type TenantId } from '@byok-sdk/core';
import { decodeEnvelope } from '@byok-sdk/protocol';
import { describe, expect, it } from 'vitest';
import { createHmacTokenSigner } from '../../../../cloud/src/auth/tokens';
import { fullCapabilityDeclaration } from '../../../../cloud/src/capabilities';
import { AGENT_HOME_CONTRACT_CAPABILITY, createByokCloud } from '../../../../cloud/src/cloud';
import { createSqliteByokCloud } from './support/sqlite-cloud';
import { isCloudError } from '../../../../cloud/src/errors';
import { TEST_HARNESSES, TENANT_A, createHarness, decodeEventsPage, grantAgentHome, offerPayload, TEST_AGENT_REF, type DecodedEventsPage } from './support/harness';

async function poll(
  harness: ReturnType<typeof createHarness>,
  authorization: { authorization: string },
  cursor?: number,
): Promise<DecodedEventsPage> {
  const query = cursor === undefined ? '' : `?cursor=${cursor}`;
  const response = await harness.request(`/byok/events${query}`, { headers: authorization });
  expect(response.status).toBe(200);
  return decodeEventsPage(await response.json());
}

describe('GET /byok/events cursor semantics', () => {
  it('delivers a logical-toolset Agent offer with its gated requiredToolsets field', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await harness.stores.devices.recordCapabilities(TENANT_A, {
      deviceId: device.deviceId,
      harnesses: TEST_HARNESSES,
      capabilities: [AGENT_HOME_CONTRACT_CAPABILITY, 'toolset-selection'],
    });
    const enqueued = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: {
        ...offerPayload('find qualified leads'),
        target: { lane: 'harness' as const, harnessId: 'claude' as const, selection: { mode: 'device-default' as const } },
        requiredToolsets: ['acme'],
      },
    });

    const page = await poll(harness, device.authorization);
    // Wire v7 removed the server capability channel from the events page.
    expect(page).not.toHaveProperty('capabilities');
    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.type).toBe('task.offer');
    expect(page.events[0]).toEqual(enqueued.envelope);
    expect(JSON.stringify(page.events[0])).not.toMatch(/command|args|secret/i);
  });

  it('replays the same page for as long as the daemon keeps reporting the same cursor', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('first') });

    const first = await poll(harness, device.authorization);
    const second = await poll(harness, device.authorization, 0);

    expect(first.events).toHaveLength(1);
    expect(second.events).toEqual(first.events);
    // Reading moved nothing: the device's durable ack position is still zero.
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(0);
  });

  it('treats the cursor the daemon brings back on its NEXT poll as the only ack', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });

    const first = await poll(harness, device.authorization);
    expect(first.cursor).toBe(offer.seq);

    const second = await poll(harness, device.authorization, first.cursor);
    expect(second.events).toEqual([]);
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(offer.seq);
  });

  it('hands back events in seq order, and only the ones past the cursor', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const one = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('one') });
    const two = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('two') });

    const all = await poll(harness, device.authorization);
    expect(all.events.map((event) => event.seq)).toEqual([one.seq, two.seq]);

    const rest = await poll(harness, device.authorization, one.seq);
    expect(rest.events.map((event) => event.seq)).toEqual([two.seq]);
  });

  it('scans past a filtered cancelled offer so a one-row page still delivers the following cancel', async () => {
    const harness = createHarness({ eventsPageLimit: 1 });
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    await harness.cloud.cancelTask(TENANT_A, offer.taskId, 'stop before lease');

    const page = await poll(harness, device.authorization);

    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ type: 'task.cancel', task_id: offer.taskId, seq: 2 });
    expect(page.cursor).toBe(2);
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(0);
  });

  it('does not treat a cursor at or below the ack position as an ack attempt', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const delivered = await poll(harness, device.authorization);
    expect(delivered.cursor).toBe(offer.seq);
    await poll(harness, device.authorization, delivered.cursor);

    // A daemon that lost its journal and polls from zero must not crash the
    // route with a cursor regression — and must not un-ack what it acked.
    const replay = await poll(harness, device.authorization, 0);
    expect(replay.events).toEqual([]);
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(offer.seq);
  });

  it('leaves the store as the authority on an actual cursor regression', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    await harness.core.mailbox.recordDelivery(TENANT_A, {
      deviceId: device.deviceId,
      deliveredSeq: 1,
    });
    await harness.core.mailbox.advanceCursor(TENANT_A, { deviceId: device.deviceId, ackedSeq: 1 });

    await expect(
      harness.core.mailbox.advanceCursor(TENANT_A, { deviceId: device.deviceId, ackedSeq: 0 }),
    ).rejects.toSatisfy((error: unknown) => isCoreConflictError(error, 'mailbox_cursor_regression'));
  });

  it('400s a cursor that is not a non-negative integer', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);

    for (const cursor of ['-1', '1.5', 'abc', 'NaN']) {
      const response = await harness.json(`/byok/events?cursor=${cursor}`, { headers: device.authorization });
      expect(response.status, `cursor=${cursor}`).toBe(400);
      expect(response.body).toEqual({ error: 'invalid cursor' });
    }

    // An EMPTY `cursor=` parses as 0 here exactly as it does on the reference
    // server (`Number('') === 0`) — parity includes the edges.
    expect((await harness.json('/byok/events?cursor=', { headers: device.authorization })).status).toBe(200);
  });

  it('rejects unsafe and future cursors before they can acknowledge or strand a later envelope', async () => {
    const harness = createHarness({ longPollHoldMs: 0 });
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const futureCursor = Number.MAX_SAFE_INTEGER;

    // On unfixed source, this is accepted as an acknowledgement despite never
    // having been returned by the server. A daemon that uses its returned
    // cursor thereafter cannot read the later envelope at its lower sequence.
    const forged = await harness.json(`/byok/events?cursor=${futureCursor}`, { headers: device.authorization });
    const cursorAfterForge = await harness.core.mailbox.readCursor(TENANT_A, device.deviceId);
    const later = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload('later') });
    const delivered = await poll(harness, device.authorization, 0);

    // Keep the failure artifact causal: the unfixed route returns the forged
    // cursor, and a client that sends it on the next poll cannot see the new
    // lower-sequence envelope. The corrected route rejects the first request,
    // so this follow-up has no valid protocol path and is intentionally absent.
    if (forged.status === 200) {
      const suppressed = await poll(harness, device.authorization, futureCursor);
      expect(suppressed.events).toEqual([]);
    }

    const unsafe = await harness.json(`/byok/events?cursor=${futureCursor + 1}`, { headers: device.authorization });

    expect(forged.status).toBe(409);
    expect(forged.body).toEqual({ error: 'cursor exceeds delivered watermark' });
    expect(cursorAfterForge.ackedSeq).toBe(0);
    expect(delivered.events).toEqual([later.envelope]);
    expect(unsafe.status).toBe(400);
    expect(unsafe.body).toEqual({ error: 'invalid cursor' });
  });

  it('holds an empty poll open instead of answering immediately', async () => {
    const harness = createHarness({ longPollHoldMs: 120, mailboxWake: createInProcessMailboxWake({ fallbackMs: 20 }) });
    const device = await harness.pairDevice(TENANT_A);

    const startedAt = Date.now();
    const empty = await poll(harness, device.authorization);
    const elapsed = Date.now() - startedAt;

    expect(empty.events).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(80);
  });

  it('ends a held poll as soon as the caller disconnects, without re-reading its mailbox until the hold expires', async () => {
    // A 30s hold the test would notice if it were waited out.
    const harness = createHarness({ longPollHoldMs: 30_000, mailboxWake: createInProcessMailboxWake({ fallbackMs: 20 }) });
    const device = await harness.pairDevice(TENANT_A);
    const controller = new AbortController();
    const reads: number[] = [];
    const readAfter = harness.core.mailbox.readAfter.bind(harness.core.mailbox);
    harness.core.mailbox.readAfter = (...args) => {
      reads.push(Date.now());
      return readAfter(...args);
    };

    const held = harness.request('/byok/events', { headers: device.authorization, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads.length).toBeGreaterThan(1);
    controller.abort();
    // The handler stops reading once the request signal aborts.
    await held.catch(() => undefined);
    const readsAtAbort = reads.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(reads.length - readsAtAbort).toBeLessThanOrEqual(1);
  });

  it('returns an envelope that still round-trips through the frozen v1 decoder', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const offer = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, {
      payload: offerPayload('frozen bytes'),
    });

    const page = await poll(harness, device.authorization);
    const delivered = page.events[0];
    expect(delivered).toEqual(offer.envelope);

    const stored = await harness.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0 });
    expect(decodeEnvelope(stored.messages[0]?.body ?? '')).toEqual(offer.envelope);
  });
});

describe('enqueueAgentOffer', () => {
  it('never re-enqueues a delivered task id after its mailbox row is retired', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const taskId = 'task-immutable-execution';
    const input = { taskId, payload: offerPayload('execute once') };
    const first = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, input);
    await harness.stores.tasks.recordStatus(TENANT_A, { taskId, status: 'complete', agentRef: TEST_AGENT_REF });

    await harness.core.mailbox.recordDelivery(TENANT_A, {
      deviceId: device.deviceId,
      deliveredSeq: first.seq,
    });
    await harness.core.mailbox.advanceCursor(TENANT_A, {
      deviceId: device.deviceId,
      ackedSeq: first.seq,
    });
    await harness.core.mailbox.collectExpired(TENANT_A, { now: '2999-01-01T00:00:00.000Z', limit: 500,
      ackedBefore: '2999-01-01T00:00:00.000Z',
      expireUnackedBefore: '2999-01-01T00:00:00.000Z',
      reapDeadLettersBefore: '1970-01-01T00:00:00.000Z',
    });
    expect((await harness.core.mailbox.readAfter(TENANT_A, {
      deviceId: device.deviceId,
      afterSeq: first.seq,
    })).messages).toEqual([]);

    await expect(harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, input))
      .rejects.toSatisfy((error: unknown) => isCloudError(error, 'agent_task_already_exists'));
    expect((await harness.core.mailbox.readAfter(TENANT_A, {
      deviceId: device.deviceId,
      afterSeq: first.seq,
    })).messages).toEqual([]);
    await expect(harness.cloud.readTaskAttempt(TENANT_A, taskId)).resolves.toMatchObject({
      taskId,
      deviceId: device.deviceId,
      status: 'complete',
    });
  });

  it('numbers the envelope with the same seq the mailbox row gets', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);

    const first = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    const second = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });
    expect([first.seq, second.seq]).toEqual([1, 2]);

    const page = await harness.core.mailbox.readAfter(TENANT_A, { deviceId: device.deviceId, afterSeq: 0 });
    expect(page.messages.map((message) => message.seq)).toEqual([1, 2]);
    expect(page.messages.map((message) => decodeEnvelope(message.body).seq)).toEqual([1, 2]);
  });

  it('fails loudly when the mailbox numbers a row differently from the delivery sequence', async () => {
    const clock = createMutableClock();
    const base = createSqliteByokCloud({ clock });
    const skewedStores = {
      ...base.stores,
      tasks: Object.assign(Object.create(base.stores.tasks) as typeof base.stores.tasks, {
        acceptOffer: async (tenant: TenantId, input: Parameters<typeof base.stores.tasks.acceptOffer>[1]) => {
          const accepted = await base.stores.tasks.acceptOffer(tenant, input);
          return accepted.outcome === 'accepted'
            ? { ...accepted, message: { ...accepted.message, seq: 99 } }
            : accepted;
        },
      }),
    };
    const skewed = createByokCloud({
      proofReceiptRetention: base.proofReceiptRetention,
      core: base.core,
      cloud: skewedStores,
      mailboxWake: base.mailboxWake,
      // `fullCapabilityDeclaration()` names `blobs.contentproxy`, and a
      // declaration is not allowed to out-run the parts, so the proxy comes
      // along with it.
      blobContentProxy: base.blobContentProxy,
      crypto: base.crypto,
      tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(3), clock),
      clock,
      capabilities: fullCapabilityDeclaration(),
    });

    // A limited append is admitted against the tenant entitlement (#411).
    await base.core.quota.writeEntitlement(TENANT_A, {
      version: 1n,
      hardLimitBytes: 1_000_000_000n,
      maxObjectBytes: 100_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 100_000_000n,
      retentionPolicyId: 'test',
    });
    await base.stores.devices.register(TENANT_A, {
      deviceId: 'dev_whoever', productId: 'probe', deviceName: 'fixture',
      devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1,
      expectedDeviceDigest: null,
    });
    await base.stores.devices.recordCapabilities(TENANT_A, { deviceId: 'dev_whoever', harnesses: TEST_HARNESSES, capabilities: [AGENT_HOME_CONTRACT_CAPABILITY] });
    await expect(
      skewed.enqueueAgentOffer(TENANT_A, 'dev_whoever', { payload: offerPayload() }),
    ).rejects.toSatisfy((error: unknown) => isCloudError(error, 'mailbox_seq_mismatch'));
  });

  it('opens the task attempt with no owner until a device claims it', async () => {
    const harness = createHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    const { taskId } = await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload() });

    const attempt = await harness.cloud.readTaskAttempt(TENANT_A, taskId);
    expect(attempt?.deviceId).toBe(device.deviceId);
    expect(attempt?.ownerDeviceId).toBeUndefined();
    expect(attempt?.status).toBe('offered');
  });
});

describe('bounded read-ahead navigation', () => {
  it('reads later pages without ACK and replays from the durable cursor after reconnect', async () => {
    const harness = createHarness({ eventsPageLimit: 2, longPollHoldMs: 1, mailboxWake: createInProcessMailboxWake({ fallbackMs: 1 }) });
    const device = await harness.pairDevice(TENANT_A);
    await grantAgentHome(harness, TENANT_A, device.deviceId);
    for (let i = 0; i < 4; i++) await harness.cloud.enqueueAgentOffer(TENANT_A, device.deviceId, { payload: offerPayload(String(i)) });
    const first = await poll(harness, device.authorization, 0);
    expect(first.events.map(event => event.seq)).toEqual([1, 2]);
    const second = await harness.request('/byok/events?cursor=0&afterSeq=2', { headers: device.authorization });
    expect(second.status).toBe(200);
    expect(decodeEventsPage(await second.json()).events.map(event => event.seq)).toEqual([3, 4]);
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(0);
    expect((await poll(harness, device.authorization, 0)).events).toEqual(first.events);
    const empty = await harness.request('/byok/events?cursor=0&afterSeq=4', { headers: device.authorization });
    expect(await empty.json()).toMatchObject({ cursor: 4, events: [] });
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(0);
    for (const [query, status] of [['cursor=0&afterSeq=5', 409], ['cursor=0&afterSeq=4097', 400], ['cursor=2&afterSeq=1', 400], ['afterSeq=-1', 400]] as const) {
      expect((await harness.request(`/byok/events?${query}`, { headers: device.authorization })).status).toBe(status);
    }
    expect((await harness.core.mailbox.readCursor(TENANT_A, device.deviceId)).ackedSeq).toBe(0);
  });
});
