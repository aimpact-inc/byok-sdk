/**
 * Sealed-payload behavior that fixed vectors do not show (#654 E1a):
 * caller input errors, fresh randomness, padding properties, and receivers
 * that return typed failures instead of throwing for hostile input. The byte
 * rules themselves are pinned by `sealed-payload-vectors.test.ts`.
 */
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import { canonicalizeJsonBytes } from '../attestation';
import { ByokCoreError } from '@byok-sdk/kernel';
import { hpkeSealBase } from '../hpke';
import {
  deriveMemberId,
  signMemberChainEntry,
  verifyMemberChainEntry,
  type UnsignedMemberChainEntryV1,
} from '../sealed-payload/member-chain';
import { concat, ecdsaSign, encodeBase64Url, p256PublicKeyBytes, sha256, utf8, type P256PublicJwk } from '../sealed-payload/primitives';
import {
  deriveSealedContentKey,
  ScopeKey,
  openScopeKeyPackage,
  scopeKeyFromBytes,
  type ScopeKeyPackage,
} from '../sealed-payload/scope-key';
import {
  decodeSealedFrame,
  encodeSealedFrame,
  Opener,
  Sealer,
  sealContentWithRandomness,
  sealedContentAad,
  sealedPaddedLength,
  type SealedBinding,
} from '../sealed-payload/sealed-content';
import { SealedPayloadSchema } from '../sealed-payload';
import type { WebCryptoKey } from '../webcrypto';
import { contentParts, sealerParts, type SealInput } from './support/content-parts';

const { sealParts, openParts } = contentParts<ScopeKey>({ Sealer, Opener });

async function p256Pair(use: 'sign' | 'kem'): Promise<{ publicJwk: P256PublicJwk; privateKey: WebCryptoKey }> {
  const pair = await crypto.subtle.generateKey(
    { name: use === 'sign' ? 'ECDSA' : 'ECDH', namedCurve: 'P-256' },
    true,
    use === 'sign' ? ['sign', 'verify'] : ['deriveBits'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { publicJwk: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! }, privateKey: pair.privateKey };
}

const OFF_CURVE_JWK: P256PublicJwk = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'A'.repeat(43) };

const BINDING: SealedBinding = {
  tenantId: 'tenant-1',
  family: 'task.offer_for_agent',
  direction: 'server-to-daemon',
  identity: { taskId: 'task-1' },
  deviceId: 'device-1',
  agentRef: null,
  categories: ['task-input', 'task-output'],
  notAfter: null,
};

/** The one family that binds no device: it binds an expiry instead. */
const TEMPLATE_BINDING: SealedBinding = {
  ...BINDING,
  family: 'routine.template',
  identity: { routineId: 'routine-1', definitionVersion: 1 },
  deviceId: null,
  notAfter: '2026-12-31T00:00:00.000Z',
};

const SEALING = { scopeId: 'scope-1', epoch: 1 } as const;
const SCOPE_KEY = scopeKeyFromBytes(new Uint8Array(32).fill(3));
const SENDER = await p256Pair('sign');
/** What the receiver of a {@link sealInput} content holds. */
const OPEN = {
  senderSigningPublicJwk: SENDER.publicJwk, scopeKey: async () => SCOPE_KEY, binding: BINDING, sealing: SEALING, maxContentLength: 1024,
} as const;

function sealInput(overrides: Partial<SealInput<ScopeKey>> = {}): SealInput<ScopeKey> {
  return {
    scopeKey: SCOPE_KEY,
    scope: { id: 'scope-1', epoch: 1 },
    chainHead: { seq: 1, hash: `sha256:${'1'.repeat(64)}` },
    sender: { signingPublicJwk: SENDER.publicJwk, signingPrivateKey: SENDER.privateKey },
    category: 'task-input',
    binding: BINDING,
    plaintext: { input: 'hello' },
    maxContentLength: 1024,
    ...overrides,
  };
}

async function expectInvalid(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => error instanceof ByokCoreError && error.code === 'sealed_secret_invalid');
}

