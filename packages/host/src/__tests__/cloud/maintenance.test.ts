import { CollectExpiredFailure, contentHash, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store';
import { DEFAULT_RETENTION_POLICY } from '@byok-sdk/store/internal';
import { describe, expect, it, vi } from 'vitest';
import type { ProofReceiptRetentionAuthority } from '../../../../store/src/maintenance.js';
import { App, type AppOptions } from '../../app/app.js';
import { createHmacTokenSigner } from '../../auth/tokens.js';
import { fullCapabilityDeclaration } from '../../capabilities.js';
import { createSqliteApp } from './support/sqlite-cloud';

const tenant = tenantId('maintenance');
const NOW = '2026-10-25T12:00:00.000Z';
const NONE = { removed: 0, expired: 0, releasedBytes: 0n, more: false };
const MINUTE = 60_000n;

function setup(observer?: AppOptions['observer']) {
  const clock = createMutableClock(new Date(NOW));
  return { ...createSqliteApp({ clock, ...(observer === undefined ? {} : { observer }) }), clock };
}
type Setup = ReturnType<typeof setup>;
const run = ({ app }: Pick<Setup, 'app'>, more: object = {}) => app.runMaintenance({ tenant, now: NOW, ...more });
const stepOf = async (host: Setup, step: string, limit: number) => (await run(host, { limit })).steps.find((report) => report.step === step);

describe('App.runMaintenance', () => {
  it('does its steps in order, and tells the report', async () => {
    const reports: unknown[] = [];
    const host = setup({ onInboundCommitted: () => {}, onMaintenance: (report) => { reports.push(report); } });
    const order: string[] = [];
    const { core, stores } = host;
    for (const [name, store] of Object.entries({
      objects: core.objects, quota: core.quota, presence: core.presence, pairingCodes: stores.pairingCodes, nonces: stores.nonces,
    })) {
      vi.spyOn(store, 'collectExpired').mockImplementation(async () => {
        order.push(name);
        return NONE;
      });
    }
    vi.spyOn(stores.agentMessageDraft, 'sweepExpired').mockImplementation(async () => { order.push('agentMessageDraft'); });
    const report = await run(host);
    expect(order).toEqual(['nonces', 'pairingCodes', 'presence', 'agentMessageDraft', 'quota', 'objects']);
    expect(report).toMatchObject({ tenantId: tenant, now: NOW });
    expect(report.steps).toEqual([
      { step: 'nonces', status: 'ok', ...NONE }, { step: 'pairingCodes', status: 'ok', ...NONE }, { step: 'presence', status: 'ok', ...NONE },
      { step: 'agentMessageDraft', status: 'ok' }, { step: 'deviceAssertionReplay', status: 'not-configured' },
      { step: 'quota', status: 'ok', ...NONE }, { step: 'objects', status: 'ok', ...NONE }, { step: 'proofReceipts', status: 'ok', ...NONE },
    ]);
    expect(reports).toEqual([report]);
  });

  it('goes on after a step that fails or counts wrongly', async () => {
    const host = setup();
    vi.spyOn(host.stores.nonces, 'collectExpired').mockRejectedValue(new Error('outage'));
    vi.spyOn(host.core.presence, 'collectExpired').mockResolvedValue({ ...NONE, removed: 3 });
    const { steps } = await run(host, { limit: 2 });
    expect(steps).toHaveLength(8);
    expect(steps.filter(({ status }) => status === 'failed')).toEqual([
      { step: 'nonces', status: 'failed', errorCode: 'maintenance_step_failed', failedRows: 0 },
      { step: 'presence', status: 'failed', errorCode: 'maintenance_result_invalid', failedRows: 0 },
    ]);
  });

  it.each([
    ['all of its rows, but not whether there are more', [2, 0, undefined], { errorCode: 'retention_collect_failed', failedRows: 0, committed: { removed: 2, expired: 0, releasedBytes: 30n } }],
    ['one of two rows', [1, 1, true], { errorCode: 'retention_collect_failed', failedRows: 1, committed: { removed: 1, expired: 0, releasedBytes: 30n }, more: true }],
    ['more rows than it may', [2, 1, true], { errorCode: 'maintenance_result_invalid', failedRows: 0 }],
  ] as const)('tells what a step did before it failed: %s', async (_, [removed, failedRows, more], expected) => {
    const host = setup();
    vi.spyOn(host.core.objects, 'collectExpired').mockRejectedValue(new CollectExpiredFailure({ removed, expired: 0, releasedBytes: 30n }, failedRows, more));
    expect(await stepOf(host, 'objects', 2)).toEqual({ step: 'objects', status: 'failed', ...expected });
  });

  it.each([
    { limit: 0 }, { limit: -1 }, { limit: 5_001 }, { limit: 1.5 }, { objectOrphanGraceMs: 0n }, { objectOrphanGraceMs: -1n },
    { objectOrphanGraceMs: 24 as unknown as bigint }, { objectOrphanGraceMs: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
    // The time would be before the first one that has a timestamp.
    { objectOrphanGraceMs: 2_000_000_000_000_000n },
  ])('removes nothing with a wrong option', async (options) => {
    const host = setup();
    const collect = vi.spyOn(host.stores.nonces, 'collectExpired');
    await expect(run(host, options)).rejects.toMatchObject({ code: 'maintenance_invalid_input' });
    expect(collect).not.toHaveBeenCalled();
  });

  it('removes the bytes of a blob that nothing names, and gives the space back once', async () => {
    const host = setup();
    const { core, stores, blobContentProxy, clock, crypto } = host;
    const bytes = new TextEncoder().encode('stored object');
    const hash = contentHash(await crypto.sha256(bytes));
    await core.quota.writeEntitlement(tenant, {
      version: 1n, hardLimitBytes: 1_000n, maxObjectBytes: 100n, maxInlineBytes: 100n, mailboxLimitBytes: 100n, retentionPolicyId: 'test',
    });
    const reservation = await core.quota.reserve(tenant, {
      reservationId: 'one', kind: 'object', expectedBytes: BigInt(bytes.length), contentHash: hash, contentType: 'text/plain', ttlMs: 60_000,
    });
    const { blobId } = await stores.blobs.createUpload(tenant, reservation);
    expect(await blobContentProxy.writeContent(blobId, bytes)).toEqual({ ok: true });
    await core.quota.finalizeReservation(tenant, { reservationId: 'one', observedByteSize: BigInt(bytes.length), observedContentType: 'text/plain' });
    const collect = async () => (await run(host, { now: clock.now().toISOString() })).steps.find(({ step }) => step === 'objects');
    clock.advance(Number(DEFAULT_RETENTION_POLICY.objectOrphanGraceMs) - 1);
    expect(await collect()).toEqual({ step: 'objects', status: 'ok', ...NONE });
    expect(await blobContentProxy.readContent(blobId)).toBeDefined();
    clock.advance(2);
    expect(await collect()).toEqual({ step: 'objects', status: 'ok', ...NONE, removed: 1, releasedBytes: BigInt(bytes.length) });
    expect(await blobContentProxy.readContent(blobId)).toBeUndefined();
    expect(await core.quota.readUsage(tenant)).toMatchObject({ committedObjectBytes: 0n, objectCount: 0n });
    expect(await collect()).toEqual({ step: 'objects', status: 'ok', ...NONE });
  });
});

describe('the used request ids of device proofs', () => {
  function appWith(proofReceiptRetention: AppOptions['proofReceiptRetention']) {
    const { core, stores, runs, blobContentProxy, crypto, clock } = setup();
    return { app: new App({
      core, stores, runs, blobContentProxy, crypto, clock, tokenSigner: createHmacTokenSigner(new Uint8Array(32).fill(7), clock),
      capabilities: fullCapabilityDeclaration(), proofReceiptRetention,
    }) };
  }
  const authority = () => ({ collectExpired: vi.fn<ProofReceiptRetentionAuthority['collectExpired']>(async () => ({ ...NONE, removed: 2 })) });

  it('stay a day, or at least 15 minutes', async () => {
    const [byDefault, shortest] = [authority(), authority()];
    expect((await run(appWith({ authority: byDefault }), { limit: 3 })).steps.at(-1)).toEqual({ step: 'proofReceipts', status: 'ok', ...NONE, removed: 2 });
    expect(byDefault.collectExpired.mock.calls).toEqual([[tenant, { now: NOW, limit: 3, recordedBefore: '2026-10-24T12:00:00.000Z' }]]);
    await run(appWith({ authority: shortest, proofReceiptRetentionMs: 15n * MINUTE }));
    expect(shortest.collectExpired).toHaveBeenCalledWith(tenant, expect.objectContaining({ recordedBefore: '2026-10-25T11:45:00.000Z' }));
    for (const proofReceiptRetentionMs of [15n * MINUTE - 1n, 0n, -1n]) {
      expect(() => appWith({ authority: authority(), proofReceiptRetentionMs })).toThrow(expect.objectContaining({ code: 'maintenance_invalid_input' }));
    }
    expect(() => appWith({ authority: {} as ProofReceiptRetentionAuthority })).toThrow(expect.objectContaining({ code: 'maintenance_invalid_input' }));
  });

  it('stay when the store fails, and nothing else does', async () => {
    const { steps } = await run(appWith({ authority: { collectExpired: async () => { throw new Error('outage'); } } }));
    expect(steps.filter(({ status }) => status === 'failed')).toEqual([
      { step: 'proofReceipts', status: 'failed', errorCode: 'maintenance_step_failed', failedRows: 0 },
    ]);
  });
});
