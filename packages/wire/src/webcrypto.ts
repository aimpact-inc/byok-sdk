/**
 * Single WebCrypto adapter and portable primitives for `@byok-sdk/core/crypto`.
 *
 * Every runtime (`globalThis.crypto.subtle` in Node >=24.22.3, Cloudflare
 * Workers, Bun, and browsers) satisfies the structural types declared here
 * without pulling in the DOM lib, Node types, `node:crypto`, `Buffer`, or
 * `zod`. Keeping the adapter internal here and re-exporting only typed
 * operations from `crypto.ts` guarantees one WebCrypto boundary across the
 * workspace.
 */
import { ByokCoreError } from '@byok-sdk/kernel';

/**
 * A WebCrypto `CryptoKey`, declared structurally so core's published types
 * need neither the DOM lib nor Node's types. Every runtime's native
 * `CryptoKey` satisfies it.
 */
export interface WebCryptoKey {
  readonly type: string;
  readonly extractable: boolean;
  readonly algorithm: object;
  readonly usages: readonly string[];
}

/** Strict EC P-256 public JWK (uncompressed coordinates, base64url). */
export interface P256PublicJwk {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly x: string;
  readonly y: string;
}

/** Strict EC P-256 private JWK (public coordinates plus private scalar `d`). */
export interface P256PrivateJwk extends P256PublicJwk {
  readonly d: string;
}

/** Generated Ed25519 keypair: RFC 8037 JWK `x` public key plus WebCrypto private key. */
export interface Ed25519KeyPair {
  readonly publicKeyBase64Url: string;
  readonly privateKey: WebCryptoKey;
}

/** P-256 keypair (ECDSA or ECDH): public JWK plus non-extractable WebCrypto private key. */
export interface P256KeyPair {
  readonly publicJwk: P256PublicJwk;
  readonly privateKey: WebCryptoKey;
}

type Bytes = Uint8Array<ArrayBuffer>;

interface SubtleCryptoSurface {
  importKey(format: 'raw' | 'jwk' | 'pkcs8', keyData: object, algorithm: object, extractable: boolean, usages: string[]): Promise<WebCryptoKey>;
  exportKey(format: 'raw' | 'pkcs8', key: WebCryptoKey): Promise<ArrayBuffer>;
  exportKey(format: 'jwk', key: WebCryptoKey): Promise<Readonly<Record<string, unknown>>>;
  generateKey(algorithm: object, extractable: boolean, usages: string[]): Promise<{ publicKey: WebCryptoKey; privateKey: WebCryptoKey }>;
  deriveBits(algorithm: object, baseKey: WebCryptoKey, length: number): Promise<ArrayBuffer>;
  sign(algorithm: string | object, key: WebCryptoKey, data: Bytes): Promise<ArrayBuffer>;
  verify(algorithm: string | object, key: WebCryptoKey, signature: Bytes, data: Bytes): Promise<boolean>;
  encrypt(algorithm: object, key: WebCryptoKey, data: Bytes): Promise<ArrayBuffer>;
  decrypt(algorithm: object, key: WebCryptoKey, data: Bytes): Promise<ArrayBuffer>;
  digest(algorithm: string, data: Bytes): Promise<ArrayBuffer>;
}

interface RandomValuesSurface {
  getRandomValues<T extends Uint8Array>(array: T): T;
}

const ED25519 = { name: 'Ed25519' } as const;
const ECDSA_P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ECDSA_SHA256 = { name: 'ECDSA', hash: 'SHA-256' } as const;
const ECDH_P256 = { name: 'ECDH', namedCurve: 'P-256' } as const;
const HMAC_SHA256 = { name: 'HMAC', hash: 'SHA-256' } as const;

const ED25519_PUBLIC_KEY_LENGTH = 43;
const ED25519_SIGNATURE_BYTES = 64;
const ECDSA_P256_SIGNATURE_BYTES = 64;
const AES_GCM_TAG_BITS = 128;
const HKDF_SHA256_MAX_BYTES = 255 * 32;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSubtleCryptoSurface(value: unknown): value is SubtleCryptoSurface {
  return isRecord(value)
    && typeof value['importKey'] === 'function'
    && typeof value['exportKey'] === 'function'
    && typeof value['generateKey'] === 'function'
    && typeof value['deriveBits'] === 'function'
    && typeof value['sign'] === 'function'
    && typeof value['verify'] === 'function'
    && typeof value['encrypt'] === 'function'
    && typeof value['decrypt'] === 'function'
    && typeof value['digest'] === 'function';
}

function isRandomValuesSurface(value: unknown): value is RandomValuesSurface {
  return isRecord(value) && typeof value['getRandomValues'] === 'function';
}