describe('padding', () => {
  it('gives every frame length one legal padded length, within the design overhead', () => {
    for (let frameLength = 4; frameLength <= 300_000; frameLength += frameLength < 20_000 ? 1 : 97) {
      const padded = sealedPaddedLength(frameLength);
      expect(padded).toBeGreaterThanOrEqual(frameLength);
      expect(sealedPaddedLength(padded)).toBe(padded);
      if (frameLength <= 16_384) expect(padded - frameLength).toBeLessThan(256);
      else expect((padded - frameLength) / frameLength).toBeLessThan(0.0625);
    }
  });

  it('rejects a frame length below the 4-byte length prefix', () => {
    for (const frameLength of [3, -1, 4.5, Number.NaN]) {
      expect(() => sealedPaddedLength(frameLength)).toThrow(ByokCoreError);
    }
  });

  it('applies each of the five frame checks', () => {
    const content = new TextEncoder().encode('{"a":1}');
    const frame = encodeSealedFrame(content);
    expect(decodeSealedFrame(frame, frame.byteLength, 7)).toEqual(content);
    expect(decodeSealedFrame(frame, 512, 7)).toBeUndefined();
    expect(decodeSealedFrame(frame, frame.byteLength, 6)).toBeUndefined();
    const nonZero = new Uint8Array(frame);
    nonZero[255] = 1;
    expect(decodeSealedFrame(nonZero, frame.byteLength, 7)).toBeUndefined();
    const overflow = new Uint8Array(frame);
    new DataView(overflow.buffer).setUint32(0, 253, false);
    expect(decodeSealedFrame(overflow, frame.byteLength, 1024)).toBeUndefined();
    const nonMinimal = new Uint8Array(512);
    nonMinimal.set(frame);
    expect(decodeSealedFrame(nonMinimal, 512, 7)).toBeUndefined();
  });
});

