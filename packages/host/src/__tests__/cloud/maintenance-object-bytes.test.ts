import { describe, expect, it } from 'vitest';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { createSqliteByokCloud } from './support/sqlite-cloud';
const tenant = tenantId('byte-retention');
const entitlement = { version: 1n, hardLimitBytes: 1000n, maxObjectBytes: 100n, maxInlineBytes: 100n, mailboxLimitBytes: 100n, retentionPolicyId: 'test' };
describe('object retention', () => {
  it('deletes deployed blob bytes and releases the same accounted object once', async () => {
    const clock = createMutableClock();
    const composition = createSqliteByokCloud({ clock });
    const bytes = new TextEncoder().encode('stored object');
    const hash = contentHash(await composition.crypto.sha256(bytes));
    await composition.core.quota.writeEntitlement(tenant, entitlement);
    const reservation = await composition.core.quota.reserve(tenant, { reservationId: 'one', kind: 'object', expectedBytes: BigInt(bytes.length), contentHash: hash, contentType: 'text/plain', ttlMs: 60_000 });
    const grant = await composition.stores.blobs.createUpload(tenant, reservation);
    expect(await composition.blobContentProxy.writeContent(grant.blobId, bytes)).toEqual({ ok: true });
    await composition.core.quota.finalizeReservation(tenant, { reservationId: 'one', observedByteSize: BigInt(bytes.length), observedContentType: 'text/plain' });
    clock.advance(1);
    const input = { now: clock.now().toISOString(), orphanBefore: clock.now().toISOString(), limit: 1 };
    expect(await composition.core.objects.collectExpired(tenant, input)).toEqual({ removed: 1, expired: 0, releasedBytes: BigInt(bytes.length), more: false });
    expect(await composition.blobContentProxy.readContent(grant.blobId)).toBeUndefined();
    expect(await composition.core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: 0n, objectCount: 0n });
    expect(await composition.core.objects.collectExpired(tenant, input)).toEqual({ removed: 0, expired: 0, releasedBytes: 0n, more: false });
  });
});
