import {
  type P256PrivateJwk,
  type P256PublicJwk,
  PUBLIC_KEY_BYTES,
  type WebCryptoKey,
  generateEcdhP256PrivateJwk,
  generateEcdsaP256PrivateJwk,
  importEcdhP256PrivateKeyJwk,
  importEcdsaP256PrivateKeyJwk,
  sha256,
  signEcdsaP256,
  verifyEcdsaP256,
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

export const DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES = PUBLIC_KEY_BYTES;
export const DIRECT_CHANNEL_ID_BYTES = 32;
export const DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES = 64;

const HOST_KEY_ID_DOMAIN = 'byok-direct-host-key-id-v1\n';

declare const hostKeyId: unique symbol;
declare const phoneId: unique symbol;

/** The hash of both public keys of a Host, as 43 characters of base64url. */
export type HostKeyId = string & { readonly [hostKeyId]: true };

/** The hash of the signing key of a phone, as 43 characters of base64url. */
export type PhoneId = string & { readonly [phoneId]: true };

/** The private keys of a Host in the form that its secret store keeps. */
export interface HostKeyRecord {
  readonly v: 1;
  readonly signingJwk: P256PrivateJwk;
  readonly kemJwk: P256PrivateJwk;
}

/** The private key of a phone in the form that its secret store keeps. */
export interface PhoneKeyRecord {
  readonly v: 1;
  readonly signingJwk: P256PrivateJwk;
}

interface SigningKey {
  readonly publicJwk: P256PublicJwk;
  readonly privateKey: WebCryptoKey;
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

function parseKeyRecord(record: unknown, fields: readonly string[], label: string): Record<string, unknown> {
  if (!isPlainObject(record)) {
    throw new DirectChannelError('invalid_input', `${label} must be a plain object`);
  }
  assertExactKeys(record, fields, label);
  if (record['v'] !== 1) {
    throw new DirectChannelError('invalid_input', `${label} version must be 1`);
  }
  return record;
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

/** The id of a phone: SHA-256 of its signing key in uncompressed SEC1 form. */
export async function phoneIdOf(signingKey: Uint8Array): Promise<PhoneId> {
  return encodeBase64Url(await sha256(await validateP256PublicKey(signingKey))) as PhoneId;
}

export function idBytes(id: HostKeyId | PhoneId): Bytes {
  return decodeBase64Url(id, 'id', DIRECT_CHANNEL_ID_BYTES);
}

/** The public side of a Host, as a phone pins it. Its id is always the hash of its two keys. */
export class HostIdentity {
  readonly id: HostKeyId;
  readonly #signing: Bytes;
  readonly #kem: Bytes;

  private constructor(id: HostKeyId, signing: Bytes, kem: Bytes) {
    this.id = id;
    this.#signing = signing;
    this.#kem = kem;
  }

  /** One key must not serve two purposes, so equal keys are refused. */
  static async from(signingKey: Uint8Array, kemKey: Uint8Array): Promise<HostIdentity> {
    const signing = await validateP256PublicKey(signingKey);
    const kem = await validateP256PublicKey(kemKey);
    if (constantTimeEqual(signing, kem)) {
      throw new DirectChannelError('invalid_public_key', 'Host signing and KEM public keys must be distinct');
    }
    const id = encodeBase64Url(await sha256(concatBytes(utf8(HOST_KEY_ID_DOMAIN), signing, kem)));
    return new HostIdentity(id as HostKeyId, signing, kem);
  }

  /** 65 bytes, uncompressed SEC1. */
  get signingKey(): Uint8Array {
    return copyBytes(this.#signing);
  }

  /** 65 bytes, uncompressed SEC1. */
  get kemKey(): Uint8Array {
    return copyBytes(this.#kem);
  }
}

export function hostUses(host: HostIdentity, key: Uint8Array): boolean {
  return constantTimeEqual(key, host.signingKey) || constantTimeEqual(key, host.kemKey);
}

/** Set by the static blocks below: the private keys stay off the public classes. */
export let hostPrivateKeys: (keys: HostKeys) => { readonly signing: SigningKey; readonly kem: WebCryptoKey };
export let phoneSigningKey: (keys: PhoneKeys) => SigningKey;

/** The keys of a Host. The private keys cannot be read back: store the record before you open it. */
export class HostKeys {
  readonly identity: HostIdentity;
  readonly #signing: SigningKey;
  readonly #kem: WebCryptoKey;

  static {
    hostPrivateKeys = (keys) => ({ signing: keys.#signing, kem: keys.#kem });
  }

  private constructor(identity: HostIdentity, signing: SigningKey, kem: WebCryptoKey) {
    this.identity = identity;
    this.#signing = signing;
    this.#kem = kem;
  }

  static async generateRecord(): Promise<HostKeyRecord> {
    return { v: 1, signingJwk: await generateEcdsaP256PrivateJwk(), kemJwk: await generateEcdhP256PrivateJwk() };
  }

  /** Imports the record and proves that each private key belongs to its public key. */
  static async open(record: unknown): Promise<HostKeys> {
    const fields = parseKeyRecord(record, ['v', 'signingJwk', 'kemJwk'], 'HostKeyRecord');
    const signingJwk = parsePrivateJwk(fields['signingJwk'], 'signingJwk');
    const kemJwk = parsePrivateJwk(fields['kemJwk'], 'kemJwk');
    try {
      const signing = await importEcdsaP256PrivateKeyJwk(signingJwk);
      const kem = await importEcdhP256PrivateKeyJwk(kemJwk);
      const identity = await HostIdentity.from(
        await p256PublicJwkToBytes(signing.publicJwk),
        await p256PublicJwkToBytes(kem.publicJwk),
      );
      return new HostKeys(identity, signing, kem.privateKey);
    } catch (cause) {
      if (cause instanceof DirectChannelError) throw cause;
      throw new DirectChannelError('invalid_input', 'HostKeyRecord failed key validation', { cause });
    }
  }
}

/** The keys of a phone. The private key cannot be read back: store the record before you open it. */
export class PhoneKeys {
  readonly id: PhoneId;
  readonly #public: Bytes;
  readonly #signing: SigningKey;

  static {
    phoneSigningKey = (keys) => keys.#signing;
  }

  private constructor(id: PhoneId, publicKey: Bytes, signing: SigningKey) {
    this.id = id;
    this.#public = publicKey;
    this.#signing = signing;
  }

  static async generateRecord(): Promise<PhoneKeyRecord> {
    return { v: 1, signingJwk: await generateEcdsaP256PrivateJwk() };
  }

  /** Imports the record and proves that the private key belongs to its public key. */
  static async open(record: unknown): Promise<PhoneKeys> {
    const fields = parseKeyRecord(record, ['v', 'signingJwk'], 'PhoneKeyRecord');
    const signingJwk = parsePrivateJwk(fields['signingJwk'], 'signingJwk');
    try {
      const signing = await importEcdsaP256PrivateKeyJwk(signingJwk);
      const publicKey = copyBytes(await p256PublicJwkToBytes(signing.publicJwk));
      return new PhoneKeys(await phoneIdOf(publicKey), publicKey, signing);
    } catch (cause) {
      if (cause instanceof DirectChannelError) throw cause;
      throw new DirectChannelError('invalid_input', 'PhoneKeyRecord failed key validation', { cause });
    }
  }

  /** 65 bytes, uncompressed SEC1. */
  get signingKey(): Uint8Array {
    return copyBytes(this.#public);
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
