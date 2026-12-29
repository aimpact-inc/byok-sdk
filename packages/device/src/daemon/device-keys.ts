import { nonceSigningBytes } from '@byok-sdk/wire/internal';
import { type WebCryptoKey, deriveEd25519PublicKeyFromPkcs8, exportEd25519PrivateKeyPkcs8, generateEd25519KeyPair, importEd25519PrivateKeyPkcs8, signEd25519 } from '@byok-sdk/wire/crypto';

/**
 * Device identity keypair (protocol §6): Ed25519 via WebCrypto
 * (`@byok-sdk/core/crypto`), generated once on first pair and reused across
 * re-pairs (§6.3 — "a fresh device keypair is not required" when re-pairing
 * after revocation). The private key never leaves this device; only the public
 * key ever goes over the wire (`PairRequest.devicePublicKey`).
 *
 * Encoding choice: an OKP (Ed25519) key's JWK `x` member is defined by
 * RFC 8037 as the raw 32-byte public key, base64url-encoded with no
 * padding — exactly "Ed25519 public key, base64url-encoded" per
 * docs/protocol.md §6.1, and avoids shipping an ASN.1/SPKI wrapper the
 * server would otherwise have to strip. Signatures are the raw 64-byte
 * Ed25519 signature, also base64url-encoded.
 */
export interface DeviceKeyPair {
  publicKeyBase64Url: string;
  privateKey: WebCryptoKey;
}

export async function generateDeviceKeyPair(): Promise<DeviceKeyPair> {
  // Generated extractable only so `exportPrivateKeyPem` can hand PKCS8 bytes
  // to OS credential custody (`DeviceCredentialStore`); every signing import
  // below is non-extractable.
  return generateEd25519KeyPair({ extractable: true });
}

export function formatPkcs8Pem(der: Uint8Array): string {
  const base64 = Buffer.from(der).toString('base64');
  const lines = base64.match(/.{1,64}/gu) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`;
}

export function parsePkcs8Pem(pem: string): Buffer {
  const match = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END PRIVATE KEY-----$/u.exec(pem.trim());
  if (match === null) throw new Error('invalid PKCS8 PEM private key');
  const compact = match[1]!.replace(/[\r\n]+/gu, '');
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(compact)) {
    throw new Error('invalid PKCS8 PEM private key');
  }
  const der = Buffer.from(compact, 'base64');
  if (der.toString('base64') !== compact) throw new Error('invalid PKCS8 PEM private key');
  return der;
}

/**
 * PKCS8 PEM representation of the device private key. Custody lives in the OS
 * credential store (`DeviceCredentialStore` encodes its 32-byte seed); no
 * private key is stored as a plain file on disk.
 */
export async function exportPrivateKeyPem(privateKey: WebCryptoKey): Promise<string> {
  return formatPkcs8Pem(await exportEd25519PrivateKeyPkcs8(privateKey));
}

export async function importPrivateKeyPem(pem: string): Promise<WebCryptoKey> {
  return importEd25519PrivateKeyPkcs8(parsePkcs8Pem(pem));
}

/** The base64url public key of a PKCS8 PEM private key. */
export async function publicKeyOfPrivateKeyPem(pem: string): Promise<string> {
  return deriveEd25519PublicKeyFromPkcs8(parsePkcs8Pem(pem));
}

/**
 * S1 (GAP-004): the domain-separation prefix this device signs along with a
 * challenge nonce. The device key is a long-lived identity key that later
 * planes will also sign structured messages with; tagging the domain is what
 * stops a signature made for one of those from being replayable as a
 * token-renewal credential.
 *
 * The literal itself lives in `@byok-sdk/core` (`src/pairing.ts`), which the
 * daemon, the hosted surface, and the reference server all depend on.
 * Re-exported here so this module's surface is unchanged.
 */
export { NONCE_SIGNING_DOMAIN } from '@byok-sdk/wire/internal';

/**
 * Sign a challenge nonce with the device private key: the signed message is
 * `NONCE_SIGNING_DOMAIN` followed by `nonce` (UTF-8) — core's
 * {@link nonceSigningBytes} produces those bytes — and the result is the raw
 * 64-byte Ed25519 signature, base64url-encoded (protocol §6.2). A server on the
 * domain-separated contract rejects the undomained form, so there is no variant
 * of this that omits the prefix.
 */
export async function signNonce(privateKey: WebCryptoKey, nonce: string): Promise<string> {
  const signature = await signEd25519(privateKey, nonceSigningBytes(nonce));
  return Buffer.from(signature).toString('base64url');
}
