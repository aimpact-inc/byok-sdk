import {
  assertExactKeys,
  decodeBase64Url,
  encodeBase64Url,
  parseStrictJsonObject,
  sanitizeJsonObject,
  utf8,
  type DirectChannelJsonObject,
} from './codec.js';
import { DirectChannelError } from './errors.js';
import { DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES, HostIdentity, type PhoneId } from './keys.js';
import { DIRECT_CHANNEL_TRUST_MODE, assertSupportedTrustMode } from './trust.js';

interface PairedHostParts {
  readonly hostUrl: string;
  readonly host: HostIdentity;
  readonly phoneId: PhoneId;
  readonly pairedAtMs: number;
  readonly hostMetadata: DirectChannelJsonObject;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new DirectChannelError('invalid_input', `${label} must be a non-empty string`);
  }
  return value;
}

/** Set by the static block below, for the pairing that has just checked the confirmation of the Host. */
export let pairedHost: (parts: PairedHostParts) => PairedHost;

/** What a phone keeps about a Host. It holds no secret. */
export class PairedHost {
  readonly hostUrl: string;
  readonly host: HostIdentity;
  readonly phoneId: PhoneId;
  readonly pairedAtMs: number;
  /** What the Host said about itself during pairing. */
  readonly hostMetadata: DirectChannelJsonObject;

  static {
    pairedHost = (parts) => new PairedHost(parts);
  }

  private constructor(parts: PairedHostParts) {
    this.hostUrl = parts.hostUrl;
    this.host = parts.host;
    this.phoneId = parts.phoneId;
    this.pairedAtMs = parts.pairedAtMs;
    this.hostMetadata = parts.hostMetadata;
  }

  /** Reads what `encode` wrote. The key id in it must be the hash of the keys in it. */
  static async decode(stored: Uint8Array): Promise<PairedHost> {
    const raw = parseStrictJsonObject(stored, 'PairedHost');
    assertExactKeys(
      raw,
      ['v', 'trustMode', 'hostUrl', 'hostKeyId', 'hostSignPublicKey', 'hostKemPublicKey', 'phoneId', 'pairedAtMs', 'hostMetadata'],
      'PairedHost',
    );
    if (raw['v'] !== 1) {
      throw new DirectChannelError('invalid_input', 'PairedHost version must be 1');
    }
    assertSupportedTrustMode(raw['trustMode']);
    const hostUrl = requireNonEmptyString(raw['hostUrl'], 'hostUrl');
    decodeBase64Url(raw['hostKeyId'], 'hostKeyId', 32);
    const signingKey = decodeBase64Url(raw['hostSignPublicKey'], 'hostSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
    const kemKey = decodeBase64Url(raw['hostKemPublicKey'], 'hostKemPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
    decodeBase64Url(raw['phoneId'], 'phoneId', 32);
    const pairedAtMs = raw['pairedAtMs'];
    if (typeof pairedAtMs !== 'number' || !Number.isSafeInteger(pairedAtMs) || pairedAtMs < 0) {
      throw new DirectChannelError('invalid_input', 'pairedAtMs must be a non-negative safe integer');
    }
    const hostMetadata = sanitizeJsonObject(raw['hostMetadata'], 'hostMetadata');
    const host = await HostIdentity.from(signingKey, kemKey);
    if (host.id !== raw['hostKeyId']) {
      throw new DirectChannelError('pairing_invalid', 'PairedHost hostKeyId does not match the keys of the Host');
    }
    return new PairedHost({ hostUrl, host, phoneId: raw['phoneId'] as PhoneId, pairedAtMs, hostMetadata });
  }

  /** The bytes to store, as JSON. */
  encode(): Uint8Array {
    return utf8(JSON.stringify({
      v: 1,
      trustMode: DIRECT_CHANNEL_TRUST_MODE,
      hostUrl: this.hostUrl,
      hostKeyId: this.host.id,
      hostSignPublicKey: encodeBase64Url(this.host.signingKey),
      hostKemPublicKey: encodeBase64Url(this.host.kemKey),
      phoneId: this.phoneId,
      pairedAtMs: this.pairedAtMs,
      hostMetadata: this.hostMetadata,
    }));
  }
}