function subtle(): SubtleCryptoSurface {
  const value: unknown = globalThis.crypto?.subtle;
  if (!isSubtleCryptoSurface(value)) {
    throw new ByokCoreError('webcrypto_unavailable', 'WebCrypto subtle is unavailable in this runtime');
  }
  return value;
}

/** Copies into a plain `ArrayBuffer`-backed view (`SharedArrayBuffer` views are rejected by WebCrypto). */
function copy(bytes: Uint8Array): Bytes {
  return new Uint8Array(bytes) as Bytes;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

function assertP256PublicJwk(jwk: Readonly<Record<string, unknown>>): P256PublicJwk {
  if (jwk['kty'] !== 'EC' || jwk['crv'] !== 'P-256' || typeof jwk['x'] !== 'string' || typeof jwk['y'] !== 'string') {
    throw new ByokCoreError('sealed_secret_invalid', 'WebCrypto did not return a P-256 public JWK');
  }
  return { kty: 'EC', crv: 'P-256', x: jwk['x'], y: jwk['y'] };
}

function assertP256PrivateJwk(jwk: Readonly<Record<string, unknown>>): P256PrivateJwk {
  const pub = assertP256PublicJwk(jwk);
  if (typeof jwk['d'] !== 'string') {
    throw new ByokCoreError('sealed_secret_invalid', 'WebCrypto did not return a P-256 private JWK');
  }
  return { ...pub, d: jwk['d'] };
}

/** Fresh CSPRNG bytes from `globalThis.crypto`, failing closed when absent. */
export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const source: unknown = globalThis.crypto;
  if (!isRandomValuesSurface(source)) {
    throw new ByokCoreError('webcrypto_unavailable', 'WebCrypto getRandomValues is unavailable in this runtime');
  }
  return source.getRandomValues(new Uint8Array(length)) as Bytes;
}

/** SHA-256 digest via WebCrypto. */
export async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().digest('SHA-256', copy(bytes))) as Bytes;
}

/** HMAC-SHA-256 tag over `data`. */
export async function hmacSha256Sign(key: Uint8Array, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const s = subtle();
  const hmacKey = await s.importKey('raw', copy(key), HMAC_SHA256, false, ['sign']);
  return new Uint8Array(await s.sign('HMAC', hmacKey, copy(data))) as Bytes;
}

/** Constant-time HMAC-SHA-256 verification via WebCrypto. */
export async function hmacSha256Verify(key: Uint8Array, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  const s = subtle();
  const hmacKey = await s.importKey('raw', copy(key), HMAC_SHA256, false, ['verify']);
  return s.verify('HMAC', hmacKey, copy(signature), copy(data));
}

/** @internal RFC 5869 HKDF-SHA-256 key derivation via WebCrypto. */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(length) || length < 0 || length > HKDF_SHA256_MAX_BYTES) {
    throw new ByokCoreError('sealed_secret_invalid', 'HKDF output length exceeds its limit');
  }
  const s = subtle();
  const key = await s.importKey('raw', copy(ikm), { name: 'HKDF' }, false, ['deriveBits']);
  const bits = await s.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: copy(salt), info: copy(info) }, key, length * 8);
  return new Uint8Array(bits) as Bytes;
}

/** @internal AES-GCM encryption with a fixed 128-bit authentication tag and caller-supplied nonce. */
export async function aesGcmEncrypt(input: {
  readonly key: Uint8Array;
  readonly nonce: Uint8Array;
  readonly aad: Uint8Array;
  readonly plaintext: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  const s = subtle();
  const cryptoKey = await s.importKey('raw', copy(input.key), { name: 'AES-GCM' }, false, ['encrypt']);
  const out = await s.encrypt(
    { name: 'AES-GCM', iv: copy(input.nonce), additionalData: copy(input.aad), tagLength: AES_GCM_TAG_BITS },
    cryptoKey,
    copy(input.plaintext),
  );
  return new Uint8Array(out) as Bytes;
}

/** @internal AES-GCM decryption with a fixed 128-bit authentication tag and caller-supplied nonce. */
export async function aesGcmDecrypt(input: {
  readonly key: Uint8Array;
  readonly nonce: Uint8Array;
  readonly aad: Uint8Array;
  readonly ciphertext: Uint8Array;
}): Promise<Uint8Array<ArrayBuffer>> {
  const s = subtle();
  const cryptoKey = await s.importKey('raw', copy(input.key), { name: 'AES-GCM' }, false, ['decrypt']);
  const out = await s.decrypt(
    { name: 'AES-GCM', iv: copy(input.nonce), additionalData: copy(input.aad), tagLength: AES_GCM_TAG_BITS },
    cryptoKey,
    copy(input.ciphertext),
  );
  return new Uint8Array(out) as Bytes;
}

/**
 * Generate a fresh Ed25519 keypair. Defaults to a non-extractable private key;
 * pass `{ extractable: true }` only when the caller immediately persists PKCS8
 * bytes into OS credential custody.
 */
export async function generateEd25519KeyPair(options?: { readonly extractable?: boolean }): Promise<Ed25519KeyPair> {
  const s = subtle();
  const generated = await s.generateKey(ED25519, options?.extractable ?? false, ['sign', 'verify']);
  const jwk = await s.exportKey('jwk', generated.publicKey);
  const x = jwk['x'];
  if (typeof x !== 'string' || x.length !== ED25519_PUBLIC_KEY_LENGTH) {
    throw new ByokCoreError('sealed_secret_invalid', 'WebCrypto did not return a 32-byte Ed25519 public JWK');
  }
  return { publicKeyBase64Url: x, privateKey: generated.privateKey };
}

/** Sign `data` with an Ed25519 private key, returning the raw 64-byte signature. */
export async function signEd25519(privateKey: WebCryptoKey, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().sign(ED25519, privateKey, copy(data))) as Bytes;
}

