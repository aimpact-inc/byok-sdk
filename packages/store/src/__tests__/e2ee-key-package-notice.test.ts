/**
 * The E2EE key package notice (#654 E2c-3): who gets `e2ee.key_package.available`
 * after a key package put, and the per-device enqueue it uses.
 */
import { createHash } from 'node:crypto';
import { type TenantId, installationId } from '@byok-sdk/kernel';
import type { E2eeKeyPackageAvailablePayload, JsonValue } from '@byok-sdk/wire';
import { canonicalizeJson } from '@byok-sdk/wire/internal';
import { ScopeKey } from '@byok-sdk/wire/sealed-payload';
import { parseMessage } from '@byok-sdk/wire';
import { EventsPollResponseSchema, SEALED_CONTENT_CAPABILITY, uuidFromSha256 } from '@byok-sdk/wire/internal';
import { describe, expect, it } from 'vitest';
import { SKIP_DATAPLANE } from './support/dataplane';
import { TENANT_A, TENANT_B, createE2eeComposition } from './support/e2ee-cloud';
import { keyPackage, newMember, type Member } from './support/e2ee-members';

const MAC = 'A'.repeat(42) + 'E';
let requests = 0;
/** A device-proof binding with a requestId no other write has used. */
const freshRequest = () => ({ requestId: `request-${++requests}`, operation: 'e2ee-member-key.register', resource: '/byok/e2ee/member-key', bodySha256: 'sha256', bodySize: 1 });

async function setup() {
  const base = await createE2eeComposition();
  const { clock, store } = base;
  const app = base.compose();

  /** A paired device with a registered member key, advertising `capabilities`. */
  async function device(tenant: TenantId, deviceId: string, capabilities: readonly string[]): Promise<Member> {
    if ((await base.core.quota.readEntitlement(tenant)) === undefined) {
      await base.core.quota.writeEntitlement(tenant, {
        version: 1n, hardLimitBytes: 1_000_000n, maxObjectBytes: 100_000n, maxInlineBytes: 10_000n, mailboxLimitBytes: 1_000_000n, retentionPolicyId: 'test',
      });
    }
    await base.stores.devices.register(tenant, {
      productId: 'product', deviceId, deviceName: deviceId, devicePublicKey: `${deviceId}-key`, proofKeyId: 'identity', proofKeyEpoch: 0,
      expectedDeviceDigest: null,
    });
    await base.stores.devices.recordCapabilities(tenant, { deviceId, capabilities: [...capabilities] });
    const member = await newMember(deviceId);
    expect(await store.registerMember(tenant, {
      deviceId,
      memberId: member.bundle.memberId,
      bundle: canonicalizeJson(member.bundle as unknown as JsonValue),
      deviceMac: MAC,
      macExpiresAt: new Date(clock.now().getTime() + 60_000).toISOString(), request: freshRequest(),
    })).toBe('registered');
    return member;
  }

  async function notices(tenant: TenantId, deviceId: string) {
    const token = await base.tokenFor(tenant, deviceId);
    const response = await app.fetch(new Request('http://host.test/byok/events?cursor=0', { headers: { authorization: `Bearer ${token}` } }));
    const { events } = EventsPollResponseSchema.parse(await response.json());
    return events.map(event => parseMessage(event));
  }

  /** What waits for a device that can no longer ask for it. */
  const stored = (deviceId: string) => base.runs.store.deliveries(TENANT_A, installationId(deviceId), 0, 10);

  /** Tells a device of tenant A about a key. */
  const notify = (deviceId: string, notice: E2eeKeyPackageAvailablePayload) =>
    base.runs.notifyKeyPackage(TENANT_A, installationId(deviceId), notice, BigInt(clock.now().getTime()));

  return { app, base, device, notices, notify, stored };
}

