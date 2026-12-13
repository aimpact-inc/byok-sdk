import {
  HPKE_P256_PUBLIC_KEY_BYTES,
  generateEcdhP256PrivateJwk,
  generateEcdsaP256PrivateJwk,
  importEcdhP256PrivateKeyJwk,
  importEcdsaP256PrivateKeyJwk,
  sha256,
  signEcdsaP256,
  verifyEcdsaP256,
  type P256PrivateJwk,
  type P256PublicJwk,
  type WebCryptoKey,
} from '../crypto.js';
import { importP256PublicKey } from '../hpke.js';
import { importEcdsaP256PublicKey } from '../webcrypto.js';
import {
  assertExactKeys,
  concatBytes,
  constantTimeEqual,
  copyBytes,
  decodeBase64Url,
  encodeBase64Url,
  isPlainObject,
  utf8,
  type Bytes,
} from './codec.js';
import { DirectChannelError } from './errors.js';

export const DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES = HPKE_P256_PUBLIC_KEY_BYTES;
export const DIRECT_CHANNEL_ID_BYTES = 32;
export const DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES = 64;

const HOST_KEY_ID_DOMAIN = 'byok-direct-host-key-id-v1\n';

export interface HostStaticKeyRecord {
  readonly v: 1;
  readonly signingJwk: P256PrivateJwk;
  readonly kemJwk: P256PrivateJwk;
}

export interface HostStaticKeys {
  readonly hostKeyId: string;
  readonly hostKeyIdBytes: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly signingPublicJwk: P256PublicJwk;
  readonly signingPrivateKey: WebCryptoKey;
  readonly kemPublicKey: Uint8Array;
  readonly kemPublicJwk: P256PublicJwk;
  readonly kemPrivateKey: WebCryptoKey;
}

export interface PhoneIdentityKeyRecord {
  readonly v: 1;
  readonly signingJwk: P256PrivateJwk;
}

export interface PhoneIdentityKeys {
  readonly phoneId: string;
  readonly phoneIdBytes: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly signingPublicJwk: P256PublicJwk;
  readonly signingPrivateKey: WebCryptoKey;
}

function rawToPublicJwkUnchecked(raw: Uint8Array): P256PublicJwk {
  return {
    kty: 'EC',
    crv: 'P-256',
    x: encodeBase64Url(raw.subarray(1, 33)),
    y: encodeBase64Url(raw.subarray(33, 65)),
  };
}

function publicJwkToRawUnchecked(jwk: P256PublicJwk): Bytes {
  const x = decodeBase64Url(jwk.x, 'jwk.x', 32);
  const y = decodeBase64Url(jwk.y, 'jwk.y', 32);
  const out = new Uint8Array(DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  out[0] = 0x04;
  out.set(x, 1);
  out.set(y, 33);
  return out as Bytes;
}

function parsePrivateJwk(raw: unknown, label: string): P256PrivateJwk {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('invalid_input', `${label} must be a P-256 private JWK object`);
  }
  assertExactKeys(raw, ['kty', 'crv', 'x', 'y', 'd'], label);
  if (raw['kty'] !== 'EC' || raw['crv'] !== 'P-256') {
    throw new DirectChannelError('invalid_input', `${label} must use kty=EC and crv=P-256`);
  }
  decodeBase64Url(raw['x'], `${label}.x`, 32);
  decodeBase64Url(raw['y'], `${label}.y`, 32);
  decodeBase64Url(raw['d'], `${label}.d`, 32);
  return {
    kty: 'EC',
    crv: 'P-256',
    x: raw['x'] as string,
    y: raw['y'] as string,
    d: raw['d'] as string,
  };
}

/**
 * Validates that `publicKey` is a 65-byte uncompressed SEC1 P-256 point (`0x04 || x || y`)
 * on the curve (rejecting compressed, hybrid, `(0,0)`, infinity, and off-curve points).
 * Returns an isolated copy of the validated bytes.
 */