/** Verify a raw 64-byte Ed25519 signature against an RFC 8037 base64url `x` public key. */
export async function verifyEd25519(
  publicKeyBase64Url: string,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const s = subtle();
  if (signature.byteLength !== ED25519_SIGNATURE_BYTES) return false;
  try {
    const key = await s.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: publicKeyBase64Url }, ED25519, false, ['verify']);
    return await s.verify(ED25519, key, copy(signature), copy(data));
  } catch {
    return false;
  }
}

/** Export an extractable Ed25519 private key as PKCS8 DER bytes. */
export async function exportEd25519PrivateKeyPkcs8(privateKey: WebCryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().exportKey('pkcs8', privateKey)) as Bytes;
}

/** Import PKCS8 DER bytes as an Ed25519 signing key (non-extractable by default). */
export async function importEd25519PrivateKeyPkcs8(
  pkcs8: Uint8Array,
  options?: { readonly extractable?: boolean },
): Promise<WebCryptoKey> {
  return subtle().importKey('pkcs8', copy(pkcs8), ED25519, options?.extractable ?? false, ['sign']);
}

/** Derive the RFC 8037 base64url `x` public key of an Ed25519 PKCS8 DER private key. */
export async function deriveEd25519PublicKeyFromPkcs8(pkcs8: Uint8Array): Promise<string> {
  const s = subtle();
  const privateKey = await s.importKey('pkcs8', copy(pkcs8), ED25519, true, ['sign']);
  const jwk = await s.exportKey('jwk', privateKey);
  const x = jwk['x'];
  if (typeof x !== 'string' || x.length !== ED25519_PUBLIC_KEY_LENGTH) {
    throw new ByokCoreError('sealed_secret_invalid', 'Ed25519 PKCS8 key did not export a 32-byte public JWK');
  }
  return x;
}

/** Generate a non-extractable ECDSA P-256 keypair and its public JWK. */
export async function generateEcdsaP256KeyPair(): Promise<P256KeyPair> {
  const s = subtle();
  const generated = await s.generateKey(ECDSA_P256, false, ['sign', 'verify']);
  return { publicJwk: assertP256PublicJwk(await s.exportKey('jwk', generated.publicKey)), privateKey: generated.privateKey };
}

/** Generate an ECDSA P-256 keypair and export its strict private JWK for OS custody storage. */
export async function generateEcdsaP256PrivateJwk(): Promise<P256PrivateJwk> {
  const s = subtle();
  const generated = await s.generateKey(ECDSA_P256, true, ['sign', 'verify']);
  return assertP256PrivateJwk(await s.exportKey('jwk', generated.privateKey));
}

/** @internal Import and on-curve-check a P-256 public JWK for ECDSA verification. */
export async function importEcdsaP256PublicKey(publicJwk: P256PublicJwk): Promise<WebCryptoKey> {
  const s = subtle();
  try {
    return await s.importKey('jwk', { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y }, ECDSA_P256, true, ['verify']);
  } catch (cause) {
    throw new ByokCoreError('sealed_secret_invalid', 'P-256 public key is not a valid curve point', { cause });
  }
}

/**
 * Import an ECDSA P-256 private JWK non-extractably and prove its scalar pairs
 * with its stored public point via a sign/verify probe before returning it.
 */
