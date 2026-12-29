import { isTenantId } from '@byok-sdk/kernel';
import {
  PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH,
  PAIR_RESPONSE_DEVICE_ID_MAX_LENGTH,
  isPairingText,
} from '@byok-sdk/wire/internal';
import {
  type DeviceCredentialBackend,
  DeviceCredentialStoreError,
  DeviceCredentialUnknownEntryError,
  type DeviceCredentials,
  type DeviceRecord,
  type OsCredentialEntryOptions,
  type PairingAttempt,
} from '@byok-sdk/platform';
import {
  DEVICE_ENROLLMENT_ENTRY_ACCOUNT,
  OS_CREDENTIAL_ENTRY_MAX_BYTES,
  OsCredentialEntry,
} from '@byok-sdk/platform/internal';
import { formatPkcs8Pem, parsePkcs8Pem, publicKeyOfPrivateKeyPem } from './device-keys.js';

export {
  type DeviceCredentialBackend,
  DeviceCredentialCommandAbortedError,
  type DeviceCredentialConfig,
  DeviceCredentialInteractionRequiredError,
  type DeviceCredentials,
  DeviceCredentialStoreError,
  DeviceCredentialStoreUnavailableError,
  DeviceCredentialUnknownEntryError,
  type DeviceMetadata,
  type DeviceRecord,
  type OsCredentialEntryOptions,
  type PairingAttempt,
} from '@byok-sdk/platform';
export { OS_CREDENTIAL_ENTRY_MAX_BYTES, OsCredentialEntry } from '@byok-sdk/platform/internal';

interface EnrollmentWithAttempt {
  readonly kind: 'enrollment-with-attempt-v2';
  readonly record: DeviceRecord;
  readonly attempt: PairingAttempt;
}

type DeviceCredentialAuthority = DeviceRecord | PairingAttempt | EnrollmentWithAttempt;

const ENCODED_PREFIX = 'byok-device-credential-v2:';

function assertRecord(value: unknown): asserts value is DeviceRecord {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    'kind' in value ||
    typeof (value as Partial<DeviceRecord>).deviceId !== 'string' ||
    !isTenantId((value as Partial<DeviceRecord>).tenantId) ||
    typeof (value as Partial<DeviceRecord>).devicePublicKey !== 'string' ||
    typeof (value as Partial<DeviceCredentials>).devicePrivateKeyPem !== 'string'
  ) {
    throw new DeviceCredentialStoreError('OS credential entry has an invalid device credential shape');
  }
  const credential = value as DeviceRecord;
  if (
    !isPairingText(credential.deviceId, PAIR_RESPONSE_DEVICE_ID_MAX_LENGTH) ||
    credential.devicePublicKey.length === 0 ||
    credential.devicePrivateKeyPem.length === 0
  ) {
    throw new DeviceCredentialStoreError('OS credential entry has an incomplete device credential');
  }
}

function isPairingAttempt(value: DeviceCredentialAuthority): value is PairingAttempt {
  return 'kind' in value && value.kind === 'pairing-attempt-v2';
}

function isEnrollmentWithAttempt(value: DeviceCredentialAuthority): value is EnrollmentWithAttempt {
  return 'kind' in value && value.kind === 'enrollment-with-attempt-v2';
}

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/u;

function assertPairingAttempt(value: unknown): asserts value is PairingAttempt {
  const attempt = value as Partial<PairingAttempt>;
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    attempt.kind !== 'pairing-attempt-v2' ||
    typeof attempt.attemptId !== 'string' || !/^[A-Za-z0-9_-]{22}$/u.test(attempt.attemptId) ||
    typeof attempt.codeDigest !== 'string' || !BASE64URL_43.test(attempt.codeDigest) ||
    typeof attempt.storeIdentity !== 'string' || !/^[0-9a-f]{64}$/u.test(attempt.storeIdentity) ||
    typeof attempt.deviceName !== 'string' ||
    typeof attempt.devicePrivateKeyPem !== 'string' ||
    (attempt.machineId !== undefined && (typeof attempt.machineId !== 'string' || !/^[0-9a-f]{64}$/u.test(attempt.machineId))) ||
    (attempt.expectedDeviceDigest !== null && (typeof attempt.expectedDeviceDigest !== 'string' || !BASE64URL_43.test(attempt.expectedDeviceDigest))) ||
    !isPairingText(attempt.deviceName, PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH) ||
    attempt.devicePrivateKeyPem.length === 0
  ) {
    throw new DeviceCredentialStoreError('OS credential entry has an invalid pairing attempt shape');
  }
}

