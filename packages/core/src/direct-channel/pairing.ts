import { randomBytes, sha256 } from '../crypto.js';
import { importP256PublicKey } from '../hpke.js';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveEcdhP256Bits,
  generateEcdhP256EphemeralRaw,
  hkdfSha256,
  type WebCryptoKey,
} from '../webcrypto.js';
import {
  assertExactKeys,
  concatBytes,
  constantTimeEqual,
  copyBytes,
  decodeBase64Url,
  decodePaddedPlaintext,
  encodeBase64Url,
  encodePaddedPlaintext,
  isPlainObject,
  lenPrefixed,
  parseStrictJsonObject,
  sanitizeJsonObject,
  u64be,
  utf8,
  type Bytes,
  type DirectChannelJsonObject,
} from './codec.js';
import { DirectChannelError } from './errors.js';
import type { PairedHostRecord } from './key-store.js';
import {
  DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  DIRECT_CHANNEL_ID_BYTES,
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  deriveHostKeyId,
  derivePhoneIdBytes,
  signP256Raw,
  validateP256PublicKey,
  verifyP256Raw,
  type HostStaticKeys,
  type PhoneIdentityKeys,
} from './keys.js';
import {
  DIRECT_CHANNEL_SUITE,
  DIRECT_CHANNEL_VERSION,
  assertSupportedTrustMode,
  type DirectChannelTrustMode,
} from './trust.js';

export const DIRECT_CHANNEL_PAIRING_SECRET_BYTES = 16;
export const DIRECT_CHANNEL_NONCE_BYTES = 32;
export const DIRECT_CHANNEL_DEFAULT_CLOCK_SKEW_MS = 300_000;

const QR_URI_PREFIX = 'byok-remote://v1/pair?';
const PAIR_SECRET_DOMAIN = 'byok-direct-pair-secret-v1\n';
const PAIR_AAD_DOMAIN = 'byok-direct-pair-aad-v1\n';
const PAIR_BIND_DOMAIN = 'byok-direct-pair-bind-v1\n';
const PAIR_POP_DOMAIN = 'byok-direct-pair-pop-v1\n';
const PAIR_CONFIRM_AAD_DOMAIN = 'byok-direct-pair-confirm-aad-v1\n';
const PAIR_CONFIRM_SIG_DOMAIN = 'byok-direct-pair-confirm-sig-v1\n';
const PAIR_INFO_REQ_KEY = 'byok-direct-pair-req-key-v1';
const PAIR_INFO_REQ_NONCE = 'byok-direct-pair-req-nonce-v1';
const PAIR_INFO_RESP_KEY = 'byok-direct-pair-resp-key-v1';
const PAIR_INFO_RESP_NONCE = 'byok-direct-pair-resp-nonce-v1';
const AEAD_TAG_BYTES = 16;
const PAIR_MAX_PLAINTEXT_BYTES = 16 * 1024;
const MAX_PHONE_LABEL_CODEPOINTS = 128;
const MAX_PHONE_LABEL_BYTES = 256;

export interface QrPairingPayload {
  readonly version: typeof DIRECT_CHANNEL_VERSION;
  readonly trustMode: DirectChannelTrustMode;
  readonly hostUrl: string;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
  readonly hostKeyId: string;
  readonly pairingSecret: Uint8Array;
}

export interface PairingRequestMessage {
  readonly type: 'pairing_request';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly suite: typeof DIRECT_CHANNEL_SUITE;
  readonly trustMode: DirectChannelTrustMode;
  readonly hostKeyId: string;
  readonly phonePairEphPub: string;
  readonly clientPairingNonce: string;
  readonly issuedAtMs: number;
  readonly ciphertext: string;
}

export interface PairingConfirmationMessage {
  readonly type: 'pairing_confirmation';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly suite: typeof DIRECT_CHANNEL_SUITE;
  readonly trustMode: DirectChannelTrustMode;
  readonly hostKeyId: string;
  readonly ciphertext: string;
  readonly hostConfirmSig: string;
}

export interface PendingPairingState {
  readonly trustMode: DirectChannelTrustMode;
  readonly hostUrl: string;
  readonly hostKeyId: string;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
  readonly phoneId: string;
  readonly respKey: Bytes;
  readonly respNonce: Bytes;
  readonly pairingBindingHash: Bytes;
  consumed: boolean;
}

