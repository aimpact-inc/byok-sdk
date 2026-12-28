import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../../../clock.js';
import { createWebCrypto } from '@byok-sdk/host';
import { createSqliteEmbeddedStores } from '../index';
import { isSqliteAvailable } from '../../../sqlite-support';
const tenant = tenantId('sqlite-byte-retention');
async function setup() {
  const clock = createMutableClock();
  const crypto = createWebCrypto();
  const composition = createSqliteEmbeddedStores({ path: ':memory:' }, { clock, crypto });
  const bytes = new TextEncoder().encode('retained bytes');
  const hash = contentHash(await crypto.sha256(bytes));
  await composition.core.quota.writeEntitlement(tenant, { version: 1n, hardLimitBytes: 1000n, maxObjectBytes: 100n, maxInlineBytes: 100n, mailboxLimitBytes: 100n, retentionPolicyId: 'test' });
  const reservation = await composition.core.quota.reserve(tenant, { reservationId: 'one', kind: 'object', expectedBytes: BigInt(bytes.length), contentHash: hash, contentType: 'text/plain', ttlMs: 60_000 });
  const grant = await composition.cloud.blobs.createUpload(tenant, reservation);
  expect(await composition.blobContentProxy.writeContent(grant.blobId, bytes)).toEqual({ ok: true });
  await composition.core.quota.finalizeReservation(tenant, { reservationId: 'one', observedByteSize: BigInt(bytes.length), observedContentType: 'text/plain' });
  clock.advance(1);
  return { ...composition, clock, hash, grant, size: BigInt(bytes.length), input: { now: clock.now().toISOString(), orphanBefore: clock.now().toISOString(), limit: 1 } };
}
afterEach(() => vi.restoreAllMocks());
describe.skipIf(!(isSqliteAvailable() || process.env.BYOK_REQUIRE_SQLITE === '1'))('SQLite physical object retention', () => {
  it('preserves committed deletion counts when the final remainder query fails', async () => {
    const composition = await setup();
    const prepare = DatabaseSync.prototype.prepare;
    const hook = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, sql) {
      if (sql.startsWith('SELECT 1 FROM object_manifest m WHERE')) throw new Error('injected remainder query failure');
      return prepare.call(this, sql);
    });
    try {
      const failure = await composition.core.objects.collectExpired(tenant, composition.input).then(
        () => { throw new Error('Expected the remainder probe to fail.'); }, error => error,
      );
      hook.mockRestore();
      expect(await composition.blobContentProxy.readContent(composition.grant.blobId)).toBeUndefined();
      expect(await composition.core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: 0n, objectCount: 0n });
      expect(failure).toMatchObject({ failedRows: 0, committed: { removed: 1, expired: 0, releasedBytes: composition.size } });
      expect(failure.more).toBeUndefined();
    } finally { hook.mockRestore(); await composition.close(); }
  });
  it('commits bytes, manifest and process-local accounting together', async () => {
    const composition = await setup();
    try {
      expect(await composition.core.objects.collectExpired(tenant, composition.input)).toEqual({ removed: 1, expired: 0, releasedBytes: composition.size, more: false });
      expect(await composition.blobContentProxy.readContent(composition.grant.blobId)).toBeUndefined();
      expect(await composition.core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: 0n, objectCount: 0n });
    } finally { await composition.close(); }
  });
  it('keeps the bytes of a referenced object until its last reference goes', async () => {
    const composition = await setup();
    const { objects } = composition.core;
    const reference = { hash: composition.hash, refKind: 'test', refId: 'protected' };
    const nothing = { removed: 0, expired: 0, releasedBytes: 0n, more: false };
    try {
      await objects.addReference(tenant, reference);
      expect(await objects.collectExpired(tenant, composition.input)).toEqual(nothing);
      expect(await composition.blobContentProxy.readContent(composition.grant.blobId)).toBeDefined();
      await objects.removeReference(tenant, reference);
      composition.clock.advance(1);
      const input = { now: composition.clock.now().toISOString(), orphanBefore: composition.clock.now().toISOString(), limit: 1 };
      expect(await objects.collectExpired(tenant, input)).toMatchObject({ removed: 1 });
      expect(await objects.collectExpired(tenant, input)).toEqual(nothing);
    } finally { await composition.close(); }
  });
  it('leaves bytes and ledger untouched when SQL COMMIT fails', async () => {
    const composition = await setup();
    const exec = DatabaseSync.prototype.exec;
    let commits = 0;
    let fail = true;
    const hook = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql) { if (sql === 'COMMIT' && ++commits === 2 && fail) { fail = false; throw new Error('injected COMMIT failure'); } return exec.call(this, sql); });
    try {
      await expect(composition.core.objects.collectExpired(tenant, composition.input)).rejects.toMatchObject({ committed: { removed: 0, releasedBytes: 0n }, failedRows: 1 });
      expect(await composition.core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: composition.size, objectCount: 1n });
      expect(await composition.blobContentProxy.readContent(composition.grant.blobId)).toBeDefined();
      hook.mockRestore();
      expect(await composition.core.objects.collectExpired(tenant, composition.input)).toMatchObject({ removed: 1, releasedBytes: composition.size });
    } finally { hook.mockRestore(); await composition.close(); }
  });
  it('gives fresh orphans progress while still retrying a permanent failed tombstone at limit one', async () => {
    const { core, clock, close, hash: existing } = await setup();
    await core.objects.collectExpired(tenant, { now: clock.now().toISOString(), orphanBefore: clock.now().toISOString(), limit: 1 });
    expect(await core.objects.get(tenant, existing)).toMatchObject({ state: 'deleted' });
    const hashes = [1, 2, 3].map(n => contentHash('sha256:' + String(n).padStart(64, '0')));
    const calls: string[] = [];
    let poison = true;
    const prepare = DatabaseSync.prototype.prepare;
    const hook = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function(this: DatabaseSync, sql) {
      const statement = prepare.call(this, sql);
      if (!sql.startsWith("UPDATE object_manifest SET state = 'deleted', data = NULL")) return statement;
      const run = statement.run.bind(statement);
      statement.run = ((now: string, owner: string, hash: string) => {
        calls.push(hash);
        if (hash === hashes[0] && poison) throw new Error('DELETE outage');
        return run(now, owner, hash);
      }) as typeof statement.run;
      return statement;
    });
    try {
      for (const [n, hash] of hashes.entries()) {
        await core.quota.reserve(tenant, { reservationId: `orphan-${n}`, kind: 'object', expectedBytes: 10n, contentHash: hash, contentType: 'text/plain', ttlMs: 60_000 });
        await core.objects.putManifest(tenant, { hash, byteSize: 10n });
        await core.quota.finalizeReservation(tenant, { reservationId: `orphan-${n}`, observedByteSize: 10n, observedContentType: 'text/plain' });
      }
      await core.objects.markDeletePending(tenant, hashes[0]!);
      clock.advance(1);
      const input = { now: clock.now().toISOString(), orphanBefore: clock.now().toISOString(), limit: 1 };
      await expect(core.objects.collectExpired(tenant, input)).rejects.toMatchObject({ committed: { removed: 0, releasedBytes: 0n }, more: true, failedRows: 1 });
      expect(await core.objects.collectExpired(tenant, input)).toMatchObject({ removed: 1, releasedBytes: 10n, more: true });
      await expect(core.objects.collectExpired(tenant, input)).rejects.toMatchObject({ failedRows: 1 });
      expect(await core.objects.collectExpired(tenant, input)).toMatchObject({ removed: 1, releasedBytes: 10n, more: true });
      expect(calls).toEqual([hashes[0], hashes[1], hashes[0], hashes[2]]);
      poison = false;
      expect(await core.objects.collectExpired(tenant, input)).toEqual({ removed: 1, expired: 0, releasedBytes: 10n, more: false });
    } finally { hook.mockRestore(); await close(); }
  });
  it('rechecks a tombstone after a concurrent legal revival before deleting bytes', async () => {
    const composition = await setup();
    try {
      await composition.core.objects.markDeletePending(tenant, composition.hash);
      const collecting = composition.core.objects.collectExpired(tenant, composition.input);
      const revival = composition.core.objects.commit(tenant, { hash: composition.hash, observedByteSize: composition.size });
      await revival;
      expect(await collecting).toEqual({ removed: 0, expired: 0, releasedBytes: 0n, more: false });
      expect(await composition.blobContentProxy.readContent(composition.grant.blobId)).toBeDefined();
      expect(await composition.core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: composition.size, objectCount: 1n });
    } finally { await composition.close(); }
  });
});