function assertEnrollmentWithAttempt(value: unknown): asserts value is EnrollmentWithAttempt {
  if (
    typeof value !== 'object' || value === null || Array.isArray(value) ||
    (value as Partial<EnrollmentWithAttempt>).kind !== 'enrollment-with-attempt-v2'
  ) {
    throw new DeviceCredentialStoreError('OS credential entry has an invalid enrollment-with-attempt shape');
  }
  assertRecord((value as Partial<EnrollmentWithAttempt>).record);
  assertPairingAttempt((value as Partial<EnrollmentWithAttempt>).attempt);
}

function freezeRecord(record: DeviceRecord): DeviceRecord {
  return Object.freeze({
    deviceId: record.deviceId,
    tenantId: record.tenantId,
    devicePublicKey: record.devicePublicKey,
    devicePrivateKeyPem: record.devicePrivateKeyPem,
  });
}

function freezeAttempt(attempt: PairingAttempt): PairingAttempt {
  return Object.freeze({
    kind: attempt.kind,
    attemptId: attempt.attemptId,
    codeDigest: attempt.codeDigest,
    storeIdentity: attempt.storeIdentity,
    deviceName: attempt.deviceName,
    ...(attempt.machineId === undefined ? {} : { machineId: attempt.machineId }),
    devicePrivateKeyPem: attempt.devicePrivateKeyPem,
    expectedDeviceDigest: attempt.expectedDeviceDigest,
  });
}

/** PKCS8 DER of an Ed25519 private key, before its 32-byte seed (RFC 8410). */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * The entry stores each key as its 32-byte seed and no public key: both the
 * PEM and the public key are deterministic projections of the seed.
 */
function seedOf(devicePrivateKeyPem: string): string {
  let der: Buffer;
  try {
    der = parsePkcs8Pem(devicePrivateKeyPem);
  } catch {
    throw new DeviceCredentialStoreError('device private key is not an Ed25519 key');
  }
  if (der.length !== 48 || !der.subarray(0, 16).equals(ED25519_PKCS8_PREFIX)) {
    throw new DeviceCredentialStoreError('device private key is not an Ed25519 key');
  }
  return der.subarray(16).toString('base64url');
}

function privateKeyPemOf(seed: unknown): string {
  if (typeof seed !== 'string' || !BASE64URL_43.test(seed)) throw new DeviceCredentialStoreError('OS credential entry has an invalid device key');
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed, 'base64url')]);
  return formatPkcs8Pem(der);
}

async function storedRecord(record: DeviceRecord): Promise<object> {
  const deviceKey = seedOf(record.devicePrivateKeyPem);
  if (await publicKeyOfPrivateKeyPem(record.devicePrivateKeyPem) !== record.devicePublicKey) {
    throw new DeviceCredentialStoreError('device public key does not match its private key');
  }
  return { deviceId: record.deviceId, tenantId: record.tenantId, deviceKey };
}

function storedAttempt(attempt: PairingAttempt): object {
  const { devicePrivateKeyPem, ...fields } = freezeAttempt(attempt);
  return { ...fields, deviceKey: seedOf(devicePrivateKeyPem) };
}

/** The asserts below check every field; a stored value that is not an object has no `deviceKey`. */
async function recordOfStored(value: unknown): Promise<DeviceRecord> {
  const { deviceKey, ...fields } = Object(value) as Record<string, unknown>;
  const devicePrivateKeyPem = privateKeyPemOf(deviceKey);
  const record = { ...fields, devicePublicKey: await publicKeyOfPrivateKeyPem(devicePrivateKeyPem), devicePrivateKeyPem };
  assertRecord(record);
  return freezeRecord(record);
}

function attemptOfStored(value: unknown): PairingAttempt {
  const { deviceKey, ...fields } = Object(value) as Record<string, unknown>;
  const attempt = { ...fields, devicePrivateKeyPem: privateKeyPemOf(deviceKey) };
  assertPairingAttempt(attempt);
  return freezeAttempt(attempt);
}

async function encode(authority: DeviceCredentialAuthority): Promise<string> {
  let stored: object;
  if (isEnrollmentWithAttempt(authority)) {
    assertEnrollmentWithAttempt(authority);
    stored = { kind: authority.kind, record: await storedRecord(authority.record), attempt: storedAttempt(authority.attempt) };
  } else if (isPairingAttempt(authority)) {
    assertPairingAttempt(authority);
    stored = storedAttempt(authority);
  } else {
    assertRecord(authority);
    stored = await storedRecord(authority);
  }
  const encoded = Buffer.from(JSON.stringify(stored), 'utf8').toString('base64');
  const value = `${ENCODED_PREFIX}${encoded}`;
  // The field bounds are a wire contract; this check on the encoded value is
  // what guarantees the entry fits. Windows generic-credential blobs are
  // limited, and a key authority is never truncated into a different one.
  if (Buffer.byteLength(value, 'utf8') > OS_CREDENTIAL_ENTRY_MAX_BYTES) {
    throw new DeviceCredentialStoreError('device credential exceeds the OS credential entry bound');
  }
  return value;
}