describe('Sealer', () => {
  it('draws a fresh salt and nonce for every content', async () => {
    const first = await sealParts(sealInput());
    const second = await sealParts(sealInput());
    expect(first.header.salt).not.toBe(second.header.salt);
    expect(first.header.nonce).not.toBe(second.header.nonce);
    expect(first.header.contentMac).toBe(second.header.contentMac);
    for (const sealed of [first, second]) {
      const opened = await openParts({ ...OPEN, ...sealed });
      expect(opened).toEqual({ ok: true, plaintext: { input: 'hello' }, header: sealed.header });
    }
  });

  it('seals and opens any finite number by the RFC 8785 number rule (#786)', async () => {
    const plaintext = { ratio: 0.1, cost: -1.5e-7, large: 2 ** 53, huge: 1e21, tiny: 5e-324, zero: -0, parts: [1.25, 3] };
    const sealed = await sealParts(sealInput({ plaintext }));
    const opened = await openParts({ ...OPEN, ...sealed });
    expect(opened).toEqual({ ok: true, plaintext: { ...plaintext, zero: 0 }, header: sealed.header });
    expect(opened.ok && Object.is(opened.plaintext['zero'], 0)).toBe(true);
  });

  it('refuses a frame whose number text is not the canonical form', async () => {
    const salt = new Uint8Array(32).fill(5);
    const nonce = new Uint8Array(12).fill(6);
    const { header: base } = await sealContentWithRandomness(sealerParts(sealInput()), { n: 1 }, 1024, { salt, nonce });
    const contentKey = await crypto.subtle.importKey('raw', await deriveSealedContentKey(SCOPE_KEY, salt), 'AES-GCM', false, ['encrypt']);
    const openText = async (text: string) => {
      const frame = encodeSealedFrame(new TextEncoder().encode(text));
      const params = { name: 'AES-GCM', iv: nonce, additionalData: new Uint8Array(sealedContentAad(base, BINDING)) };
      const ciphertext = new Uint8Array(await crypto.subtle.encrypt(params, contentKey, frame));
      const input = concat(utf8('byok-sealed-content-v2\n'), sealedContentAad(base, BINDING), salt, nonce, await sha256(ciphertext));
      const header = { ...base, sig: await ecdsaSign(SENDER.publicJwk, SENDER.privateKey, input) };
      return openParts({ ...OPEN, header, ciphertext });
    };
    expect(await openText('{"n":1}')).toMatchObject({ ok: true, plaintext: { n: 1 } });
    for (const text of ['{"n":1.0}', '{"n":1e0}', '{"n":1E0}', '{"n":-0}', '{"n":10e-1}', '{"n":1.000000000000000000001}']) {
      expect(await openText(text)).toEqual({ ok: false, reason: 'sealed_open_failed' });
    }
  });

  it('rejects caller input that has no meaning', async () => {
    await expectInvalid(sealParts(sealInput({ category: 'agent-message' })));
    await expectInvalid(sealParts(sealInput({ plaintext: {} })));
    await expectInvalid(sealParts(sealInput({ plaintext: { value: Number.NaN } })));
    await expectInvalid(sealParts(sealInput({ plaintext: { value: Number.POSITIVE_INFINITY } })));
    await expectInvalid(sealParts(sealInput({ plaintext: { value: [1, Number.NEGATIVE_INFINITY] } })));
    await expectInvalid(sealParts(sealInput({ plaintext: { value: [1, , 3] as never } })));
    await expectInvalid(sealParts(sealInput({ plaintext: new Map() as never })));
    const throwingGetter = { get value(): string { throw new TypeError('getter'); } };
    await expectInvalid(sealParts(sealInput({ plaintext: throwingGetter as never })));
    await expectInvalid(sealParts(sealInput({ plaintext: { nested: throwingGetter } as never })));
    const trap = () => { throw new TypeError('trap'); };
    for (const handler of [{ getPrototypeOf: trap }, { ownKeys: trap }, { getOwnPropertyDescriptor: trap }]) {
      await expectInvalid(sealParts(sealInput({ plaintext: new Proxy({ input: 'hello' }, handler) as never })));
    }
    const revoked = Proxy.revocable({ input: 'hello' }, {});
    revoked.revoke();
    await expectInvalid(sealParts(sealInput({ plaintext: revoked.proxy as never })));
    await expectInvalid(sealParts(sealInput({ maxContentLength: 4 })));
    await expectInvalid(sealParts(sealInput({ maxContentLength: -1 })));
    expect(() => scopeKeyFromBytes(new Uint8Array(16))).toThrow(expect.objectContaining({ code: 'sealed_secret_invalid' }));
    const { publicJwk, privateKey } = await p256Pair('sign');
    await expectInvalid(sealParts(sealInput({ sender: { signingPublicJwk: OFF_CURVE_JWK, signingPrivateKey: SENDER.privateKey } })));
    await expectInvalid(sealParts(sealInput({ sender: { signingPublicJwk: publicJwk, signingPrivateKey: SENDER.privateKey } })));
    await expectInvalid(sealParts(sealInput({ sender: { signingPublicJwk: SENDER.publicJwk, signingPrivateKey: privateKey } })));
    await expectInvalid(sealParts(sealInput({ chainHead: { seq: 0, hash: `sha256:${'1'.repeat(64)}` } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, categories: ['task-output', 'task-input'] } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, categories: ['task-input', 'task-input'] } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, identity: {} } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, identity: { task_id: 'x' } } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, family: 'task' } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, notAfter: '2026-12-31T00:00:00.000Z' } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, deviceId: null } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...TEMPLATE_BINDING, notAfter: '2026-12-31T00:00:00Z' } })));
  });

  it('binds a device for every family except routine.template', async () => {
    const template = TEMPLATE_BINDING;
    const expiry = template.notAfter;
    await expect(sealParts(sealInput({ binding: template }))).resolves.toHaveProperty('header');
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, deviceId: null, notAfter: expiry } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...BINDING, family: 'task.result', direction: 'daemon-to-server', deviceId: null, notAfter: expiry } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...template, deviceId: 'device-1', notAfter: null } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...template, deviceId: 'device-1' } })));
    await expectInvalid(sealParts(sealInput({ binding: { ...template, notAfter: null } })));
  });

  it('puts a frame of up to 256 KiB into the message and gives a longer one back for its upload', async () => {
    const sealer = new Sealer(sealerParts(sealInput()));
    const seal = (frameLength: number) => sealer.seal({ input: 'x'.repeat(frameLength - 4 - '{"input":""}'.length) }, 2 ** 20);
    const opener = new Opener({ scopeId: 'scope-1', minEpoch: 1, binding: BINDING });
    const sender = { signingPublicJwk: SENDER.publicJwk };

    const short = await seal(256 * 1024);
    if (short.kind !== 'inline') throw new Error('the short content is not inline');
    expect(short.fields.paddedLength).toBe(256 * 1024);
    expect(short.fields).not.toHaveProperty('ciphertextRef');
    expect(SealedPayloadSchema.safeParse(short.fields).success).toBe(true);
    expect(await opener.verify(short.fields, sender)).toMatchObject({ ok: true });

    const long = await seal(256 * 1024 + 1);
    if (long.kind !== 'blob') throw new Error('the long content is inline');
    const { ciphertext } = long.upload;
    const fields = long.upload.finish({ blobId: 'blob-1', contentType: 'application/octet-stream' });
    expect(fields).not.toHaveProperty('ciphertext');
    expect(fields.ciphertextRef).toEqual({
      blobId: 'blob-1', contentHash: `sha256:${Buffer.from(await sha256(ciphertext)).toString('hex')}`,
      size: ciphertext.byteLength, contentType: 'application/octet-stream',
    });
    expect(SealedPayloadSchema.safeParse(fields).success).toBe(true);
    const checked = await opener.verify(fields, sender, ciphertext);
    if (!checked.ok) throw new Error(checked.reason);
    expect(await checked.verified.open(SCOPE_KEY, 2 ** 20)).toMatchObject({ ok: true });

    // The ciphertext comes from the one place that the fields name.
    const refused = { ok: false, reason: 'sealed_open_failed' };
    expect(await opener.verify(fields, sender)).toEqual(refused);
    expect(await opener.verify(short.fields, sender, ciphertext)).toEqual(refused);
    expect(await opener.verify({ ...fields, ciphertext: short.fields.ciphertext }, sender, ciphertext)).toEqual(refused);
    expect(await opener.verify({ ...short.fields, ciphertext: undefined }, sender)).toEqual(refused);
    expect(await opener.verify({ ...short.fields, ciphertext: 'not base64url!' }, sender)).toEqual(refused);
    // The reference names exactly the bytes that came down, and only a long content has one.
    const reference = fields.ciphertextRef as { contentHash: string; size: number };
    for (const wrong of [{ ...reference, contentHash: `sha256:${'0'.repeat(64)}` }, { ...reference, size: 1 }, {}]) {
      expect(await opener.verify({ ...fields, ciphertextRef: wrong }, sender, ciphertext)).toEqual(refused);
    }
    // JavaScript can pass the buffer of a download. It is refused, because the opener could not keep it unchanged.
    expect(await opener.verify(fields, sender, Uint8Array.from(ciphertext).buffer as never)).toEqual(refused);
    // The scope decides before the reference.
    const elsewhere = new Opener({ scopeId: 'scope-2', minEpoch: 1, binding: BINDING });
    expect(await elsewhere.verify({ ...fields, ciphertextRef: {} }, sender, ciphertext)).toEqual({ ok: false, reason: 'sealing_policy_mismatch' });
    const { ciphertext: text, ...header } = short.fields;
    const bytes = new Uint8Array(Buffer.from(text, 'base64url'));
    const named = { contentHash: `sha256:${Buffer.from(await sha256(bytes)).toString('hex')}`, size: bytes.byteLength };
    expect(await opener.verify({ ...header, ciphertextRef: named }, sender, bytes)).toEqual(refused);
    // An upload that takes the buffer changes nothing in the message.
    structuredClone(ciphertext, { transfer: [ciphertext.buffer as ArrayBuffer] });
    expect(long.upload.finish({ blobId: 'blob-1', contentType: 'application/octet-stream' })).toEqual(fields);
  });

  it('rejects a fixed salt or nonce of the wrong length', async () => {
    await expectInvalid(sealContentWithRandomness(sealerParts(sealInput()), { input: 'hello' }, 1024, { salt: new Uint8Array(16), nonce: new Uint8Array(12) }));
    await expectInvalid(sealContentWithRandomness(sealerParts(sealInput()), { input: 'hello' }, 1024, { salt: new Uint8Array(32), nonce: new Uint8Array(16) }));
  });
});

