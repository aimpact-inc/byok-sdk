/**
 * E2b member rules (#654 design §7.2–§7.5, §11.2): the member key bundle, the
 * two pairing MACs, and the forward member chain walk.
 */
import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { JsonObject } from '../attestation';
import {
  createMemberKeyBundle,
  memberKemSigningInput,
  parseMemberKeyBundle,
  type MemberKeyBundleV1,
} from '../sealed-payload/member-bundle';
import {
  deriveMemberId,
  memberChainEntryHash,
  signMemberChainEntry,
  type MemberChainEntryV1,
  type MemberChainOp,
} from '../sealed-payload/member-chain';
import {
  MemberChain,
  type MemberChange,
} from '../sealed-payload/member-chain-walk';
import {
  CLIENT_PAIRING_MAC_DOMAIN,
  DEVICE_PAIRING_MAC_DOMAIN,
  PairingVerification,
} from '../sealed-payload/pairing-verification';
import { ecdsaSign, type P256PublicJwk } from '../sealed-payload/primitives';
import type { WebCryptoKey } from '../webcrypto';

const TENANT = 'tenant-1';

interface Member {
  readonly bundle: MemberKeyBundleV1;
  readonly signingPrivateKey: WebCryptoKey;
}

async function p256Pair(use: 'sign' | 'kem'): Promise<{ publicJwk: P256PublicJwk; privateKey: WebCryptoKey }> {
  const pair = await crypto.subtle.generateKey(
    { name: use === 'sign' ? 'ECDSA' : 'ECDH', namedCurve: 'P-256' },
    true,
    use === 'sign' ? ['sign', 'verify'] : ['deriveBits'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! }, privateKey: pair.privateKey };
}

async function kemJwk(): Promise<P256PublicJwk> {
  return (await p256Pair('kem')).publicJwk;
}

async function newMember(deviceId?: string): Promise<Member> {
  const signing = await p256Pair('sign');
  const bundle = await createMemberKeyBundle({
    signingPublicJwk: signing.publicJwk,
    signingPrivateKey: signing.privateKey,
    kemPublicJwk: await kemJwk(),
    kemEpoch: 1,
    ...(deviceId === undefined ? {} : { deviceId }),
  });
  return { bundle, signingPrivateKey: signing.privateKey };
}

/** A `rotate` subject: the new KEM key with the member's own `kemSig` over it. */
async function rotateSubject(member: Member, kemPublicJwk: P256PublicJwk, kemEpoch: number): Promise<JsonObject> {
  const kemSig = await ecdsaSign(
    member.bundle.signingPublicJwk,
    member.signingPrivateKey,
    memberKemSigningInput(member.bundle.memberId, kemPublicJwk, kemEpoch),
  );
  return { memberId: member.bundle.memberId, kemPublicJwk: { ...kemPublicJwk }, kemEpoch, kemSig };
}

/** The entry hash names the unsigned entry. */
async function entryHash(entry: MemberChainEntryV1): Promise<string> {
  const { sig: _sig, ...unsigned } = entry;
  return memberChainEntryHash(unsigned);
}

function bundleJson(bundle: MemberKeyBundleV1): JsonObject {
  return JSON.parse(JSON.stringify(bundle)) as JsonObject;
}

async function signEntry(
  signer: Member,
  fields: { seq: number; prev: string | null; op: MemberChainOp; subject: JsonObject; tenantId?: string },
): Promise<MemberChainEntryV1> {
  return signMemberChainEntry(
    { v: 1, tenantId: fields.tenantId ?? TENANT, seq: fields.seq, prev: fields.prev, op: fields.op, subject: fields.subject, signer: signer.bundle.memberId },
    { publicJwk: signer.bundle.signingPublicJwk, privateKey: signer.signingPrivateKey },
  );
}

/** The genesis entry (11a): `member` adds itself at seq 1. */
async function genesisOf(member: Member): Promise<MemberChainEntryV1> {
  return signEntry(member, { seq: 1, prev: null, op: 'add', subject: { member: bundleJson(member.bundle) } });
}

