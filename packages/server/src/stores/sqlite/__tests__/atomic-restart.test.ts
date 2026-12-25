import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  contentHash,
  createMutableClock,
  isCoreError,
  tenantId,
  type StorageReservation,
  type TenantStorageEntitlementInput,
} from '@byok-sdk/core';
import { createEnvelope, encodeEnvelope, PROTOCOL_VERSION } from '@byok-sdk/protocol';
import { createWebCrypto, parseCanonicalTerminalReceipt, terminalReceiptKey } from '@byok-sdk/cloud';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSqliteEmbeddedStores } from '..';
import { isSqliteAvailable, SqliteSchemaError } from '../../../sqlite-support';

// Faults run as TEMP triggers on the store's own connection: a trigger written
// into the file is an object schema 11 does not know, and the open refuses it.
const faults = vi.hoisted((): string[] => []);
afterEach(() => { faults.length = 0; });
vi.mock('../../../sqlite-support.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../sqlite-support.js')>();
  return { ...actual, openSqliteDatabase: (...args: Parameters<typeof actual.openSqliteDatabase>) => {
    const db = actual.openSqliteDatabase(...args);
    for (const fault of faults) db.exec(fault);
    return db;
  } };
});

const AGENT_REF = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;
const TENANT = tenantId('tenant-restart');

