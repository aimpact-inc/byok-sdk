/** Member signing keys for tests in any package that seal or open contents. */
import { readFileSync } from 'node:fs';

import { hpkeSealBase } from '@byok-sdk/wire/crypto';
import { Opener, type ScopeKey, type ScopeKeyPackage, Sealer, type SealerParts, deriveMemberId, openScopeKeyPackage } from '@byok-sdk/wire/sealed-payload';

import { canonicalizeJsonBytes } from '../../attestation';
import { contentParts } from './content-parts';

export type { ContentParts } from './content-parts';
export const { sealParts, openParts } = contentParts<ScopeKey>({ Sealer, Opener });

export type SealSigner = SealerParts['sender'];

/** A fresh member signing key. */
export async function sealSigner(): Promise<SealSigner> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { signingPublicJwk: { kty: 'EC', crv: 'P-256', x: x!, y: y! }, signingPrivateKey: pair.privateKey };
}

const members = (JSON.parse(readFileSync(new URL('../golden/sealed-payload-v1.json', import.meta.url), 'utf8')) as {
  members: { memberId: string; signing: { x: string; y: string } }[];
}).members;

/** The signing key of a golden member: `client` and `device` signed the version 2 lines of the wire corpus. */
export function goldenSigningKey(memberId: unknown): SealSigner['signingPublicJwk'] | undefined {
  const found = members.find((member) => member.memberId === memberId);
  return found && { kty: 'EC', crv: 'P-256', x: found.signing.x, y: found.signing.y };
}

/** The key of the version 2 lines of the wire corpus. */
const CORPUS_KEY = Uint8Array.from({ length: 32 }, (_, index) => index + 1);

/**
 * The scope key of the wire corpus. The SDK takes no key bytes from a caller,
 * so this opens a key package of them, made here without the SDK's `wrap`.
 */
export async function corpusScopeKey(): Promise<ScopeKey> {
  const sender = await sealSigner();
  const senderId = await deriveMemberId(sender.signingPublicJwk);
  const kem = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const { x, y } = await crypto.subtle.exportKey('jwk', kem.publicKey);
  const hmacKey = await crypto.subtle.importKey('raw', CORPUS_KEY, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const keyId = Buffer.from(await crypto.subtle.sign('HMAC', hmacKey, Buffer.from('byok-scope-key-id-v1'))).subarray(0, 16).toString('base64url');
  const expected = { tenantId: 'tenant', scopeId: 'scope', epoch: 1 };
  const identity = { v: 2 as const, ...expected, keyId, recipient: senderId, sender: senderId, recipientKemEpoch: 1 };
  const { enc, ciphertext } = await hpkeSealBase({
    recipientPublicKey: new Uint8Array(await crypto.subtle.exportKey('raw', kem.publicKey)),
    info: Buffer.from('byok-sdk.scope-key.v2'),
    aad: canonicalizeJsonBytes(identity),
    plaintext: CORPUS_KEY,
  });
  const unsigned = { ...identity, enc: Buffer.from(enc).toString('base64url'), ciphertext: Buffer.from(ciphertext).toString('base64url') };
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, sender.signingPrivateKey as Parameters<typeof crypto.subtle.sign>[1],
    Buffer.concat([Buffer.from('byok-scope-key-package-v2\n'), canonicalizeJsonBytes(unsigned)]));
  const opened = await openScopeKeyPackage({
    package: { ...unsigned, sig: Buffer.from(signature).toString('base64url') } satisfies ScopeKeyPackage,
    expected,
    recipient: { memberId: senderId, kemPublicJwk: { kty: 'EC', crv: 'P-256', x: x!, y: y! }, kemPrivateKey: kem.privateKey, kemEpoch: 1 },
    senderSigningPublicJwk: sender.signingPublicJwk,
  });
  if (!opened.ok) throw new Error(`the corpus scope key does not open: ${opened.reason}`);
  return opened.scopeKey;
}
