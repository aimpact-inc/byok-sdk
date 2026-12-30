/**
 * The E2EE member control plane (#654 E2c): shape and tenant checks, the
 * first-writer rules as Host errors, and fail-closed behavior without a store.
 */
import { PAIRING_CODE_TTL_MS } from '../../../host/src/auth/plane.js';
import { capabilityDeclarationForPorts } from '../../../host/src/capabilities.js';
import { isCloudError } from '../errors.js';
import { type TenantId, installationId } from '@byok-sdk/kernel';
import { type JsonValue } from '@byok-sdk/wire';
import { canonicalizeJson } from '@byok-sdk/wire/internal';
import { createMutableClock } from '../clock.js';
import {
  type MemberChainEntryV1,
  MemberChain,
  ScopeKey,
} from '@byok-sdk/wire/sealed-payload';
import { MAX_APPENDED_ENTRIES } from '@byok-sdk/wire';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { E2EE_SCOPE_ID_MAX_LENGTH } from '@byok-sdk/wire/internal';
import { describe, expect, it } from 'vitest';
import { PostgresE2eeMemberStore } from '../stores/e2ee-member';
import { SKIP_DATAPLANE } from './support/dataplane';
import { TENANT_A, TENANT_B, createE2eeComposition, shredReceipt } from './support/e2ee-cloud';
import { chain, keyPackage, newMember, signedChain } from './support/e2ee-members';

async function setup(withStore = true) {
  const base = await createE2eeComposition();
  const app = withStore
    ? base.compose()
    : base.compose({ stores: base.storesWithoutMember, capabilities: capabilityDeclarationForPorts({}) });
  const registerDevice = (tenant: TenantId, deviceId: string, machineId?: string, expectedDeviceDigest: string | null = null) => base.stores.devices.register(tenant, {
    productId: 'product', deviceId: installationId(deviceId), deviceName: deviceId, devicePublicKey: `${deviceId}-key`, proofKeyId: 'identity', proofKeyEpoch: 0,
    ...(machineId === undefined ? {} : { machineId }), expectedDeviceDigest,
  });
  return { app, store: base.store, clock: base.clock, base, registerDevice };
}

let requests = 0;
/** A device-proof binding with a requestId no other write has used. */
const freshRequest = () => ({ requestId: `request-${++requests}`, operation: 'e2ee-member-key.register', resource: '/byok/e2ee/member-key', bodySha256: 'sha256', bodySize: 1 });
async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (isCloudError(error)) return error.code;
    throw error;
  }
  throw new Error('expected a cloud error');
}