/** The state after `client`'s genesis entry. */
async function trustedStart(client: Member): Promise<MemberChain> {
  return applied(MemberChain.empty(TENANT), await genesisOf(client));
}

/** Sign the next entry after `state`'s head (or after `after`). */
async function next(
  state: MemberChain,
  signer: Member,
  op: MemberChainOp,
  subject: JsonObject,
  after?: MemberChainEntryV1,
): Promise<MemberChainEntryV1> {
  const head = after === undefined ? state.head : { seq: after.seq, hash: await entryHash(after) };
  return signEntry(signer, { seq: (head?.seq ?? 0) + 1, prev: head?.hash ?? null, op, subject });
}

async function apply(state: MemberChain, ...entries: unknown[]) {
  return state.apply(entries);
}

async function applied(state: MemberChain, ...entries: unknown[]): Promise<MemberChain> {
  const result = await apply(state, ...entries);
  if (!result.ok) throw new Error(`expected the entries to apply, got ${result.reason} at ${result.index}`);
  return result.chain;
}

function sorted(...members: Member[]): string[] {
  return members.map((member) => member.bundle.memberId).sort();
}

describe('member key bundle', () => {
  it('parses a device bundle and a client bundle', async () => {
    const device = await newMember('device-1');
    const client = await newMember();
    await expect(parseMemberKeyBundle(bundleJson(device.bundle))).resolves.toEqual(device.bundle);
    await expect(parseMemberKeyBundle(bundleJson(client.bundle))).resolves.toEqual(client.bundle);
  });

  it('accepts a bundle only when memberId is deriveMemberId of its signing key', async () => {
    // A key store gives only keys. The member id always comes from this one
    // core rule.
    const signing = await p256Pair('sign');
    const kem = await p256Pair('kem');
    const bundle = await createMemberKeyBundle({
      signingPublicJwk: signing.publicJwk,
      signingPrivateKey: signing.privateKey,
      kemPublicJwk: kem.publicJwk,
      kemEpoch: 1,
      deviceId: 'device-1',
    });
    const memberId = await deriveMemberId(signing.publicJwk);
    expect(bundle.memberId).toBe(memberId);
    await expect(parseMemberKeyBundle(bundleJson(bundle))).resolves.toMatchObject({ memberId });
    await expect(parseMemberKeyBundle({ ...bundle, memberId: await deriveMemberId(kem.publicJwk) })).resolves.toBeUndefined();
    // A wrong id with a valid kemSig by the real key: only the derivation check refuses it.
    const wrongId = await deriveMemberId(kem.publicJwk);
    const wrongIdKemSig = await ecdsaSign(signing.publicJwk, signing.privateKey, memberKemSigningInput(wrongId, kem.publicJwk, 1));
    await expect(parseMemberKeyBundle({ ...bundleJson(bundle), memberId: wrongId, kemSig: wrongIdKemSig })).resolves.toBeUndefined();
  });

  it('rejects a bundle whose id, keys or shape is wrong', async () => {
    const member = await newMember('device-1');
    const { bundle } = member;
    const other = await newMember();
    // Another member's id with a kemSig over that id by this member's key, so kemSig verifies.
    const otherIdKemSig = await ecdsaSign(
      bundle.signingPublicJwk,
      member.signingPrivateKey,
      memberKemSigningInput(other.bundle.memberId, bundle.kemPublicJwk, bundle.kemEpoch),
    );
    for (const bad of [
      { ...bundle, memberId: other.bundle.memberId },
      { ...bundle, memberId: other.bundle.memberId, kemSig: otherIdKemSig },
      { ...bundle, kemPublicJwk: bundle.signingPublicJwk },
      { ...bundle, kemPublicJwk: { ...bundle.kemPublicJwk, x: 'A'.repeat(43), y: 'A'.repeat(43) } },
      { ...bundle, v: 2 },
      { ...bundle, kemEpoch: 0 },
      { ...bundle, deviceId: '' },
      { ...bundle, extra: true },
      // kemSig (10a): the member's own signature over its KEM key and epoch.
      { ...bundle, kemSig: other.bundle.kemSig },
      { ...bundle, kemPublicJwk: other.bundle.kemPublicJwk },
      { ...bundle, kemEpoch: 2 },
      Object.fromEntries(Object.entries(bundle).filter(([key]) => key !== 'kemSig')),
      'not an object',
    ]) {
      await expect(parseMemberKeyBundle(bad)).resolves.toBeUndefined();
    }
  });
});