describe('Opener', () => {
  it('returns a typed failure for hostile headers and never throws', async () => {
    const sealed = await sealParts(sealInput());
    for (const header of [undefined, 'header', [], { ...sealed.header, salt: 'not base64url!' }, { ...sealed.header, paddedLength: 2 ** 60 }]) {
      const opened = await openParts({ ...OPEN, header, ciphertext: sealed.ciphertext });
      expect(opened).toEqual({ ok: false, reason: 'sealed_open_failed' });
    }
  });

  it('refuses fields that are no sealed member, before the signature', async () => {
    const sealed = await new Sealer(sealerParts(sealInput())).seal({ input: 'hello' }, 1024);
    if (sealed.kind !== 'inline') throw new Error('the content is not inline');
    const opener = new Opener({ scopeId: 'scope-1', minEpoch: 1, binding: BINDING });
    const sender = { signingPublicJwk: SENDER.publicJwk };
    expect(await opener.verify(sealed.fields, sender)).toMatchObject({ ok: true });
    for (const fields of [undefined, null, 'fields', [], { ...sealed.fields, unknownField: 1 }]) {
      expect(await opener.verify(fields, sender)).toEqual({ ok: false, reason: 'sealed_open_failed' });
    }
  });

  it('opens what it verified, whatever the caller does to the bytes or the header after that', async () => {
    const sealed = await new Sealer(sealerParts(sealInput())).seal({ input: 'x'.repeat(256 * 1024) }, 2 ** 20);
    if (sealed.kind !== 'blob') throw new Error('the content is inline');
    const fields = sealed.upload.finish({ blobId: 'blob-1', contentType: 'application/octet-stream' });
    const downloaded = Uint8Array.from(sealed.upload.ciphertext);
    const checked = await new Opener({ scopeId: 'scope-1', minEpoch: 1, binding: BINDING }).verify(fields, { signingPublicJwk: SENDER.publicJwk }, downloaded);
    if (!checked.ok) throw new Error(checked.reason);
    const signed = structuredClone(checked.verified.header);
    downloaded.fill(0);
    expect(() => { checked.verified.header.sender = 'other'; }).toThrow(TypeError);
    expect(() => { checked.verified.header.chainHead.seq = 99; }).toThrow(TypeError);
    expect(() => { checked.verified.header.scope.epoch = 99; }).toThrow(TypeError);
    expect(await checked.verified.open(SCOPE_KEY, 2 ** 20)).toMatchObject({ ok: true, header: signed });
  });

  it('refuses a content whose sender the caller did not find', async () => {
    const sealed = await new Sealer(sealerParts(sealInput())).seal({ input: 'hello' }, 1024);
    if (sealed.kind !== 'inline') throw new Error('the content is not inline');
    const opener = new Opener({ scopeId: 'scope-1', minEpoch: 1, binding: BINDING });
    expect(await opener.verify(sealed.fields, undefined as never)).toEqual({ ok: false, reason: 'sealed_open_failed' });
  });

  it('opens nothing under a signing key that is not a P-256 point', async () => {
    const sealed = await sealParts(sealInput());
    expect(await openParts({ ...OPEN, ...sealed, senderSigningPublicJwk: OFF_CURVE_JWK })).toEqual({ ok: false, reason: 'sealed_open_failed' });
  });

  it('returns sealing_policy_mismatch for a hostile binding or task scope and never throws', async () => {
    const sealed = await sealParts(sealInput());
    const open = (binding: unknown, sealing: unknown) => openParts({
      ...OPEN,
      ...sealed,
      binding: binding as SealedBinding,
      sealing: sealing as typeof SEALING,
    });
    for (const binding of [
      null,
      { ...BINDING, categories: ['task-output', 'task-input'] },
      { ...TEMPLATE_BINDING, notAfter: '2026-12-31T00:00:00Z' },
      { ...BINDING, deviceId: null, notAfter: '2026-12-31T00:00:00.000Z' },
    ]) {
      expect(await open(binding, SEALING)).toEqual({ ok: false, reason: 'sealing_policy_mismatch' });
    }
    for (const sealing of [null, { scopeId: '', epoch: 1 }, { scopeId: 'scope-1', epoch: 0 }, { scopeId: 'scope-2', epoch: 1 }, { scopeId: 'scope-1', epoch: 2 }]) {
      expect(await open(BINDING, sealing)).toEqual({ ok: false, reason: 'sealing_policy_mismatch' });
    }
  });
});