describe.skipIf(SKIP_DATAPLANE)('e2ee.key_package.available after a key package put', () => {
  it('notifies a recipient device with sealed-content-v2 once per scope epoch, with only { scopeId, epoch }', async () => {
    const env = await setup();
    const sender = await newMember();
    const sealed = await env.device(TENANT_A, 'device-sealed', [SEALED_CONTENT_CAPABILITY]);
    const packages = [
      await keyPackage(TENANT_A, sender, sealed, 1),
      await keyPackage(TENANT_A, sender, sealed, 2),
    ];

    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 2, skippedDeviceIds: [] });
    const rows = await env.notices(TENANT_A, 'device-sealed');
    expect(rows.map(row => row.type)).toEqual(['e2ee.key_package.available', 'e2ee.key_package.available']);
    expect(rows.map(row => row.payload)).toEqual([{ scopeId: 'scope-1', epoch: 1 }, { scopeId: 'scope-1', epoch: 2 }]);
    expect(rows.every(row => row.task_id === undefined)).toBe(true);
  });

  it('stores the packages but skips and lists a recipient device without sealed-content-v2', async () => {
    const env = await setup();
    const sender = await newMember();
    const old = await env.device(TENANT_A, 'device-old', ['agent-home-contract']);
    const sealed = await env.device(TENANT_A, 'device-sealed', [SEALED_CONTENT_CAPABILITY]);
    const key = ScopeKey.generate();
    const packages = [await keyPackage(TENANT_A, sender, old, 1, key), await keyPackage(TENANT_A, sender, sealed, 1, key)];

    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 2, skippedDeviceIds: ['device-old'] });
    expect(await env.notices(TENANT_A, 'device-old')).toEqual([]);
    expect((await env.notices(TENANT_A, 'device-sealed')).map(row => row.payload)).toEqual([{ scopeId: 'scope-1', epoch: 1 }]);
    expect((await env.app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1', recipient: old.bundle.memberId })).packages)
      .toEqual([packages[0]]);
  });

  it('sends nothing and lists nothing for a recipient with no device registration, or a revoked device', async () => {
    const env = await setup();
    const sender = await newMember();
    const browser = await newMember();
    const revoked = await env.device(TENANT_A, 'device-revoked', [SEALED_CONTENT_CAPABILITY]);
    await env.app.revokeDevice(TENANT_A, 'device-revoked');
    const key = ScopeKey.generate();
    const packages = [await keyPackage(TENANT_A, sender, browser, 1, key), await keyPackage(TENANT_A, sender, revoked, 1, key)];

    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 2, skippedDeviceIds: [] });
    expect(await env.stored('device-revoked')).toEqual([]);
  });

  it('skips a recipient retired after the device list was read and still notifies the others (#1160)', async () => {
    const env = await setup();
    const sender = await newMember();
    const retiring = await env.device(TENANT_A, 'device-retiring', [SEALED_CONTENT_CAPABILITY]);
    const kept = await env.device(TENANT_A, 'device-z-kept', [SEALED_CONTENT_CAPABILITY]);
    const key = ScopeKey.generate();
    const packages = [await keyPackage(TENANT_A, sender, retiring, 1, key), await keyPackage(TENANT_A, sender, kept, 1, key)];
    // Notices go by device id. The revoke lands after the notice's capability check, as the first notice is written.
    const { store } = env.base.runs;
    const commit = store.commit.bind(store);
    store.commit = async (...args) => {
      store.commit = commit;
      await env.app.revokeDevice(TENANT_A, 'device-retiring');
      return commit(...args);
    };

    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 2, skippedDeviceIds: [] });
    expect(store.commit).toBe(commit);
    expect(await env.stored('device-retiring')).toEqual([]);
    expect((await env.notices(TENANT_A, 'device-z-kept')).map(row => row.payload)).toEqual([{ scopeId: 'scope-1', epoch: 1 }]);
  });

  it('enqueues again on a replayed put and gets the same mailbox row back', async () => {
    const env = await setup();
    const sender = await newMember();
    const sealed = await env.device(TENANT_A, 'device-sealed', [SEALED_CONTENT_CAPABILITY]);
    const packages = [await keyPackage(TENANT_A, sender, sealed, 1)];

    await env.app.members.putScopeKeyPackages(TENANT_A, { packages });
    const first = await env.notices(TENANT_A, 'device-sealed');
    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 1, skippedDeviceIds: [] });
    expect(await env.notices(TENANT_A, 'device-sealed')).toEqual(first);
    expect(first).toHaveLength(1);
  });

  it('notifies a device on a replayed put once it advertises sealed-content-v2', async () => {
    const env = await setup();
    const sender = await newMember();
    const upgraded = await env.device(TENANT_A, 'device-upgraded', ['agent-home-contract']);
    const packages = [await keyPackage(TENANT_A, sender, upgraded, 1)];

    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 1, skippedDeviceIds: ['device-upgraded'] });
    expect(await env.notices(TENANT_A, 'device-upgraded')).toEqual([]);
    await env.base.stores.devices.recordCapabilities(TENANT_A, { deviceId: 'device-upgraded', capabilities: [SEALED_CONTENT_CAPABILITY] });
    expect(await env.app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 1, skippedDeviceIds: [] });
    expect((await env.notices(TENANT_A, 'device-upgraded')).map(row => row.payload)).toEqual([{ scopeId: 'scope-1', epoch: 1 }]);
  });

  it('notifies only the devices of the put tenant', async () => {
    const env = await setup();
    const sender = await newMember();
    const sealed = await env.device(TENANT_A, 'device-a', [SEALED_CONTENT_CAPABILITY]);
    await env.device(TENANT_B, 'device-b', [SEALED_CONTENT_CAPABILITY]);

    await env.app.members.putScopeKeyPackages(TENANT_A, { packages: [await keyPackage(TENANT_A, sender, sealed, 1)] });
    expect(await env.notices(TENANT_A, 'device-a')).toHaveLength(1);
    expect(await env.notices(TENANT_B, 'device-b')).toEqual([]);
  });
});