export interface PairingCommitInput {
  readonly phoneId: string;
  readonly phoneIdBytes: Uint8Array;
  readonly phoneSignPublicKey: Uint8Array;
  readonly phoneLabel: string;
  readonly trustMode: DirectChannelTrustMode;
  readonly pairedAtMs: number;
}

export type PairingCommitResult =
  | { readonly ok: true; readonly committedAtMs: number }
  | { readonly ok: false; readonly reason: string };

/** Generates a 128-bit CSPRNG single-use `pairingSecret`. */
export function generatePairingSecret(): Uint8Array {
  return randomBytes(DIRECT_CHANNEL_PAIRING_SECRET_BYTES);
}

function normalizeHostUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024 || /[\u0000-\u001f\u007f\s]/u.test(raw)) {
    throw new DirectChannelError('pairing_invalid', 'hostUrl must be a valid https URL without whitespace or control characters');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (cause) {
    throw new DirectChannelError('pairing_invalid', 'hostUrl is not a valid URL', { cause });
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) {
    throw new DirectChannelError('pairing_invalid', 'hostUrl must use the https: scheme');
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new DirectChannelError('pairing_invalid', 'hostUrl must not include credentials, query parameters, or fragments');
  }
  const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/u, '');
  return `${parsed.origin}${cleanPath}`;
}

function normalizePhoneLabel(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new DirectChannelError('pairing_invalid', 'phoneLabel must be a string');
  }
  const trimmed = raw.trim();
  const codepoints = [...trimmed].length;
  if (
    trimmed.length === 0
    || codepoints > MAX_PHONE_LABEL_CODEPOINTS
    || utf8(trimmed).byteLength > MAX_PHONE_LABEL_BYTES
    || /[\u0000-\u001f\u007f]/u.test(trimmed)
  ) {
    throw new DirectChannelError('pairing_invalid', 'phoneLabel must be 1..128 non-control characters (<= 256 UTF-8 bytes)');
  }
  return trimmed;
}

function validatePairingSecret(secret: unknown): Bytes {
  if (!(secret instanceof Uint8Array) || secret.byteLength !== DIRECT_CHANNEL_PAIRING_SECRET_BYTES) {
    throw new DirectChannelError('pairing_invalid', 'pairingSecret must be exactly 16 bytes');
  }
  return copyBytes(secret);
}

/** Encodes a `qr-pinned` QR pairing payload URI after validating keys, `hostKeyId`, URL, and 128-bit secret. */
export async function encodeQrPairingPayload(input: {
  readonly hostUrl: string;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
  readonly hostKeyId?: string;
  readonly pairingSecret: Uint8Array;
  readonly trustMode?: DirectChannelTrustMode;
}): Promise<string> {
  const trustMode = assertSupportedTrustMode(input.trustMode ?? 'qr-pinned');
  const hostUrl = normalizeHostUrl(input.hostUrl);
  const hostSignPublicKey = await validateP256PublicKey(input.hostSignPublicKey);
  const hostKemPublicKey = await validateP256PublicKey(input.hostKemPublicKey);
  const hostKeyId = await deriveHostKeyId(hostSignPublicKey, hostKemPublicKey);
  if (input.hostKeyId !== undefined && input.hostKeyId !== hostKeyId) {
    throw new DirectChannelError('pairing_invalid', 'hostKeyId does not match Host public keys');
  }
  const pairingSecret = validatePairingSecret(input.pairingSecret);
  return `${QR_URI_PREFIX}t=${trustMode}&u=${encodeURIComponent(hostUrl)}&s=${encodeBase64Url(hostSignPublicKey)}&k=${encodeBase64Url(hostKemPublicKey)}&id=${hostKeyId}&p=${encodeBase64Url(pairingSecret)}`;
}

