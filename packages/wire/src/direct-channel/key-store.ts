import {
  assertExactKeys,
  constantTimeEqual,
  decodeBase64Url,
  isPlainObject,
  parseStrictJsonObject,
  sanitizeJsonObject,
  utf8,
  type DirectChannelJsonObject,
} from './codec.js';
import { DirectChannelError } from './errors.js';
import {
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  deriveHostKeyId,
  openPhoneIdentityKeys,
  validateP256PublicKey,
  type PhoneIdentityKeyRecord,
  type PhoneIdentityKeys,
} from './keys.js';
import { assertSupportedTrustMode, type DirectChannelTrustMode } from './trust.js';

/** Device-owned opaque blob storage for direct-channel client keys. */
export interface ClientKeyStore {
  /** Resolves to null when the key is absent. */
  get(key: string): Promise<Uint8Array | null>;
  /** Replaces any previous blob at this key. */
  set(key: string, value: Uint8Array): Promise<void>;
  /** Resolves to true when an entry was removed, or false when it was absent. */
  delete(key: string): Promise<boolean>;
}

export interface PairedHostRecord {
  readonly v: 1;
  readonly trustMode: DirectChannelTrustMode;
  readonly hostUrl: string;
  readonly hostKeyId: string;
  readonly hostSignPublicKey: string;
  readonly hostKemPublicKey: string;
  readonly phoneId: string;
  readonly pairedAtMs: number;
  readonly hostMetadata: DirectChannelJsonObject;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new DirectChannelError('invalid_input', `${label} must be a non-empty string`);
  }
  return value;
}

export function parsePairedHostRecord(raw: unknown): PairedHostRecord {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('invalid_input', 'PairedHostRecord must be a plain object');
  }
  assertExactKeys(
    raw,
    ['v', 'trustMode', 'hostUrl', 'hostKeyId', 'hostSignPublicKey', 'hostKemPublicKey', 'phoneId', 'pairedAtMs', 'hostMetadata'],
    'PairedHostRecord',
  );
  if (raw['v'] !== 1) {
    throw new DirectChannelError('invalid_input', 'PairedHostRecord version must be 1');
  }
  const trustMode = assertSupportedTrustMode(raw['trustMode']);
  const hostUrl = requireNonEmptyString(raw['hostUrl'], 'hostUrl');
  const hostKeyId = requireNonEmptyString(raw['hostKeyId'], 'hostKeyId');
  decodeBase64Url(hostKeyId, 'hostKeyId', 32);
  const hostSignPublicKey = requireNonEmptyString(raw['hostSignPublicKey'], 'hostSignPublicKey');
  decodeBase64Url(hostSignPublicKey, 'hostSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  const hostKemPublicKey = requireNonEmptyString(raw['hostKemPublicKey'], 'hostKemPublicKey');
  decodeBase64Url(hostKemPublicKey, 'hostKemPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  const phoneId = requireNonEmptyString(raw['phoneId'], 'phoneId');
  decodeBase64Url(phoneId, 'phoneId', 32);
  const pairedAtMs = raw['pairedAtMs'];
  if (typeof pairedAtMs !== 'number' || !Number.isSafeInteger(pairedAtMs) || pairedAtMs < 0) {
    throw new DirectChannelError('invalid_input', 'pairedAtMs must be a non-negative safe integer');
  }
  const hostMetadata = sanitizeJsonObject(raw['hostMetadata'], 'hostMetadata');
  return {
    v: 1,
    trustMode,
    hostUrl,
    hostKeyId,
    hostSignPublicKey,
    hostKemPublicKey,
    phoneId,
    pairedAtMs,
    hostMetadata,
  };
}

async function validatePairedHostRecordKeys(parsed: PairedHostRecord): Promise<void> {
  const signPub = await validateP256PublicKey(
    decodeBase64Url(parsed.hostSignPublicKey, 'hostSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const kemPub = await validateP256PublicKey(
    decodeBase64Url(parsed.hostKemPublicKey, 'hostKemPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  if (constantTimeEqual(signPub, kemPub)) {
    throw new DirectChannelError('invalid_public_key', 'PairedHostRecord signing and KEM keys must be distinct');
  }
  if ((await deriveHostKeyId(signPub, kemPub)) !== parsed.hostKeyId) {
    throw new DirectChannelError('pairing_invalid', 'PairedHostRecord hostKeyId does not match Host public keys');
  }
}

export async function savePairedHostToStore(
  store: ClientKeyStore,
  storageKey: string,
  record: PairedHostRecord,
): Promise<void> {
  const parsed = parsePairedHostRecord(record);
  await validatePairedHostRecordKeys(parsed);
  await store.set(requireNonEmptyString(storageKey, 'storageKey'), utf8(JSON.stringify(parsed)));
}

export async function loadPairedHostFromStore(
  store: ClientKeyStore,
  storageKey: string,
): Promise<PairedHostRecord | null> {
  const rawBytes = await store.get(requireNonEmptyString(storageKey, 'storageKey'));
  if (rawBytes === null) return null;
  const parsed = parsePairedHostRecord(parseStrictJsonObject(rawBytes, 'PairedHostRecord'));
  await validatePairedHostRecordKeys(parsed);
  return parsed;
}

export async function savePhoneIdentityToStore(
  store: ClientKeyStore,
  storageKey: string,
  record: PhoneIdentityKeyRecord,
): Promise<PhoneIdentityKeys> {
  const keys = await openPhoneIdentityKeys(record);
  await store.set(requireNonEmptyString(storageKey, 'storageKey'), utf8(JSON.stringify(record)));
  return keys;
}

export async function loadPhoneIdentityFromStore(
  store: ClientKeyStore,
  storageKey: string,
): Promise<PhoneIdentityKeys | null> {
  const rawBytes = await store.get(requireNonEmptyString(storageKey, 'storageKey'));
  if (rawBytes === null) return null;
  return openPhoneIdentityKeys(parseStrictJsonObject(rawBytes, 'PhoneIdentityKeyRecord'));
}
