import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { createWebCrypto } from '../auth/web-crypto.js';
import { createByokServer } from '../server';
import { isSqliteAvailable } from '@byok-sdk/store/sqlite';
import { serverTenantId } from '@byok-sdk/store/sqlite';
import { createSqliteEmbeddedStores } from '../../../store/src/stores/sqlite/index.js';
import { offerPayload } from './cloud/support/harness';
import { openSqliteByokCloud } from './cloud/support/open-sqlite-cloud';
import { submitFrozen, type FrozenInput } from '../execution-core/index';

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

const describeSqlite = (isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1') ? describe : describe.skip;

describeSqlite('createByokServer SQLite composition', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('selects SQLite explicitly and closes it idempotently', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-server-sqlite-'));
    directories.push(directory);
    const path = join(directory, 'server.sqlite');
    const productId = 'sqlite-composition-test';
    const seeded = createSqliteEmbeddedStores(
      { path },
      { clock: createMutableClock(), crypto: createWebCrypto() },
    );
    await seeded.cloud.tasks.reserveAgentOffer(serverTenantId(productId), {
      taskId: 'task-before-restart',
      deviceId: 'device-1',
      agentRef: AGENT_REF,
    });
    await seeded.close();

    const server = createByokServer({
      productId,
      storage: { kind: 'sqlite', path },
    });

    await expect(server.tasks.get('task-before-restart')).resolves.toMatchObject({
      taskId: 'task-before-restart',
      state: 'Offered',
    });
    await Promise.all([server.close(), server.close()]);
    await expect(server.tasks.list()).rejects.toThrow('SQLite embedded composition is closed');
  });

  it('accounts reserve, upload, enqueue and cancel on one ledger, and restarts with the mailbox alone', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-sqlite-quota-')); directories.push(directory);
    const path = join(directory, 'server.sqlite'), tenant = tenantId('quota-numbers');
    const first = openSqliteByokCloud(path);
    const { core, stores, cloud } = first;
    const usage = async () => {
      const { reservedBytes, committedObjectBytes, objectCount } = await core.quota.readUsage(tenant);
      return { reservedBytes, committedObjectBytes, objectCount, mailbox: (await core.mailbox.readUsage(tenant)).bytes };
    };
    const entitlement = { version: 1n, hardLimitBytes: 100n, maxObjectBytes: 100n, maxInlineBytes: 100n, mailboxLimitBytes: 10_000n, retentionPolicyId: 'test' };
    await core.quota.writeEntitlement(tenant, entitlement);
    const bytes = new Uint8Array(60).fill(7), hash = contentHash(await first.crypto.sha256(bytes));
    const reserve = (reservationId: string, contentHash = hash) => core.quota.reserve(tenant, {
      reservationId, kind: 'object', expectedBytes: 60n, contentHash, contentType: 'text/plain', ttlMs: 60_000 });

    const reservation = await reserve('one');
    expect(await usage()).toEqual({ reservedBytes: 60n, committedObjectBytes: 0n, objectCount: 0n, mailbox: 0n });
    await expect(reserve('two')).rejects.toMatchObject({ code: 'storage_quota_exceeded' });
    const { blobId } = await stores.blobs.createUpload(tenant, reservation);
    expect(await first.blobContentProxy.writeContent(blobId, bytes)).toEqual({ ok: true });
    await core.quota.finalizeReservation(tenant, { reservationId: 'one', observedByteSize: 60n, observedContentType: 'text/plain' });
    expect(await usage()).toEqual({ reservedBytes: 0n, committedObjectBytes: 60n, objectCount: 1n, mailbox: 0n });
    await expect(reserve('three')).rejects.toMatchObject({ code: 'storage_quota_exceeded' });

    await stores.devices.register(tenant, { deviceId: 'device-1', productId: 'quota', deviceName: 'fixture', devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
    await stores.devices.recordCapabilities(tenant, { deviceId: 'device-1', capabilities: ['agent-home-contract'], harnesses: [] });
    await cloud.enqueueAgentOffer(tenant, 'device-1', { taskId: 'task-1', payload: offerPayload() });
    const pending = async (from = core) => (await from.mailbox.readAfter(tenant, { deviceId: 'device-1', afterSeq: 0 })).messages
      .reduce((sum, message) => sum + message.byteSize, 0n);
    const offered = await usage();
    expect(offered.mailbox).toBeGreaterThan(0n);
    expect(offered).toEqual({ reservedBytes: 0n, committedObjectBytes: 60n, objectCount: 1n, mailbox: await pending() });
    await cloud.cancelTask(tenant, 'task-1', 'stop');
    const cancelled = await usage();
    expect(cancelled.mailbox).toBeGreaterThan(offered.mailbox);
    expect(cancelled).toEqual({ ...offered, mailbox: await pending() });
    await first.close();

    const reopened = openSqliteByokCloud(path);
    try {
      expect(await reopened.core.quota.readEntitlement(tenant)).toBeUndefined();
      expect(await reopened.core.quota.readReservation(tenant, 'one')).toBeUndefined();
      expect(await reopened.core.quota.readUsage(tenant)).toMatchObject({ reservedBytes: 0n, committedObjectBytes: 0n, objectCount: 0n });
      expect((await reopened.core.mailbox.readUsage(tenant)).bytes).toBe(cancelled.mailbox);
      expect(await pending(reopened.core)).toBe(cancelled.mailbox);
      expect(await reopened.core.objects.get(tenant, hash)).toMatchObject({ state: 'committed', byteSize: 60n });
    } finally { await reopened.close(); }
  });

  it('refuses to start without a storage authority and names the option', () => {
    const untyped = createByokServer as (options: object) => unknown;
    for (const storage of [{}, { storage: { kind: 'memory' } }]) {
      expect(() => untyped({ productId: 'no-storage', ...storage })).toThrow(/^createByokServer requires the `storage` option/);
    }
  });

  it.each([
    ['agent-memory-commit-on-success', { agentMemoryCommit: 'on-success-if-advertised' as const }, 'agentMemoryCommit', 'on-success'],
    ['native-sessions', { nativeSessions: { fromMs: 1, toMs: 2, ifAdvertised: true as const } }, 'nativeSessions', { fromMs: 1, toMs: 2 }],
  ] as const)('rolls back failed conditional %s offer cleanly and commits against current capabilities on retry', async (capability, conditional, resolvedField, resolvedValue) => {
    const directory = mkdtempSync(join(tmpdir(), 'byok-frozen-retry-')); directories.push(directory);
    const path = join(directory, 'server.sqlite'), productId = 'conditional-retry', tenant = serverTenantId(productId);
    const deviceId = 'device-1';
    const capabilities = ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack',
      'agent-egress-fresh-session', 'terminal-projection-selection', 'agent-memory-selection'];
    const openStores = () => createSqliteEmbeddedStores({ path }, { clock: createMutableClock(), crypto: createWebCrypto() });
    const seed = openStores();
    await seed.cloud.devices.register(tenant, { deviceId, productId, deviceName: 'fixture', devicePublicKey: 'key', proofKeyId: 'proof', proofKeyEpoch: 1, expectedDeviceDigest: null });
    await seed.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities });
    await seed.close();
    faults.push("CREATE TEMP TRIGGER fail_append BEFORE INSERT ON main.mailbox_message BEGIN SELECT RAISE(ABORT, 'injected append failure'); END;");
    const input: FrozenInput = { taskId: 'conditional-retry', deviceId, payload: { instruction: 'dream', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      agentRef: { agentId: 'main', profileRevision: '1' }, session: { mode: 'fresh' }, agentMemory: 'none', terminalProjection: { mode: 'none' },
      egressPolicy: { policyRevision: 'test', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
        reliable: { maxPendingEventsPerAgent: 10, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
        transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } }, ...conditional } };
    let server = createByokServer({ productId, storage: { kind: 'sqlite', path } });
    const submit = () => submitFrozen({ offer: server.tasks.offer, submit: server.executions.submit }, input, () => true);
    try {
      await expect(submit()).rejects.toMatchObject({ code: 'task_offer_append_refused' });
      expect(await server.tasks.attempt(input.taskId!)).toBeUndefined();
      expect(await server.tasks.offer(input.taskId!)).toBeUndefined();
      await server.close();
      faults.length = 0;
      const reopened = openStores();
      await reopened.cloud.devices.recordCapabilities(tenant, { deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default', 'byok-profile'], effort: false } }, { id: 'codex', capabilities: { selectionModes: ['device-default'], effort: false } }], capabilities: [...capabilities, capability] });
      await reopened.close();
      server = createByokServer({ productId, storage: { kind: 'sqlite', path } });
      await expect(submit()).resolves.toBe('delivered');
      expect(await server.tasks.offer(input.taskId!)).toMatchObject({
        delivered: true,
        payload: { [resolvedField]: resolvedValue },
      });
    } finally { await server.close(); }
  });
});