describe('pairing MACs', () => {
  it('pins the MAC input bytes: a domain tag and the canonical JSON of the named fields', async () => {
    const pv = PairingVerification.fromSecretText('MJ4W62ZNOB3C25TFMN2G64RBEE');
    const device = await newMember('device-1');
    const client = await newMember();
    const head = { seq: 2, hash: `sha256:${'ab'.repeat(32)}` };
    const jwk = (key: P256PublicJwk) => `{"crv":"P-256","kty":"EC","x":"${key.x}","y":"${key.y}"}`;
    const bundleText = (b: MemberKeyBundleV1) =>
      `{${b.deviceId === undefined ? '' : `"deviceId":"${b.deviceId}",`}"kemEpoch":${b.kemEpoch},"kemPublicJwk":${jwk(b.kemPublicJwk)},`
      + `"kemSig":"${b.kemSig}","memberId":"${b.memberId}","signingPublicJwk":${jwk(b.signingPublicJwk)},"v":1}`;
    const hmac = (text: string) => createHmac('sha256', 'byok-pv-vector!!').update(text, 'utf8').digest('base64url');

    await expect(pv.deviceMac({ tenantId: TENANT, member: device.bundle })).resolves.toBe(
      hmac(`${DEVICE_PAIRING_MAC_DOMAIN}{"deviceId":"device-1","member":${bundleText(device.bundle)},"tenantId":"${TENANT}"}`),
    );
    await expect(pv.clientMac({ member: client.bundle, chainHead: head })).resolves.toBe(
      hmac(`${CLIENT_PAIRING_MAC_DOMAIN}{"chainHead":{"hash":"${head.hash}","seq":2},"member":${bundleText(client.bundle)}}`),
    );
  });

  it('verifies the device MAC only for the same pv, tenant, device and bundle', async () => {
    const pv = PairingVerification.generate();
    const device = await newMember('device-1');
    const input = { tenantId: TENANT, deviceId: 'device-1', member: device.bundle };
    const mac = await pv.deviceMac({ tenantId: TENANT, member: device.bundle });
    await expect(pv.verifyDeviceMac(input, mac)).resolves.toBe(true);

    const swapped = await newMember('device-1');
    for (const [key, changed] of [
      ['pv', [PairingVerification.generate(), input]],
      ['tenant', [pv, { ...input, tenantId: 'tenant-2' }]],
      ['bundle', [pv, { ...input, member: swapped.bundle }]],
      ['kem', [pv, { ...input, member: { ...device.bundle, kemPublicJwk: swapped.bundle.kemPublicJwk } }]],
      ['device id', [pv, { ...input, deviceId: 'device-2', member: { ...device.bundle, deviceId: 'device-2' } }]],
      ['mismatched device id', [pv, { ...input, deviceId: 'device-2' }]],
    ] as const) {
      await expect(changed[0].verifyDeviceMac(changed[1], mac), key).resolves.toBe(false);
    }
    for (const bad of [undefined, 42, '', mac.slice(1), `${mac}A`, mac.replace(/.$/u, mac.endsWith('A') ? 'B' : 'A')]) {
      await expect(pv.verifyDeviceMac(input, bad)).resolves.toBe(false);
    }
    await expect(pv.deviceMac({ tenantId: TENANT, member: (await newMember()).bundle })).rejects.toMatchObject({ code: 'sealed_secret_invalid' });
  });

  it('verifies the client MAC only for the same pv, bundle and chain head, and never as a device MAC', async () => {
    const pv = PairingVerification.generate();
    const client = await newMember();
    const head = { seq: 2, hash: `sha256:${'ab'.repeat(32)}` };
    const mac = await pv.clientMac({ member: client.bundle, chainHead: head });
    await expect(pv.verifyClientMac({ member: client.bundle, chainHead: head }, mac)).resolves.toBe(true);
    await expect(pv.verifyClientMac({ member: client.bundle, chainHead: { ...head, seq: 3 } }, mac)).resolves.toBe(false);
    await expect(pv.verifyClientMac({ member: client.bundle, chainHead: { ...head, hash: `sha256:${'cd'.repeat(32)}` } }, mac))
      .resolves.toBe(false);
    await expect(pv.verifyClientMac({ member: client.bundle, chainHead: { seq: 0, hash: 'x' } }, mac)).resolves.toBe(false);
    await expect(pv.verifyClientMac({ member: { ...client.bundle, deviceId: 'device-1' }, chainHead: head }, mac))
      .resolves.toBe(false);

    // Domain separation: a device MAC over a bundle never verifies as a client MAC, and back.
    const device = await newMember('device-1');
    const deviceMac = await pv.deviceMac({ tenantId: TENANT, member: device.bundle });
    await expect(pv.verifyClientMac({ member: client.bundle, chainHead: head }, deviceMac)).resolves.toBe(false);
    await expect(pv.verifyDeviceMac({ tenantId: TENANT, deviceId: 'device-1', member: device.bundle }, mac)).resolves.toBe(false);
  });
});

