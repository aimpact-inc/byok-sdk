import { sha256 } from '../crypto.js';
import { concatBytes, utf8, type Bytes } from './codec.js';
import { DirectChannelError } from './errors.js';
import { idBytes, phoneIdOf, type HostIdentity } from './keys.js';

export const DIRECT_CHANNEL_VERSION = 1 as const;
export const DIRECT_CHANNEL_SUITE = 'byok-direct-v1.p256.hkdf-sha256.aes-256-gcm' as const;
export const DIRECT_CHANNEL_TRUST_MODE = 'qr-pinned' as const;
export type DirectChannelTrustMode = typeof DIRECT_CHANNEL_TRUST_MODE;

const QR_PINNED_TRUST_CONTEXT_DOMAIN = 'byok-direct-trust-qr-pinned-v1\n';

export function assertSupportedTrustMode(value: unknown): DirectChannelTrustMode {
  if (value !== DIRECT_CHANNEL_TRUST_MODE) {
    throw new DirectChannelError('unsupported_trust_mode', `Unsupported direct-channel trustMode: ${String(value)}`);
  }
  return value;
}

/**
 * Section 3 of the specification. The context is always computed from the pinned keys, so a session
 * cannot start under a trust decision that names other keys.
 */
export async function trustContext(host: HostIdentity, phoneSigningKey: Uint8Array): Promise<Bytes> {
  return sha256(concatBytes(
    utf8(QR_PINNED_TRUST_CONTEXT_DOMAIN),
    idBytes(host.id),
    host.signingKey,
    host.kemKey,
    idBytes(await phoneIdOf(phoneSigningKey)),
    phoneSigningKey,
  )) as Promise<Bytes>;
}