describe('member chain entries', () => {
  it('signs only under the signer key that matches the entry signer', async () => {
    const signer = await p256Pair('sign');
    const other = await p256Pair('sign');
    const entry: UnsignedMemberChainEntryV1 = {
      v: 1, tenantId: 'tenant-1', seq: 1, prev: null, op: 'add', subject: { member: 'x' }, signer: await deriveMemberId(signer.publicJwk),
    };
    const signed = await signMemberChainEntry(entry, signer);
    expect(await verifyMemberChainEntry(signed, signer.publicJwk)).toMatchObject({ ok: true });
    await expectInvalid(signMemberChainEntry(entry, { publicJwk: other.publicJwk, privateKey: signer.privateKey }));
    await expectInvalid(signMemberChainEntry({ ...entry, prev: `sha256:${'0'.repeat(64)}` }, signer));
    await expectInvalid(signMemberChainEntry({ ...entry, subject: { value: 0.5 } }, signer));
  });

  it('refuses a private key that does not pair with the signer public key', async () => {
    const signer = await p256Pair('sign');
    const other = await p256Pair('sign');
    const entry: UnsignedMemberChainEntryV1 = {
      v: 1, tenantId: 'tenant-1', seq: 1, prev: null, op: 'add', subject: { member: 'x' }, signer: await deriveMemberId(signer.publicJwk),
    };
    await expectInvalid(signMemberChainEntry(entry, { publicJwk: signer.publicJwk, privateKey: other.privateKey }));
    await expectInvalid(signMemberChainEntry(entry, { publicJwk: signer.publicJwk, privateKey: (await p256Pair('kem')).privateKey }));
  });

  it('rejects hostile entries without throwing', async () => {
    const signer = await p256Pair('sign');
    for (const entry of [null, 'entry', { v: 1 }, { v: 1, tenantId: 't', seq: 1, prev: null, op: 'grant', subject: {}, signer: 'M'.repeat(43), sig: 'A'.repeat(86) }]) {
      expect(await verifyMemberChainEntry(entry, signer.publicJwk)).toEqual({ ok: false, reason: 'member_chain_entry_invalid' });
    }
  });

  it('refuses a member id for a key that is not on the curve', async () => {
    await expectInvalid(deriveMemberId(OFF_CURVE_JWK));
  });
});