/** Decodes and cryptographically validates a `qr-pinned` QR pairing payload URI, failing closed on any tamper or unknown trustMode. */
export async function decodeQrPairingPayload(text: unknown): Promise<QrPairingPayload> {
  if (
    typeof text !== 'string'
    || !text.startsWith(QR_URI_PREFIX)
    || text.includes('#')
    || /[\u0000-\u001f\u007f\s]/u.test(text)
  ) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing payload has invalid URI prefix or characters');
  }
  const query = text.slice(QR_URI_PREFIX.length);
  if (query.length === 0) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing payload has empty parameters');
  }
  const fields = new Map<string, string>();
  const expectedKeys = new Set(['t', 'u', 's', 'k', 'id', 'p']);
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw new DirectChannelError('pairing_invalid', 'QR pairing payload contains malformed parameter');
    }
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!expectedKeys.has(key) || fields.has(key)) {
      throw new DirectChannelError('pairing_invalid', 'QR pairing payload contains unknown or duplicate parameter');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(val);
    } catch (cause) {
      throw new DirectChannelError('pairing_invalid', 'QR pairing payload contains invalid percent encoding', { cause });
    }
    fields.set(key, decoded);
  }
  if (fields.size !== expectedKeys.size) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing payload is missing required parameters');
  }
  const trustMode = assertSupportedTrustMode(fields.get('t'));
  const hostUrl = normalizeHostUrl(fields.get('u'));
  const hostSignPublicKey = await validateP256PublicKey(
    decodeBase64Url(fields.get('s'), 's', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const hostKemPublicKey = await validateP256PublicKey(
    decodeBase64Url(fields.get('k'), 'k', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const expectedHostKeyId = await deriveHostKeyId(hostSignPublicKey, hostKemPublicKey);
  const hostKeyId = fields.get('id')!;
  decodeBase64Url(hostKeyId, 'id', DIRECT_CHANNEL_ID_BYTES);
  if (hostKeyId !== expectedHostKeyId) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing hostKeyId does not match Host public keys');
  }
  const pairingSecret = decodeBase64Url(fields.get('p'), 'p', DIRECT_CHANNEL_PAIRING_SECRET_BYTES);
  return {
    version: DIRECT_CHANNEL_VERSION,
    trustMode,
    hostUrl,
    hostSignPublicKey,
    hostKemPublicKey,
    hostKeyId,
    pairingSecret,
  };
}

function buildPairingAad(params: {
  readonly trustMode: DirectChannelTrustMode;
  readonly hostKeyIdBytes: Uint8Array;
  readonly hostUrl: string;
  readonly phonePairEphPub: Uint8Array;
  readonly clientPairingNonce: Uint8Array;
  readonly issuedAtMs: number;
}): Bytes {
  return concatBytes(
    utf8(PAIR_AAD_DOMAIN),
    Uint8Array.of(DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8(params.trustMode)),
    params.hostKeyIdBytes,
    lenPrefixed(utf8(params.hostUrl)),
    params.phonePairEphPub,
    params.clientPairingNonce,
    u64be(params.issuedAtMs),
  );
}

async function derivePairingMaterial(params: {
  readonly dh: Uint8Array;
  readonly pairingSecret: Uint8Array;
  readonly pairingAad: Uint8Array;
}): Promise<{
  readonly reqKey: Bytes;
  readonly reqNonce: Bytes;
  readonly respKey: Bytes;
  readonly respNonce: Bytes;
}> {
  const ikm = concatBytes(params.dh, params.pairingSecret);
  const salt = await sha256(params.pairingAad);
  try {
    const [reqKey, reqNonce, respKey, respNonce] = await Promise.all([
      hkdfSha256(ikm, salt, utf8(PAIR_INFO_REQ_KEY), 32),
      hkdfSha256(ikm, salt, utf8(PAIR_INFO_REQ_NONCE), 12),
      hkdfSha256(ikm, salt, utf8(PAIR_INFO_RESP_KEY), 32),
      hkdfSha256(ikm, salt, utf8(PAIR_INFO_RESP_NONCE), 12),
    ]);
    return {
      reqKey: reqKey as Bytes,
      reqNonce: reqNonce as Bytes,
      respKey: respKey as Bytes,
      respNonce: respNonce as Bytes,
    };
  } finally {
    ikm.fill(0);
  }
}

async function computePairingBindingHash(params: {
  readonly pairingAad: Uint8Array;
  readonly pairingSecret: Uint8Array;
  readonly phoneIdBytes: Uint8Array;
  readonly phoneSignPublicKey: Uint8Array;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKemPublicKey: Uint8Array;
}): Promise<Bytes> {
  const pairingSecretHash = await sha256(concatBytes(utf8(PAIR_SECRET_DOMAIN), params.pairingSecret));
  return sha256(
    concatBytes(
      utf8(PAIR_BIND_DOMAIN),
      params.pairingAad,
      pairingSecretHash,
      params.phoneIdBytes,
      params.phoneSignPublicKey,
      params.hostSignPublicKey,
      params.hostKemPublicKey,
    ),
  ) as Promise<Bytes>;
}

/** @internal Deterministic randomness override for golden vector tests only. */
export interface PairingRandomnessOverride {
  readonly ephemeralKeyPair: { readonly privateKey: WebCryptoKey; readonly publicKey: Uint8Array };
  readonly clientPairingNonce: Uint8Array;
}

/** @internal Used by golden vector tests only. Production always uses `createPairingRequest`. */
export async function createPairingRequestWithRandomness(
  input: {
    readonly qr: QrPairingPayload;
    readonly phoneKeys: PhoneIdentityKeys;
    readonly phoneLabel: string;
    readonly issuedAtMs: number;
  },
  randomness?: PairingRandomnessOverride,
): Promise<{ readonly request: PairingRequestMessage; readonly pending: PendingPairingState }> {
  const trustMode = assertSupportedTrustMode(input.qr.trustMode);
  if (input.qr.version !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('pairing_invalid', 'Unsupported QR pairing version');
  }
  const hostUrl = normalizeHostUrl(input.qr.hostUrl);
  const hostSignPublicKey = await validateP256PublicKey(input.qr.hostSignPublicKey);
  const hostKemPublicKey = await validateP256PublicKey(input.qr.hostKemPublicKey);
  const hostKeyId = await deriveHostKeyId(hostSignPublicKey, hostKemPublicKey);
  if (input.qr.hostKeyId !== hostKeyId) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing hostKeyId mismatch');
  }
  const pairingSecret = validatePairingSecret(input.qr.pairingSecret);
  const phoneSignPublicKey = await validateP256PublicKey(input.phoneKeys.signingPublicKey);
  const phoneIdBytes = await derivePhoneIdBytes(phoneSignPublicKey);
  if (!constantTimeEqual(phoneIdBytes, input.phoneKeys.phoneIdBytes)) {
    throw new DirectChannelError('invalid_input', 'Phone identity key bytes mismatch');
  }
  if (
    constantTimeEqual(phoneSignPublicKey, hostSignPublicKey)
    || constantTimeEqual(phoneSignPublicKey, hostKemPublicKey)
  ) {
    throw new DirectChannelError('invalid_public_key', 'Phone key must not equal Host keys');
  }
  const phoneLabel = normalizePhoneLabel(input.phoneLabel);
  if (!Number.isSafeInteger(input.issuedAtMs) || input.issuedAtMs < 0) {
    throw new DirectChannelError('invalid_input', 'issuedAtMs must be a non-negative safe integer');
  }

  const eph = randomness?.ephemeralKeyPair ?? (await generateEcdhP256EphemeralRaw());
  const phonePairEphPub = await validateP256PublicKey(eph.publicKey);
  const clientPairingNonce = randomness
    ? copyBytes(randomness.clientPairingNonce)
    : randomBytes(DIRECT_CHANNEL_NONCE_BYTES);
  if (clientPairingNonce.byteLength !== DIRECT_CHANNEL_NONCE_BYTES) {
    throw new DirectChannelError('invalid_input', 'clientPairingNonce must be 32 bytes');
  }

  const hostKemKey = await importP256PublicKey(hostKemPublicKey);
  const dh = await deriveEcdhP256Bits(eph.privateKey, hostKemKey);
  const hostKeyIdBytes = decodeBase64Url(hostKeyId, 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  const pairingAad = buildPairingAad({
    trustMode,
    hostKeyIdBytes,
    hostUrl,
    phonePairEphPub,
    clientPairingNonce,
    issuedAtMs: input.issuedAtMs,
  });
  const material = await derivePairingMaterial({ dh, pairingSecret, pairingAad });
  dh.fill(0);

  let paddedPlaintext: Bytes | undefined;
  try {
    const pairingBindingHash = await computePairingBindingHash({
      pairingAad,
      pairingSecret,
      phoneIdBytes,
      phoneSignPublicKey,
      hostSignPublicKey,
      hostKemPublicKey,
    });
    const phonePopSig = await signP256Raw(
      input.phoneKeys.signingPublicJwk,
      input.phoneKeys.signingPrivateKey,
      concatBytes(utf8(PAIR_POP_DOMAIN), pairingBindingHash),
    );
    const innerBytes = utf8(
      JSON.stringify({
        phoneSignPublicKey: encodeBase64Url(phoneSignPublicKey),
        phoneLabel,
        phonePopSig: encodeBase64Url(phonePopSig),
      }),
    );
    paddedPlaintext = encodePaddedPlaintext(innerBytes, PAIR_MAX_PLAINTEXT_BYTES);
    const ciphertext = await aesGcmEncrypt({
      key: material.reqKey,
      nonce: material.reqNonce,
      aad: pairingAad,
      plaintext: paddedPlaintext,
    });
    return {
      request: {
        type: 'pairing_request',
        v: DIRECT_CHANNEL_VERSION,
        suite: DIRECT_CHANNEL_SUITE,
        trustMode,
        hostKeyId,
        phonePairEphPub: encodeBase64Url(phonePairEphPub),
        clientPairingNonce: encodeBase64Url(clientPairingNonce),
        issuedAtMs: input.issuedAtMs,
        ciphertext: encodeBase64Url(ciphertext),
      },
      pending: {
        trustMode,
        hostUrl,
        hostKeyId,
        hostSignPublicKey,
        hostKemPublicKey,
        phoneId: encodeBase64Url(phoneIdBytes),
        respKey: material.respKey,
        respNonce: material.respNonce,
        pairingBindingHash,
        consumed: false,
      },
    };
  } catch (err) {
    material.respKey.fill(0);
    material.respNonce.fill(0);
    throw err;
  } finally {
    material.reqKey.fill(0);
    material.reqNonce.fill(0);
    paddedPlaintext?.fill(0);
    pairingSecret.fill(0);
  }
}

/** Creates an encrypted, mutually bound pairing request and returns in-memory `pending` state for post-commit verification. */
export async function createPairingRequest(input: {
  readonly qr: QrPairingPayload;
  readonly phoneKeys: PhoneIdentityKeys;
  readonly phoneLabel: string;
  readonly issuedAtMs: number;
}): Promise<{ readonly request: PairingRequestMessage; readonly pending: PendingPairingState }> {
  return createPairingRequestWithRandomness(input);
}

/**
 * Verifies a sealed pairing request, runs the Host's atomic `commitPairing` authority,
 * and issues a Host-authenticated, transcript-bound post-commit confirmation ONLY if commit succeeds.
 */
export async function redeemPairingRequest(input: {
  readonly request: unknown;
  readonly hostKeys: HostStaticKeys;
  readonly activeQr: {
    readonly hostUrl: string;
    readonly pairingSecret: Uint8Array;
    readonly expiresAtMs: number;
  };
  readonly hostMetadata: DirectChannelJsonObject;
  readonly nowMs: number;
  readonly maxClockSkewMs?: number;
  readonly commitPairing: (commit: PairingCommitInput) => Promise<PairingCommitResult>;
}): Promise<
  | {
      readonly ok: true;
      readonly phoneId: string;
      readonly phoneIdBytes: Uint8Array;
      readonly phoneSignPublicKey: Uint8Array;
      readonly phoneLabel: string;
      readonly confirmation: PairingConfirmationMessage;
    }
  | { readonly ok: false; readonly reason: 'pairing_invalid' | 'pairing_expired' | 'pairing_commit_rejected' }
> {
  const hostUrl = normalizeHostUrl(input.activeQr.hostUrl);
  const pairingSecret = validatePairingSecret(input.activeQr.pairingSecret);
  const hostMetadata = sanitizeJsonObject(input.hostMetadata, 'hostMetadata');
  if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0) {
    throw new DirectChannelError('invalid_input', 'nowMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(input.activeQr.expiresAtMs) || input.activeQr.expiresAtMs < 0) {
    throw new DirectChannelError('invalid_input', 'activeQr.expiresAtMs must be a non-negative safe integer');
  }
  const maxClockSkewMs = input.maxClockSkewMs ?? DIRECT_CHANNEL_DEFAULT_CLOCK_SKEW_MS;
  if (!Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0) {
    throw new DirectChannelError('invalid_input', 'maxClockSkewMs must be a non-negative safe integer');
  }

  const encodeConfirmation = (committedAtMs: number): Bytes => encodePaddedPlaintext(
    utf8(JSON.stringify({ committedAtMs, hostMetadata })),
    PAIR_MAX_PLAINTEXT_BYTES,
  );

  try {
    // The commit spends the single-use QR secret, so an oversized confirmation must throw before it.
    encodeConfirmation(Number.MAX_SAFE_INTEGER);
    if (input.nowMs > input.activeQr.expiresAtMs) {
      return { ok: false, reason: 'pairing_expired' };
    }
    if (!isPlainObject(input.request)) {
      return { ok: false, reason: 'pairing_invalid' };
    }
    try {
      assertExactKeys(
        input.request,
        ['type', 'v', 'suite', 'trustMode', 'hostKeyId', 'phonePairEphPub', 'clientPairingNonce', 'issuedAtMs', 'ciphertext'],
        'PairingRequestMessage',
      );
    } catch {
      return { ok: false, reason: 'pairing_invalid' };
    }
    if (
      input.request['type'] !== 'pairing_request'
      || input.request['v'] !== DIRECT_CHANNEL_VERSION
      || input.request['suite'] !== DIRECT_CHANNEL_SUITE
      || input.request['trustMode'] !== 'qr-pinned'
      || input.request['hostKeyId'] !== input.hostKeys.hostKeyId
    ) {
      return { ok: false, reason: 'pairing_invalid' };
    }
    const issuedAtMs = input.request['issuedAtMs'];
    if (
      typeof issuedAtMs !== 'number'
      || !Number.isSafeInteger(issuedAtMs)
      || issuedAtMs < 0
      || Math.abs(input.nowMs - issuedAtMs) > maxClockSkewMs
    ) {
      return { ok: false, reason: 'pairing_invalid' };
    }

    let phonePairEphPub: Bytes;
    let clientPairingNonce: Bytes;
    let ciphertext: Bytes;
    try {
      phonePairEphPub = await validateP256PublicKey(
        decodeBase64Url(input.request['phonePairEphPub'], 'phonePairEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
      );
      clientPairingNonce = decodeBase64Url(
        input.request['clientPairingNonce'],
        'clientPairingNonce',
        DIRECT_CHANNEL_NONCE_BYTES,
      );
      ciphertext = decodeBase64Url(input.request['ciphertext'], 'ciphertext');
    } catch {
      return { ok: false, reason: 'pairing_invalid' };
    }
    if (ciphertext.byteLength < 256 + AEAD_TAG_BYTES || ciphertext.byteLength > PAIR_MAX_PLAINTEXT_BYTES + 1024) {
      return { ok: false, reason: 'pairing_invalid' };
    }

    let dh: Bytes;
    try {
      const ephKey = await importP256PublicKey(phonePairEphPub);
      dh = await deriveEcdhP256Bits(input.hostKeys.kemPrivateKey, ephKey);
    } catch {
      return { ok: false, reason: 'pairing_invalid' };
    }

    const pairingAad = buildPairingAad({
      trustMode: 'qr-pinned',
      hostKeyIdBytes: input.hostKeys.hostKeyIdBytes,
      hostUrl,
      phonePairEphPub,
      clientPairingNonce,
      issuedAtMs,
    });
    const material = await derivePairingMaterial({ dh, pairingSecret, pairingAad });
    dh.fill(0);

    let padded: Bytes | undefined;
    try {
      try {
        padded = await aesGcmDecrypt({
          key: material.reqKey,
          nonce: material.reqNonce,
          aad: pairingAad,
          ciphertext,
        });
      } catch {
        return { ok: false, reason: 'pairing_invalid' };
      }

      let innerObj: DirectChannelJsonObject;
      let phoneSignPublicKey: Bytes;
      let phoneLabel: string;
      let phonePopSig: Bytes;
      let phoneIdBytes: Uint8Array;
      let pairingBindingHash: Bytes;
      try {
        const innerBytes = decodePaddedPlaintext(padded, PAIR_MAX_PLAINTEXT_BYTES);
        innerObj = parseStrictJsonObject(innerBytes, 'PairingRequestPayload');
        assertExactKeys(innerObj, ['phoneSignPublicKey', 'phoneLabel', 'phonePopSig'], 'PairingRequestPayload');
        phoneSignPublicKey = await validateP256PublicKey(
          decodeBase64Url(innerObj['phoneSignPublicKey'], 'phoneSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
        );
        if (
          constantTimeEqual(phoneSignPublicKey, input.hostKeys.signingPublicKey)
          || constantTimeEqual(phoneSignPublicKey, input.hostKeys.kemPublicKey)
        ) {
          return { ok: false, reason: 'pairing_invalid' };
        }
        phoneLabel = normalizePhoneLabel(innerObj['phoneLabel']);
        phonePopSig = decodeBase64Url(innerObj['phonePopSig'], 'phonePopSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
        phoneIdBytes = await derivePhoneIdBytes(phoneSignPublicKey);
        pairingBindingHash = await computePairingBindingHash({
          pairingAad,
          pairingSecret,
          phoneIdBytes,
          phoneSignPublicKey,
          hostSignPublicKey: input.hostKeys.signingPublicKey,
          hostKemPublicKey: input.hostKeys.kemPublicKey,
        });
        const popOk = await verifyP256Raw(
          phoneSignPublicKey,
          phonePopSig,
          concatBytes(utf8(PAIR_POP_DOMAIN), pairingBindingHash),
        );
        if (!popOk) return { ok: false, reason: 'pairing_invalid' };
      } catch {
        return { ok: false, reason: 'pairing_invalid' };
      } finally {
        padded.fill(0);
      }

      const phoneId = encodeBase64Url(phoneIdBytes);
      let commitResult: PairingCommitResult;
      try {
        commitResult = await input.commitPairing({
          phoneId,
          phoneIdBytes,
          phoneSignPublicKey,
          phoneLabel,
          trustMode: 'qr-pinned',
          pairedAtMs: input.nowMs,
        });
      } catch {
        return { ok: false, reason: 'pairing_commit_rejected' };
      }
      if (!commitResult.ok || !Number.isSafeInteger(commitResult.committedAtMs) || commitResult.committedAtMs < 0) {
        return { ok: false, reason: 'pairing_commit_rejected' };
      }

      const confirmAad = concatBytes(utf8(PAIR_CONFIRM_AAD_DOMAIN), pairingBindingHash);
      const respPlaintext = encodeConfirmation(commitResult.committedAtMs);
      let confirmCiphertext: Bytes;
      try {
        confirmCiphertext = await aesGcmEncrypt({
          key: material.respKey,
          nonce: material.respNonce,
          aad: confirmAad,
          plaintext: respPlaintext,
        });
      } finally {
        respPlaintext.fill(0);
      }
      const confirmCiphertextHash = await sha256(confirmCiphertext);
      const hostConfirmSig = await signP256Raw(
        input.hostKeys.signingPublicJwk,
        input.hostKeys.signingPrivateKey,
        concatBytes(utf8(PAIR_CONFIRM_SIG_DOMAIN), pairingBindingHash, confirmCiphertextHash),
      );
      return {
        ok: true,
        phoneId,
        phoneIdBytes,
        phoneSignPublicKey,
        phoneLabel,
        confirmation: {
          type: 'pairing_confirmation',
          v: DIRECT_CHANNEL_VERSION,
          suite: DIRECT_CHANNEL_SUITE,
          trustMode: 'qr-pinned',
          hostKeyId: input.hostKeys.hostKeyId,
          ciphertext: encodeBase64Url(confirmCiphertext),
          hostConfirmSig: encodeBase64Url(hostConfirmSig),
        },
      };
    } finally {
      material.reqKey.fill(0);
      material.reqNonce.fill(0);
      material.respKey.fill(0);
      material.respNonce.fill(0);
    }
  } finally {
    pairingSecret.fill(0);
  }
}

/**
 * Verifies the Host's post-commit transcript-bound pairing confirmation before the client
 * persists the paired Host record to `ClientKeyStore`.
 */
export async function verifyPairingConfirmation(input: {
  readonly pending: PendingPairingState;
  readonly confirmation: unknown;
}): Promise<{ readonly pairedHost: PairedHostRecord; readonly hostMetadata: DirectChannelJsonObject }> {
  const { pending, confirmation } = input;
  if (pending.consumed) {
    throw new DirectChannelError('pairing_invalid', 'Pending pairing state has already been consumed');
  }
  if (!isPlainObject(confirmation)) {
    throw new DirectChannelError('pairing_invalid', 'PairingConfirmationMessage must be a plain object');
  }
  assertExactKeys(
    confirmation,
    ['type', 'v', 'suite', 'trustMode', 'hostKeyId', 'ciphertext', 'hostConfirmSig'],
    'PairingConfirmationMessage',
  );
  if (confirmation['type'] !== 'pairing_confirmation' || confirmation['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('pairing_invalid', 'Invalid pairing confirmation type or version');
  }
  if (confirmation['suite'] !== DIRECT_CHANNEL_SUITE) {
    throw new DirectChannelError('pairing_invalid', 'Unsupported pairing confirmation cipher suite');
  }
  const trustMode = assertSupportedTrustMode(confirmation['trustMode']);
  if (trustMode !== pending.trustMode || confirmation['hostKeyId'] !== pending.hostKeyId) {
    throw new DirectChannelError('pairing_invalid', 'Pairing confirmation identity mismatch');
  }

  const confirmCiphertext = decodeBase64Url(confirmation['ciphertext'], 'ciphertext');
  const hostConfirmSig = decodeBase64Url(
    confirmation['hostConfirmSig'],
    'hostConfirmSig',
    DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  );
  const confirmCiphertextHash = await sha256(confirmCiphertext);
  const sigOk = await verifyP256Raw(
    pending.hostSignPublicKey,
    hostConfirmSig,
    concatBytes(utf8(PAIR_CONFIRM_SIG_DOMAIN), pending.pairingBindingHash, confirmCiphertextHash),
  );
  if (!sigOk) {
    throw new DirectChannelError('pairing_invalid', 'Pairing confirmation Host signature verification failed');
  }

  const confirmAad = concatBytes(utf8(PAIR_CONFIRM_AAD_DOMAIN), pending.pairingBindingHash);
  let padded: Bytes;
  try {
    padded = await aesGcmDecrypt({
      key: pending.respKey,
      nonce: pending.respNonce,
      aad: confirmAad,
      ciphertext: confirmCiphertext,
    });
  } catch (cause) {
    throw new DirectChannelError('decrypt_failed', 'Pairing confirmation decryption failed', { cause });
  }

  try {
    const inner = decodePaddedPlaintext(padded, PAIR_MAX_PLAINTEXT_BYTES);
    const payload = parseStrictJsonObject(inner, 'PairingConfirmationPayload');
    assertExactKeys(payload, ['committedAtMs', 'hostMetadata'], 'PairingConfirmationPayload');
    const committedAtMs = payload['committedAtMs'];
    if (typeof committedAtMs !== 'number' || !Number.isSafeInteger(committedAtMs) || committedAtMs < 0) {
      throw new DirectChannelError('pairing_invalid', 'Pairing confirmation committedAtMs is invalid');
    }
    const hostMetadata = sanitizeJsonObject(payload['hostMetadata'], 'hostMetadata');
    pending.consumed = true;
    pending.respKey.fill(0);
    pending.respNonce.fill(0);
    const pairedHost: PairedHostRecord = {
      v: 1,
      trustMode: pending.trustMode,
      hostUrl: pending.hostUrl,
      hostKeyId: pending.hostKeyId,
      hostSignPublicKey: encodeBase64Url(pending.hostSignPublicKey),
      hostKemPublicKey: encodeBase64Url(pending.hostKemPublicKey),
      phoneId: pending.phoneId,
      pairedAtMs: committedAtMs,
      hostMetadata,
    };
    return { pairedHost, hostMetadata };
  } finally {
    padded.fill(0);
  }
}