describe('member chain walk', () => {
  it('applies add, scope-policy, rotate and remove after a trusted state', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const start = await trustedStart(client);

    const add = await next(start, client, 'add', { member: bundleJson(device.bundle) });
    const policy = await next(start, client, 'scope-policy', {
      scopeId: 'scope-device-1',
      categories: ['task-input', 'task-output'],
      members: sorted(client, device),
    }, add);
    const newKem = await kemJwk();
    const rotate = await next(start, device, 'rotate', await rotateSubject(device, newKem, 2), policy);
    const state = await applied(start, add, policy, rotate);

    expect(state.head).toEqual({ seq: 4, hash: await entryHash(rotate) });
    expect(state.member(device.bundle.memberId)).toMatchObject({ kemEpoch: 2, kemPublicJwk: newKem, deviceId: 'device-1' });
    expect(state.scope('scope-device-1')).toEqual({ categories: ['task-input', 'task-output'], members: sorted(client, device), seq: 3 });
    expect(state.recipients('scope-device-1').map((member) => member.memberId).sort()).toEqual(sorted(client, device));
    expect(start.members()).toHaveLength(1);

    const removed = await applied(state, await next(state, client, 'remove', { memberId: device.bundle.memberId }));
    expect(removed.member(device.bundle.memberId)).toBeUndefined();
    // The policy still lists the removed member, but it gets no key package.
    expect(removed.scope('scope-device-1')?.members).toEqual(sorted(client, device));
    expect(removed.recipients('scope-device-1').map((member) => member.memberId)).toEqual([client.bundle.memberId]);
  });

  it('accepts a self-signed genesis entry only from the empty state (11a)', async () => {
    const client = await newMember();
    const other = await newMember();
    const empty = MemberChain.empty(TENANT);
    const genesis = await genesisOf(client);
    const state = await applied(empty, genesis);
    expect(state.head).toEqual({ seq: 1, hash: await entryHash(genesis) });
    expect(state.members().map((member) => member.memberId)).toEqual([client.bundle.memberId]);
    expect(empty.head).toBeNull();

    // The signer must be the subject, and the op must be add.
    await expect(apply(empty, await signEntry(client, { seq: 1, prev: null, op: 'add', subject: { member: bundleJson(other.bundle) } })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
    await expect(apply(empty, await signEntry(client, { seq: 1, prev: null, op: 'shred', subject: { scopeId: 'scope-1' } })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
    // The subject must be a valid bundle.
    const badBundle = { ...bundleJson(client.bundle), kemSig: other.bundle.kemSig };
    await expect(apply(empty, await signEntry(client, { seq: 1, prev: null, op: 'add', subject: { member: badBundle } })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
    // Genesis belongs to this tenant. (The entry schema already ties seq 1 to prev null.)
    await expect(apply(empty, await signEntry(client, { seq: 1, prev: null, tenantId: 'tenant-2', op: 'add', subject: { member: bundleJson(client.bundle) } })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_link_invalid', index: 0 });
    // After genesis, a second self-signed add by a non-member is refused.
    await expect(apply(state, await next(state, other, 'add', { member: bundleJson(other.bundle) })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
    // The only member cannot remove itself (14A), so the walk never makes a state with a head and no members.
    await expect(apply(state, await next(state, client, 'remove', { memberId: client.bundle.memberId })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_subject_invalid', index: 0 });
  });

  it('rejects an entry that is not the next link', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const start = await trustedStart(client);
    const subject = { member: bundleJson(device.bundle) };
    for (const entry of [
      await signEntry(client, { seq: 2, prev: start.head!.hash, op: 'add', subject, tenantId: 'tenant-2' }),
      await signEntry(client, { seq: 3, prev: start.head!.hash, op: 'add', subject }),
      await signEntry(client, { seq: 2, prev: `sha256:${'0'.repeat(64)}`, op: 'add', subject }),
    ]) {
      await expect(apply(start, entry)).resolves.toEqual({ ok: false, reason: 'member_chain_link_invalid', index: 0 });
    }
  });

  it('rejects a malformed entry, an unknown or removed signer, and a bad signature', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const outsider = await newMember();
    const start = await trustedStart(client);
    const add = await next(start, client, 'add', { member: bundleJson(device.bundle) });

    for (const bad of [null, 'entry', { ...add, signer: 'short' }, { ...add, sig: undefined }]) {
      await expect(apply(start, bad)).resolves.toMatchObject({ ok: false, reason: 'member_chain_entry_invalid', index: 0 });
    }
    await expect(apply(start, await next(start, outsider, 'add', { member: bundleJson(device.bundle) })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
    await expect(apply(start, { ...add, subject: { member: bundleJson(outsider.bundle) } }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signature_invalid', index: 0 });

    // A removed member can no longer sign.
    const withDevice = await applied(start, add);
    const removeDevice = await next(withDevice, client, 'remove', { memberId: device.bundle.memberId });
    const afterRemove = await applied(withDevice, removeDevice);
    await expect(apply(afterRemove, await next(afterRemove, device, 'add', { member: bundleJson(outsider.bundle) })))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
  });

  it('enforces the add, remove and rotate rules', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const start = await trustedStart(client);
    const withDevice = await applied(start, await next(start, client, 'add', { member: bundleJson(device.bundle) }));
    const removedDevice = await applied(withDevice, await next(withDevice, client, 'remove', { memberId: device.bundle.memberId }));
    const kem = await kemJwk();
    const rejected = async (state: MemberChain, signer: Member, op: MemberChainOp, subject: JsonObject) =>
      expect(apply(state, await next(state, signer, op, subject))).resolves.toEqual({ ok: false, reason: 'member_chain_subject_invalid', index: 0 });

    await rejected(withDevice, client, 'add', { member: bundleJson(device.bundle) });
    await rejected(removedDevice, client, 'add', { member: bundleJson(device.bundle) });
    await rejected(start, client, 'add', { member: bundleJson({ ...device.bundle, kemPublicJwk: device.bundle.signingPublicJwk }) });
    await rejected(start, client, 'add', { member: bundleJson(device.bundle), extra: true });
    await rejected(start, client, 'remove', { memberId: device.bundle.memberId });
    await rejected(removedDevice, client, 'remove', { memberId: device.bundle.memberId });
    // A member may remove itself, but the last member may not (14A).
    const selfRemoved = await applied(withDevice, await next(withDevice, device, 'remove', { memberId: device.bundle.memberId }));
    expect(selfRemoved.members().map((member) => member.memberId)).toEqual([client.bundle.memberId]);
    await rejected(selfRemoved, client, 'add', { member: bundleJson(device.bundle) });
    await rejected(removedDevice, client, 'remove', { memberId: client.bundle.memberId });
    await rejected(start, client, 'remove', { memberId: client.bundle.memberId });
    // Only the member itself rotates its KEM key, to exactly the next epoch.
    await rejected(withDevice, client, 'rotate', await rotateSubject(device, kem, 2));
    await rejected(withDevice, device, 'rotate', await rotateSubject(device, kem, 3));
    await rejected(withDevice, device, 'rotate', await rotateSubject(device, kem, 1));
    await rejected(withDevice, device, 'rotate', await rotateSubject(device, device.bundle.signingPublicJwk, 2));
    // A rotation must change the KEM key: the current key at the next epoch is refused.
    await rejected(withDevice, device, 'rotate', await rotateSubject(device, device.bundle.kemPublicJwk, 2));
    // kemSig (10a) must be the member's own signature over this KEM key.
    await rejected(withDevice, device, 'rotate', { ...(await rotateSubject(device, kem, 2)), kemPublicJwk: { ...(await kemJwk()) } });
    await rejected(withDevice, device, 'rotate', { ...(await rotateSubject(device, kem, 2)), kemSig: client.bundle.kemSig });
    await expect(applied(withDevice, await next(withDevice, device, 'rotate', await rotateSubject(device, kem, 2))))
      .resolves.toMatchObject({ head: { seq: 3 } });
  });

  it('enforces the scope-policy and shred rules', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const outsider = await newMember();
    const start = await trustedStart(client);
    const state = await applied(start, await next(start, client, 'add', { member: bundleJson(device.bundle) }));
    const members = sorted(client, device);
    const policy = (overrides: JsonObject) => ({ scopeId: 'scope-1', categories: ['task-input'], members, ...overrides });
    const rejected = async (from: MemberChain, op: MemberChainOp, subject: JsonObject) =>
      expect(apply(from, await next(from, client, op, subject))).resolves.toEqual({ ok: false, reason: 'member_chain_subject_invalid', index: 0 });

    await rejected(state, 'scope-policy', policy({ members: [...members].reverse() }));
    await rejected(state, 'scope-policy', policy({ members: [members[0]!, members[0]!] }));
    await rejected(state, 'scope-policy', policy({ members: [] }));
    await rejected(state, 'scope-policy', policy({ members: [...members, outsider.bundle.memberId].sort() }));
    await rejected(state, 'scope-policy', policy({ categories: ['task-output', 'task-input'] }));
    await rejected(state, 'scope-policy', policy({ categories: ['task-input', 'task-input'] }));
    await rejected(state, 'scope-policy', policy({ categories: [] }));
    await rejected(state, 'scope-policy', policy({ categories: ['drafts'] }));
    await rejected(state, 'scope-policy', policy({ scopeId: '' }));
    await rejected(state, 'shred', { scopeId: 'scope-1' });

    const withScope = await applied(state, await next(state, client, 'scope-policy', policy({})));
    // A later policy replaces the earlier one.
    const narrowed = await applied(withScope, await next(withScope, client, 'scope-policy', policy({ members: [client.bundle.memberId] })));
    expect(narrowed.scope('scope-1')).toEqual({ categories: ['task-input'], members: [client.bundle.memberId], seq: 4 });

    const shredded = await applied(narrowed, await next(narrowed, client, 'shred', { scopeId: 'scope-1' }));
    expect(shredded.scope('scope-1')).toBeUndefined();
    expect(shredded.scopeIds()).toEqual([]);
    expect(shredded.recipients('scope-1')).toEqual([]);
    await rejected(shredded, 'scope-policy', policy({}));
    await rejected(shredded, 'shred', { scopeId: 'scope-1' });
  });

  it('rejects the whole batch when one entry fails, and names its index', async () => {
    const client = await newMember();
    const device = await newMember('device-1');
    const start = await trustedStart(client);
    const add = await next(start, client, 'add', { member: bundleJson(device.bundle) });
    const badRemove = await next(start, client, 'remove', { memberId: (await newMember()).bundle.memberId }, add);
    await expect(apply(start, add, badRemove)).resolves.toEqual({ ok: false, reason: 'member_chain_subject_invalid', index: 1 });
    expect(start.members()).toHaveLength(1);
    expect(start.head!.seq).toBe(1);
  });
});

describe('member chain history', () => {
  /** genesis(client), add(device), policy(client, device), remove(device), policy(client), shred. */
  async function history() {
    const client = await newMember();
    const device = await newMember('device-1');
    const signer = { signingPublicJwk: client.bundle.signingPublicJwk, signingPrivateKey: client.signingPrivateKey };
    let chain = MemberChain.empty(TENANT);
    const entries: MemberChainEntryV1[] = [];
    for (const change of [
      { op: 'add', member: client.bundle },
      { op: 'add', member: device.bundle },
      { op: 'scope-policy', scopeId: 'scope-1', categories: ['task-input'], members: sorted(client, device) },
      { op: 'remove', memberId: device.bundle.memberId },
      { op: 'scope-policy', scopeId: 'scope-1', categories: ['task-input'], members: sorted(client) },
      { op: 'shred', scopeId: 'scope-1' },
    ] satisfies MemberChange[]) {
      const appended = await chain.append(change, signer);
      if (!appended.ok) throw new Error(appended.reason);
      chain = appended.chain;
      entries.push(appended.entry);
    }
    return { client, device, signer, chain, entries };
  }

  it('signs entries that another member verifies from the empty chain', async () => {
    const { chain, entries } = await history();
    const read = await applied(MemberChain.empty(TENANT), ...entries);
    expect(read.head).toEqual(chain.head);
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('names the hash of every entry, and nothing after the head', async () => {
    const { chain, entries } = await history();
    for (const entry of entries) expect(chain.hashAt(entry.seq)).toBe(await entryHash(entry));
    expect(chain.hashAt(0)).toBeUndefined();
    expect(chain.hashAt(7)).toBeUndefined();
  });

  it('gives the policy that held at an entry, also after a shred', async () => {
    const { client, device, chain } = await history();
    expect(chain.scopeAt('scope-1', 2)).toBeUndefined();
    expect(chain.scopeAt('scope-1', 4)?.members).toEqual(sorted(client, device));
    expect(chain.scopeAt('scope-1', 6)?.members).toEqual(sorted(client));
    expect(chain.scopeAt('scope-1', 7)).toBeUndefined();
    expect(chain.scope('scope-1')).toBeUndefined();
  });

  it('tells that a scope lost a reader after an entry', async () => {
    const { chain } = await history();
    // The removal is entry 4, and the policy without the device entry 5.
    expect([3, 4, 5].map((seq) => chain.lostReaderSince('scope-1', seq))).toEqual([true, true, false]);
    expect(chain.lostReaderSince('scope-2', 0)).toBe(false);
  });

  it('refuses a change that breaks a rule of the chain, and keeps the old chain', async () => {
    const { client, signer, chain } = await history();
    await expect(chain.append({ op: 'remove', memberId: client.bundle.memberId }, signer))
      .resolves.toEqual({ ok: false, reason: 'member_chain_subject_invalid', index: 0 });
    expect(chain.head!.seq).toBe(6);
    const stranger = await newMember();
    await expect(chain.append({ op: 'shred', scopeId: 'scope-1' }, { signingPublicJwk: stranger.bundle.signingPublicJwk, signingPrivateKey: stranger.signingPrivateKey }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
  });

  it('rotates the KEM key of the signer', async () => {
    const { client, signer, chain } = await history();
    const kemPublicJwk = await kemJwk();
    const rotated = await chain.append({ op: 'rotate', kemPublicJwk, kemEpoch: 2 }, signer);
    expect(rotated.ok && rotated.chain.member(client.bundle.memberId)).toMatchObject({ kemPublicJwk, kemEpoch: 2 });
    expect(chain.member(client.bundle.memberId)?.kemEpoch).toBe(1);
  });
});

describe('member chain anchor (11b)', () => {
  /** genesis(client) → add(device) by client → scope-policy by client. */
  async function pairedChain() {
    const client = await newMember();
    const device = await newMember('device-1');
    const genesis = await genesisOf(client);
    const start = await applied(MemberChain.empty(TENANT), genesis);
    const addDevice = await next(start, client, 'add', { member: bundleJson(device.bundle) });
    const policy = await next(start, client, 'scope-policy', {
      scopeId: 'scope-device-1',
      categories: ['task-input'],
      members: sorted(client, device),
    }, addDevice);
    const head = { seq: 2, hash: await entryHash(addDevice) };
    return { client, device, entries: [genesis, addDevice, policy], head };
  }

  it('lets a pv-paired device verify the chain from the approver it pinned', async () => {
    const { client, device, entries, head } = await pairedChain();
    const result = await MemberChain.fromAnchor({
      tenantId: TENANT,
      entries,
      self: device.bundle,
      approverSigningPublicJwk: client.bundle.signingPublicJwk,
      authenticatedHead: head,
    });
    expect(result).toMatchObject({ ok: true, anchorSeq: 2 });
    expect(result.ok && result.chain.head?.seq).toBe(3);
    expect(result.ok && result.chain.scope('scope-device-1')?.members).toEqual(sorted(client, device));
  });

  it('lets the genesis member anchor at its own entry, and a client approved by a device anchor at the device', async () => {
    const { client, device, entries } = await pairedChain();
    await expect(MemberChain.fromAnchor({
      tenantId: TENANT,
      entries,
      self: client.bundle,
      approverSigningPublicJwk: client.bundle.signingPublicJwk,
    })).resolves.toMatchObject({ ok: true, anchorSeq: 1 });

    // A device approves a second client after the two-way fingerprint check (10a).
    const second = await newMember();
    const state = await applied(MemberChain.empty(TENANT), ...entries);
    const addSecond = await next(state, device, 'add', { member: bundleJson(second.bundle) });
    await expect(MemberChain.fromAnchor({
      tenantId: TENANT,
      entries: [...entries, addSecond],
      self: second.bundle,
      approverSigningPublicJwk: device.bundle.signingPublicJwk,
    })).resolves.toMatchObject({ ok: true, anchorSeq: 4 });
  });

  it('refuses a forged history whose fake genesis member adds the real bundle', async () => {
    const { client, device } = await pairedChain();
    const fake = await newMember();
    const fakeGenesis = await genesisOf(fake);
    const fakeStart = await applied(MemberChain.empty(TENANT), fakeGenesis);
    const fakeAdd = await next(fakeStart, fake, 'add', { member: bundleJson(device.bundle) });
    await expect(MemberChain.fromAnchor({
      tenantId: TENANT,
      entries: [fakeGenesis, fakeAdd],
      self: device.bundle,
      approverSigningPublicJwk: client.bundle.signingPublicJwk,
    })).resolves.toEqual({ ok: false, reason: 'member_chain_anchor_missing' });
  });

  it('needs the exact approved bundle, the right approver and the authenticated head', async () => {
    const { client, device, entries, head } = await pairedChain();
    const base = { tenantId: TENANT, entries, self: device.bundle, approverSigningPublicJwk: client.bundle.signingPublicJwk };
    const otherKem = await newMember('device-1');
    // The KEM key counts: a bundle that differs only in its KEM key is not the approved one.
    await expect(MemberChain.fromAnchor({ ...base, self: { ...device.bundle, kemPublicJwk: otherKem.bundle.kemPublicJwk } }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_anchor_missing' });
    await expect(MemberChain.fromAnchor({ ...base, approverSigningPublicJwk: (await newMember()).bundle.signingPublicJwk }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_anchor_missing' });
    await expect(MemberChain.fromAnchor({ ...base, authenticatedHead: { ...head, seq: 3 } }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_head_mismatch', index: 1 });
    await expect(MemberChain.fromAnchor({ ...base, authenticatedHead: { ...head, hash: `sha256:${'0'.repeat(64)}` } }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_head_mismatch', index: 1 });
    // A chain that breaks after the anchor fails as a walk.
    await expect(MemberChain.fromAnchor({ ...base, entries: [entries[0], entries[1], { ...entries[2], sig: entries[1]!.sig }] }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signature_invalid', index: 2 });
    // A chain that does not start at genesis has no path to the anchor.
    await expect(MemberChain.fromAnchor({ ...base, entries: entries.slice(1) }))
      .resolves.toEqual({ ok: false, reason: 'member_chain_signer_invalid', index: 0 });
  });
});