/** A sender, a recipient whose KEM key has `kemEpoch`, and a version 2 package of a fresh scope key between them. */
async function packageParties(kemEpoch: number) {
  const senderSigning = await p256Pair('sign');
  const recipientKem = await p256Pair('kem');
  const recipientId = await deriveMemberId((await p256Pair('sign')).publicJwk);
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const wrap = (key: ScopeKey) => key.wrap(
    { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 },
    { memberId: recipientId, kemPublicJwk: recipientKem.publicJwk, kemEpoch },
    { signingPublicJwk: senderSigning.publicJwk, signingPrivateKey: senderSigning.privateKey },
  );
  const pkg = await wrap(scopeKeyFromBytes(keyBytes));
  const open = (candidate: unknown, openerKemEpoch: number) => openScopeKeyPackage({
    package: candidate,
    expected: { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 },
    recipient: { memberId: recipientId, kemPublicJwk: recipientKem.publicJwk, kemPrivateKey: recipientKem.privateKey, kemEpoch: openerKemEpoch },
    senderSigningPublicJwk: senderSigning.publicJwk,
  });
  return { senderSigning, recipientKem, recipientId, keyBytes, wrap, pkg, open };
}

/** A version 1 package as members sealed it before #654 E5b-2: v1 info, v1 AAD and the v1 signing prefix, and no KEM epoch. */
async function sealV1Package({ senderSigning, recipientKem, recipientId, keyBytes }: Awaited<ReturnType<typeof packageParties>>): Promise<Omit<ScopeKeyPackage, 'v' | 'recipientKemEpoch'> & { v: 1 }> {
  const identity = {
    v: 1 as const,
    tenantId: 'tenant-1',
    scopeId: 'scope-1',
    epoch: 1,
    keyId: await scopeKeyFromBytes(keyBytes).id(),
    recipient: recipientId,
    sender: await deriveMemberId(senderSigning.publicJwk),
  };
  const { enc, ciphertext } = await hpkeSealBase({
    recipientPublicKey: await p256PublicKeyBytes(recipientKem.publicJwk),
    info: utf8('byok-sdk.scope-key.v1'),
    aad: canonicalizeJsonBytes(identity),
    plaintext: keyBytes,
  });
  const unsigned = { ...identity, enc: encodeBase64Url(enc), ciphertext: encodeBase64Url(ciphertext) };
  const signingInput = concat(utf8('byok-scope-key-package-v1\n'), canonicalizeJsonBytes(unsigned));
  return { ...unsigned, sig: await ecdsaSign(senderSigning.publicJwk, senderSigning.privateKey, signingInput) };
}