export async function validateP256PublicKey(publicKey: Uint8Array): Promise<Bytes> {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES || publicKey[0] !== 0x04) {
    throw new DirectChannelError('invalid_public_key', 'Expected a 65-byte uncompressed P-256 public key');
  }
  const point = copyBytes(publicKey);
  try {
    await importP256PublicKey(point);
    await importEcdsaP256PublicKey(rawToPublicJwkUnchecked(point));
  } catch (cause) {
    throw new DirectChannelError('invalid_public_key', 'P-256 public key is not a valid curve point', { cause });
  }
  return point;
}

/** Converts a validated strict P-256 public JWK into its 65-byte uncompressed SEC1 encoding. */
export async function p256PublicJwkToBytes(jwk: P256PublicJwk): Promise<Uint8Array> {
  if (!isPlainObject(jwk)) {
    throw new DirectChannelError('invalid_public_key', 'P-256 public JWK must be a plain object');
  }
  assertExactKeys(jwk, ['kty', 'crv', 'x', 'y'], 'P256PublicJwk');
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') {
    throw new DirectChannelError('invalid_public_key', 'P-256 public JWK must use kty=EC and crv=P-256');
  }
  const raw = publicJwkToRawUnchecked(jwk);
  return validateP256PublicKey(raw);
}

/** Validates a 65-byte uncompressed P-256 public key and returns its strict P-256 public JWK. */
export async function p256BytesToPublicJwk(publicKey: Uint8Array): Promise<P256PublicJwk> {
  const validated = await validateP256PublicKey(publicKey);
  return rawToPublicJwkUnchecked(validated);
}

/**
 * ADR-0079 phone identity is SHA-256 of the validated signing public key
 * in uncompressed SEC1 form. The result is the full 32-byte digest.
 */
export async function derivePhoneIdBytes(phoneSigningPublicKey: Uint8Array): Promise<Uint8Array> {
  const point = await validateP256PublicKey(phoneSigningPublicKey);
  return sha256(point);
}

/** Canonical unpadded base64url (43-char) phone identity derived from `derivePhoneIdBytes`. */
export async function derivePhoneId(phoneSigningPublicKey: Uint8Array): Promise<string> {
  return encodeBase64Url(await derivePhoneIdBytes(phoneSigningPublicKey));
}

/** Derives the 32-byte Host key identifier binding both static P-256 signing and KEM keys. */
export async function deriveHostKeyIdBytes(
  hostSignPublicKey: Uint8Array,
  hostKemPublicKey: Uint8Array,
): Promise<Uint8Array> {
  const signPoint = await validateP256PublicKey(hostSignPublicKey);
  const kemPoint = await validateP256PublicKey(hostKemPublicKey);
  if (constantTimeEqual(signPoint, kemPoint)) {
    throw new DirectChannelError('invalid_public_key', 'Host signing and KEM public keys must be distinct');
  }
  return sha256(concatBytes(utf8(HOST_KEY_ID_DOMAIN), signPoint, kemPoint));
}

/** Canonical unpadded base64url (43-char) Host key identifier derived from `deriveHostKeyIdBytes`. */
export async function deriveHostKeyId(
  hostSignPublicKey: Uint8Array,
  hostKemPublicKey: Uint8Array,
): Promise<string> {
  return encodeBase64Url(await deriveHostKeyIdBytes(hostSignPublicKey, hostKemPublicKey));
}

/** Generates a fresh Host static keypair record (ECDSA P-256 signing + ECDH P-256 KEM) for OS secret custody. */
export async function generateHostStaticKeyRecord(): Promise<HostStaticKeyRecord> {
  const signingJwk = await generateEcdsaP256PrivateJwk();
  const kemJwk = await generateEcdhP256PrivateJwk();
  return { v: 1, signingJwk, kemJwk };
}

