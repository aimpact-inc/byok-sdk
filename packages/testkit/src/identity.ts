/**
 * A simulated device's identity key (docs/protocol.md §6.1).
 *
 * Ed25519 through WebCrypto rather than `node:crypto`, for the same reason
 * `@byok-sdk/core` holds no `node:` import: a simulator that only runs on Node
 * cannot smoke-test a Workers deployment from inside a Worker. Node ≥24.15
 * (this workspace's floor) exposes Ed25519 on `globalThis.crypto.subtle`, so
 * there is no polyfill seam and no second code path.
 *
 * The public key crosses the wire as the JWK `x` member: RFC 8037 defines it as
 * the raw 32-byte key, base64url with no padding (43 characters), which is
 * exactly the encoding `PairRequest.devicePublicKey` is specified in and the
 * form both the reference server and the hosted surface hand to their verifier
 * without an ASN.1/SPKI unwrap. Signatures are the raw 64-byte Ed25519
 * signature, base64url.
 */
import { isCoreError } from '@byok-sdk/kernel';
import { nonceSigningBytes } from '@byok-sdk/wire/internal';
import { generateEd25519KeyPair, signEd25519 } from '@byok-sdk/wire/crypto';

/** Length of a base64url-encoded raw 32-byte Ed25519 public key, unpadded. */
export const DEVICE_PUBLIC_KEY_LENGTH = 43;

export interface DeviceIdentity {
  /** JWK `x` — raw 32-byte Ed25519 public key, base64url, 43 characters. */
  readonly publicKeyBase64Url: string;
  /** Raw 64-byte Ed25519 signature over `message`, base64url. */
  sign(message: Uint8Array): Promise<string>;
  /**
   * Signature over the domain-separated challenge bytes — core's
   * {@link nonceSigningBytes}, never a local re-spelling of the domain. This is
   * the only signing shape any real device produces.
   */
  signNonce(nonce: string): Promise<string>;
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * Generate a fresh device keypair. The private key stays a non-extractable
 * `CryptoKey` inside this object — a simulator has no reason to hand one out,
 * and a test that cannot leak a key cannot accidentally assert on one.
 */
export async function createDeviceIdentity(): Promise<DeviceIdentity> {
  let pair: Awaited<ReturnType<typeof generateEd25519KeyPair>>;
  try {
    pair = await generateEd25519KeyPair();
  } catch (error) {
    if (isCoreError(error, 'webcrypto_unavailable')) {
      throw new Error(
        '@byok-sdk/testkit needs WebCrypto: globalThis.crypto.subtle is unavailable in this runtime (Node >=24.15 or a Worker provides it).',
      );
    }
    throw error;
  }
  if (pair.publicKeyBase64Url.length !== DEVICE_PUBLIC_KEY_LENGTH) {
    throw new Error(
      `Ed25519 public key JWK 'x' must be ${DEVICE_PUBLIC_KEY_LENGTH} base64url characters, got ${pair.publicKeyBase64Url}`,
    );
  }

  const sign = async (message: Uint8Array): Promise<string> =>
    base64url(await signEd25519(pair.privateKey, message));

  return {
    publicKeyBase64Url: pair.publicKeyBase64Url,
    sign,
    signNonce: (nonce) => sign(nonceSigningBytes(nonce)),
  };
}
