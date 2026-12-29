import { createInProcessMailboxWake } from '@byok-sdk/store';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ByokCoreError, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { TaskOfferAppendRefusedError } from '@byok-sdk/store';
import { AgentExecutionInputSchema } from '../agent-execution.js';
import { createHmacTokenSigner } from '../auth/tokens.js';
import { createWebCrypto } from '../auth/web-crypto.js';
import { fullCapabilityDeclaration } from '../capabilities.js';
import { createByokCloud } from '../cloud.js';
import { createEnvelope } from '@byok-sdk/wire';
import { handleInboundEnvelope } from '../inbound';
import { taskOfferMessageId } from '../offer-identity';
import { tenantStoresFor } from '@byok-sdk/store';
import { submitFrozen } from '../execution-core/submit';
import { SqliteOwnershipError } from '@byok-sdk/store/sqlite';
import { openSqliteStores } from './cloud/support/open-sqlite-cloud';
import { TEST_AGENT_REF, TEST_SESSION_REF } from './test-support';

// Faults run as TEMP triggers on the store's own connection: a trigger written
// into the file is an object schema 11 does not know, and the open refuses it.
const faults = vi.hoisted((): string[] => []);
afterEach(() => { faults.length = 0; });
vi.mock('../../../store/src/sqlite-support.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/store/sqlite')>();
  return { ...actual, openSqliteDatabase: (...args: Parameters<typeof actual.openSqliteDatabase>) => {
    const db = actual.openSqliteDatabase(...args);
    for (const fault of faults) db.exec(fault);
    return db;
  } };
});

const AGENT_REF = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;

const tenant = tenantId('receipts');
const other = tenantId('other');
const deviceId = 'device-receipts';
const payload = { agentRef: TEST_AGENT_REF, session: { mode: 'resume', sessionRef: TEST_SESSION_REF }, instruction: 'original', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } } as const;
/** What a device claims for {@link payload}'s runtime target. */
const CLAUDE = { id: 'claude' } as const;

