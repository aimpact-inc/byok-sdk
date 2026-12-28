import { sha256 } from '../crypto.js';
import { concatBytes, decodeBase64Url, utf8, type Bytes } from './codec.js';
import { DirectChannelError } from './errors.js';
import { deriveHostKeyId, derivePhoneId, validateP256PublicKey } from './keys.js';

export const DIRECT_CHANNEL_VERSION = 1 as const;
export const DIRECT_CHANNEL_SUITE = 'byok-direct-v1.p256.hkdf-sha256.aes-256-gcm' as const;

export const DIRECT_CHANNEL_TRUST_MODES = ['qr-pinned'] as const;
export type DirectChannelTrustMode = (typeof DIRECT_CHANNEL_TRUST_MODES)[number];

const QR_PINNED_TRUST_CONTEXT_DOMAIN = 'byok-direct-trust-qr-pinned-v1\n';
const MAX_TRUST_CONTEXT_BYTES = 1024;

export interface PeerTrustVerifyInput {
  readonly role: 'host' | 'phone';
  readonly trustMode: DirectChannelTrustMode;
  readonly hostKeyId: string;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
  readonly phoneId: string;
  readonly phoneSignPublicKey: Uint8Array;
}

export type PeerTrustVerifyResult =
  | { readonly trusted: true; readonly trustContextBytes: Uint8Array }
  | { readonly trusted: false; readonly reason: 'unknown_or_untrusted' | 'revoked' | 'trust_mode_unsupported' };

export interface PeerTrustVerifier {
  verify(input: PeerTrustVerifyInput): Promise<PeerTrustVerifyResult>;
}

export function assertSupportedTrustMode(value: unknown): DirectChannelTrustMode {
  if (value !== 'qr-pinned') {
    throw new DirectChannelError('unsupported_trust_mode', `Unsupported direct-channel trustMode: ${String(value)}`);
  }
  return value;
}

export function validateTrustContextBytes(bytes: unknown): Bytes {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_TRUST_CONTEXT_BYTES) {
    throw new DirectChannelError('trust_verification_failed', 'trustContextBytes must be a non-empty Uint8Array <= 1024 bytes');
  }
  return new Uint8Array(bytes) as Bytes;
}

/**
 * Canonical `trustContextBytes` for `qr-pinned`, binding Host static keys,
 * `hostKeyId`, `phoneId`, and phone static signing key under domain separation.
 */
export async function deriveQrPinnedTrustContextBytes(input: {
  readonly hostKeyId: string;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
  readonly phoneId: string;
  readonly phoneSignPublicKey: Uint8Array;
}): Promise<Uint8Array> {
  const hostSignPoint = await validateP256PublicKey(input.hostSignPublicKey);
  const hostKemPoint = await validateP256PublicKey(input.hostKemPublicKey);
  const phoneSignPoint = await validateP256PublicKey(input.phoneSignPublicKey);
  const expectedHostKeyId = await deriveHostKeyId(hostSignPoint, hostKemPoint);
  if (input.hostKeyId !== expectedHostKeyId) {
    throw new DirectChannelError('trust_verification_failed', 'hostKeyId does not match Host public keys');
  }
  const expectedPhoneId = await derivePhoneId(phoneSignPoint);
  if (input.phoneId !== expectedPhoneId) {
    throw new DirectChannelError('trust_verification_failed', 'phoneId does not match phone signing public key');
  }
  const hostKeyIdBytes = decodeBase64Url(input.hostKeyId, 'hostKeyId', 32);
  const phoneIdBytes = decodeBase64Url(input.phoneId, 'phoneId', 32);
  return sha256(
    concatBytes(
      utf8(QR_PINNED_TRUST_CONTEXT_DOMAIN),
      hostKeyIdBytes,
      hostSignPoint,
      hostKemPoint,
      phoneIdBytes,
      phoneSignPoint,
    ),
  );
}

/**
 * Default `PeerTrustVerifier` for v1 `qr-pinned` trust anchor.
 * Fails closed on any `trustMode !== 'qr-pinned'`.
 */
export function createQrPinnedPeerTrustVerifier(
  isPeerTrusted?: (input: PeerTrustVerifyInput) => Promise<'trusted' | 'revoked' | 'untrusted'> | 'trusted' | 'revoked' | 'untrusted',
): PeerTrustVerifier {
  return {
    async verify(input: PeerTrustVerifyInput): Promise<PeerTrustVerifyResult> {
      if ((input.trustMode as unknown) !== 'qr-pinned') {
        return { trusted: false, reason: 'trust_mode_unsupported' };
      }
      let trustContextBytes: Uint8Array;
      try {
        trustContextBytes = await deriveQrPinnedTrustContextBytes({
          hostKeyId: input.hostKeyId,
          hostSignPublicKey: input.hostSignPublicKey,
          hostKemPublicKey: input.hostKemPublicKey,
          phoneId: input.phoneId,
          phoneSignPublicKey: input.phoneSignPublicKey,
        });
      } catch {
        return { trusted: false, reason: 'unknown_or_untrusted' };
      }
      if (isPeerTrusted !== undefined) {
        const verdict = await isPeerTrusted(input);
        if (verdict === 'revoked') return { trusted: false, reason: 'revoked' };
        if (verdict !== 'trusted') return { trusted: false, reason: 'unknown_or_untrusted' };
      }
      return { trusted: true, trustContextBytes };
    },
  };
}