describe('scope key packages', () => {
  it('round-trips a fresh scope key between fresh members', async () => {
    const senderSigning = await p256Pair('sign');
    const recipientKem = await p256Pair('kem');
    const recipientId = await deriveMemberId((await p256Pair('sign')).publicJwk);
    const scopeKey = ScopeKey.generate();
    const pkg = await scopeKey.wrap(
      { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 },
      { memberId: recipientId, kemPublicJwk: recipientKem.publicJwk, kemEpoch: 1 },
      { signingPublicJwk: senderSigning.publicJwk, signingPrivateKey: senderSigning.privateKey },
    );
    const opened = await openScopeKeyPackage({
      package: pkg,
      expected: { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 },
      recipient: { memberId: recipientId, kemPublicJwk: recipientKem.publicJwk, kemPrivateKey: recipientKem.privateKey, kemEpoch: 1 },
      senderSigningPublicJwk: senderSigning.publicJwk,
    });
    expect(opened.ok && await opened.scopeKey.id()).toBe(await scopeKey.id());
    expect(await openScopeKeyPackage({
      package: { ...pkg, extra: 1 },
      expected: { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 },
      recipient: { memberId: recipientId, kemPublicJwk: recipientKem.publicJwk, kemPrivateKey: recipientKem.privateKey, kemEpoch: 1 },
      senderSigningPublicJwk: senderSigning.publicJwk,
    })).toEqual({ ok: false, reason: 'key_package_invalid' });
  });

  it('seals version 2 packages that name the recipient KEM epoch, signed and bound into the AAD', async () => {
    const { pkg, open } = await packageParties(3);
    expect(pkg.v).toBe(2);
    expect(pkg.recipientKemEpoch).toBe(3);
    expect((await open(pkg, 3)).ok).toBe(true);
    expect(await open(pkg, 2)).toEqual({ ok: false, reason: 'key_package_invalid' });
    // The epoch is under the sender signature: an edited epoch that matches the opener still fails.
    expect(await open({ ...pkg, recipientKemEpoch: 2 }, 2)).toEqual({ ok: false, reason: 'key_package_signature_invalid' });
  });

  it('refuses a signed version 1 package, which names no KEM epoch (#1789)', async () => {
    const parties = await packageParties(1);
    const v1 = await sealV1Package(parties);
    expect(v1.v).toBe(1);
    for (const kemEpoch of [1, 2]) expect(await parties.open(v1, kemEpoch)).toEqual({ ok: false, reason: 'key_package_invalid' });
  });

  it('refuses a package whose KEM epoch field does not match its version', async () => {
    const parties = await packageParties(1);
    const { recipientKemEpoch: _recipientKemEpoch, ...noEpoch } = parties.pkg;
    expect(await parties.open(noEpoch, 1)).toEqual({ ok: false, reason: 'key_package_invalid' });
    expect(await parties.open({ ...parties.pkg, v: 1 }, 1)).toEqual({ ok: false, reason: 'key_package_invalid' });
    expect(await parties.open({ ...(await sealV1Package(parties)), recipientKemEpoch: 1 }, 1)).toEqual({ ok: false, reason: 'key_package_invalid' });
  });

  it('rejects package input that has no v1 meaning before it seals anything', async () => {
    const senderSigning = await p256Pair('sign');
    const recipientKem = await p256Pair('kem');
    const key = ScopeKey.generate();
    const scope = { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 };
    const recipient = { memberId: 'M'.repeat(43), kemPublicJwk: recipientKem.publicJwk, kemEpoch: 1 };
    const sender = { signingPublicJwk: senderSigning.publicJwk, signingPrivateKey: senderSigning.privateKey };
    await expectInvalid(key.wrap({ ...scope, epoch: 0 }, recipient, sender));
    await expectInvalid(key.wrap({ ...scope, tenantId: '' }, recipient, sender));
    await expectInvalid(key.wrap(scope, { ...recipient, memberId: 'short' }, sender));
    await expectInvalid(key.wrap(scope, { ...recipient, kemPublicJwk: OFF_CURVE_JWK }, sender));
    await expectInvalid(key.wrap(scope, { ...recipient, kemEpoch: 0 }, sender));
  });

  it('refuses a signing private key that does not pair with the sender public key', async () => {
    const senderSigning = await p256Pair('sign');
    const recipientKem = await p256Pair('kem');
    const key = ScopeKey.generate();
    const scope = { tenantId: 'tenant-1', scopeId: 'scope-1', epoch: 1 };
    const recipient = { memberId: 'M'.repeat(43), kemPublicJwk: recipientKem.publicJwk, kemEpoch: 1 };
    const otherPrivateKey = (await p256Pair('sign')).privateKey;
    await expectInvalid(key.wrap(scope, recipient, { signingPublicJwk: senderSigning.publicJwk, signingPrivateKey: otherPrivateKey }));
    await expectInvalid(key.wrap(scope, recipient, { signingPublicJwk: senderSigning.publicJwk, signingPrivateKey: recipientKem.privateKey }));
  });
});