describe.skipIf(SKIP_DATAPLANE)('Runs.notifyKeyPackage', () => {
  it('derives the message id from the domain, tenant, device, scopeId and epoch, and is idempotent', async () => {
    const env = await setup();
    await env.device(TENANT_A, 'device-sealed', [SEALED_CONTENT_CAPABILITY]);
    expect(await env.notify('device-sealed', { scopeId: 'scope-1', epoch: 3 })).toBe('committed');
    const expected = uuidFromSha256(`sha256:${createHash('sha256').update(JSON.stringify({
      domain: 'byok:e2ee-key-package-notice', tenant: TENANT_A, deviceId: 'device-sealed', scopeId: 'scope-1', epoch: 3,
    })).digest('hex')}`);
    const first = await env.notices(TENANT_A, 'device-sealed');
    expect(first).toMatchObject([{ id: expected, type: 'e2ee.key_package.available', payload: { scopeId: 'scope-1', epoch: 3 } }]);
    expect(await env.notify('device-sealed', { scopeId: 'scope-1', epoch: 3 })).toBe('replayed');
    expect(await env.notices(TENANT_A, 'device-sealed')).toEqual(first);
  });

  it('refuses an extra payload field or a scopeId over 512 characters before admission, and a device without the capability before the write', async () => {
    const env = await setup();
    await env.device(TENANT_A, 'device-old', []);
    const extra = env.notify('device-old', { scopeId: 'scope-1', epoch: 1, keyId: 'x' } as never);
    await expect(extra).rejects.toMatchObject({ name: 'ZodError' });
    await expect(env.notify('device-old', { scopeId: 'x'.repeat(513), epoch: 1 }))
      .rejects.toMatchObject({ name: 'ZodError' });
    await expect(env.notify('device-old', { scopeId: 'scope-1', epoch: 1 }))
      .rejects.toMatchObject({ code: 'agent_capability_missing', message: expect.stringContaining(SEALED_CONTENT_CAPABILITY) });
    expect(await env.notices(TENANT_A, 'device-old')).toEqual([]);
  });
});