describeSqlite('SQLite embedded atomicity and restart', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function databasePath(): string {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-restart-'));
    directories.push(directory);
    return join(directory, 'stores.sqlite');
  }

  it('rolls back both cancellation sides when the task update fails', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    let composition = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await composition.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-rollback', deviceId: 'device-1', agentRef: AGENT_REF });

    await composition.close();
    faults.push(`
      CREATE TEMP TRIGGER fail_cancel_update
      BEFORE UPDATE OF cancellation_requested_at ON main.task_attempt
      BEGIN
        SELECT RAISE(ABORT, 'injected cancellation update failure');
      END;
    `);
    composition = createSqliteEmbeddedStores({ path }, { clock, crypto });

    await expect(
      composition.cloud.cancellations.request(TENANT, {
        taskId: 'task-rollback',
        proposedMessageId: 'cancel-rollback',
        materialize: async () => ({
          body: 'cancel',
          bodyHash: contentHash(`sha256:${'a'.repeat(64)}`),
          byteSize: 6n,
        }),
      }),
    ).rejects.toThrow('injected cancellation update failure');

    const rolledBack = await composition.cloud.tasks.get(TENANT, 'task-rollback');
    expect(rolledBack?.status).toBe('offered');
    expect(rolledBack).not.toHaveProperty('cancellation');
    await expect(
      composition.core.mailbox.readAfter(TENANT, { deviceId: 'device-1', afterSeq: 0 }),
    ).resolves.toMatchObject({ messages: [] });

    await composition.close();
  });

  it('keeps a device\'s presence and dedup state when its revoke rolls back (#2237)', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    await createSqliteEmbeddedStores({ path }, { clock, crypto }).close();
    faults.push(`
      CREATE TEMP TRIGGER fail_retirement
      BEFORE UPDATE ON main.task_attempt
      BEGIN
        SELECT RAISE(ABORT, 'injected retirement failure');
      END;
    `);
    const composition = createSqliteEmbeddedStores({ path }, { clock, crypto });
    try {
      await composition.cloud.devices.register(TENANT, {
        productId: 'product-1', deviceId: 'device-1', deviceName: 'device-1',
        devicePublicKey: 'pk-device-1', proofKeyId: 'identity', proofKeyEpoch: 0, expectedDeviceDigest: null,
      });
      await composition.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-retire', deviceId: 'device-1', agentRef: AGENT_REF });
      await composition.core.presence.publish(TENANT, { deviceId: 'device-1', level: 'online', ttlMs: 60_000, minimumIntervalMs: 0 });
      await composition.cloud.dedup.checkAndRecord(TENANT, 'device-1', 'envelope-1');

      await expect(composition.cloud.devices.revoke(TENANT, 'device-1')).rejects.toThrow('injected retirement failure');

      await expect(composition.cloud.devices.get(TENANT, 'device-1')).resolves.toBeDefined();
      await expect(composition.core.presence.read(TENANT, 'device-1')).resolves.toBeDefined();
      await expect(composition.cloud.dedup.checkAndRecord(TENANT, 'device-1', 'envelope-1')).resolves.toBe(true);
    } finally {
      await composition.close();
    }
  });

  it('fails closed on an unsupported schema version', () => {
    const path = databasePath();
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE byok_sqlite_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare("INSERT INTO byok_sqlite_meta (key, value) VALUES ('schema_version', '999')").run();
    db.close();

    const open = () => createSqliteEmbeddedStores(
      { path },
      { clock: createMutableClock(), crypto: createWebCrypto() },
    );
    expect(open).toThrow('Unsupported BYOK SQLite schema version');
    expect(open).toThrow(SqliteSchemaError);
    expect(open).toThrow(expect.objectContaining({
      code: 'SQLITE_SCHEMA_UNSUPPORTED', foundVersion: '999', requiredVersion: '11',
    }));
  });

  it('keeps the immutable target device fence across restart', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const first = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await first.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-target-fence', deviceId: 'device-target', agentRef: AGENT_REF });
    await first.close();

    const reopened = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await expect(reopened.cloud.tasks.claim(TENANT, {
      taskId: 'task-target-fence',
      deviceId: 'device-intruder',
      executor: { id: 'pi' },
    })).resolves.toMatchObject({
      deviceId: 'device-target',
      status: 'offered',
    });
    await expect(reopened.cloud.tasks.get(TENANT, 'task-target-fence')).resolves.toMatchObject({
      deviceId: 'device-target',
      status: 'offered',
    });
    await reopened.close();
  });

  it('reopens task, cancellation delivery, object manifest, blob metadata, and bytes', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const first = createSqliteEmbeddedStores({ path }, { clock, crypto });

    await first.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-restart', deviceId: 'device-1', agentRef: AGENT_REF });
    const cancellation = await first.cloud.cancellations.request(TENANT, {
      taskId: 'task-restart',
      proposedMessageId: 'cancel-restart',
      reason: 'restart proof',
      materialize: async (seq, messageId) => ({
        body: JSON.stringify({ v: PROTOCOL_VERSION, id: messageId, seq, ts: '2026-01-01T00:00:00.000Z', type: 'task.cancel', task_id: 'task-restart', payload: { reason: 'restart proof' } }),
        bodyHash: contentHash(`sha256:${'b'.repeat(64)}`),
        byteSize: 42n,
      }),
    });
    expect(cancellation?.attempt.status).toBe('cancel_requested');

    const bytes = new TextEncoder().encode('persistent blob');
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    const hash = contentHash(`sha256:${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`);
    const reservation: StorageReservation = {
      tenantId: TENANT,
      reservationId: 'reservation-restart',
      state: 'reserved',
      kind: 'object',
      expectedBytes: BigInt(bytes.length),
      contentHash: hash,
      contentType: 'text/plain',
      createdAt: clock.now().toISOString(),
      expiresAt: new Date(clock.now().getTime() + 60_000).toISOString(),
    };
    await first.core.objects.putManifest(TENANT, {
      hash,
      byteSize: BigInt(bytes.length),
      contentType: 'text/plain',
    });
    const grant = await first.cloud.blobs.createUpload(TENANT, reservation);
    await expect(first.blobContentProxy.writeContent(grant.blobId, bytes)).resolves.toEqual({ ok: true });
    const observation = await first.cloud.blobs.observeUpload(TENANT, grant.blobId, reservation);
    expect(observation).toBeDefined();
    await first.core.objects.commit(TENANT, { hash, ...observation! });
    await first.close();

    expect(statSync(path).mode & 0o777).toBe(0o600);

    const reopened = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await expect(reopened.cloud.tasks.get(TENANT, 'task-restart')).resolves.toMatchObject({
      status: 'cancel_requested',
      cancellation: { reason: 'restart proof' },
    });
    await expect(
      reopened.core.mailbox.readAfter(TENANT, { deviceId: 'device-1', afterSeq: 0 }),
    ).resolves.toMatchObject({ messages: [{ messageId: 'cancel-restart' }] });
    await expect(reopened.core.objects.get(TENANT, hash)).resolves.toMatchObject({ state: 'committed' });
    await expect(reopened.cloud.blobs.getDownloadUrl(TENANT, grant.blobId)).resolves.toContain(
      `/byok/blobs/${encodeURIComponent(grant.blobId)}/content`,
    );
    const content = await reopened.blobContentProxy.readContent(grant.blobId);
    expect(content?.ok).toBe(true);
    if (content?.ok) expect(content.content.data).toEqual(bytes);
    await reopened.close();
  });

  it('keeps enforcing the mailbox limit after reopen, from the durable rows (#411)', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    // Quota is process memory in this composition; the host re-issues its
    // entitlement on every start, exactly as the embedded server does.
    const entitlement: TenantStorageEntitlementInput = {
      version: 1n,
      hardLimitBytes: 1_000n,
      maxObjectBytes: 1_000n,
      maxInlineBytes: 1_000n,
      mailboxLimitBytes: 60n,
      retentionPolicyId: 'restart',
    };
    const row = (messageId: string, byteSize: number) => ({
      deviceId: 'device-1',
      messageId,
      admission: 'limited' as const,
      // A pending row must be a protocol envelope to survive reopen; pad it to
      // an exact byte size (`{"v":6,"p":""}` is 14 bytes).
      materialize: () => ({
        body: JSON.stringify({ v: PROTOCOL_VERSION, p: 'x'.repeat(byteSize - 14) }),
        bodyHash: contentHash(`sha256:${'c'.repeat(64)}`),
        byteSize: BigInt(byteSize),
      }),
    });

    const first = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await first.core.quota.writeEntitlement(TENANT, entitlement);
    await first.core.mailbox.append(TENANT, row('before-restart', 40));
    await first.close();

    const reopened = createSqliteEmbeddedStores({ path }, { clock, crypto });
    await reopened.core.quota.writeEntitlement(TENANT, entitlement);
    await expect(reopened.core.mailbox.readUsage(TENANT)).resolves.toEqual({ bytes: 40n });
    const refused = await reopened.core.mailbox
      .append(TENANT, row('after-restart-over', 21))
      .then(() => undefined, (caught: unknown) => caught);
    expect(isCoreError(refused, 'storage_quota_exceeded')).toBe(true);
    await expect(
      reopened.core.mailbox.append(TENANT, row('after-restart-fits', 20)),
    ).resolves.toMatchObject({ seq: 2 });
    await expect(reopened.core.mailbox.readUsage(TENANT)).resolves.toEqual({ bytes: 60n });
    await reopened.close();
  });

  it('rolls back every write on failure at each write point of acceptOffer and commits cleanly on retry', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const entitlement: TenantStorageEntitlementInput = {
      version: 1n,
      hardLimitBytes: 1_000_000n,
      maxObjectBytes: 1_000_000n,
      maxInlineBytes: 1_000_000n,
      mailboxLimitBytes: 1_000_000n,
      retentionPolicyId: 'atomicity',
    };
    const blobHash = contentHash(`sha256:${'d'.repeat(64)}`);
    const seed = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    await seed.core.objects.putManifest(TENANT, { hash: blobHash, byteSize: 64n, contentType: 'application/octet-stream' });
    await seed.core.objects.commit(TENANT, { hash: blobHash, observedByteSize: 64n, observedContentType: 'application/octet-stream' });
    await seed.close();

    const faultPoints: readonly (readonly [string, string])[] = [
      ['task_attempt insert', "CREATE TEMP TRIGGER fail_offer_task BEFORE INSERT ON main.task_attempt BEGIN SELECT RAISE(ABORT, 'fault:task_attempt'); END;"],
      ['object_reference pin', "CREATE TEMP TRIGGER fail_offer_ref BEFORE INSERT ON main.object_reference BEGIN SELECT RAISE(ABORT, 'fault:object_reference'); END;"],
      ['task-offer receipt', "CREATE TEMP TRIGGER fail_offer_receipt BEFORE INSERT ON main.request_receipt WHEN NEW.key LIKE 'task-offer:%' BEGIN SELECT RAISE(ABORT, 'fault:task_offer_receipt'); END;"],
      ['agent-message-offer receipt', "CREATE TEMP TRIGGER fail_offer_msg_receipt BEFORE INSERT ON main.request_receipt WHEN NEW.key LIKE 'agent-message-offer:%' BEGIN SELECT RAISE(ABORT, 'fault:agent_msg_receipt'); END;"],
      ['mailbox_message insert', "CREATE TEMP TRIGGER fail_offer_mailbox BEFORE INSERT ON main.mailbox_message BEGIN SELECT RAISE(ABORT, 'fault:mailbox_message'); END;"],
      ['mailbox_cursor advance', "CREATE TEMP TRIGGER fail_offer_cursor BEFORE UPDATE OF next_seq ON main.mailbox_cursor BEGIN SELECT RAISE(ABORT, 'fault:mailbox_cursor'); END;"],
    ];

    const taskId = 'task-atomic-offer';
    const messageId = 'msg-atomic-offer';
    const offerKey = `task-offer:${messageId}`;
    const msgOfferKey = `agent-message-offer:device-1:${taskId}`;
    const offerInput = {
      taskId,
      deviceId: 'device-1',
      agentRef: AGENT_REF,
      messageId,
      offerReceipt: { key: offerKey, body: '{"offer":true}' },
      agentMessageOfferReceipt: { key: msgOfferKey, body: '{"context":true}' },
      ciphertextRef: { hash: blobHash, byteSize: 64n, contentType: 'application/octet-stream', refKind: 'sealed-task' },
      materialize: (seq: number) => ({
        body: JSON.stringify({ v: PROTOCOL_VERSION, id: messageId, seq, ts: clock.now().toISOString(), type: 'task.offer', task_id: taskId, payload: {} }),
        bodyHash: contentHash(`sha256:${'e'.repeat(64)}`),
        byteSize: 96n,
      }),
    };

    for (const [label, trigger] of faultPoints) {
      faults.length = 0;
      faults.push(trigger);
      const composition = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
      await composition.core.quota.writeEntitlement(TENANT, entitlement);
      try {
        await expect(composition.cloud.tasks.acceptOffer(TENANT, offerInput), label).rejects.toThrow('fault:');
        expect(await composition.cloud.tasks.get(TENANT, taskId), `${label}: task`).toBeUndefined();
        expect(await composition.cloud.receipts.get(TENANT, offerKey), `${label}: offer receipt`).toBeUndefined();
        expect(await composition.cloud.receipts.get(TENANT, msgOfferKey), `${label}: msg offer receipt`).toBeUndefined();
        expect((await composition.core.objects.get(TENANT, blobHash))?.refCount, `${label}: blob refCount`).toBe(0);
        expect((await composition.core.mailbox.readAfter(TENANT, { deviceId: 'device-1', afterSeq: 0 })).messages, `${label}: mailbox`).toEqual([]);
        expect((await composition.core.mailbox.readUsage(TENANT)).bytes, `${label}: usage`).toBe(0n);
      } finally {
        await composition.close();
      }
    }

    faults.length = 0;
    const recovered = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    await recovered.core.quota.writeEntitlement(TENANT, entitlement);
    try {
      // Mismatched ciphertext metadata also rolls back with zero partial state.
      const invalid = await recovered.cloud.tasks.acceptOffer(TENANT, {
        ...offerInput,
        ciphertextRef: { ...offerInput.ciphertextRef, byteSize: 999n },
      });
      expect(invalid).toEqual({ outcome: 'invalid_ciphertext' });
      expect(await recovered.cloud.tasks.get(TENANT, taskId)).toBeUndefined();
      expect(await recovered.cloud.receipts.get(TENANT, offerKey)).toBeUndefined();
      expect((await recovered.core.objects.get(TENANT, blobHash))?.refCount).toBe(0);

      const accepted = await recovered.cloud.tasks.acceptOffer(TENANT, offerInput);
      expect(accepted).toMatchObject({ outcome: 'accepted', attempt: { taskId, status: 'offered' }, message: { seq: 1, messageId } });
      expect(await recovered.cloud.receipts.get(TENANT, offerKey)).toMatchObject({ body: '{"offer":true}' });
      expect(await recovered.cloud.receipts.get(TENANT, msgOfferKey)).toMatchObject({ body: '{"context":true}' });
      expect((await recovered.core.objects.get(TENANT, blobHash))?.refCount).toBe(1);
    } finally {
      await recovered.close();
    }
  });

  it('rolls back every write on failure at each write point of settleAttempt and clears draft only on commit', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const blobHash = contentHash(`sha256:${'f'.repeat(64)}`);
    const taskId = 'task-atomic-settle';
    const terminalBody = encodeEnvelope(
      createEnvelope('task.complete', { summary: 'done', sessionRef: 's-1', agentRef: AGENT_REF, executor: { id: 'pi' } }, { taskId }),
    );
    const parsedTerminal = parseCanonicalTerminalReceipt(taskId, terminalBody)!;

    const seed = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    await seed.core.objects.putManifest(TENANT, { hash: blobHash, byteSize: 80n, contentType: 'application/octet-stream' });
    await seed.core.objects.commit(TENANT, { hash: blobHash, observedByteSize: 80n, observedContentType: 'application/octet-stream' });
    await seed.cloud.tasks.reserveAgentOffer(TENANT, { taskId, deviceId: 'device-1', agentRef: AGENT_REF });
    await seed.cloud.tasks.claim(TENANT, { taskId, deviceId: 'device-1', executor: { id: 'pi' } });
    await seed.close();

    const faultPoints: readonly (readonly [string, string])[] = [
      ['terminal receipt insert', "CREATE TEMP TRIGGER fail_settle_receipt BEFORE INSERT ON main.request_receipt WHEN NEW.key LIKE 'task:%:terminal' BEGIN SELECT RAISE(ABORT, 'fault:terminal_receipt'); END;"],
      ['object_reference pin', "CREATE TEMP TRIGGER fail_settle_ref BEFORE INSERT ON main.object_reference BEGIN SELECT RAISE(ABORT, 'fault:settle_ref'); END;"],
      ['task_attempt update', "CREATE TEMP TRIGGER fail_settle_task BEFORE UPDATE ON main.task_attempt BEGIN SELECT RAISE(ABORT, 'fault:settle_task'); END;"],
    ];

    const settleInput = {
      taskId,
      by: 'device-1',
      executor: parsedTerminal.executor,
      report: parsedTerminal.report,
      terminalReceiptBody: terminalBody,
      ciphertextRef: { hash: blobHash, byteSize: 80n, contentType: 'application/octet-stream', refKind: 'sealed-task' },
      parseTerminalReceipt: parseCanonicalTerminalReceipt,
    };

    for (const [label, trigger] of faultPoints) {
      faults.length = 0;
      faults.push(trigger);
      const composition = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
      try {
        await composition.cloud.agentMessageDraft.apply(TENANT, {
          taskId,
          deviceId: 'device-1',
          agentRef: AGENT_REF,
          revision: 1,
          offset: 0,
          text: 'draft-in-progress',
          maxBytes: 1024,
          now: clock.now().toISOString(),
        });
        await expect(composition.cloud.tasks.settleAttempt(TENANT, settleInput), label).rejects.toThrow('fault:');
        expect(await composition.cloud.tasks.get(TENANT, taskId), `${label}: task`).toMatchObject({ status: 'claimed' });
        expect((await composition.cloud.tasks.get(TENANT, taskId))?.terminalAt, `${label}: terminalAt`).toBeUndefined();
        expect(await composition.cloud.receipts.get(TENANT, terminalReceiptKey(taskId)), `${label}: receipt`).toBeUndefined();
        expect((await composition.core.objects.get(TENANT, blobHash))?.refCount, `${label}: refCount`).toBe(0);
        expect(await composition.cloud.agentMessageDraft.read(TENANT, taskId), `${label}: draft preserved`).toBeDefined();
      } finally {
        await composition.close();
      }
    }

    faults.length = 0;
    const recovered = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    try {
      await recovered.cloud.agentMessageDraft.apply(TENANT, {
        taskId,
        deviceId: 'device-1',
        agentRef: AGENT_REF,
        revision: 1,
        offset: 0,
        text: 'draft-in-progress',
        maxBytes: 1024,
        now: clock.now().toISOString(),
      });
      // Invalid ciphertext rolls back the receipt insert and keeps the draft.
      expect(await recovered.cloud.tasks.settleAttempt(TENANT, {
        ...settleInput,
        ciphertextRef: { ...settleInput.ciphertextRef, contentType: 'text/plain' },
      })).toMatchObject({ decision: 'invalid_ciphertext', attempt: { status: 'claimed' } });
      expect(await recovered.cloud.receipts.get(TENANT, terminalReceiptKey(taskId))).toBeUndefined();
      expect((await recovered.core.objects.get(TENANT, blobHash))?.refCount).toBe(0);
      expect(await recovered.cloud.agentMessageDraft.read(TENANT, taskId)).toBeDefined();

      // Clean commit atomically persists receipt + ref + terminal status and clears the draft.
      expect(await recovered.cloud.tasks.settleAttempt(TENANT, settleInput)).toMatchObject({
        decision: 'commit',
        attempt: { taskId, status: 'complete', terminalAt: expect.any(String) },
      });
      expect(await recovered.cloud.receipts.get(TENANT, terminalReceiptKey(taskId))).toMatchObject({ body: terminalBody });
      expect((await recovered.core.objects.get(TENANT, blobHash))?.refCount).toBe(1);
      expect(await recovered.cloud.agentMessageDraft.read(TENANT, taskId)).toBeUndefined();
    } finally {
      await recovered.close();
    }
  });

  it('claims an unowned markerless cancel_requested row while refusing a durably cancelled row (D1-017)', async () => {
    const path = databasePath();
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    let composition = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    await composition.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-markerless-claim', deviceId: 'device-1', agentRef: AGENT_REF });
    await composition.cloud.tasks.reserveAgentOffer(TENANT, { taskId: 'task-cancelled-claim', deviceId: 'device-1', agentRef: AGENT_REF });
    await composition.cloud.cancellations.request(TENANT, {
      taskId: 'task-cancelled-claim',
      proposedMessageId: 'cancel-durable',
      reason: 'stop',
      materialize: async () => ({
        body: JSON.stringify({ v: PROTOCOL_VERSION, id: 'cancel-durable', seq: 1, ts: clock.now().toISOString(), type: 'task.cancel', task_id: 'task-cancelled-claim', payload: { reason: 'stop' } }),
        bodyHash: contentHash(`sha256:${'a'.repeat(64)}`),
        byteSize: 64n,
      }),
    });
    await composition.close();

    const db = new DatabaseSync(path);
    try {
      db.prepare(`UPDATE task_attempt SET status = 'cancel_requested', cancellation_requested_at = NULL WHERE tenant_id = ? AND task_id = ?`)
        .run(TENANT, 'task-markerless-claim');
    } finally {
      db.close();
    }

    composition = createSqliteEmbeddedStores({ path }, { clock, crypto, parseTerminalReceipt: parseCanonicalTerminalReceipt });
    try {
      expect(await composition.cloud.tasks.applyCommand(TENANT, {
        taskId: 'task-markerless-claim',
        type: 'claim',
        by: 'device-1',
        executor: 'pi',
      })).toMatchObject({
        decision: 'commit',
        attempt: { taskId: 'task-markerless-claim', status: 'claimed', ownerDeviceId: 'device-1', claimedExecutor: { id: 'pi' } },
      });
      expect(await composition.cloud.tasks.applyCommand(TENANT, {
        taskId: 'task-cancelled-claim',
        type: 'claim',
        by: 'device-1',
        executor: 'pi',
      })).toMatchObject({
        decision: 'refuse',
        refusal: 'Cancelled',
        attempt: { taskId: 'task-cancelled-claim', status: 'cancel_requested' },
      });
      expect((await composition.cloud.tasks.get(TENANT, 'task-cancelled-claim'))?.ownerDeviceId).toBeUndefined();
    } finally {
      await composition.close();
    }
  });
});