describe('scope key custody', () => {
  it('prints nothing, and a copy outlives the wipe of its original', async () => {
    const key = scopeKeyFromBytes(new Uint8Array(32).fill(7));
    const id = await key.id();
    expect(JSON.stringify(key)).toBe('{}');
    expect(inspect(key, { showHidden: true })).not.toContain('Uint8Array');
    const copy = key.copy();
    key.wipe();
    await expectInvalid(key.id());
    expect(() => key.copy()).toThrow(expect.objectContaining({ code: 'sealed_secret_invalid' }));
    // A wiped key must not seal: a key of zeros is known to everybody.
    await expectInvalid(sealParts(sealInput({ scopeKey: key })));
    expect(await copy.id()).toBe(id);
  });

  it('refuses the result of a call that a wipe overtakes', async () => {
    for (const call of [
      (key: ScopeKey) => key.id(),
      (key: ScopeKey) => deriveSealedContentKey(key, new Uint8Array(32)),
      (key: ScopeKey) => sealParts(sealInput({ scopeKey: key })),
    ]) {
      const key = ScopeKey.generate();
      const running = call(key);
      key.wipe();
      await expectInvalid(running);
    }
  });

  it('never wraps a key of zeros, whenever the wipe comes', async () => {
    const { wrap, open } = await packageParties(1);
    const outcomes = await Promise.all(Array.from({ length: 60 }, async (_, turns) => {
      const key = ScopeKey.generate();
      const id = await key.id();
      const running = wrap(key).then((pkg) => ({ pkg }), (error: unknown) => ({ error }));
      for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      key.wipe();
      const outcome = await running;
      if ('error' in outcome) return (outcome.error as ByokCoreError).code;
      const opened = await open(outcome.pkg, 1);
      return opened.ok && await opened.scopeKey.id() === id;
    }));
    expect(outcomes[0]).toBe('sealed_secret_invalid');
    expect(outcomes.filter((outcome) => outcome !== true && outcome !== 'sealed_secret_invalid')).toEqual([]);
  });

  it('copies the bytes of a Node Buffer', async () => {
    const key = scopeKeyFromBytes(Buffer.alloc(32, 7));
    const id = await key.id();
    const copy = key.copy();
    key.wipe();
    expect(await copy.id()).toBe(id);
  });
});
