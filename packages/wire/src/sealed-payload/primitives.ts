/**
 * Byte helpers shared by the sealed-payload modules (#654 E1a).
 *
 * Every function is WebCrypto-only and `node:`-free, so a browser, Workers,
 * Node and Bun run the same code. The subpath `@byok-sdk/core/sealed-payload`
 * exports the sealed-payload interface, but not these helpers. The package
 * root exports none of the sealed-payload modules.
 *
 * Caller input errors throw `sealed_secret_invalid`, the code `hpke.ts`
 * already raises for bad HPKE input. Receiver checks never throw for hostile
 * bytes; they return a typed failure.
 */
import { z } from 'zod';

import { ByokCoreError } from '@byok-sdk/kernel';
import {
  SealingPublicJwkSchema,
  decodeBase64Url,
  encodeBase64Url,
  sealingPublicKeyBytes,
  type SealingPublicJwk,
} from '../sealed-provider-secret.js';
import {
  hkdfSha256 as hkdfSha256Raw,
  hmacSha256Sign,
  importEcdsaP256PublicKey,
  randomBytes,
  sha256,
  signEcdsaP256,
  verifyEcdsaP256,
  type WebCryptoKey,
} from '../webcrypto.js';

export type Bytes = Uint8Array<ArrayBuffer>;

/**
 * The strict EC P-256 public JWK core already uses for sealing keys. Member
 * signing keys and member KEM keys use the same shape.
 */
export type P256PublicJwk = SealingPublicJwk;
export const P256PublicJwkSchema = SealingPublicJwkSchema;

/** Raw P1363 (`r || s`) ECDSA P-256 signature length. */
const ECDSA_P256_SIGNATURE_BYTES = 64;

export function invalidInput(message: string): ByokCoreError {
  return new ByokCoreError('sealed_secret_invalid', message);
}

export function utf8(value: string): Bytes {
  return new TextEncoder().encode(value) as Bytes;
}

export function copy(bytes: Uint8Array): Bytes {
  return new Uint8Array(bytes) as Bytes;
}

export function concat(...parts: readonly Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out as Bytes;
}

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export { decodeBase64Url, encodeBase64Url, randomBytes, sha256 };

export async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Bytes> {
  return hmacSha256Sign(key, data);
}

/** RFC 5869 HKDF-SHA-256 through WebCrypto's own HKDF. */
export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: string, length: number): Promise<Bytes> {
  return hkdfSha256Raw(ikm, salt, utf8(info), length);
}

/** A zod string that must be canonical unpadded base64url of exactly `bytes` bytes. */
export function base64UrlBytes(bytes: number) {
  return z.string().refine((value) => {
    try {
      return decodeBase64Url(value, 'field').byteLength === bytes;
    } catch {
      return false;
    }
  }, `must be canonical unpadded base64url of ${bytes} bytes`);
}

/** Uncompressed SEC1 bytes of a strict P-256 public JWK, checked to be a point on the curve. */
export async function p256PublicKeyBytes(publicJwk: P256PublicJwk): Promise<Bytes> {
  const raw = sealingPublicKeyBytes(publicJwk);
  await importEcdsaP256PublicKey(P256PublicJwkSchema.parse(publicJwk));
  return raw;
}

/**
 * ECDSA P-256 / SHA-256 signature over `data`, as base64url of the 64-byte
 * P1363 form. The signature must verify under `publicJwk`, so a private key
 * that does not pair with the caller's public key throws
 * `sealed_secret_invalid` and signs nothing under another key's id.
 */
export async function ecdsaSign(publicJwk: P256PublicJwk, privateKey: WebCryptoKey, data: Uint8Array): Promise<string> {
  let signature: string;
  try {
    signature = encodeBase64Url(await signEcdsaP256(privateKey, data));
  } catch (cause) {
    throw new ByokCoreError('sealed_secret_invalid', 'Signing key is not an ECDSA P-256 private key', { cause });
  }
  if (!(await ecdsaVerify(publicJwk, signature, data))) {
    throw invalidInput('Signing private key does not pair with the signing public key');
  }
  return signature;
}

/** True only for a canonical 64-byte P1363 signature that verifies under `publicJwk`. */
export async function ecdsaVerify(publicJwk: P256PublicJwk, signature: string, data: Uint8Array): Promise<boolean> {
  let signatureBytes: Bytes;
  try {
    signatureBytes = decodeBase64Url(signature, 'sig');
  } catch {
    return false;
  }
  if (signatureBytes.byteLength !== ECDSA_P256_SIGNATURE_BYTES) return false;
  return verifyEcdsaP256(P256PublicJwkSchema.parse(publicJwk), signatureBytes, data);
}