/** Imports and proves a `HostStaticKeyRecord` non-extractably, deriving `hostKeyId` and raw public keys. */
export async function openHostStaticKeys(record: unknown): Promise<HostStaticKeys> {
  if (!isPlainObject(record)) {
    throw new DirectChannelError('invalid_input', 'HostStaticKeyRecord must be a plain object');
  }
  assertExactKeys(record, ['v', 'signingJwk', 'kemJwk'], 'HostStaticKeyRecord');
  if (record['v'] !== 1) {
    throw new DirectChannelError('invalid_input', 'HostStaticKeyRecord version must be 1');
  }
  const signingJwk = parsePrivateJwk(record['signingJwk'], 'signingJwk');
  const kemJwk = parsePrivateJwk(record['kemJwk'], 'kemJwk');
  try {
    const signing = await importEcdsaP256PrivateKeyJwk(signingJwk);
    const kem = await importEcdhP256PrivateKeyJwk(kemJwk);
    const signingPublicKey = await p256PublicJwkToBytes(signing.publicJwk);
    const kemPublicKey = await p256PublicJwkToBytes(kem.publicJwk);
    const hostKeyIdBytes = await deriveHostKeyIdBytes(signingPublicKey, kemPublicKey);
    return {
      hostKeyId: encodeBase64Url(hostKeyIdBytes),
      hostKeyIdBytes,
      signingPublicKey,
      signingPublicJwk: signing.publicJwk,
      signingPrivateKey: signing.privateKey,
      kemPublicKey,
      kemPublicJwk: kem.publicJwk,
      kemPrivateKey: kem.privateKey,
    };
  } catch (cause) {
    if (cause instanceof DirectChannelError) throw cause;
    throw new DirectChannelError('invalid_input', 'HostStaticKeyRecord failed key validation', { cause });
  }
}

/** Generates a fresh phone static ECDSA P-256 identity key record for `ClientKeyStore` / Keychain storage. */
export async function generatePhoneIdentityKeyRecord(): Promise<PhoneIdentityKeyRecord> {
  const signingJwk = await generateEcdsaP256PrivateJwk();
  return { v: 1, signingJwk };
}

/** Imports and proves a `PhoneIdentityKeyRecord` non-extractably, deriving `phoneId` and raw public key. */
export async function openPhoneIdentityKeys(record: unknown): Promise<PhoneIdentityKeys> {
  if (!isPlainObject(record)) {
    throw new DirectChannelError('invalid_input', 'PhoneIdentityKeyRecord must be a plain object');
  }
  assertExactKeys(record, ['v', 'signingJwk'], 'PhoneIdentityKeyRecord');
  if (record['v'] !== 1) {
    throw new DirectChannelError('invalid_input', 'PhoneIdentityKeyRecord version must be 1');
  }
  const signingJwk = parsePrivateJwk(record['signingJwk'], 'signingJwk');
  try {
    const signing = await importEcdsaP256PrivateKeyJwk(signingJwk);
    const signingPublicKey = await p256PublicJwkToBytes(signing.publicJwk);
    const phoneIdBytes = await derivePhoneIdBytes(signingPublicKey);
    return {
      phoneId: encodeBase64Url(phoneIdBytes),
      phoneIdBytes,
      signingPublicKey,
      signingPublicJwk: signing.publicJwk,
      signingPrivateKey: signing.privateKey,
    };
  } catch (cause) {
    if (cause instanceof DirectChannelError) throw cause;
    throw new DirectChannelError('invalid_input', 'PhoneIdentityKeyRecord failed key validation', { cause });
  }
}

export async function signP256Raw(
  signingPublicJwk: P256PublicJwk,
  signingPrivateKey: WebCryptoKey,
  data: Uint8Array,
): Promise<Bytes> {
  const sig = await signEcdsaP256(signingPrivateKey, data);
  if (!(await verifyEcdsaP256(signingPublicJwk, sig, data))) {
    throw new DirectChannelError('invalid_input', 'Signing private key does not match public key');
  }
  return sig as Bytes;
}

export async function verifyP256Raw(
  publicKey: Uint8Array,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (signature.byteLength !== DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES) return false;
  const validated = await validateP256PublicKey(publicKey);
  const jwk = rawToPublicJwkUnchecked(validated);
  return verifyEcdsaP256(jwk, signature, data);
}
