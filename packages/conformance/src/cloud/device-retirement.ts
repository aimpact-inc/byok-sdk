/**
 * What goes with a device that is revoked, or that its machine replaced when it
 * paired again: its presence, its nonces and its E2EE member state, in one
 * transaction with the row. Its runs are closed one by one after that, which the
 * rules of the run store check.
 */
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '@byok-sdk/store/internal';
import {
  DEVICE_ASSERTION_SCHEMA_ID,
  type DeviceAssertionClaims,
  TASK_ASSERTION_SCHEMA_ID,
  deviceAssertionSigningInput,
  taskAssertionSigningInput,
} from '@byok-sdk/wire';
import { generateEd25519KeyPair, signEd25519 } from '@byok-sdk/wire/crypto';
import {
  authenticateHostedDeviceAssertion,
  authenticateHostedTaskAssertion,
  createWebCrypto,
} from '@byok-sdk/host';
import { describe, expect, it } from 'vitest';
import { deviceDigest, registration } from './fixtures';
import {
  withCloudComposition,
  type CloudCompositionFactory,
  type CloudCompositionHandle,
} from './harness';

const AGENT_REF = { agentId: 'agent-1', profileRevision: 'rev-1' } as const;

const TENANT = tenantId('tenant-retirement-conformance');
const MACHINE = 'b'.repeat(64);
const CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Writes one of each kind of state of a device: a presence hint, two challenge
 * nonces (one for each later check, since a check spends the nonce it consumes),
 * and its E2EE member state.
 */
async function seedDeviceState(handle: CloudCompositionHandle, deviceId: string): Promise<readonly [string, string]> {
  const { stores, presence, e2eeMember } = handle;
  await presence.publish(TENANT, { deviceId, level: 'online', ttlMs: 60_000, minimumIntervalMs: 0 });
  const nonces = [await stores.nonces.issue(TENANT, deviceId), await stores.nonces.issue(TENANT, deviceId)] as const;
  if (e2eeMember !== undefined) {
    // #2267: a member key, its client pairing MAC, and a scope key package
    // addressed to the member, beside one for a browser member with no device.
    const memberId = `member-${deviceId}`;
    const request = { requestId: `register-${deviceId}-${++e2eeRequests}`, operation: 'op', resource: '/resource', bodySha256: 'sha256', bodySize: 1 };
    const expiresAt = new Date(Date.parse(handle.now()) + 60_000).toISOString();
    expect(await e2eeMember.registerMember(TENANT, { deviceId, memberId, bundle: `{"memberId":"${memberId}"}`, deviceMac: 'mac', macExpiresAt: expiresAt, request }))
      .toBe('registered');
    expect(await e2eeMember.putClientPairingMac(TENANT, { deviceId, body: '{"mac":"client"}', expiresAt })).toBe('stored');
    expect(await e2eeMember.putScopeKeyPackages(TENANT, { rows: [scopePackage(BROWSER_MEMBER), scopePackage(memberId)] }))
      .toEqual({ outcome: 'stored', stored: 2 });
  }
  return nonces;
}

const SCOPE = 'retirement-scope';
const BROWSER_MEMBER = 'member-browser';
let e2eeRequests = 0;
const scopePackage = (recipient: string) =>
  ({ scopeId: SCOPE, epoch: 1, recipient, keyId: 'key-1', sender: 'sender', package: `{"recipient":"${recipient}"}`, recipientKemEpoch: 1 });

/** The recipients the Host reads for the scope: the same set in every composition. */
async function scopeRecipients(handle: CloudCompositionHandle): Promise<readonly string[]> {
  return (await handle.e2eeMember!.readScopeKeyPackages(TENANT, { scopeId: SCOPE })).map((row) => row.recipient);
}

/** Each read answers as for state never written. Asserted before any clock advance, so expiry cannot stand in for deletion. */
async function expectDeviceStateDeleted(handle: CloudCompositionHandle, deviceId: string, nonce: string): Promise<void> {
  const { stores, presence } = handle;
  await expect(presence.read(TENANT, deviceId)).resolves.toBeUndefined();
  expect((await presence.list(TENANT)).map((hint) => hint.deviceId)).not.toContain(deviceId);
  await expect(stores.nonces.consumeIfValid(TENANT, deviceId, nonce)).resolves.toBe(false);
  if (handle.e2eeMember !== undefined) {
    const now = handle.now();
    await expect(handle.e2eeMember.readMemberRegistration(TENANT, { deviceId, now })).resolves.toBeUndefined();
    await expect(handle.e2eeMember.readClientPairingMac(TENANT, { deviceId, now })).resolves.toBeUndefined();
    expect(await scopeRecipients(handle)).not.toContain(`member-${deviceId}`);
  }
}