/**
 * The entry `replace(record)` writes: every field validated, encoded and
 * within {@link OS_CREDENTIAL_ENTRY_MAX_BYTES}, or a
 * {@link DeviceCredentialStoreError}. A pairing calls it before it writes
 * anything, whichever backend holds the enrollment.
 */
export async function encodeEnrollmentEntry(record: DeviceRecord): Promise<string> {
  return encode(record);
}

async function decode(value: string): Promise<DeviceCredentialAuthority> {
  if (!value.startsWith(ENCODED_PREFIX)) throw new DeviceCredentialUnknownEntryError();
  const encoded = value.slice(ENCODED_PREFIX.length);
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(encoded)) {
    throw new DeviceCredentialStoreError('OS credential entry is not strict base64');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) {
    throw new DeviceCredentialStoreError('OS credential entry is not canonical base64');
  }
  const raw = bytes.toString('utf8');
  if (!Buffer.from(raw, 'utf8').equals(bytes)) {
    throw new DeviceCredentialStoreError('OS credential entry is not valid UTF-8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DeviceCredentialStoreError('OS credential entry is not valid JSON');
  }
  if (typeof parsed === 'object' && parsed !== null && (parsed as Partial<PairingAttempt>).kind === 'pairing-attempt-v2') {
    return attemptOfStored(parsed);
  }
  if (typeof parsed === 'object' && parsed !== null && (parsed as Partial<EnrollmentWithAttempt>).kind === 'enrollment-with-attempt-v2') {
    const { record, attempt } = parsed as { record?: unknown; attempt?: unknown };
    return Object.freeze({ kind: 'enrollment-with-attempt-v2', record: await recordOfStored(record), attempt: attemptOfStored(attempt) });
  }
  return recordOfStored(parsed);
}

/**
 * Internal OS-backed authority for the device enrollment and private key, in
 * the entry `device-enrollment`.
 */
export class DeviceCredentialStore implements DeviceCredentialBackend {
  readonly #entry: OsCredentialEntry;

  constructor(options: OsCredentialEntryOptions) {
    this.#entry = new OsCredentialEntry({
      ...options, account: DEVICE_ENROLLMENT_ENTRY_ACCOUNT, label: 'BYOK device enrollment', subject: 'device credentials',
    });
  }

  async read(signal?: AbortSignal): Promise<DeviceRecord | undefined> {
    const authority = await this.#readAuthority(signal);
    if (authority === undefined || isPairingAttempt(authority)) return undefined;
    return isEnrollmentWithAttempt(authority) ? authority.record : authority;
  }

  async readPairingAttempt(signal?: AbortSignal): Promise<PairingAttempt | undefined> {
    const authority = await this.#readAuthority(signal);
    if (authority === undefined) return undefined;
    if (isEnrollmentWithAttempt(authority)) return authority.attempt;
    return isPairingAttempt(authority) ? authority : undefined;
  }

  async savePairingAttempt(attempt: PairingAttempt, signal?: AbortSignal): Promise<void> {
    assertPairingAttempt(attempt);
    const record = await this.read(signal);
    await this.#entry.replace(await encode(record === undefined
      ? attempt : { kind: 'enrollment-with-attempt-v2', record, attempt }), signal);
  }

  async #readAuthority(signal: AbortSignal | undefined): Promise<DeviceCredentialAuthority | undefined> {
    const raw = await this.#entry.read(signal);
    return raw === undefined ? undefined : decode(raw);
  }

  async replace(record: DeviceRecord, signal?: AbortSignal): Promise<void> {
    const encoded = await encodeEnrollmentEntry(record);
    // An entry this store cannot decode is refused, never overwritten.
    await this.#readAuthority(signal);
    await this.#entry.replace(encoded, signal);
  }

  /** Returns true only after the sole secret authority is confirmed absent. */
  async clear(signal?: AbortSignal): Promise<boolean> {
    const before = await this.#entry.read(signal);
    if (before === undefined) return false;
    try {
      await decode(before);
    } catch (error) {
      if (!(error instanceof DeviceCredentialUnknownEntryError)) throw error;
    }
    await this.#entry.delete(signal);
    if ((await this.#entry.read(signal)) !== undefined) {
      throw new DeviceCredentialStoreError('operating-system credential provider reported deletion but device credentials remain');
    }
    return true;
  }
}