export async function importEcdsaP256PrivateKeyJwk(jwk: P256PrivateJwk): Promise<P256KeyPair> {
  const s = subtle();
  const publicJwk: P256PublicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  const probe = randomBytes(32);
  try {
    const privateKey = await s.importKey('jwk', { ...publicJwk, d: jwk.d, ext: false }, ECDSA_P256, false, ['sign']);
    const publicKey = await s.importKey('jwk', publicJwk, ECDSA_P256, true, ['verify']);
    const signature = new Uint8Array(await s.sign(ECDSA_SHA256, privateKey, probe)) as Bytes;
    if (!(await s.verify(ECDSA_SHA256, publicKey, signature, probe))) {
      throw new ByokCoreError('sealed_secret_invalid', 'ECDSA P-256 private scalar does not match its public point');
    }
    return { publicJwk, privateKey };
  } catch (cause) {
    if (cause instanceof ByokCoreError) throw cause;
    throw new ByokCoreError('sealed_secret_invalid', 'ECDSA P-256 private JWK is invalid', { cause });
  }
}

/** Sign `data` with an ECDSA P-256 private key (SHA-256, raw 64-byte IEEE P1363 `r || s`). */
export async function signEcdsaP256(privateKey: WebCryptoKey, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().sign(ECDSA_SHA256, privateKey, copy(data))) as Bytes;
}

/** Verify a raw 64-byte IEEE P1363 ECDSA P-256 / SHA-256 signature under `publicJwk`. */
export async function verifyEcdsaP256(
  publicJwk: P256PublicJwk,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (signature.byteLength !== ECDSA_P256_SIGNATURE_BYTES) return false;
  const key = await importEcdsaP256PublicKey(publicJwk);
  return subtle().verify(ECDSA_SHA256, key, copy(signature), copy(data));
}

/** Generate a non-extractable ECDH P-256 keypair and its public JWK. */
export async function generateEcdhP256KeyPair(): Promise<P256KeyPair> {
  const s = subtle();
  const generated = await s.generateKey(ECDH_P256, false, ['deriveBits']);
  return { publicJwk: assertP256PublicJwk(await s.exportKey('jwk', generated.publicKey)), privateKey: generated.privateKey };
}

/** Generate an ECDH P-256 keypair and export its strict private JWK for OS custody storage. */
export async function generateEcdhP256PrivateJwk(): Promise<P256PrivateJwk> {
  const s = subtle();
  const generated = await s.generateKey(ECDH_P256, true, ['deriveBits']);
  return assertP256PrivateJwk(await s.exportKey('jwk', generated.privateKey));
}

/**
 * Import an ECDH P-256 private JWK non-extractably and prove its scalar pairs
 * with its stored public point via an ephemeral ECDH round trip before returning it.
 */
export async function importEcdhP256PrivateKeyJwk(jwk: P256PrivateJwk): Promise<P256KeyPair> {
  const s = subtle();
  const publicJwk: P256PublicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  try {
    const privateKey = await s.importKey('jwk', { ...publicJwk, d: jwk.d, ext: false }, ECDH_P256, false, ['deriveBits']);
    const publicKey = await s.importKey('jwk', publicJwk, ECDH_P256, true, []);
    const probe = await s.generateKey(ECDH_P256, false, ['deriveBits']);
    const viaKey = await s.deriveBits({ name: 'ECDH', public: probe.publicKey }, privateKey, 256);
    const viaProbe = await s.deriveBits({ name: 'ECDH', public: publicKey }, probe.privateKey, 256);
    if (!constantTimeEqual(new Uint8Array(viaKey), new Uint8Array(viaProbe))) {
      throw new ByokCoreError('sealed_secret_invalid', 'ECDH P-256 private scalar does not match its public point');
    }
    return { publicJwk, privateKey };
  } catch (cause) {
    if (cause instanceof ByokCoreError) throw cause;
    throw new ByokCoreError('sealed_secret_invalid', 'ECDH P-256 private JWK is invalid', { cause });
  }
}

/** @internal Import an uncompressed 65-byte SEC1 P-256 public key for HPKE ECDH. */
export async function importEcdhP256PublicKeyRaw(raw: Uint8Array): Promise<WebCryptoKey> {
  return subtle().importKey('raw', copy(raw), ECDH_P256, true, []);
}

/** @internal Generate an ephemeral ECDH P-256 keypair with raw 65-byte public key for HPKE. */
export async function generateEcdhP256EphemeralRaw(): Promise<{ privateKey: WebCryptoKey; publicKey: Uint8Array<ArrayBuffer> }> {
  const s = subtle();
  const generated = await s.generateKey(ECDH_P256, true, ['deriveBits']);
  return {
    privateKey: generated.privateKey,
    publicKey: new Uint8Array(await s.exportKey('raw', generated.publicKey)) as Bytes,
  };
}

/** @internal Derive 32 shared ECDH P-256 bytes for HPKE. */
export async function deriveEcdhP256Bits(privateKey: WebCryptoKey, publicKey: WebCryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256)) as Bytes;
}