describe('SQLite receipt recovery', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'byok-receipts-')); roots.push(root);
    const clock = createMutableClock();
    const crypto = createWebCrypto();
    const path = join(root, 'server.sqlite');
    function open() {
      const embedded = openSqliteStores(path, { clock, crypto });
      const stores = { ...embedded, mailboxWake: createInProcessMailboxWake() };
      // Quota is process memory here; issue the entitlement on every open, as the
      // embedded server does, so limited mailbox appends are admitted (#411).
      void stores.core.quota.writeEntitlement(tenant, {
        version: 1n,
        hardLimitBytes: 1_000_000_000n,
        maxObjectBytes: 100_000_000n,
        maxInlineBytes: 1_000_000n,
        mailboxLimitBytes: 100_000_000n,
        retentionPolicyId: 'test',
      });
      const cloud = createByokCloud({
        proofReceiptRetention: { authority: stores.proofReceiptAuthority },
        ...stores, clock, crypto,
        tokenSigner: createHmacTokenSigner(new Uint8Array(32), clock), capabilities: fullCapabilityDeclaration(),
        agentMessage: { consume: async () => ({ outcome: 'accepted' }) } });
      const bound = tenantStoresFor({ kind: 'device', tenantId: tenant, productId: 'probe', deviceId }, stores);
      return { stores, cloud, bound };
    }
    return { open, path };
  }

  it.each(['accepted', 'held', 'refused'] as const)('recovers pending then immutable %s message disposition across SQLite reopen', async (outcome) => {
    const { open, path } = fixture(); let runtime = open();
    const taskId = `message-${outcome}`;
    const agentRef = { agentId: 'receipt-agent', profileRevision: 'profile-v1' };
    const message = createEnvelope('agent.message.publish', {
      agentRef, sessionRef: 'native-session', contract: 'conversation-turn/v1',
      messageId: '10000000-0000-4000-8000-000000000099', cursor: 1,
      contentType: 'text/markdown', body: 'hello', byteCount: 5,
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
    }, { taskId });
    let calls = 0;
    const consume = async () => { calls++; return { outcome }; };
    const read = () => runtime.cloud.readAgentMessageDisposition(tenant, deviceId, taskId, message.payload);
    const discover = () => runtime.cloud.readTaskAgentMessage(tenant, deviceId, taskId, agentRef);
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }, { id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: [
        'agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-message-egress',
        'terminal-projection-selection', 'agent-egress-fresh-session',
      ] });
      const execution = AgentExecutionInputSchema.parse({ taskId, deviceId, payload: {
        instruction: 'reply', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, agentRef, session: { mode: 'fresh' },
        egressPolicy: { policyRevision: 'policy-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
          reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
          transfers: { workspace: { maxBytes: 512, allowedMimeTypes: ['text/plain'] }, transcript: 'disabled', artifact: 'disabled' } },
        messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 1024 },
        terminalProjection: { mode: 'none' },
      }, agentMessageContext: { destinationBinding: 'conversation', freshnessCursor: 'turn' } });
      const persistedInput = JSON.stringify(execution);
      await runtime.stores.close();
      faults.push("CREATE TEMP TRIGGER fail_recurring_append BEFORE INSERT ON main.mailbox_message BEGIN SELECT RAISE(ABORT, 'injected recurring append'); END;");
      runtime = open();
      await expect(runtime.cloud.submitAgentExecution(tenant, JSON.parse(persistedInput))).rejects.toThrow('injected recurring append');
      // Single-commit rollback: zero partial attempt, offer receipt, message binding, or mailbox row.
      expect(await runtime.cloud.readTaskAttempt(tenant, taskId)).toBeUndefined();
      expect(await runtime.cloud.readTaskOffer(tenant, taskId)).toBeUndefined();
      expect(await runtime.stores.cloud.receipts.get(tenant, `agent-message-offer:${deviceId}:${taskId}`)).toBeUndefined();
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toEqual([]);
      await runtime.stores.close();
      faults.length = 0;
      runtime = open();
      await runtime.cloud.submitAgentExecution(tenant, JSON.parse(persistedInput));
      expect(await runtime.cloud.readTaskOffer(tenant, taskId)).toMatchObject({ delivered: true, payload: execution.payload });
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toHaveLength(1);
      await expect(runtime.cloud.submitAgentExecution(tenant, { ...execution,
        agentMessageContext: { destinationBinding: 'different' } })).rejects.toMatchObject({ code: 'agent_task_already_exists' });

      await runtime.stores.close();
      faults.push("CREATE TEMP TRIGGER fail_message_finalize BEFORE UPDATE OF terminal_body ON main.agent_message_admission BEGIN SELECT RAISE(ABORT, 'injected finalize fault'); END;");
      runtime = open();
      await expect(handleInboundEnvelope(runtime.bound, deviceId, message, undefined, { consume }).then((result) => result.outcome)).rejects.toThrow('injected finalize fault');
      expect(calls).toBe(1);
      expect(await read()).toBeUndefined();
      await runtime.stores.close(); runtime = open();
      expect(await read()).toBeUndefined();
      expect(await discover()).toEqual({ payload: message.payload, context: execution.agentMessageContext });
      await runtime.stores.close();
      faults.length = 0;
      runtime = open();
      expect(await handleInboundEnvelope(runtime.bound, deviceId, message, undefined, { consume }).then((result) => result.outcome)).toBe('accepted');
      expect(calls).toBe(2);
      const receipt = await read();
      expect(receipt).toMatchObject({ outcome, messageId: message.payload.messageId, agentRef });
      await runtime.cloud.cancelTask(tenant, taskId, 'stop remaining');
      await runtime.stores.close(); runtime = open();
      expect(await read()).toEqual(receipt);
      expect(await discover()).toEqual({ payload: message.payload, context: execution.agentMessageContext, disposition: receipt });
      expect(await runtime.cloud.readTaskAgentMessage(other, deviceId, taskId, agentRef)).toBeUndefined();
      expect(await runtime.cloud.readTaskAgentMessage(tenant, 'other-device', taskId, agentRef)).toBeUndefined();
      expect(await runtime.cloud.readTaskAgentMessage(tenant, deviceId, taskId, { ...agentRef, profileRevision: 'other' })).toBeUndefined();
      expect(await runtime.cloud.readAgentMessageDisposition(other, deviceId, taskId, message.payload)).toBeUndefined();
      expect(await runtime.cloud.readAgentMessageDisposition(tenant, 'other-device', taskId, message.payload)).toBeUndefined();
      // Envelope dedup is process-local; durable message replay must still skip the consumer.
      expect(await handleInboundEnvelope(runtime.bound, deviceId, message, undefined, { consume }).then((result) => result.outcome)).toBe('accepted');
      expect(calls).toBe(2);
      expect(await read()).toEqual(receipt);
    } finally { await runtime.stores.close(); }
  });

  // Refusal now waits for SQLite's existing 5-second busy grace (#414).
  it('keeps one immutable winner across concurrent writers, restart and tenants', { timeout: 20_000 }, async () => {
    // #388: one SQLite file has one owning composition, so a second independent
    // connection is refused at open; concurrent writers share the owner.
    const { open } = fixture(); const a = open();
    expect(() => open()).toThrow(SqliteOwnershipError);
    const input = { key: 'same-key', body: 'original' };
    const winners = await Promise.all([a.stores.cloud.receipts.record(tenant, input), a.stores.cloud.receipts.record(tenant, { ...input, body: 'other' })]);
    expect(winners.filter(result => result.created)).toHaveLength(1);
    expect(winners[0]?.receipt).toEqual(winners[1]?.receipt);
    await a.stores.close();
    const reopened = open();
    try {
      expect(await reopened.stores.cloud.receipts.get(tenant, input.key)).toEqual(winners[0]?.receipt);
      expect(await reopened.stores.cloud.receipts.get(other, input.key)).toBeUndefined();
      expect((await reopened.stores.cloud.receipts.record(other, input)).created).toBe(true);
    } finally { await reopened.stores.close(); }
  });

  it.each(['agent_home_writer_busy', 'agent_home_reader_busy', undefined] as const)(
    'preserves decline code %s through SQLite restart', async (code) => {
      const { open } = fixture(); let runtime = open();
      const taskId = 'busy-decline';
      const terminal = createEnvelope('task.decline', {
        agentRef: AGENT_REF, reason: 'display only', retryable: true, ...(code === undefined ? {} : { code }),
      }, { taskId });
      try {
        await runtime.stores.cloud.tasks.reserveAgentOffer(tenant, { taskId, deviceId, agentRef: AGENT_REF });
        expect(await handleInboundEnvelope(runtime.bound, deviceId, terminal).then(r => r.outcome)).toBe('accepted');
        const first = await runtime.cloud.readDeviceTerminal(tenant, taskId);
        expect(first).toMatchObject({ envelope: terminal });
        await runtime.stores.close(); runtime = open();
        expect(await runtime.cloud.readDeviceTerminal(tenant, taskId)).toEqual(first);
        const result = await runtime.cloud.readTaskResult(tenant, taskId);
        expect(result).toMatchObject({ state: 'failed', ...terminal.payload });
        if (code === undefined) expect(result).not.toHaveProperty('code');
        expect(await runtime.cloud.readDeviceTerminal(other, taskId)).toBeUndefined();
      } finally { await runtime.stores.close(); }
    },
  );

  it('preserves canonical terminal and refuses same or changed offers after ACK, retention and restart', async () => {
    const { open } = fixture(); let runtime = open();
    const taskId = 'completed-task'; const input = { taskId, payload };
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }, { id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: ['agent-home-contract'] });
      const first = await runtime.cloud.enqueueAgentOffer(tenant, deviceId, input);
      expect(await handleInboundEnvelope(runtime.bound, deviceId, createEnvelope('task.claim', { executor: CLAUDE, deviceId, agentRef: TEST_AGENT_REF }, { taskId })).then((result) => result.outcome)).toBe('accepted');
      expect(await handleInboundEnvelope(runtime.bound, deviceId, createEnvelope('task.complete', { executor: CLAUDE, agentRef: TEST_AGENT_REF, summary: 'first', sessionRef: 'session-first' }, { taskId })).then((result) => result.outcome)).toBe('accepted');
      const receipt = await runtime.cloud.readTerminalReceipt(tenant, taskId);
      const result = await runtime.cloud.readTaskResult(tenant, taskId);
      const deviceTerminal = await runtime.cloud.readDeviceTerminal(tenant, taskId);
      await runtime.stores.core.mailbox.recordDelivery(tenant, { deviceId, deliveredSeq: first.seq });
      await runtime.stores.core.mailbox.advanceCursor(tenant, { deviceId, ackedSeq: first.seq });
      await runtime.stores.core.mailbox.collectExpired(tenant, { now: '2999-01-01T00:00:00.000Z', limit: 500, ackedBefore: '2999-01-01T00:00:00.000Z', expireUnackedBefore: '2999-01-01T00:00:00.000Z', reapDeadLettersBefore: '1970-01-01T00:00:00.000Z' });
      await runtime.stores.close(); runtime = open();
      expect(await runtime.cloud.readTaskResult(tenant, taskId)).toEqual(result);
      expect(await runtime.cloud.readDeviceTerminal(tenant, taskId)).toEqual(deviceTerminal);
      expect(await runtime.cloud.readTaskResult(other, taskId)).toBeUndefined();
      for (const retry of [input, { taskId, payload: { ...payload, instruction: 'changed' } }]) {
        await expect(runtime.cloud.enqueueAgentOffer(tenant, deviceId, retry)).rejects.toMatchObject({ code: 'agent_task_already_exists' });
      }
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toEqual([]);
      expect(await handleInboundEnvelope(runtime.bound, deviceId, createEnvelope('task.complete', { executor: CLAUDE, agentRef: TEST_AGENT_REF, summary: 'conflict', sessionRef: 'session-other' }, { taskId })).then((result) => result.outcome)).toBe('rejected');
      expect(await runtime.cloud.readTerminalReceipt(tenant, taskId)).toEqual(receipt);
      expect(await runtime.cloud.readTaskResult(tenant, taskId)).toEqual(result);
    } finally { await runtime.stores.close(); }
  });

  it('fails closed when the durable receipt authority is missing', async () => {
    const { open, path } = fixture(); await open().stores.close();
    const db = new DatabaseSync(path); db.exec('DROP TABLE request_receipt'); db.close();
    expect(() => open()).toThrow();
    expect(() => open()).toThrow(expect.objectContaining({ code: 'SQLITE_SCHEMA_INVALID', foundVersion: '13' }));
    const check = new DatabaseSync(path, { readOnly: true });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'request_receipt'").get()).toBeUndefined();
    check.close();
  });

  it('refuses a missing durable table as a typed schema error without recreating it', async () => {
    const { open, path } = fixture(); await open().stores.close();
    const db = new DatabaseSync(path); db.exec('DROP TABLE mailbox_message'); db.close();
    expect(() => open()).toThrow(expect.objectContaining({
      name: 'SqliteSchemaError', code: 'SQLITE_SCHEMA_INVALID', foundVersion: '13', requiredVersion: '13',
      message: 'Missing BYOK SQLite table mailbox_message',
    }));
    const check = new DatabaseSync(path, { readOnly: true });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'mailbox_message'").get()).toBeUndefined();
    check.close();
  });

  it('rolls back the entire offer on failed mailbox append and commits cleanly on retry', async () => {
    const { open } = fixture(); let runtime = open();
    await runtime.stores.close();
    faults.push("CREATE TEMP TRIGGER fail_append BEFORE INSERT ON main.mailbox_message BEGIN SELECT RAISE(ABORT, 'injected append failure'); END;");
    runtime = open();
    const input = { taskId: 'pre-append', payload };
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }, { id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: ['agent-home-contract'] });
      await expect(runtime.cloud.enqueueAgentOffer(tenant, deviceId, input)).rejects.toMatchObject({
        code: 'task_offer_append_refused',
        taskId: input.taskId,
        message: expect.stringContaining('indeterminate'),
        cause: expect.objectContaining({ message: expect.stringContaining('injected append failure') }),
      });
      expect(await runtime.cloud.readTaskAttempt(tenant, input.taskId)).toBeUndefined();
      expect(await runtime.cloud.readTaskOffer(tenant, input.taskId)).toBeUndefined();
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toEqual([]);
      await runtime.stores.close();
      faults.length = 0;
      runtime = open();
      const committed = await runtime.cloud.enqueueAgentOffer(tenant, deviceId, input);
      expect(await runtime.cloud.readTaskOffer(tenant, input.taskId)).toMatchObject({
        delivered: true,
        messageId: committed.envelope.id,
        payload,
      });
      expect(await runtime.stores.cloud.receipts.get(tenant, `task-offer-delivered:${committed.envelope.id}`)).toBeUndefined();
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toHaveLength(1);
      await expect(runtime.cloud.enqueueAgentOffer(tenant, deviceId, { ...input, payload: { ...payload, instruction: 'changed' } })).rejects.toMatchObject({ code: 'agent_task_already_exists' });
    } finally { await runtime.stores.close(); }
  });


  it('rejects a request receipt table missing its composite primary key', async () => {
    const { open, path } = fixture(); await open().stores.close();
    const corrupt = new DatabaseSync(path);
    corrupt.exec('DROP TABLE request_receipt; CREATE TABLE request_receipt (tenant_id TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, recorded_at TEXT NOT NULL)');
    corrupt.close();
    expect(() => open()).toThrow('BYOK SQLite table request_receipt does not match schema 13');
    expect(() => open()).toThrow(expect.objectContaining({ code: 'SQLITE_SCHEMA_INVALID', foundVersion: '13' }));
  });

  it('keeps cancellation result authority after reopen', async () => {
    const { open } = fixture(); let runtime = open();
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }, { id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: ['agent-home-contract'] });
      await runtime.cloud.enqueueAgentOffer(tenant, deviceId, { taskId: 'cancelled-task', payload });
      await runtime.cloud.cancelTask(tenant, 'cancelled-task', 'host-cancel');
      const result = await runtime.cloud.readTaskResult(tenant, 'cancelled-task');
      expect(result?.state).toBe('cancelled');
      await runtime.stores.close(); runtime = open();
      expect(await runtime.cloud.readTaskResult(tenant, 'cancelled-task')).toEqual(result);
    } finally { await runtime.stores.close(); }
  });


  it('reads only validated immutable offer authority and rejects corrupt receipts', async () => {
    const { open, path } = fixture(); let runtime = open();
    const taskId = 'offer-readback';
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }, { id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: ['agent-home-contract'] });
      await runtime.stores.cloud.tasks.reserveAgentOffer(tenant, { taskId: 'unsubmitted', deviceId, agentRef: AGENT_REF });
      expect(await runtime.cloud.readTaskOffer(tenant, 'unsubmitted')).toBeUndefined();
      const enqueued = await runtime.cloud.enqueueAgentOffer(tenant, deviceId, { taskId, payload });
      const original = await runtime.cloud.readTaskOffer(tenant, taskId);
      expect(original).toMatchObject({ taskId, deviceId, messageId: enqueued.envelope.id, delivered: true,
        type: 'task.offer', payload });
      expect(await runtime.cloud.readTaskOffer(other, taskId)).toBeUndefined();
      await runtime.stores.close();
      const db = new DatabaseSync(path, { readOnly: true });
      const key = `task-offer:${enqueued.envelope.id}`;
      let body: string;
      try {
        body = db.prepare('SELECT body FROM request_receipt WHERE tenant_id = ? AND key = ?').get(tenant, key)?.body as string;
      } finally { db.close(); }
      for (const corrupted of ['{', 'null', JSON.stringify({ ...JSON.parse(body), deviceId: 'foreign' }),
        JSON.stringify({ ...JSON.parse(body), type: 'task.complete' }),
        JSON.stringify({ ...JSON.parse(body), payload: { ...payload, instruction: 17 } })]) {
        const corrupt = new DatabaseSync(path);
        try {
          corrupt.prepare('UPDATE request_receipt SET body = ? WHERE tenant_id = ? AND key = ?').run(corrupted, tenant, key);
        } finally { corrupt.close(); }
        runtime = open();
        await expect(runtime.cloud.readTaskOffer(tenant, taskId)).rejects.toMatchObject({ code: 'coordination_input_invalid' });
        await runtime.stores.close();
      }
      runtime = open();
    } finally { await runtime.stores.close(); }
  });

  it('fails closed on legacy pre-single-commit partial offer receipts in readTaskOffer and submitFrozen', async () => {
    const { open, path } = fixture(); let runtime = open();
    const taskId = 'legacy-partial-offer';
    const executionInput = AgentExecutionInputSchema.parse({
      taskId,
      deviceId,
      payload: {
        agentRef: TEST_AGENT_REF,
        session: { mode: 'fresh' },
        instruction: 'legacy partial offer',
        target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
        egressPolicy: {
          policyRevision: 'policy-v1',
          activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
          reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
          transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
        },
        terminalProjection: { mode: 'none' },
      },
    });
    try {
      await runtime.stores.cloud.devices.register(tenant, { deviceId, productId: 'probe', deviceName: 'fixture',
        devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
      await runtime.stores.cloud.devices.recordCapabilities(tenant, {
        deviceId,
        harnesses: [{ id: 'claude', capabilities: { selectionModes: ['device-default'], effort: false } }],
        capabilities: ['agent-home-contract'],
      });
      // Construct an exact pre-D2 partial offer: attempt row + legacy `task-offer:`
      // receipt (lacking `delivery: 'atomic'`) + empty mailbox.
      await runtime.stores.cloud.tasks.reserveAgentOffer(tenant, { taskId, deviceId, agentRef: TEST_AGENT_REF });
      const messageId = await taskOfferMessageId(tenant, taskId, deviceId, TEST_AGENT_REF, (bytes) => createWebCrypto().sha256(bytes));
      const legacyOfferKey = `task-offer:${messageId}`;
      const legacyReceiptBody = JSON.stringify({
        deviceId,
        type: 'task.offer',
        payload: executionInput.payload,
      });
      await runtime.stores.cloud.receipts.record(tenant, { key: legacyOfferKey, body: legacyReceiptBody });
      expect((await runtime.stores.core.mailbox.readAfter(tenant, { deviceId, afterSeq: 0 })).messages).toEqual([]);

      await expect(runtime.cloud.readTaskOffer(tenant, taskId)).rejects.toMatchObject({
        code: 'task_offer_receipt_legacy_unsupported',
      });
      const beforeSubmit = vi.fn(() => true);
      await expect(
        submitFrozen(
          {
            submit: (input) => runtime.cloud.submitAgentExecution(tenant, input),
            offer: (id) => runtime.cloud.readTaskOffer(tenant, id),
          },
          executionInput,
          beforeSubmit,
        ),
      ).rejects.toMatchObject({ code: 'task_offer_receipt_legacy_unsupported' });
      expect(beforeSubmit).not.toHaveBeenCalled();

      // A tampered non-'atomic' delivery value fails closed as corrupt evidence.
      await runtime.stores.close();
      const tamper = new DatabaseSync(path);
      try {
        tamper
          .prepare('UPDATE request_receipt SET body = ? WHERE tenant_id = ? AND key = ?')
          .run(JSON.stringify({ deviceId, type: 'task.offer', delivery: 'legacy', payload: executionInput.payload }), tenant, legacyOfferKey);
      } finally { tamper.close(); }
      runtime = open();
      await expect(runtime.cloud.readTaskOffer(tenant, taskId)).rejects.toMatchObject({
        code: 'coordination_input_invalid',
      });
    } finally { await runtime.stores.close(); }
  });

  it('distinguishes guaranteed rollback vs indeterminate commit wording in TaskOfferAppendRefusedError', () => {
    const quotaError = new TaskOfferAppendRefusedError('task-quota', new ByokCoreError('storage_quota_exceeded', 'quota full'));
    expect(quotaError.message).toContain('no attempt or mailbox row was committed');

    const entitlementError = new TaskOfferAppendRefusedError('task-entitlement', new ByokCoreError('storage_entitlement_missing', 'missing'));
    expect(entitlementError.message).toContain('no attempt or mailbox row was committed');

    const transportError = new TaskOfferAppendRefusedError('task-transport', new Error('ECONNRESET'));
    expect(transportError.message).toContain('indeterminate');
    expect(transportError.message).toContain('readTaskOffer');
    expect(transportError.message).not.toContain('no attempt or mailbox row was committed');
  });

});