async function expectDeviceStateKept(handle: CloudCompositionHandle, deviceId: string, nonce: string): Promise<void> {
  const { stores, presence } = handle;
  await expect(presence.read(TENANT, deviceId)).resolves.toBeDefined();
  await expect(stores.nonces.consumeIfValid(TENANT, deviceId, nonce)).resolves.toBe(true);
  if (handle.e2eeMember !== undefined) {
    const now = handle.now();
    await expect(handle.e2eeMember.readMemberRegistration(TENANT, { deviceId, now })).resolves.toMatchObject({ memberId: `member-${deviceId}` });
    await expect(handle.e2eeMember.readClientPairingMac(TENANT, { deviceId, now })).resolves.toBe('{"mac":"client"}');
    expect(await scopeRecipients(handle)).toContain(`member-${deviceId}`);
  }
}

export function runDeviceRetirementConformance(factory: CloudCompositionFactory): void {
  describe('device retirement', () => {
    it('a fence conflict retires nothing: the current device keeps its row and its state (#2045)', async () => {
      // A conflict must be decided before any retirement work. A composition
      // that cleans up the current device first and then refuses the
      // registration passes a device-id check, and fails here.
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        await stores.devices.register(TENANT, registration('fenced-current', { machineId: MACHINE }));
        const [nonce] = await seedDeviceState(handle, 'fenced-current');
        const rowBefore = await stores.devices.get(TENANT, 'fenced-current');
        const currentDeviceDigest = await deviceDigest(TENANT, 'fenced-current');
        const expiresAt = new Date(Date.parse(handle.now()) + CODE_TTL_MS).toISOString();
        await stores.pairingCodes.issue(TENANT, { code: 'fenced-code', productId: 'product-1', expiresAt });

        const stale = await deviceDigest(TENANT, 'fenced-gone');
        await expect(stores.devices.register(TENANT, registration('fenced-direct', { machineId: MACHINE, expectedDeviceDigest: stale })))
          .resolves.toEqual({ outcome: 'conflict', currentDeviceDigest });
        await expect(stores.pairing.redeemAndRegister({
          pairingCode: 'fenced-code',
          deviceId: 'fenced-paired',
          deviceName: 'name-fenced-paired',
          devicePublicKey: 'pk-fenced-paired',
          proofKeyId: 'identity',
          proofKeyEpoch: 0,
          machineId: MACHINE,
          expectedDeviceDigest: null,
        })).resolves.toEqual({ outcome: 'conflict', currentDeviceDigest });

        await expect(stores.devices.get(TENANT, 'fenced-current')).resolves.toEqual(rowBefore);
        expect((await stores.devices.list(TENANT)).map((device) => device.deviceId)).toEqual(['fenced-current']);
        await expectDeviceStateKept(handle, 'fenced-current', nonce);
      });
    });

    /**
     * #2264: the replay ledger is a deny-list, so retirement leaves its
     * entries to expiry. Re-registering the same id with the same key restores
     * every input the assertion check reads, and only the surviving entry
     * still refuses an assertion that was spent before the retirement.
     */
    for (const { lane, retire } of [
      { lane: 'device', retire: 'revoke' },
      { lane: 'task', retire: 'revoke' },
      { lane: 'device', retire: 'supersession' },
    ] as const) {
      it(`a ${lane} assertion spent before ${retire} stays spent after the same id and key register again`, async () => {
        await withCloudComposition(factory, async (handle) => {
          const { stores, replay } = handle;
          const keys = await generateEd25519KeyPair();
          const publicKey = keys.publicKeyBase64Url;
          const register = async (deviceId: string, current: string | null = null) => stores.devices.register(TENANT, registration(deviceId, {
            devicePublicKey: publicKey,
            ...(retire === 'supersession'
              ? { machineId: MACHINE, expectedDeviceDigest: current === null ? null : await deviceDigest(TENANT, current) }
              : {}),
          }));
          const claims: DeviceAssertionClaims = {
            version: 1,
            issuer: 'https://api.example.com',
            productId: 'product-1',
            deviceId: 'replayed',
            audience: 'connector-binding',
            jti: 'AAAAAAAAAAAAAAAAAAAAAA',
            issuedAt: '2026-08-12T04:45:00.000Z',
            expiresAt: '2026-08-12T04:47:00.000Z',
          };
          const deps = {
            devices: stores.devices,
            crypto: createWebCrypto(),
            replay,
            clock: createMutableClock(new Date('2026-08-12T04:45:30.000Z')),
            expected: { issuer: claims.issuer, productId: claims.productId, audience: claims.audience },
          };
          const present = lane === 'device'
            ? async () => authenticateHostedDeviceAssertion({
              schema: DEVICE_ASSERTION_SCHEMA_ID,
              algorithm: 'ed25519',
              protected: claims,
              signature: Buffer.from(await signEd25519(keys.privateKey, deviceAssertionSigningInput(claims))).toString('base64url'),
            }, deps)
            : async () => {
              const task = { ...claims, taskId: 'task-1', agentRef: AGENT_REF, toolsetId: 'toolset-1' };
              return authenticateHostedTaskAssertion({
                schema: TASK_ASSERTION_SCHEMA_ID,
                algorithm: 'ed25519',
                protected: task,
                signature: Buffer.from(await signEd25519(keys.privateKey, taskAssertionSigningInput(task))).toString('base64url'),
              }, deps);
            };

          await register('replayed');
          await expect(present()).resolves.toBeDefined();
          if (retire === 'revoke') await stores.devices.revoke(TENANT, 'replayed');
          else await register('successor', 'replayed');
          await expect(stores.devices.get(TENANT, 'replayed')).resolves.toBeUndefined();
          await register('replayed', retire === 'supersession' ? 'successor' : null);

          await expect(present()).resolves.toBeUndefined();
        });
      });
    }
    for (const retire of ['revoke', 'supersession'] as const) {
      it(`${retire} deletes the retired device's presence, nonces and E2EE member state and keeps a sibling's`, async () => {
        await withCloudComposition(factory, async (handle) => {
          const { stores } = handle;
          await stores.devices.register(TENANT, registration('stateful', { machineId: MACHINE }));
          await stores.devices.register(TENANT, registration('sibling'));
          const [, retired] = await seedDeviceState(handle, 'stateful');
          const [kept] = await seedDeviceState(handle, 'sibling');

          if (retire === 'revoke') await stores.devices.revoke(TENANT, 'stateful');
          else await stores.devices.register(TENANT, registration('successor', { machineId: MACHINE, expectedDeviceDigest: await deviceDigest(TENANT, 'stateful') }));

          await expectDeviceStateDeleted(handle, 'stateful', retired);
          await expectDeviceStateKept(handle, 'sibling', kept);
          if (handle.e2eeMember !== undefined) {
            expect(await scopeRecipients(handle)).toEqual([BROWSER_MEMBER, 'member-sibling']);
            // The retired member id is free for another device.
            const request = { requestId: 'register-reuse', operation: 'op', resource: '/resource', bodySha256: 'sha256', bodySize: 1 };
            await expect(handle.e2eeMember.registerMember(TENANT, {
              deviceId: 'reuser', memberId: 'member-stateful', bundle: '{"memberId":"member-stateful"}', deviceMac: 'mac', macExpiresAt: handle.now(), request,
            })).resolves.toBe('registered');
          }
        });
      });
    }

    it('revoking an id with no row still deletes its state, so a repeated revoke recovers', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores } = handle;
        await stores.devices.register(TENANT, registration('rerevoked'));
        await stores.devices.revoke(TENANT, 'rerevoked');
        // State a write admitted before the first revoke can recreate after it.
        const [, nonce] = await seedDeviceState(handle, 'rerevoked');

        await stores.devices.revoke(TENANT, 'rerevoked');

        await expectDeviceStateDeleted(handle, 'rerevoked', nonce);
      });
    });

    it('a retirement that fails half way changes nothing, and a retry completes it', async () => {
      await withCloudComposition(factory, async (handle) => {
        const { stores, failPresenceDeletion } = handle;
        if (failPresenceDeletion === undefined) return;
        await stores.devices.register(TENANT, registration('faulted'));
        const registered = await stores.devices.get(TENANT, 'faulted');
        const [kept, deleted] = await seedDeviceState(handle, 'faulted');

        const restore = await failPresenceDeletion();
        try {
          await expect(stores.devices.revoke(TENANT, 'faulted')).rejects.toThrow();
        } finally {
          await restore();
        }

        await expect(stores.devices.get(TENANT, 'faulted')).resolves.toEqual(registered);
        await expectDeviceStateKept(handle, 'faulted', kept);

        await stores.devices.revoke(TENANT, 'faulted');
        await expectDeviceStateDeleted(handle, 'faulted', deleted);
        await expect(stores.devices.get(TENANT, 'faulted')).resolves.toBeUndefined();
      });
    });
  });
}