describe.skipIf(SKIP_DATAPLANE)('E2EE member control plane', () => {
  it('fails closed on every call when the deployment has no store', async () => {
    const { app } = await setup(false);
    const calls: Promise<unknown>[] = [
      app.members.appendMemberChainEntries(TENANT_A, { entries: [] }),
      app.members.readMemberChain(TENANT_A),
      app.members.putScopeKeyPackages(TENANT_A, { packages: [] }),
      app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' }),
      app.members.readMemberKeyRegistration(TENANT_A, 'device-1'),
      app.members.relayClientPairingMac(TENANT_A, 'device-1', {} as never),
    ];
    for (const call of calls) expect(await code(call)).toBe('e2ee_member_store_unavailable');
  });

  it('appends signed entries, replays them, and returns the same values', async () => {
    const { app } = await setup();
    const client = await newMember();
    const entries = await chain(TENANT_A, client, 3);
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries: entries.slice(0, 2) })).toEqual({ appended: 2, replayed: 0 });
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries })).toEqual({ appended: 1, replayed: 2 });
    expect(await app.members.readMemberChain(TENANT_A)).toEqual({ entries });
    expect(await app.members.readMemberChain(TENANT_A, { afterSeq: 1, limit: 1 })).toEqual({ entries: [entries[1]] });
    expect(await app.members.readMemberChain(TENANT_B)).toEqual({ entries: [] });
  });

  it('shreds a scope on append: deletes its packages, writes the receipt, refuses later puts', async () => {
    const { app, base, clock } = await setup();
    const client = await newMember();
    const member = client.bundle.memberId;
    const entries = await signedChain(TENANT_A, client, [
      { op: 'add', subject: { member: client.bundle as unknown as JsonValue } },
      { op: 'scope-policy', subject: { scopeId: 'scope-1', categories: ['task-input'], members: [member] } },
      { op: 'shred', subject: { scopeId: 'scope-1' } },
    ]);
    // Core walks the same entries: the shape the Host reads is the one members sign.
    const walked = await MemberChain.empty(TENANT_A).apply(entries);
    expect(walked.ok && walked.chain.scopeIds()).toEqual([]);
    expect(walked.ok && walked.chain.scopeHistory('scope-1')).toHaveLength(1);
    await app.members.putScopeKeyPackages(TENANT_A, { packages: [await keyPackage(TENANT_A, client, client, 1)] });
    await app.members.putScopeKeyPackages(TENANT_B, { packages: [await keyPackage(TENANT_B, client, client, 1)] });

    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries: entries.slice(0, 2) })).toEqual({ appended: 2, replayed: 0 });
    expect((await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' })).packages).toHaveLength(1);
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries })).toEqual({ appended: 1, replayed: 2 });

    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' })).toEqual({ packages: [] });
    expect(JSON.parse((await shredReceipt(base.pool, TENANT_A, 'scope-1'))!))
      .toEqual({ chainSeq: 3, shreddedAt: clock.now().toISOString(), writer: { kind: 'host' } });
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: [await keyPackage(TENANT_A, client, client, 2)] })))
      .toBe('e2ee_scope_shredded');
    expect((await app.members.readScopeKeyPackages(TENANT_B, { scopeId: 'scope-1' })).packages).toHaveLength(1);
  });

  it('stores a shred of a scope id over the Host limit and records nothing for it', async () => {
    const { app, base, store } = await setup();
    const client = await newMember();
    const scopeId = 's'.repeat(E2EE_SCOPE_ID_MAX_LENGTH + 1);
    const entries = await signedChain(TENANT_A, client, [
      { op: 'add', subject: { member: client.bundle as unknown as JsonValue } },
      { op: 'shred', subject: { scopeId } },
    ]);
    const appends: Parameters<typeof store.appendChainEntries>[1][] = [];
    const append = store.appendChainEntries.bind(store);
    store.appendChainEntries = async (tenant, input) => {
      appends.push(input);
      return append(tenant, input);
    };
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries })).toEqual({ appended: 2, replayed: 0 });
    expect(appends.map((input) => input.shreds)).toEqual([[]]);
    expect(await shredReceipt(base.pool, TENANT_A, scopeId)).toBeUndefined();
    expect((await app.members.readMemberChain(TENANT_A)).entries).toEqual(entries);
  });

  it('raises the member KEM floor on a rotate and refuses a package wrapped below it', async () => {
    const { app, store } = await setup();
    const client = await newMember();
    const member = client.bundle.memberId;
    const rotate = { memberId: member, kemPublicJwk: client.bundle.kemPublicJwk, kemEpoch: 2, kemSig: client.bundle.kemSig };
    const entries = await signedChain(TENANT_A, client, [
      { op: 'add', subject: { member: client.bundle as unknown as JsonValue } },
      { op: 'rotate', subject: rotate as never },
    ]);
    const appends: Parameters<typeof store.appendChainEntries>[1][] = [];
    const append = store.appendChainEntries.bind(store);
    store.appendChainEntries = async (tenant, input) => {
      appends.push(input);
      return append(tenant, input);
    };
    for (const subject of [{ ...rotate, extra: true }, { ...rotate, kemEpoch: 0 }, { memberId: member, kemEpoch: 2 }]) {
      const refused = await signedChain(TENANT_A, client, [entries[0]!, { op: 'rotate', subject: subject as never }]);
      expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: refused }))).toBe('coordination_input_invalid');
    }
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries })).toEqual({ appended: 2, replayed: 0 });
    expect(appends.map(input => input.rotations)).toEqual([[{ seq: 2, memberId: member, kemEpoch: 2 }]]);
    const stale = await keyPackage(TENANT_A, client, client, 1);
    expect(stale.recipientKemEpoch).toBe(1);
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: [stale] }))).toBe('e2ee_scope_key_package_stale');
    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' })).toEqual({ packages: [] });
    // Another tenant's member of the same id has no floor.
    expect(await app.members.putScopeKeyPackages(TENANT_B, { packages: [await keyPackage(TENANT_B, client, client, 1)] }))
      .toEqual({ stored: 1, skippedDeviceIds: [] });
  });

  it('refuses a version 1 package put as invalid input', async () => {
    const { app } = await setup();
    const sender = await newMember();
    const { recipientKemEpoch: _, ...v1 } = { ...(await keyPackage(TENANT_A, sender, sender, 1)), v: 1 };
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: [v1 as never] }))).toBe('coordination_input_invalid');
    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' })).toEqual({ packages: [] });
  });

  it('refuses a shred whose subject is not exactly { scopeId }', async () => {
    const { app } = await setup();
    const client = await newMember();
    for (const subject of [{}, { scopeId: '' }, { scopeId: 1 }, { scopeId: 'scope-1', extra: true }, { member: client.bundle as unknown as JsonValue }]) {
      const entries = await signedChain(TENANT_A, client, [
        { op: 'add', subject: { member: client.bundle as unknown as JsonValue } },
        { op: 'shred', subject: subject as never },
      ]);
      expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries }))).toBe('coordination_input_invalid');
    }
    expect((await app.members.readMemberChain(TENANT_A)).entries).toEqual([]);
  });

  it('turns a taken seq and a gap into one chain conflict code', async () => {
    const { app } = await setup();
    const client = await newMember();
    const other = await newMember();
    const entries = await chain(TENANT_A, client, 3);
    await app.members.appendMemberChainEntries(TENANT_A, { entries: entries.slice(0, 1) });
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: (await chain(TENANT_A, other, 1)) }))).toBe('e2ee_member_chain_conflict');
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: entries.slice(2) }))).toBe('e2ee_member_chain_conflict');
    expect((await app.members.readMemberChain(TENANT_A)).entries).toEqual(entries.slice(0, 1));
  });

  it('refuses malformed, foreign-tenant, unordered, empty and oversized appends', async () => {
    const { app } = await setup();
    const client = await newMember();
    const entries = await chain(TENANT_A, client, 3);
    const refused = [
      [],
      [{ ...entries[0]!, sig: 'not-base64url' }],
      [{ ...entries[0]!, extra: true }],
      await chain(TENANT_B, client, 1),
      [entries[0]!, entries[2]!],
      [entries[1]!, entries[0]!],
      Array.from({ length: MAX_APPENDED_ENTRIES + 1 }, () => entries[0]!),
      [{ ...entries[0]!, subject: { padding: 'x'.repeat(65_536) } }],
      [{ ...entries[0]!, subject: { value: Number.NaN } }],
    ];
    for (const input of refused) {
      expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: input as MemberChainEntryV1[] }))).toBe('coordination_input_invalid');
    }
    expect((await app.members.readMemberChain(TENANT_A)).entries).toEqual([]);
  });

  it('reads caller data once and refuses data that throws', async () => {
    const { app } = await setup();
    const [genesis] = await chain(TENANT_A, await newMember(), 1);
    const throwing = { ...genesis!, get subject(): never { throw new Error('hostile getter'); } };
    let reads = 0;
    const changing = { ...genesis!, get op() { reads += 1; return reads === 1 ? 'add' : 'shred'; } };
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: [throwing as never] }))).toBe('coordination_input_invalid');
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: [new Proxy(genesis!, { get() { throw new Error('trap'); } })] })))
      .toBe('coordination_input_invalid');
    // A hostile list, a hostile field getter and a hostile query object fail as input, not as a raw throw.
    const trap = <T extends object>(target: T) => new Proxy(target, { get() { throw new Error('trap'); } });
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { entries: trap([genesis!]) }))).toBe('coordination_input_invalid');
    expect(await code(app.members.appendMemberChainEntries(TENANT_A, { get entries(): never { throw new Error('getter'); } })))
      .toBe('coordination_input_invalid');
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: trap([]) }))).toBe('coordination_input_invalid');
    expect(await code(app.members.readMemberChain(TENANT_A, { get afterSeq(): never { throw new Error('getter'); } }))).toBe('coordination_input_invalid');
    expect(await code(app.members.readScopeKeyPackages(TENANT_A, trap({ scopeId: 'scope-1' })))).toBe('coordination_input_invalid');
    // The second read would see another op. The stored entry is the first read.
    expect(await app.members.appendMemberChainEntries(TENANT_A, { entries: [changing as never] })).toEqual({ appended: 1, replayed: 0 });
    expect(reads).toBe(1);
    expect((await app.members.readMemberChain(TENANT_A)).entries).toEqual([genesis]);
  });

  it('stores key packages under one keyId per scope epoch and returns them unchanged', async () => {
    const { app } = await setup();
    const sender = await newMember();
    const device = await newMember('device-1');
    const key = ScopeKey.generate();
    const first = await keyPackage(TENANT_A, sender, sender, 1, key);
    const second = await keyPackage(TENANT_A, sender, device, 1, key);
    expect(await app.members.putScopeKeyPackages(TENANT_A, { packages: [first, second] })).toEqual({ stored: 2, skippedDeviceIds: [] });
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: [await keyPackage(TENANT_A, sender, device, 1)] })))
      .toBe('e2ee_scope_key_conflict');
    // A re-wrap of the same scope key replaces the recipient's package.
    const rewrapped = await keyPackage(TENANT_A, sender, device, 1, key);
    expect(await app.members.putScopeKeyPackages(TENANT_A, { packages: [rewrapped] })).toEqual({ stored: 1, skippedDeviceIds: [] });
    const stored = await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' });
    expect(stored.packages).toHaveLength(2);
    expect(stored.packages).toContainEqual(first);
    expect(stored.packages).toContainEqual(rewrapped);
    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1', recipient: device.bundle.memberId })).toEqual({ packages: [rewrapped] });
    expect(await app.members.readScopeKeyPackages(TENANT_B, { scopeId: 'scope-1' })).toEqual({ packages: [] });
  });

  it('refuses malformed, foreign-tenant and self-contradicting package puts', async () => {
    const { app } = await setup();
    const sender = await newMember();
    const device = await newMember('device-1');
    const one = await keyPackage(TENANT_A, sender, device, 1);
    const refused = [
      [],
      [{ ...one, epoch: 0 }],
      [{ ...one, keyId: 'short' }],
      [await keyPackage(TENANT_B, sender, device, 1)],
      [one, await keyPackage(TENANT_A, sender, sender, 1)],
      [one, one],
    ];
    for (const input of refused) {
      expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: input as never }))).toBe('coordination_input_invalid');
    }
    expect(await code(app.members.readScopeKeyPackages(TENANT_A, { scopeId: '' }))).toBe('coordination_input_invalid');
    expect(await code(app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1', epoch: 0 }))).toBe('coordination_input_invalid');
    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' })).toEqual({ packages: [] });
  });

  it('bounds scopeId at 512 characters on put and read', async () => {
    const { app } = await setup();
    const sender = await newMember();
    const one = await keyPackage(TENANT_A, sender, sender, 1);
    const longest = 'x'.repeat(512);
    expect(await code(app.members.putScopeKeyPackages(TENANT_A, { packages: [{ ...one, scopeId: `${longest}x` }] }))).toBe('coordination_input_invalid');
    expect(await code(app.members.readScopeKeyPackages(TENANT_A, { scopeId: `${longest}x` }))).toBe('coordination_input_invalid');
    expect(await app.members.putScopeKeyPackages(TENANT_A, { packages: [{ ...one, scopeId: longest }] })).toEqual({ stored: 1, skippedDeviceIds: [] });
    expect(await app.members.readScopeKeyPackages(TENANT_A, { scopeId: longest })).toEqual({ packages: [{ ...one, scopeId: longest }] });
  });

  it('hands the store package rows in one lock order: scope and recipient by code point, then epoch', async () => {
    const received: Array<readonly [string, number, string]> = [];
    const { base } = await setup();
    class OrderSpy extends PostgresE2eeMemberStore {
      override async putScopeKeyPackages(tenant: TenantId, input: Parameters<PostgresE2eeMemberStore['putScopeKeyPackages']>[1]) {
        received.push(...input.rows.map(row => [row.scopeId, row.epoch, row.recipient] as const));
        return super.putScopeKeyPackages(tenant, input);
      }
    }
    const app = base.compose({ stores: { ...base.stores, e2eeMember: new OrderSpy(base.pool, base.clock) } });
    const sender = await newMember();
    const other = await newMember();
    const [low, high] = [sender.bundle.memberId, other.bundle.memberId].sort();
    const template = await keyPackage(TENANT_A, sender, sender, 1);
    // UTF-16 order puts the surrogate pair of U+1F600 before U+FF61; code point
    // order, which Postgres COLLATE "C" uses, puts it after.
    const packages = [
      ['\u{1F600}', 1, high], ['b', 2, low], ['\uFF61', 1, low], ['b', 1, high], ['a', 1, high], ['b', 1, low],
    ].map(([scopeId, epoch, recipient]) => ({ ...template, scopeId: scopeId as string, epoch: epoch as number, recipient: recipient as string }));
    expect(await app.members.putScopeKeyPackages(TENANT_A, { packages })).toEqual({ stored: 6, skippedDeviceIds: [] });
    expect(received).toEqual([
      ['a', 1, high], ['b', 1, low], ['b', 1, high], ['b', 2, low], ['\uFF61', 1, low], ['\u{1F600}', 1, high],
    ]);
  });

  it('fails a stored row that is not a valid value with a typed error', async () => {
    const { app, store, clock, registerDevice } = await setup();
    await store.appendChainEntries(TENANT_A, { rows: [{ seq: 1, entry: '{"seq":1}' }], rotations: [], shreds: [] });
    expect(await code(app.members.readMemberChain(TENANT_A))).toBe('e2ee_member_state_unreadable');
    await store.putScopeKeyPackages(TENANT_A, { rows: [{ scopeId: 'scope-1', epoch: 1, recipient: 'r', keyId: 'k', sender: 's', package: 'not json', recipientKemEpoch: 1 }] });
    expect(await code(app.members.readScopeKeyPackages(TENANT_A, { scopeId: 'scope-1' }))).toBe('e2ee_member_state_unreadable');
    await registerDevice(TENANT_A, 'device-1');
    await store.registerMember(TENANT_A, { deviceId: 'device-1', memberId: 'm', bundle: '{}', deviceMac: 'mac', macExpiresAt: clock.now().toISOString(), request: freshRequest() });
    expect(await code(app.members.readMemberKeyRegistration(TENANT_A, 'device-1'))).toBe('e2ee_member_state_unreadable');
  });

  it('returns a registration only for an active device, with its MAC inside the pairing window', async () => {
    const { app, store, clock, registerDevice, base } = await setup();
    const device = await newMember('device-1');
    await registerDevice(TENANT_A, 'device-1');
    expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toBeUndefined();
    await store.registerMember(TENANT_A, {
      deviceId: 'device-1', memberId: device.bundle.memberId, bundle: canonicalizeJson(device.bundle as unknown as JsonValue),
      deviceMac: 'device-mac', macExpiresAt: new Date(clock.now().getTime() + PAIRING_CODE_TTL_MS).toISOString(), request: freshRequest(),
    });
    expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toEqual({ member: device.bundle, deviceMac: 'device-mac' });
    clock.advance(PAIRING_CODE_TTL_MS);
    expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toEqual({ member: device.bundle });
    expect(await app.members.readMemberKeyRegistration(TENANT_B, 'device-1')).toBeUndefined();
    await base.stores.devices.revoke(TENANT_A, 'device-1');
    expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toBeUndefined();
  });

  const machineId = 'e'.repeat(64);
  const removals: ReadonlyArray<readonly [string, (env: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]> = [
    ['revoke', env => env.base.stores.devices.revoke(TENANT_A, 'device-1')],
    ['machine supersession', async env => env.registerDevice(TENANT_A, 'device-2', machineId,
      await pairDeviceDigest({ tenantId: TENANT_A, productId: 'product', deviceId: 'device-1' }))],
  ];
  for (const [event, remove] of removals) {
    it(`deletes the member state of a device removed by ${event}`, async () => {
      const env = await setup();
      const { app, store, clock, registerDevice } = env;
      const client = await newMember();
      const device = await newMember('device-1');
      await registerDevice(TENANT_A, 'device-1', machineId);
      await store.registerMember(TENANT_A, {
        deviceId: 'device-1', memberId: device.bundle.memberId, bundle: canonicalizeJson(device.bundle as unknown as JsonValue),
        deviceMac: 'device-mac', macExpiresAt: new Date(clock.now().getTime() + PAIRING_CODE_TTL_MS).toISOString(), request: freshRequest(),
      });
      const relay = { mac: 'A'.repeat(42) + 'E', member: client.bundle, chainHead: { seq: 2, hash: `sha256:${'0'.repeat(64)}` } };
      await app.members.relayClientPairingMac(TENANT_A, 'device-1', relay);
      expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toEqual({ member: device.bundle, deviceMac: 'device-mac' });

      await remove(env);

      expect(await env.base.stores.devices.get(TENANT_A, 'device-1')).toBeUndefined();
      expect(await app.members.readMemberKeyRegistration(TENANT_A, 'device-1')).toBeUndefined();
      expect(await code(app.members.relayClientPairingMac(TENANT_A, 'device-1', { ...relay, mac: 'A'.repeat(42) + 'I' }))).toBe('device_not_found');
      expect(await store.readClientPairingMac(TENANT_A, { deviceId: 'device-1', now: clock.now().toISOString() })).toBeUndefined();
      expect(await store.readMemberRegistration(TENANT_A, { deviceId: 'device-1', now: clock.now().toISOString() })).toBeUndefined();
    });
  }

  it('relays a client MAC only to a registered active device, for one pairing window', async () => {
    const { app, store, clock, registerDevice } = await setup();
    const client = await newMember();
    const device = await newMember('device-1');
    const relay = { mac: 'A'.repeat(42) + 'E', member: client.bundle, chainHead: { seq: 2, hash: `sha256:${'0'.repeat(64)}` } };
    expect(await code(app.members.relayClientPairingMac(TENANT_A, 'device-1', relay))).toBe('device_not_found');
    await registerDevice(TENANT_A, 'device-1');
    expect(await code(app.members.relayClientPairingMac(TENANT_A, 'device-1', relay))).toBe('e2ee_member_not_registered');
    await store.registerMember(TENANT_A, {
      deviceId: 'device-1', memberId: device.bundle.memberId, bundle: canonicalizeJson(device.bundle as unknown as JsonValue),
      deviceMac: 'device-mac', macExpiresAt: clock.now().toISOString(), request: freshRequest(),
    });
    expect(await code(app.members.relayClientPairingMac(TENANT_A, 'device-1', { ...relay, member: device.bundle }))).toBe('coordination_input_invalid');
    expect(await code(app.members.relayClientPairingMac(TENANT_A, 'device-1', { ...relay, mac: 'A'.repeat(42) + 'B' }))).toBe('coordination_input_invalid');
    await app.members.relayClientPairingMac(TENANT_A, 'device-1', relay);
    const now = () => clock.now().toISOString();
    expect(await store.readClientPairingMac(TENANT_A, { deviceId: 'device-1', now: now() })).toBe(canonicalizeJson(relay as unknown as JsonValue));
    clock.advance(PAIRING_CODE_TTL_MS);
    expect(await store.readClientPairingMac(TENANT_A, { deviceId: 'device-1', now: now() })).toBeUndefined();
  });
});
