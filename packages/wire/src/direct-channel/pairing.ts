import { randomBytes, sha256 } from '../crypto.js';
import { importP256PublicKey } from '../hpke.js';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  deriveEcdhP256Bits,
  generateEcdhP256EphemeralRaw,
  hkdfSha256,
} from '../webcrypto.js';
import {
  assertExactKeys,
  concatBytes,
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
import {
  DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  DIRECT_CHANNEL_ID_BYTES,
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  HostIdentity,
  hostPrivateKeys,
  hostUses,
  idBytes,
  phoneIdOf,
  phoneSigningKey,
  signP256Raw,
  validateP256PublicKey,
  verifyP256Raw,
  type HostKeys,
  type PhoneId,
  type PhoneKeys,
} from './keys.js';
import { pairedHost, type PairedHost } from './paired-host.js';
import {
  DIRECT_CHANNEL_SUITE,
  DIRECT_CHANNEL_TRUST_MODE,
  DIRECT_CHANNEL_VERSION,
  assertSupportedTrustMode,
  type DirectChannelTrustMode,
} from './trust.js';

export const DIRECT_CHANNEL_PAIRING_SECRET_BYTES = 16;
export const DIRECT_CHANNEL_NONCE_BYTES = 32;
export const MAX_CLOCK_SKEW_MS = 300_000;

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

/** The key and the nonce that seal the confirmation. */
interface ResponseKey {
  readonly key: Bytes;
  readonly nonce: Bytes;
}

function wipeResponseKey(response: ResponseKey | undefined): void {
  response?.key.fill(0);
  response?.nonce.fill(0);
}

/** Set by the static blocks below. The caller zeroes the copy that it gets. */
let secretBytes: (secret: PairingSecret) => Bytes;
let qrSecretBytes: (qr: QrPayload) => Bytes;

/** The single-use secret in a QR code. The bytes are only in the text of the code. */
export class PairingSecret {
  readonly #bytes: Bytes;
  #wiped = false;

  static {
    secretBytes = (secret) => {
      if (secret.#wiped) throw new DirectChannelError('pairing_invalid', 'Pairing secret was wiped');
      return copyBytes(secret.#bytes);
    };
  }

  private constructor(bytes: Bytes) {
    this.#bytes = bytes;
  }

  static generate(): PairingSecret {
    return new PairingSecret(randomBytes(DIRECT_CHANNEL_PAIRING_SECRET_BYTES) as Bytes);
  }

  static fromBytes(bytes: Uint8Array): PairingSecret {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== DIRECT_CHANNEL_PAIRING_SECRET_BYTES) {
      throw new DirectChannelError('pairing_invalid', 'pairingSecret must be exactly 16 bytes');
    }
    return new PairingSecret(copyBytes(bytes));
  }

  copy(): PairingSecret {
    return new PairingSecret(secretBytes(this));
  }

  /** Every later use of this secret throws. */
  wipe(): void {
    this.#wiped = true;
    this.#bytes.fill(0);
  }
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

/** The content of the QR code that a Host shows. */
export class QrPayload {
  readonly hostUrl: string;
  readonly host: HostIdentity;
  readonly #secret: PairingSecret;

  /** Keeps a copy of the secret. */
  constructor(hostUrl: string, host: HostIdentity, secret: PairingSecret) {
    this.hostUrl = normalizeHostUrl(hostUrl);
    this.host = host;
    this.#secret = secret.copy();
  }

  static {
    qrSecretBytes = (qr) => secretBytes(qr.#secret);
  }

  /** Refuses every change of the text and every trust mode but `qr-pinned`. */
  static async decode(text: unknown): Promise<QrPayload> {
    return decodeQrPayload(text);
  }

  /** The text of the code. It contains the pairing secret. */
  toUri(): string {
    const secret = qrSecretBytes(this);
    try {
      return `${QR_URI_PREFIX}t=${DIRECT_CHANNEL_TRUST_MODE}&u=${encodeURIComponent(this.hostUrl)}&s=${encodeBase64Url(this.host.signingKey)}&k=${encodeBase64Url(this.host.kemKey)}&id=${this.host.id}&p=${encodeBase64Url(secret)}`;
    } finally {
      secret.fill(0);
    }
  }

  /** Wipes the secret. The code can no longer be shown, scanned or redeemed. */
  wipe(): void {
    this.#secret.wipe();
  }
}

async function decodeQrPayload(text: unknown): Promise<QrPayload> {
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
  assertSupportedTrustMode(fields.get('t'));
  const hostUrl = normalizeHostUrl(fields.get('u'));
  const hostSignPublicKey = await validateP256PublicKey(
    decodeBase64Url(fields.get('s'), 's', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const hostKemPublicKey = await validateP256PublicKey(
    decodeBase64Url(fields.get('k'), 'k', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const host = await HostIdentity.from(hostSignPublicKey, hostKemPublicKey);
  decodeBase64Url(fields.get('id'), 'id', DIRECT_CHANNEL_ID_BYTES);
  if (fields.get('id') !== host.id) {
    throw new DirectChannelError('pairing_invalid', 'QR pairing hostKeyId does not match Host public keys');
  }
  const bytes = decodeBase64Url(fields.get('p'), 'p', DIRECT_CHANNEL_PAIRING_SECRET_BYTES);
  const secret = PairingSecret.fromBytes(bytes);
  bytes.fill(0);
  try {
    return new QrPayload(hostUrl, host, secret);
  } finally {
    secret.wipe();
  }
}

function buildPairingAad(params: {
  readonly host: HostIdentity;
  readonly hostUrl: string;
  readonly phonePairEphPub: Uint8Array;
  readonly clientPairingNonce: Uint8Array;
  readonly issuedAtMs: number;
}): Bytes {
  return concatBytes(
    utf8(PAIR_AAD_DOMAIN),
    Uint8Array.of(DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8(DIRECT_CHANNEL_TRUST_MODE)),
    idBytes(params.host.id),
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
  readonly phoneSigningKey: Uint8Array;
  readonly host: HostIdentity;
}): Promise<Bytes> {
  const pairingSecretHash = await sha256(concatBytes(utf8(PAIR_SECRET_DOMAIN), params.pairingSecret));
  return sha256(
    concatBytes(
      utf8(PAIR_BIND_DOMAIN),
      params.pairingAad,
      pairingSecretHash,
      idBytes(await phoneIdOf(params.phoneSigningKey)),
      params.phoneSigningKey,
      params.host.signingKey,
      params.host.kemKey,
    ),
  ) as Promise<Bytes>;
}

interface PendingPairingParts {
  readonly hostUrl: string;
  readonly host: HostIdentity;
  readonly phoneId: PhoneId;
  readonly binding: Bytes;
  readonly response: ResponseKey;
}

/** @internal Set by the static block below. The vector tests build a pending pairing with it. */
export let pendingPairing: (parts: PendingPairingParts) => PendingPairing;

/** The phone between its request and the confirmation of the Host. */
export class PendingPairing {
  readonly #parts: Omit<PendingPairingParts, 'response'>;
  /** Taken by the confirmation that is accepted. */
  #response: ResponseKey | undefined;

  static {
    pendingPairing = (parts) => new PendingPairing(parts);
  }

  private constructor({ response, ...parts }: PendingPairingParts) {
    this.#parts = parts;
    this.#response = response;
  }

  /** Returns the request to send and the state that checks the answer. */
  static start(
    qr: QrPayload,
    phoneKeys: PhoneKeys,
    phoneLabel: string,
    issuedAtMs: number,
  ): Promise<{ readonly request: PairingRequestMessage; readonly pending: PendingPairing }> {
    return startPairing(qr, phoneKeys, phoneLabel, issuedAtMs);
  }

  /**
   * Checks the confirmation. A bad one changes nothing, a good one is accepted once. Store the
   * result only when this returns it.
   */
  async finish(confirmation: unknown): Promise<PairedHost> {
    const response = this.#response;
    if (response === undefined) {
      throw new DirectChannelError('pairing_invalid', 'Pending pairing state has already been consumed');
    }
    const { host, binding } = this.#parts;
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
    assertSupportedTrustMode(confirmation['trustMode']);
    if (confirmation['hostKeyId'] !== host.id) {
      throw new DirectChannelError('pairing_invalid', 'Pairing confirmation identity mismatch');
    }

    const ciphertext = decodeBase64Url(confirmation['ciphertext'], 'ciphertext');
    const signature = decodeBase64Url(
      confirmation['hostConfirmSig'],
      'hostConfirmSig',
      DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
    );
    const signed = concatBytes(utf8(PAIR_CONFIRM_SIG_DOMAIN), binding, await sha256(ciphertext));
    if (!(await verifyP256Raw(host.signingKey, signature, signed))) {
      throw new DirectChannelError('pairing_invalid', 'Pairing confirmation Host signature verification failed');
    }

    let padded: Bytes;
    try {
      padded = await aesGcmDecrypt({
        key: response.key,
        nonce: response.nonce,
        aad: concatBytes(utf8(PAIR_CONFIRM_AAD_DOMAIN), binding),
        ciphertext,
      });
    } catch (cause) {
      throw new DirectChannelError('decrypt_failed', 'Pairing confirmation decryption failed', { cause });
    }

    try {
      const payload = parseStrictJsonObject(
        decodePaddedPlaintext(padded, PAIR_MAX_PLAINTEXT_BYTES),
        'PairingConfirmationPayload',
      );
      assertExactKeys(payload, ['committedAtMs', 'hostMetadata'], 'PairingConfirmationPayload');
      const pairedAtMs = payload['committedAtMs'];
      if (typeof pairedAtMs !== 'number' || !Number.isSafeInteger(pairedAtMs) || pairedAtMs < 0) {
        throw new DirectChannelError('pairing_invalid', 'Pairing confirmation committedAtMs is invalid');
      }
      const hostMetadata = sanitizeJsonObject(payload['hostMetadata'], 'hostMetadata');
      // Another call may have accepted the confirmation during the awaits above.
      if (this.#response !== response) {
        throw new DirectChannelError('pairing_invalid', 'Pending pairing state has already been consumed');
      }
      this.#response = undefined;
      wipeResponseKey(response);
      const { hostUrl, phoneId } = this.#parts;
      return pairedHost({ hostUrl, host, phoneId, pairedAtMs, hostMetadata });
    } finally {
      padded.fill(0);
    }
  }
}

async function startPairing(
  qr: QrPayload,
  phoneKeys: PhoneKeys,
  phoneLabel: string,
  issuedAtMs: number,
): Promise<{ readonly request: PairingRequestMessage; readonly pending: PendingPairing }> {
  const { host, hostUrl } = qr;
  const phonePublicKey = phoneKeys.signingKey;
  if (hostUses(host, phonePublicKey)) {
    throw new DirectChannelError('invalid_public_key', 'Phone key must not equal Host keys');
  }
  const label = normalizePhoneLabel(phoneLabel);
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) {
    throw new DirectChannelError('invalid_input', 'issuedAtMs must be a non-negative safe integer');
  }
  const clientPairingNonce = randomBytes(DIRECT_CHANNEL_NONCE_BYTES);

  const pairingSecret = qrSecretBytes(qr);
  let material: Awaited<ReturnType<typeof derivePairingMaterial>> | undefined;
  let paddedPlaintext: Bytes | undefined;
  try {
    const eph = await generateEcdhP256EphemeralRaw();
    const phonePairEphPub = await validateP256PublicKey(eph.publicKey);
    const pairingAad = buildPairingAad({ host, hostUrl, phonePairEphPub, clientPairingNonce, issuedAtMs });
    const dh = await deriveEcdhP256Bits(eph.privateKey, await importP256PublicKey(host.kemKey));
    try {
      material = await derivePairingMaterial({ dh, pairingSecret, pairingAad });
    } finally {
      dh.fill(0);
    }
    const binding = await computePairingBindingHash({ pairingAad, pairingSecret, phoneSigningKey: phonePublicKey, host });
    const signing = phoneSigningKey(phoneKeys);
    const phonePopSig = await signP256Raw(
      signing.publicJwk,
      signing.privateKey,
      concatBytes(utf8(PAIR_POP_DOMAIN), binding),
    );
    paddedPlaintext = encodePaddedPlaintext(
      utf8(JSON.stringify({
        phoneSignPublicKey: encodeBase64Url(phonePublicKey),
        phoneLabel: label,
        phonePopSig: encodeBase64Url(phonePopSig),
      })),
      PAIR_MAX_PLAINTEXT_BYTES,
    );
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
        trustMode: DIRECT_CHANNEL_TRUST_MODE,
        hostKeyId: host.id,
        phonePairEphPub: encodeBase64Url(phonePairEphPub),
        clientPairingNonce: encodeBase64Url(clientPairingNonce),
        issuedAtMs,
        ciphertext: encodeBase64Url(ciphertext),
      },
      pending: pendingPairing({
        hostUrl,
        host,
        phoneId: phoneKeys.id,
        binding,
        response: { key: material.respKey, nonce: material.respNonce },
      }),
    };
  } catch (err) {
    material?.respKey.fill(0);
    material?.respNonce.fill(0);
    throw err;
  } finally {
    material?.reqKey.fill(0);
    material?.reqNonce.fill(0);
    paddedPlaintext?.fill(0);
    pairingSecret.fill(0);
  }
}

interface RedemptionParts {
  readonly hostKeys: HostKeys;
  readonly hostMetadata: DirectChannelJsonObject;
  readonly phoneId: PhoneId;
  readonly phoneKey: Bytes;
  readonly phoneLabel: string;
  readonly binding: Bytes;
  readonly response: ResponseKey;
}

let redemption: (parts: RedemptionParts) => Redemption;

/**
 * A request that is authentic but not yet committed.
 *
 * The caller now spends the pairing secret and stores the phone in one atomic step, and calls
 * `confirm` only if that step succeeded; otherwise it calls `wipe`. The step is also what keeps the
 * answer key from a second use: a replayed request derives the same key.
 */
export class Redemption {
  readonly phoneId: PhoneId;
  readonly phoneLabel: string;
  readonly #parts: Omit<RedemptionParts, 'response'>;
  #response: ResponseKey | undefined;

  static {
    redemption = (parts) => new Redemption(parts);
  }

  private constructor({ response, ...parts }: RedemptionParts) {
    this.phoneId = parts.phoneId;
    this.phoneLabel = parts.phoneLabel;
    this.#parts = parts;
    this.#response = response;
  }

  /** The signing key of the phone: 65 bytes, uncompressed SEC1. */
  get phoneKey(): Uint8Array {
    return copyBytes(this.#parts.phoneKey);
  }

  /** Returns the confirmation for the phone. Call it once, after the commit and never before. */
  async confirm(committedAtMs: number): Promise<PairingConfirmationMessage> {
    const response = this.#response;
    this.#response = undefined;
    if (response === undefined) {
      throw new DirectChannelError('not_active', 'The redemption was already confirmed or wiped');
    }
    let plaintext: Bytes | undefined;
    try {
      if (!Number.isSafeInteger(committedAtMs) || committedAtMs < 0) {
        throw new DirectChannelError('invalid_input', 'committedAtMs must be a non-negative safe integer');
      }
      const { hostKeys, hostMetadata, binding } = this.#parts;
      plaintext = encodeReceipt(committedAtMs, hostMetadata);
      const ciphertext = await aesGcmEncrypt({
        key: response.key,
        nonce: response.nonce,
        aad: concatBytes(utf8(PAIR_CONFIRM_AAD_DOMAIN), binding),
        plaintext,
      });
      const { signing } = hostPrivateKeys(hostKeys);
      const signature = await signP256Raw(
        signing.publicJwk,
        signing.privateKey,
        concatBytes(utf8(PAIR_CONFIRM_SIG_DOMAIN), binding, await sha256(ciphertext)),
      );
      return {
        type: 'pairing_confirmation',
        v: DIRECT_CHANNEL_VERSION,
        suite: DIRECT_CHANNEL_SUITE,
        trustMode: DIRECT_CHANNEL_TRUST_MODE,
        hostKeyId: hostKeys.identity.id,
        ciphertext: encodeBase64Url(ciphertext),
        hostConfirmSig: encodeBase64Url(signature),
      };
    } finally {
      plaintext?.fill(0);
      wipeResponseKey(response);
    }
  }

  /** For a commit that was refused: no confirmation can be made any more. */
  wipe(): void {
    wipeResponseKey(this.#response);
    this.#response = undefined;
  }
}

function encodeReceipt(committedAtMs: number, hostMetadata: DirectChannelJsonObject): Bytes {
  return encodePaddedPlaintext(utf8(JSON.stringify({ committedAtMs, hostMetadata })), PAIR_MAX_PLAINTEXT_BYTES);
}

/** Opens a pairing request on the Host. Every fault of the request gives `pairing_invalid`. */
export async function redeem(input: {
  readonly request: unknown;
  readonly hostKeys: HostKeys;
  readonly qr: QrPayload;
  readonly expiresAtMs: number;
  readonly hostMetadata: DirectChannelJsonObject;
  readonly nowMs: number;
}): Promise<Redemption> {
  const { hostKeys, qr, expiresAtMs, nowMs } = input;
  if (qr.host.id !== hostKeys.identity.id) {
    throw new DirectChannelError('invalid_input', 'The QR payload names another Host');
  }
  const hostMetadata = sanitizeJsonObject(input.hostMetadata, 'hostMetadata');
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new DirectChannelError('invalid_input', 'nowMs must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0) {
    throw new DirectChannelError('invalid_input', 'expiresAtMs must be a non-negative safe integer');
  }
  // The commit spends the single-use secret, so an oversized confirmation must throw before it.
  encodeReceipt(Number.MAX_SAFE_INTEGER, hostMetadata);
  if (nowMs > expiresAtMs) {
    throw new DirectChannelError('pairing_expired', 'The pairing code has expired');
  }
  const pairingSecret = qrSecretBytes(qr);
  try {
    return redemption({ hostKeys, hostMetadata, ...(await openPairingRequest(input.request, hostKeys, qr, pairingSecret, nowMs)) });
  } catch (cause) {
    throw new DirectChannelError('pairing_invalid', 'The pairing request was refused', { cause });
  } finally {
    pairingSecret.fill(0);
  }
}

async function openPairingRequest(
  request: unknown,
  hostKeys: HostKeys,
  qr: QrPayload,
  pairingSecret: Bytes,
  nowMs: number,
): Promise<Omit<RedemptionParts, 'hostKeys' | 'hostMetadata'>> {
  const refused = (message: string) => new DirectChannelError('pairing_invalid', message);
  const host = hostKeys.identity;
  if (!isPlainObject(request)) throw refused('PairingRequestMessage must be a plain object');
  assertExactKeys(
    request,
    ['type', 'v', 'suite', 'trustMode', 'hostKeyId', 'phonePairEphPub', 'clientPairingNonce', 'issuedAtMs', 'ciphertext'],
    'PairingRequestMessage',
  );
  if (
    request['type'] !== 'pairing_request'
    || request['v'] !== DIRECT_CHANNEL_VERSION
    || request['suite'] !== DIRECT_CHANNEL_SUITE
    || request['trustMode'] !== DIRECT_CHANNEL_TRUST_MODE
    || request['hostKeyId'] !== host.id
  ) {
    throw refused('Unsupported pairing request');
  }
  const issuedAtMs = request['issuedAtMs'];
  if (
    typeof issuedAtMs !== 'number'
    || !Number.isSafeInteger(issuedAtMs)
    || issuedAtMs < 0
    || Math.abs(nowMs - issuedAtMs) > MAX_CLOCK_SKEW_MS
  ) {
    throw refused('issuedAtMs is outside the clock skew');
  }
  const phonePairEphPub = await validateP256PublicKey(
    decodeBase64Url(request['phonePairEphPub'], 'phonePairEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
  );
  const clientPairingNonce = decodeBase64Url(
    request['clientPairingNonce'],
    'clientPairingNonce',
    DIRECT_CHANNEL_NONCE_BYTES,
  );
  const ciphertext = decodeBase64Url(request['ciphertext'], 'ciphertext');
  if (ciphertext.byteLength < 256 + AEAD_TAG_BYTES || ciphertext.byteLength > PAIR_MAX_PLAINTEXT_BYTES + 1024) {
    throw refused('The ciphertext has an impossible length');
  }

  const pairingAad = buildPairingAad({ host, hostUrl: qr.hostUrl, phonePairEphPub, clientPairingNonce, issuedAtMs });
  const dh = await deriveEcdhP256Bits(hostPrivateKeys(hostKeys).kem, await importP256PublicKey(phonePairEphPub));
  let material: Awaited<ReturnType<typeof derivePairingMaterial>>;
  try {
    material = await derivePairingMaterial({ dh, pairingSecret, pairingAad });
  } finally {
    dh.fill(0);
  }

  let padded: Bytes | undefined;
  try {
    padded = await aesGcmDecrypt({
      key: material.reqKey,
      nonce: material.reqNonce,
      aad: pairingAad,
      ciphertext,
    });
    const identity = parseStrictJsonObject(
      decodePaddedPlaintext(padded, PAIR_MAX_PLAINTEXT_BYTES),
      'PairingRequestPayload',
    );
    assertExactKeys(identity, ['phoneSignPublicKey', 'phoneLabel', 'phonePopSig'], 'PairingRequestPayload');
    const phoneKey = await validateP256PublicKey(
      decodeBase64Url(identity['phoneSignPublicKey'], 'phoneSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
    );
    if (hostUses(host, phoneKey)) throw refused('Phone key must not equal Host keys');
    const phoneLabel = normalizePhoneLabel(identity['phoneLabel']);
    const phonePopSig = decodeBase64Url(identity['phonePopSig'], 'phonePopSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
    const binding = await computePairingBindingHash({ pairingAad, pairingSecret, phoneSigningKey: phoneKey, host });
    if (!(await verifyP256Raw(phoneKey, phonePopSig, concatBytes(utf8(PAIR_POP_DOMAIN), binding)))) {
      throw refused('The phone did not prove its key');
    }
    return {
      phoneId: await phoneIdOf(phoneKey),
      phoneKey,
      phoneLabel,
      binding,
      response: { key: material.respKey, nonce: material.respNonce },
    };
  } catch (err) {
    material.respKey.fill(0);
    material.respNonce.fill(0);
    throw err;
  } finally {
    material.reqKey.fill(0);
    material.reqNonce.fill(0);
    padded?.fill(0);
  }
}
