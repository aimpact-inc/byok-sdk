import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { contentHash, tenantId } from '@byok-sdk/kernel';
import { DEVICE_ASSERTION_SCHEMA_ID } from '@byok-sdk/wire';
import { createMutableClock } from '../clock.js';
import { ProcessLocalDeviceAssertionReplayAuthority } from '../stores/process-local/device-assertion-replay';
import { ProcessLocalStorageLedger } from '../stores/process-local/storage-ledger';
import { createSqliteStores } from '../../../host/src/__tests__/cloud/support/sqlite-cloud';

describe('quota maintenance committed prefix', () => {
  it('reports the first settlement if the next row fails and retries without double release', async () => {
    const clock = createMutableClock();
    const tenant = tenantId('quota-partial');
    const { core: stores } = createSqliteStores(clock);
    await stores.quota.writeEntitlement(tenant, { version: 1n, hardLimitBytes: 100n, maxObjectBytes: 100n,
      maxInlineBytes: 100n, mailboxLimitBytes: 100n, retentionPolicyId: 'test' });
    for (let i = 1; i <= 2; i++) {
      await stores.quota.reserve(tenant, { reservationId: `r${i}`, kind: 'inline', expectedBytes: 10n,
        contentHash: contentHash(`sha256:${String(i).repeat(64)}`), contentType: 'text/plain', ttlMs: 1 });
    }
    clock.advance(2);
    const write = ProcessLocalStorageLedger.prototype.writeReservation;
    const spy = vi.spyOn(ProcessLocalStorageLedger.prototype, 'writeReservation').mockImplementation(function (this: ProcessLocalStorageLedger, key, record) {
      if (record.reservation.reservationId === 'r2') throw new Error('injected row failure');
      return write.call(this, key, record);
    });
    const input = { now: clock.now().toISOString(), settledBefore: clock.now().toISOString(), limit: 2 };
    try {
      await expect(stores.quota.collectExpired(tenant, input)).rejects.toMatchObject({
        committed: { removed: 0, expired: 1, releasedBytes: 10n }, failedRows: 1, more: true,
      });
      expect((await stores.quota.readUsage(tenant)).reservedBytes).toBe(10n);
      expect((await stores.quota.readReservation(tenant, 'r1'))?.state).toBe('expired');
      expect((await stores.quota.readReservation(tenant, 'r2'))?.state).toBe('reserved');
    } finally { spy.mockRestore(); }
    expect(await stores.quota.collectExpired(tenant, input)).toEqual({ removed: 0, expired: 1, releasedBytes: 10n, more: false });
    expect((await stores.quota.readUsage(tenant)).reservedBytes).toBe(0n);
  });
});

it('frees a spent assertion only when its expiry is collected', async () => {
  const replay = new ProcessLocalDeviceAssertionReplayAuthority();
  const expiresAt = '2026-08-12T04:47:00.000Z';
  const input = {
    schema: DEVICE_ASSERTION_SCHEMA_ID, tenantId: tenantId('tenant-a'), issuer: 'https://api.example.com',
    productId: 'product-a', deviceId: 'device-1', audience: 'host-api', jti: 'AAAAAAAAAAAAAAAAAAAAAA', expiresAt,
  } as const;
  expect(await replay.consume(input)).toBe(true);
  expect(await replay.collectExpired(input.tenantId, { now: '2026-08-12T04:46:59.999Z', limit: 1 })).toMatchObject({ removed: 0 });
  expect(await replay.consume(input)).toBe(false);
  expect(await replay.collectExpired(input.tenantId, { now: expiresAt, limit: 1 })).toMatchObject({ removed: 1 });
  expect(await replay.consume(input)).toBe(true);
});

// The contracts of these ports are scanned for the same words in core.
describe('process-local store sources', () => {
  const directory = new URL('../stores/process-local/', import.meta.url);
  const code = (name: string) => readFileSync(new URL(name, directory), 'utf8')
    .replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:])\/\/.*$/gm, '$1');
  const wireStates = /\b(Offered|Claimed|Running|AwaitApproval|Complete|Failed|Cancelled)\b/;

  it('keep execution states, board statuses and presence levels apart', () => {
    expect(code('board.ts')).not.toMatch(wireStates);
    expect(code('board.ts')).not.toMatch(/\b(online|thinking|offline)\b/);
    expect(code('presence.ts')).not.toMatch(wireStates);
    expect(code('presence.ts')).not.toMatch(/\b(todo|in_progress|in_review|done|closed)\b/);
  });

  it('know no plan name or price', () => {
    expect(code('quota.ts')).not.toMatch(
      /\b(free|pro|premium|basic|starter|enterprise|tier|price|pricing|usd|cents|billing|subscription)\b/i,
    );
  });

  it('read time and mint tenants and hashes only through core', () => {
    const files = readdirSync(directory);
    expect(files).toContain('storage-ledger.ts');
    for (const file of files) expect(code(file), file).not.toMatch(/Date\.now\(\)|as (TenantId|ContentHash)\b/);
  });
});
