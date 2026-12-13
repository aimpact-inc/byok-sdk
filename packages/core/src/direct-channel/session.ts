import { hmacSha256Sign, hmacSha256Verify, randomBytes, sha256 } from '../crypto.js';
import { importP256PublicKey } from '../hpke.js';
import { deriveEcdhP256Bits, generateEcdhP256EphemeralRaw, hkdfSha256, type WebCryptoKey } from '../webcrypto.js';
import {
  assertExactKeys,
  concatBytes,
  constantTimeEqual,
  copyBytes,
  decodeBase64Url,
  decodeUtf8Fatal,
  encodeBase64Url,
  isPlainObject,
  lenPrefixed,
  sanitizeJsonValue,
  u32be,
  u64be,
  utf8,
  type Bytes,
} from './codec.js';
import { DirectChannelError } from './errors.js';
import {
  DIRECT_CHANNEL_DEFAULT_MAX_FRAMES_PER_KEY,
  DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY,
  FramedTransportEngine,
} from './framing.js';
import { parsePairedHostRecord, type PairedHostRecord } from './key-store.js';
import {
  DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  DIRECT_CHANNEL_ID_BYTES,
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  derivePhoneId,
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
  createQrPinnedPeerTrustVerifier,
  deriveQrPinnedTrustContextBytes,
  validateTrustContextBytes,
  type DirectChannelTrustMode,
  type PeerTrustVerifier,
} from './trust.js';

export const DIRECT_CHANNEL_SESSION_ID_BYTES = 16;
export const DIRECT_CHANNEL_DEFAULT_MAX_CHALLENGE_AGE_MS = 30_000;

const CLIENT_HELLO_DOMAIN = 'byok-direct-ch-v1\n';
const HANDSHAKE_TRANSCRIPT_DOMAIN = 'byok-direct-hs-v1\n';
const KDF_SALT_DOMAIN = 'byok-direct-kdf-salt-v1\n';
const KDF_INFO_DOMAIN = 'byok-direct-kdf-v1\n';
const HOST_AUTH_DOMAIN = 'byok-direct-host-auth-v1\n';
const SERVER_CONFIRM_DOMAIN = 'byok-direct-server-confirm-v1\n';
const CLIENT_CONFIRM_DOMAIN = 'byok-direct-client-confirm-v1\n';
const ACTIVATE_MAC_DOMAIN = 'byok-direct-activate-mac-v1\n';
const ACTIVATE_SIG_DOMAIN = 'byok-direct-activate-sig-v1\n';
const REVOKE_HANDSHAKE_DOMAIN = 'byok-direct-revoke-hs-v1\n';
const REVOKE_SESSION_DOMAIN = 'byok-direct-revoke-sess-v1\n';

const ID_STRING_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export interface ServerChallengeMessage {
  readonly type: 'server_challenge';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly suite: typeof DIRECT_CHANNEL_SUITE;
  readonly hostKeyId: string;
  readonly serverNonce: string;
  readonly issuedAtMs: number;
}

export interface ClientHelloMessage {
  readonly type: 'client_hello';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly suite: typeof DIRECT_CHANNEL_SUITE;
  readonly trustMode: DirectChannelTrustMode;
  readonly hostKeyId: string;
  readonly phoneId: string;
  readonly phoneEphPub: string;
  readonly clientNonce: string;
  readonly phoneAuthSig: string;
  readonly phoneSignPublicKey?: string;
}

export interface ServerHelloMessage {
  readonly type: 'server_hello';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly suite: typeof DIRECT_CHANNEL_SUITE;
  readonly trustMode: DirectChannelTrustMode;
  readonly sessionId: string;
  readonly hostKeyId: string;
  readonly phoneId: string;
  readonly hostEphPub: string;
  readonly serverNonce: string;
  readonly clientNonce: string;
  readonly maxFramesPerKey: number;
  readonly hostAuthSig: string;
  readonly serverKeyConfirm: string;
}

export interface ClientConfirmMessage {
  readonly type: 'client_confirm';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly sessionId: string;
  readonly clientKeyConfirm: string;
}

export interface ServerActivateMessage {
  readonly type: 'server_activate';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly sessionId: string;
  readonly hostActivateMac: string;
  readonly hostActivateSig: string;
}

export interface RevocationNoticeMessage {
  readonly type: 'revocation_notice';
  readonly v: typeof DIRECT_CHANNEL_VERSION;
  readonly hostKeyId: string;
  readonly phoneId: string;
  readonly bindingKind: 'handshake' | 'session';
  readonly serverNonce?: string;
  readonly clientNonce?: string;
  readonly sessionId?: string;
  readonly revokedAtMs: number;
  readonly hostRevocationSig: string;
}

export type DirectChannelHandshakeMessage =
  | ServerChallengeMessage
  | ClientHelloMessage
  | ServerHelloMessage
  | ClientConfirmMessage
  | ServerActivateMessage
  | RevocationNoticeMessage;

export type HostPhoneLookupResult =
  | { readonly status: 'active'; readonly phoneSignPublicKey: Uint8Array }
  | { readonly status: 'revoked'; readonly phoneSignPublicKey?: Uint8Array; readonly revokedAtMs: number }
  | { readonly status: 'unknown' };

export type HostActivationFenceResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly revokedAtMs?: number };

export interface HostDirectChannelSession {
  readonly state: 'awaiting_client_hello' | 'awaiting_client_confirm' | 'active' | 'closed';
  readonly sessionId: string | null;
  readonly phoneId: string | null;
  readonly sendSeq: number;
  readonly recvSeq: number;
  readonly maxFramesPerKey: number;
  createChallenge(nowMs: number): ServerChallengeMessage;
  acceptClientHello(input: {
    readonly clientHello: unknown;
    readonly nowMs: number;
    readonly maxChallengeAgeMs?: number;
    readonly maxFramesPerKey?: number;
    readonly lookupPhone: (phoneId: string) => Promise<HostPhoneLookupResult>;
    readonly trustVerifier?: PeerTrustVerifier;
  }): Promise<
    | {
        readonly ok: true;
        readonly kind: 'server_hello';
        readonly serverHello: ServerHelloMessage;
        readonly phoneId: string;
        readonly sessionId: string;
      }
    | {
        readonly ok: true;
        readonly kind: 'revocation_notice';
        readonly notice: RevocationNoticeMessage;
        readonly phoneId: string;
      }
    | { readonly ok: false; readonly reason: 'handshake_rejected' }
  >;
  acceptClientConfirm(input: {
    readonly clientConfirm: unknown;
    readonly registerAndCheckFence: (info: {
      readonly sessionId: string;
      readonly phoneId: string;
    }) => Promise<HostActivationFenceResult>;
  }): Promise<
    | { readonly ok: true; readonly kind: 'activated'; readonly serverActivate: ServerActivateMessage }
    | { readonly ok: true; readonly kind: 'revocation_notice'; readonly notice: RevocationNoticeMessage }
    | { readonly ok: false; readonly reason: 'handshake_rejected' }
  >;
  issueRevocationNotice(revokedAtMs: number): Promise<RevocationNoticeMessage>;
  sealFrame(plaintext: Uint8Array): Promise<Uint8Array>;
  sealJson(value: unknown): Promise<Uint8Array>;
  openFrame(wireFrame: Uint8Array): Promise<Uint8Array>;
  openJson<T = unknown>(wireFrame: Uint8Array): Promise<T>;
  close(): void;
}

export interface ClientDirectChannelSession {
  readonly state:
    | 'awaiting_challenge'
    | 'awaiting_server_hello'
    | 'awaiting_activation'
    | 'active'
    | 'revoked'
    | 'closed';
  readonly sessionId: string | null;
  readonly sendSeq: number;
  readonly recvSeq: number;
  readonly maxFramesPerKey: number;
  acceptChallenge(input: {
    readonly challenge: unknown;
    readonly trustVerifier?: PeerTrustVerifier;
    readonly includePhoneSignPublicKey?: boolean;
  }): Promise<ClientHelloMessage>;
  acceptServerMessage(message: unknown): Promise<
    | { readonly kind: 'client_confirm'; readonly clientConfirm: ClientConfirmMessage }
    | { readonly kind: 'revoked'; readonly notice: RevocationNoticeMessage }
  >;
  acceptActivation(serverActivate: unknown): Promise<void>;
  verifySessionRevocationNotice(notice: unknown): Promise<RevocationNoticeMessage>;
  sealFrame(plaintext: Uint8Array): Promise<Uint8Array>;
  sealJson(value: unknown): Promise<Uint8Array>;
  openFrame(wireFrame: Uint8Array): Promise<Uint8Array>;
  openJson<T = unknown>(wireFrame: Uint8Array): Promise<T>;
  close(): void;
}

/**
 * Extracts and syntax-validates a claimed `phoneId` (43-char base64url) from an untrusted
 * message without touching WebCrypto or any store, for pre-crypto admission rate limiting.
 */
export function extractClaimedPhoneId(rawMessage: unknown): string | null {
  if (!isPlainObject(rawMessage)) return null;
  const candidate = rawMessage['phoneId'];
  if (typeof candidate !== 'string' || !ID_STRING_PATTERN.test(candidate)) return null;
  return candidate;
}

function parseMaxFramesPerKey(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY
  ) {
    throw new DirectChannelError('invalid_input', 'maxFramesPerKey must be an integer between 1 and 1048576');
  }
  return value;
}

function parseServerChallenge(raw: unknown): ServerChallengeMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'ServerChallenge must be a plain object');
  }
  assertExactKeys(raw, ['type', 'v', 'suite', 'hostKeyId', 'serverNonce', 'issuedAtMs'], 'ServerChallenge');
  if (raw['type'] !== 'server_challenge' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ServerChallenge type or version');
  }
  if (raw['suite'] !== DIRECT_CHANNEL_SUITE) {
    throw new DirectChannelError('handshake_rejected', 'Unsupported ServerChallenge cipher suite');
  }
  decodeBase64Url(raw['hostKeyId'], 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['serverNonce'], 'serverNonce', 32);
  const issuedAtMs = raw['issuedAtMs'];
  if (typeof issuedAtMs !== 'number' || !Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ServerChallenge issuedAtMs');
  }
  return {
    type: 'server_challenge',
    v: DIRECT_CHANNEL_VERSION,
    suite: DIRECT_CHANNEL_SUITE,
    hostKeyId: raw['hostKeyId'] as string,
    serverNonce: raw['serverNonce'] as string,
    issuedAtMs,
  };
}

function parseClientHello(raw: unknown): ClientHelloMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'ClientHello must be a plain object');
  }
  const keys = Object.keys(raw);
  const allowed = new Set([
    'type',
    'v',
    'suite',
    'trustMode',
    'hostKeyId',
    'phoneId',
    'phoneEphPub',
    'clientNonce',
    'phoneAuthSig',
    'phoneSignPublicKey',
  ]);
  for (const key of keys) {
    if (!allowed.has(key)) throw new DirectChannelError('handshake_rejected', `Unexpected ClientHello field ${key}`);
  }
  if (raw['type'] !== 'client_hello' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ClientHello type or version');
  }
  if (raw['suite'] !== DIRECT_CHANNEL_SUITE) {
    throw new DirectChannelError('handshake_rejected', 'Unsupported ClientHello cipher suite');
  }
  const trustMode = assertSupportedTrustMode(raw['trustMode']);
  decodeBase64Url(raw['hostKeyId'], 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['phoneId'], 'phoneId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['phoneEphPub'], 'phoneEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  decodeBase64Url(raw['clientNonce'], 'clientNonce', 32);
  decodeBase64Url(raw['phoneAuthSig'], 'phoneAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
  if (raw['phoneSignPublicKey'] !== undefined) {
    decodeBase64Url(raw['phoneSignPublicKey'], 'phoneSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  }
  return {
    type: 'client_hello',
    v: DIRECT_CHANNEL_VERSION,
    suite: DIRECT_CHANNEL_SUITE,
    trustMode,
    hostKeyId: raw['hostKeyId'] as string,
    phoneId: raw['phoneId'] as string,
    phoneEphPub: raw['phoneEphPub'] as string,
    clientNonce: raw['clientNonce'] as string,
    phoneAuthSig: raw['phoneAuthSig'] as string,
    ...(raw['phoneSignPublicKey'] === undefined ? {} : { phoneSignPublicKey: raw['phoneSignPublicKey'] as string }),
  };
}

function parseServerHello(raw: unknown): ServerHelloMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'ServerHello must be a plain object');
  }
  assertExactKeys(
    raw,
    [
      'type',
      'v',
      'suite',
      'trustMode',
      'sessionId',
      'hostKeyId',
      'phoneId',
      'hostEphPub',
      'serverNonce',
      'clientNonce',
      'maxFramesPerKey',
      'hostAuthSig',
      'serverKeyConfirm',
    ],
    'ServerHello',
  );
  if (raw['type'] !== 'server_hello' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ServerHello type or version');
  }
  if (raw['suite'] !== DIRECT_CHANNEL_SUITE) {
    throw new DirectChannelError('handshake_rejected', 'Unsupported ServerHello cipher suite');
  }
  const trustMode = assertSupportedTrustMode(raw['trustMode']);
  decodeBase64Url(raw['sessionId'], 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
  decodeBase64Url(raw['hostKeyId'], 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['phoneId'], 'phoneId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['hostEphPub'], 'hostEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES);
  decodeBase64Url(raw['serverNonce'], 'serverNonce', 32);
  decodeBase64Url(raw['clientNonce'], 'clientNonce', 32);
  const maxFramesPerKey = parseMaxFramesPerKey(raw['maxFramesPerKey']);
  decodeBase64Url(raw['hostAuthSig'], 'hostAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
  decodeBase64Url(raw['serverKeyConfirm'], 'serverKeyConfirm', 32);
  return {
    type: 'server_hello',
    v: DIRECT_CHANNEL_VERSION,
    suite: DIRECT_CHANNEL_SUITE,
    trustMode,
    sessionId: raw['sessionId'] as string,
    hostKeyId: raw['hostKeyId'] as string,
    phoneId: raw['phoneId'] as string,
    hostEphPub: raw['hostEphPub'] as string,
    serverNonce: raw['serverNonce'] as string,
    clientNonce: raw['clientNonce'] as string,
    maxFramesPerKey,
    hostAuthSig: raw['hostAuthSig'] as string,
    serverKeyConfirm: raw['serverKeyConfirm'] as string,
  };
}

function parseClientConfirm(raw: unknown): ClientConfirmMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'ClientConfirm must be a plain object');
  }
  assertExactKeys(raw, ['type', 'v', 'sessionId', 'clientKeyConfirm'], 'ClientConfirm');
  if (raw['type'] !== 'client_confirm' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ClientConfirm type or version');
  }
  decodeBase64Url(raw['sessionId'], 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
  decodeBase64Url(raw['clientKeyConfirm'], 'clientKeyConfirm', 32);
  return {
    type: 'client_confirm',
    v: DIRECT_CHANNEL_VERSION,
    sessionId: raw['sessionId'] as string,
    clientKeyConfirm: raw['clientKeyConfirm'] as string,
  };
}

function parseServerActivate(raw: unknown): ServerActivateMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'ServerActivate must be a plain object');
  }
  assertExactKeys(raw, ['type', 'v', 'sessionId', 'hostActivateMac', 'hostActivateSig'], 'ServerActivate');
  if (raw['type'] !== 'server_activate' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid ServerActivate type or version');
  }
  decodeBase64Url(raw['sessionId'], 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
  decodeBase64Url(raw['hostActivateMac'], 'hostActivateMac', 32);
  decodeBase64Url(raw['hostActivateSig'], 'hostActivateSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
  return {
    type: 'server_activate',
    v: DIRECT_CHANNEL_VERSION,
    sessionId: raw['sessionId'] as string,
    hostActivateMac: raw['hostActivateMac'] as string,
    hostActivateSig: raw['hostActivateSig'] as string,
  };
}

function parseRevocationNotice(raw: unknown): RevocationNoticeMessage {
  if (!isPlainObject(raw)) {
    throw new DirectChannelError('handshake_rejected', 'RevocationNotice must be a plain object');
  }
  const bindingKind = raw['bindingKind'];
  if (bindingKind === 'handshake') {
    assertExactKeys(
      raw,
      ['type', 'v', 'hostKeyId', 'phoneId', 'bindingKind', 'serverNonce', 'clientNonce', 'revokedAtMs', 'hostRevocationSig'],
      'RevocationNotice',
    );
  } else if (bindingKind === 'session') {
    assertExactKeys(
      raw,
      ['type', 'v', 'hostKeyId', 'phoneId', 'bindingKind', 'sessionId', 'revokedAtMs', 'hostRevocationSig'],
      'RevocationNotice',
    );
  } else {
    throw new DirectChannelError('handshake_rejected', 'Invalid RevocationNotice bindingKind');
  }
  if (raw['type'] !== 'revocation_notice' || raw['v'] !== DIRECT_CHANNEL_VERSION) {
    throw new DirectChannelError('handshake_rejected', 'Invalid RevocationNotice type or version');
  }
  decodeBase64Url(raw['hostKeyId'], 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  decodeBase64Url(raw['phoneId'], 'phoneId', DIRECT_CHANNEL_ID_BYTES);
  const revokedAtMs = raw['revokedAtMs'];
  if (typeof revokedAtMs !== 'number' || !Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) {
    throw new DirectChannelError('handshake_rejected', 'Invalid RevocationNotice revokedAtMs');
  }
  decodeBase64Url(raw['hostRevocationSig'], 'hostRevocationSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
  if (bindingKind === 'handshake') {
    decodeBase64Url(raw['serverNonce'], 'serverNonce', 32);
    decodeBase64Url(raw['clientNonce'], 'clientNonce', 32);
    return {
      type: 'revocation_notice',
      v: DIRECT_CHANNEL_VERSION,
      hostKeyId: raw['hostKeyId'] as string,
      phoneId: raw['phoneId'] as string,
      bindingKind: 'handshake',
      serverNonce: raw['serverNonce'] as string,
      clientNonce: raw['clientNonce'] as string,
      revokedAtMs,
      hostRevocationSig: raw['hostRevocationSig'] as string,
    };
  }
  decodeBase64Url(raw['sessionId'], 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
  return {
    type: 'revocation_notice',
    v: DIRECT_CHANNEL_VERSION,
    hostKeyId: raw['hostKeyId'] as string,
    phoneId: raw['phoneId'] as string,
    bindingKind: 'session',
    sessionId: raw['sessionId'] as string,
    revokedAtMs,
    hostRevocationSig: raw['hostRevocationSig'] as string,
  };
}

/** Parses and validates any direct-channel handshake or revocation JSON message, failing closed on unknown shapes. */
export function parseHandshakeMessage(raw: unknown): DirectChannelHandshakeMessage {
  if (!isPlainObject(raw) || typeof raw['type'] !== 'string') {
    throw new DirectChannelError('handshake_rejected', 'Handshake message must be a plain object with a type');
  }
  switch (raw['type']) {
    case 'server_challenge':
      return parseServerChallenge(raw);
    case 'client_hello':
      return parseClientHello(raw);
    case 'server_hello':
      return parseServerHello(raw);
    case 'client_confirm':
      return parseClientConfirm(raw);
    case 'server_activate':
      return parseServerActivate(raw);
    case 'revocation_notice':
      return parseRevocationNotice(raw);
    default:
      throw new DirectChannelError('handshake_rejected', `Unsupported handshake message type ${raw['type']}`);
  }
}

function buildClientHelloTranscript(params: {
  readonly trustMode: DirectChannelTrustMode;
  readonly trustContextBytes: Uint8Array;
  readonly hostKeyIdBytes: Uint8Array;
  readonly phoneIdBytes: Uint8Array;
  readonly serverNonceBytes: Uint8Array;
  readonly clientNonceBytes: Uint8Array;
  readonly phoneEphPub: Uint8Array;
}): Bytes {
  return concatBytes(
    utf8(CLIENT_HELLO_DOMAIN),
    Uint8Array.of(DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8(params.trustMode)),
    lenPrefixed(params.trustContextBytes),
    params.hostKeyIdBytes,
    params.phoneIdBytes,
    params.serverNonceBytes,
    params.clientNonceBytes,
    params.phoneEphPub,
  );
}

function buildFullTranscript(params: {
  readonly clientHelloTranscript: Bytes;
  readonly sessionIdBytes: Uint8Array;
  readonly hostEphPub: Uint8Array;
  readonly maxFramesPerKey: number;
}): Bytes {
  return concatBytes(
    utf8(HANDSHAKE_TRANSCRIPT_DOMAIN),
    params.clientHelloTranscript,
    params.sessionIdBytes,
    params.hostEphPub,
    u32be(params.maxFramesPerKey),
  );
}

interface SessionSecrets {
  readonly transcriptHash: Bytes;
  readonly serverConfirmKey: Bytes;
  readonly clientConfirmKey: Bytes;
  readonly hostActivateKey: Bytes;
  readonly phoneToHostKey: Bytes;
  readonly hostToPhoneKey: Bytes;
  readonly phoneToHostIvPrefix: Bytes;
  readonly hostToPhoneIvPrefix: Bytes;
}

function wipeSessionSecrets(secrets: SessionSecrets): void {
  secrets.serverConfirmKey.fill(0);
  secrets.clientConfirmKey.fill(0);
  secrets.hostActivateKey.fill(0);
  secrets.phoneToHostKey.fill(0);
  secrets.hostToPhoneKey.fill(0);
  secrets.phoneToHostIvPrefix.fill(0);
  secrets.hostToPhoneIvPrefix.fill(0);
}

/** @internal Exported for golden vector tests only. */
export async function deriveHandshakeSecrets(params: {
  readonly dh: Uint8Array;
  readonly trustMode: DirectChannelTrustMode;
  readonly trustContextBytes: Uint8Array;
  readonly fullTranscript: Uint8Array;
}): Promise<SessionSecrets> {
  const transcriptHash = (await sha256(params.fullTranscript)) as Bytes;
  const trustContextHash = await sha256(params.trustContextBytes);
  const modeBytes = utf8(params.trustMode);
  const kdfSalt = await sha256(
    concatBytes(utf8(KDF_SALT_DOMAIN), lenPrefixed(modeBytes), lenPrefixed(params.trustContextBytes), transcriptHash),
  );
  const infoFor = (label: string): Bytes =>
    concatBytes(
      utf8(KDF_INFO_DOMAIN),
      lenPrefixed(utf8(label)),
      lenPrefixed(modeBytes),
      trustContextHash,
      transcriptHash,
    );

  const [
    serverConfirmKey,
    clientConfirmKey,
    hostActivateKey,
    phoneToHostKey,
    hostToPhoneKey,
    phoneToHostIvPrefix,
    hostToPhoneIvPrefix,
  ] = await Promise.all([
    hkdfSha256(params.dh, kdfSalt, infoFor('server-key-confirm'), 32),
    hkdfSha256(params.dh, kdfSalt, infoFor('client-key-confirm'), 32),
    hkdfSha256(params.dh, kdfSalt, infoFor('host-activate'), 32),
    hkdfSha256(params.dh, kdfSalt, infoFor('key-p2h'), 32),
    hkdfSha256(params.dh, kdfSalt, infoFor('key-h2p'), 32),
    hkdfSha256(params.dh, kdfSalt, infoFor('iv-p2h'), 3),
    hkdfSha256(params.dh, kdfSalt, infoFor('iv-h2p'), 3),
  ]);
  return {
    transcriptHash,
    serverConfirmKey: serverConfirmKey as Bytes,
    clientConfirmKey: clientConfirmKey as Bytes,
    hostActivateKey: hostActivateKey as Bytes,
    phoneToHostKey: phoneToHostKey as Bytes,
    hostToPhoneKey: hostToPhoneKey as Bytes,
    phoneToHostIvPrefix: phoneToHostIvPrefix as Bytes,
    hostToPhoneIvPrefix: hostToPhoneIvPrefix as Bytes,
  };
}

function buildRevocationSigningInput(params: {
  readonly hostKeyIdBytes: Uint8Array;
  readonly phoneIdBytes: Uint8Array;
  readonly revokedAtMs: number;
  readonly binding:
    | { readonly kind: 'handshake'; readonly serverNonceBytes: Uint8Array; readonly clientNonceBytes: Uint8Array }
    | { readonly kind: 'session'; readonly sessionIdBytes: Uint8Array };
}): Bytes {
  if (params.binding.kind === 'handshake') {
    return concatBytes(
      utf8(REVOKE_HANDSHAKE_DOMAIN),
      params.hostKeyIdBytes,
      params.phoneIdBytes,
      params.binding.serverNonceBytes,
      params.binding.clientNonceBytes,
      u64be(params.revokedAtMs),
    );
  }
  return concatBytes(
    utf8(REVOKE_SESSION_DOMAIN),
    params.hostKeyIdBytes,
    params.phoneIdBytes,
    params.binding.sessionIdBytes,
    u64be(params.revokedAtMs),
  );
}

/**
 * Verifies a Host-authenticated `RevocationNoticeMessage` against the pinned Host signing key
 * and the caller's exact expected handshake nonces or session ID.
 */
export async function verifyRevocationNotice(input: {
  readonly notice: unknown;
  readonly hostSignPublicKey: Uint8Array;
  readonly hostKeyId: string;
  readonly phoneId: string;
  readonly expectedBinding:
    | { readonly kind: 'handshake'; readonly serverNonce: string; readonly clientNonce: string }
    | { readonly kind: 'session'; readonly sessionId: string };
}): Promise<RevocationNoticeMessage> {
  const hostSignPoint = await validateP256PublicKey(input.hostSignPublicKey);
  const parsed = parseRevocationNotice(input.notice);
  if (parsed.hostKeyId !== input.hostKeyId || parsed.phoneId !== input.phoneId) {
    throw new DirectChannelError('handshake_rejected', 'Revocation notice identity mismatch');
  }
  if (parsed.bindingKind !== input.expectedBinding.kind) {
    throw new DirectChannelError('handshake_rejected', 'Revocation notice binding kind mismatch');
  }
  const hostKeyIdBytes = decodeBase64Url(parsed.hostKeyId, 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
  const phoneIdBytes = decodeBase64Url(parsed.phoneId, 'phoneId', DIRECT_CHANNEL_ID_BYTES);
  const sigBytes = decodeBase64Url(parsed.hostRevocationSig, 'hostRevocationSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);

  let signingInput: Bytes;
  if (input.expectedBinding.kind === 'handshake') {
    if (
      parsed.serverNonce !== input.expectedBinding.serverNonce
      || parsed.clientNonce !== input.expectedBinding.clientNonce
    ) {
      throw new DirectChannelError('handshake_rejected', 'Revocation notice handshake nonce mismatch');
    }
    signingInput = buildRevocationSigningInput({
      hostKeyIdBytes,
      phoneIdBytes,
      revokedAtMs: parsed.revokedAtMs,
      binding: {
        kind: 'handshake',
        serverNonceBytes: decodeBase64Url(parsed.serverNonce, 'serverNonce', 32),
        clientNonceBytes: decodeBase64Url(parsed.clientNonce, 'clientNonce', 32),
      },
    });
  } else {
    if (parsed.sessionId !== input.expectedBinding.sessionId) {
      throw new DirectChannelError('handshake_rejected', 'Revocation notice sessionId mismatch');
    }
    signingInput = buildRevocationSigningInput({
      hostKeyIdBytes,
      phoneIdBytes,
      revokedAtMs: parsed.revokedAtMs,
      binding: {
        kind: 'session',
        sessionIdBytes: decodeBase64Url(parsed.sessionId, 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES),
      },
    });
  }

  const ok = await verifyP256Raw(hostSignPoint, sigBytes, signingInput);
  if (!ok) {
    throw new DirectChannelError('handshake_rejected', 'Revocation notice Host signature failed verification');
  }
  return parsed;
}

/** @internal Deterministic randomness override for golden vector tests only. */
export interface HostSessionRandomnessOverride {
  readonly serverNonce?: Uint8Array;
  readonly hostEph?: { readonly privateKey: WebCryptoKey; readonly publicKey: Uint8Array };
  readonly sessionId?: Uint8Array;
}

/** @internal Deterministic randomness override for golden vector tests only. */
export interface ClientSessionRandomnessOverride {
  readonly phoneEph?: { readonly privateKey: WebCryptoKey; readonly publicKey: Uint8Array };
  readonly clientNonce?: Uint8Array;
}

/** @internal Used by golden vector tests only. Production always uses `createHostDirectChannelSession`. */
export function createHostDirectChannelSessionWithRandomness(
  input: { readonly hostKeys: HostStaticKeys },
  randomness?: HostSessionRandomnessOverride,
): HostDirectChannelSession {
  const { hostKeys } = input;
  let state: 'awaiting_client_hello' | 'awaiting_client_confirm' | 'active' | 'closed' = 'awaiting_client_hello';
  let issuedChallenge: ServerChallengeMessage | undefined;
  let issuedChallengeNonce: Bytes | undefined;
  let pendingState:
    | {
        readonly sessionId: string;
        readonly sessionIdBytes: Bytes;
        readonly phoneId: string;
        readonly phoneIdBytes: Bytes;
        readonly serverNonceBytes: Bytes;
        readonly clientNonceBytes: Bytes;
        readonly transcriptHash: Bytes;
        readonly clientConfirmKey: Bytes;
        readonly hostActivateKey: Bytes;
        readonly phoneToHostKey: Bytes;
        readonly hostToPhoneKey: Bytes;
        readonly phoneToHostIvPrefix: Bytes;
        readonly hostToPhoneIvPrefix: Bytes;
        readonly maxFramesPerKey: number;
      }
    | undefined;
  let engine: FramedTransportEngine | undefined;
  let activePhoneId: string | null = null;
  let activePhoneIdBytes: Bytes | undefined;
  let activeSessionId: string | null = null;
  let activeSessionIdBytes: Bytes | undefined;
  let activeMaxFrames = 0;

  const wipePending = (): void => {
    if (!pendingState) return;
    pendingState.clientConfirmKey.fill(0);
    pendingState.hostActivateKey.fill(0);
    pendingState.phoneToHostKey.fill(0);
    pendingState.hostToPhoneKey.fill(0);
    pendingState.phoneToHostIvPrefix.fill(0);
    pendingState.hostToPhoneIvPrefix.fill(0);
    pendingState = undefined;
  };

  const closeAll = (): void => {
    state = 'closed';
    wipePending();
    engine?.close();
    engine = undefined;
  };

  const issueHandshakeRevocation = async (
    phoneId: string,
    phoneIdBytes: Uint8Array,
    serverNonceBytes: Uint8Array,
    clientNonceBytes: Uint8Array,
    revokedAtMs: number,
  ): Promise<RevocationNoticeMessage> => {
    const sig = await signP256Raw(
      hostKeys.signingPublicJwk,
      hostKeys.signingPrivateKey,
      buildRevocationSigningInput({
        hostKeyIdBytes: hostKeys.hostKeyIdBytes,
        phoneIdBytes,
        revokedAtMs,
        binding: { kind: 'handshake', serverNonceBytes, clientNonceBytes },
      }),
    );
    return {
      type: 'revocation_notice',
      v: DIRECT_CHANNEL_VERSION,
      hostKeyId: hostKeys.hostKeyId,
      phoneId,
      bindingKind: 'handshake',
      serverNonce: encodeBase64Url(serverNonceBytes),
      clientNonce: encodeBase64Url(clientNonceBytes),
      revokedAtMs,
      hostRevocationSig: encodeBase64Url(sig),
    };
  };

  return {
    get state() {
      return state;
    },
    get sessionId() {
      return activeSessionId;
    },
    get phoneId() {
      return activePhoneId;
    },
    get sendSeq() {
      return engine?.sendSeq ?? 0;
    },
    get recvSeq() {
      return engine?.recvSeq ?? 0;
    },
    get maxFramesPerKey() {
      return activeMaxFrames;
    },

    createChallenge(nowMs: number): ServerChallengeMessage {
      if (state !== 'awaiting_client_hello' || issuedChallenge !== undefined) {
        throw new DirectChannelError('invalid_input', 'Challenge has already been created or session is no longer awaiting hello');
      }
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        throw new DirectChannelError('invalid_input', 'nowMs must be a non-negative safe integer');
      }
      const nonce = randomness?.serverNonce ? copyBytes(randomness.serverNonce) : randomBytes(32);
      if (nonce.byteLength !== 32) {
        throw new DirectChannelError('invalid_input', 'serverNonce must be 32 bytes');
      }
      issuedChallengeNonce = nonce;
      issuedChallenge = {
        type: 'server_challenge',
        v: DIRECT_CHANNEL_VERSION,
        suite: DIRECT_CHANNEL_SUITE,
        hostKeyId: hostKeys.hostKeyId,
        serverNonce: encodeBase64Url(nonce),
        issuedAtMs: nowMs,
      };
      return issuedChallenge;
    },

    async acceptClientHello(helloInput) {
      const maxChallengeAgeMs = helloInput.maxChallengeAgeMs ?? DIRECT_CHANNEL_DEFAULT_MAX_CHALLENGE_AGE_MS;
      const maxFramesPerKey = parseMaxFramesPerKey(
        helloInput.maxFramesPerKey ?? DIRECT_CHANNEL_DEFAULT_MAX_FRAMES_PER_KEY,
      );
      if (!Number.isSafeInteger(helloInput.nowMs) || helloInput.nowMs < 0) {
        throw new DirectChannelError('invalid_input', 'nowMs must be a non-negative safe integer');
      }
      if (!Number.isSafeInteger(maxChallengeAgeMs) || maxChallengeAgeMs < 0) {
        throw new DirectChannelError('invalid_input', 'maxChallengeAgeMs must be a non-negative safe integer');
      }
      if (state !== 'awaiting_client_hello' || issuedChallenge === undefined || issuedChallengeNonce === undefined) {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      let parsedHello: ClientHelloMessage;
      let phoneIdBytes: Bytes;
      let phoneEphPub: Bytes;
      let clientNonceBytes: Bytes;
      let phoneAuthSig: Bytes;
      try {
        parsedHello = parseClientHello(helloInput.clientHello);
        if (parsedHello.hostKeyId !== hostKeys.hostKeyId) {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
        if (
          helloInput.nowMs < issuedChallenge.issuedAtMs
          || helloInput.nowMs - issuedChallenge.issuedAtMs > maxChallengeAgeMs
        ) {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
        phoneIdBytes = decodeBase64Url(parsedHello.phoneId, 'phoneId', DIRECT_CHANNEL_ID_BYTES);
        phoneEphPub = await validateP256PublicKey(
          decodeBase64Url(parsedHello.phoneEphPub, 'phoneEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
        );
        clientNonceBytes = decodeBase64Url(parsedHello.clientNonce, 'clientNonce', 32);
        phoneAuthSig = decodeBase64Url(parsedHello.phoneAuthSig, 'phoneAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
      } catch {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const verifyRevokedPop = async (
        candidatePub: Uint8Array | undefined,
        revokedAtMs: number,
      ): Promise<
        | { readonly ok: true; readonly kind: 'revocation_notice'; readonly notice: RevocationNoticeMessage; readonly phoneId: string }
        | { readonly ok: false; readonly reason: 'handshake_rejected' }
      > => {
        let signPubToCheck: Uint8Array | undefined = candidatePub;
        if (signPubToCheck === undefined && parsedHello.phoneSignPublicKey !== undefined) {
          try {
            signPubToCheck = await validateP256PublicKey(
              decodeBase64Url(parsedHello.phoneSignPublicKey, 'phoneSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
            );
          } catch {
            closeAll();
            return { ok: false, reason: 'handshake_rejected' };
          }
        }
        if (signPubToCheck === undefined) {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
        let validatedSignPub: Bytes;
        try {
          validatedSignPub = await validateP256PublicKey(signPubToCheck);
          if ((await derivePhoneId(validatedSignPub)) !== parsedHello.phoneId) {
            closeAll();
            return { ok: false, reason: 'handshake_rejected' };
          }
          const trustContextBytes = await deriveQrPinnedTrustContextBytes({
            hostKeyId: hostKeys.hostKeyId,
            hostSignPublicKey: hostKeys.signingPublicKey,
            hostKemPublicKey: hostKeys.kemPublicKey,
            phoneId: parsedHello.phoneId,
            phoneSignPublicKey: validatedSignPub,
          });
          const chTranscript = buildClientHelloTranscript({
            trustMode: parsedHello.trustMode,
            trustContextBytes,
            hostKeyIdBytes: hostKeys.hostKeyIdBytes,
            phoneIdBytes,
            serverNonceBytes: issuedChallengeNonce!,
            clientNonceBytes,
            phoneEphPub,
          });
          if (!(await verifyP256Raw(validatedSignPub, phoneAuthSig, chTranscript))) {
            closeAll();
            return { ok: false, reason: 'handshake_rejected' };
          }
        } catch {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
        const notice = await issueHandshakeRevocation(
          parsedHello.phoneId,
          phoneIdBytes,
          issuedChallengeNonce!,
          clientNonceBytes,
          revokedAtMs,
        );
        closeAll();
        return { ok: true, kind: 'revocation_notice', notice, phoneId: parsedHello.phoneId };
      };

      const lookup = await helloInput.lookupPhone(parsedHello.phoneId);
      if (lookup.status === 'unknown') {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }
      if (lookup.status === 'revoked') {
        return verifyRevokedPop(lookup.phoneSignPublicKey, lookup.revokedAtMs);
      }

      let phoneSignPub: Bytes;
      try {
        phoneSignPub = await validateP256PublicKey(lookup.phoneSignPublicKey);
        if ((await derivePhoneId(phoneSignPub)) !== parsedHello.phoneId) {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
      } catch {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const verifier = helloInput.trustVerifier ?? createQrPinnedPeerTrustVerifier();
      const trustResult = await verifier.verify({
        role: 'host',
        trustMode: parsedHello.trustMode,
        hostKeyId: hostKeys.hostKeyId,
        hostSignPublicKey: hostKeys.signingPublicKey,
        hostKemPublicKey: hostKeys.kemPublicKey,
        phoneId: parsedHello.phoneId,
        phoneSignPublicKey: phoneSignPub,
      });
      if (!trustResult.trusted) {
        if (trustResult.reason === 'revoked') {
          return verifyRevokedPop(phoneSignPub, helloInput.nowMs);
        }
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      let trustContextBytes: Bytes;
      try {
        trustContextBytes = validateTrustContextBytes(trustResult.trustContextBytes);
      } catch {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const clientHelloTranscript = buildClientHelloTranscript({
        trustMode: parsedHello.trustMode,
        trustContextBytes,
        hostKeyIdBytes: hostKeys.hostKeyIdBytes,
        phoneIdBytes,
        serverNonceBytes: issuedChallengeNonce,
        clientNonceBytes,
        phoneEphPub,
      });
      const phoneSigOk = await verifyP256Raw(phoneSignPub, phoneAuthSig, clientHelloTranscript);
      if (!phoneSigOk) {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const hostEph = randomness?.hostEph ?? (await generateEcdhP256EphemeralRaw());
      const hostEphPub = await validateP256PublicKey(hostEph.publicKey);
      const sessionIdBytes = randomness?.sessionId
        ? copyBytes(randomness.sessionId)
        : (randomBytes(DIRECT_CHANNEL_SESSION_ID_BYTES) as Bytes);
      if (sessionIdBytes.byteLength !== DIRECT_CHANNEL_SESSION_ID_BYTES) {
        throw new DirectChannelError('invalid_input', 'sessionId must be 16 bytes');
      }
      const sessionId = encodeBase64Url(sessionIdBytes);

      const fullTranscript = buildFullTranscript({
        clientHelloTranscript,
        sessionIdBytes,
        hostEphPub,
        maxFramesPerKey,
      });
      const peerEphKey = await importP256PublicKey(phoneEphPub);
      const dh = await deriveEcdhP256Bits(hostEph.privateKey, peerEphKey);
      let secrets: SessionSecrets;
      try {
        secrets = await deriveHandshakeSecrets({
          dh,
          trustMode: parsedHello.trustMode,
          trustContextBytes,
          fullTranscript,
        });
      } finally {
        dh.fill(0);
      }

      let serverKeyConfirm: Bytes;
      let hostAuthSig: Bytes;
      try {
        hostAuthSig = await signP256Raw(
          hostKeys.signingPublicJwk,
          hostKeys.signingPrivateKey,
          concatBytes(utf8(HOST_AUTH_DOMAIN), secrets.transcriptHash),
        );
        serverKeyConfirm = (await hmacSha256Sign(
          secrets.serverConfirmKey,
          concatBytes(utf8(SERVER_CONFIRM_DOMAIN), secrets.transcriptHash),
        )) as Bytes;
      } finally {
        secrets.serverConfirmKey.fill(0);
      }
      // The session may have closed, or taken another hello, during the awaits above.
      if (state !== 'awaiting_client_hello') {
        wipeSessionSecrets(secrets);
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      pendingState = {
        sessionId,
        sessionIdBytes,
        phoneId: parsedHello.phoneId,
        phoneIdBytes,
        serverNonceBytes: copyBytes(issuedChallengeNonce),
        clientNonceBytes,
        transcriptHash: secrets.transcriptHash,
        clientConfirmKey: secrets.clientConfirmKey,
        hostActivateKey: secrets.hostActivateKey,
        phoneToHostKey: secrets.phoneToHostKey,
        hostToPhoneKey: secrets.hostToPhoneKey,
        phoneToHostIvPrefix: secrets.phoneToHostIvPrefix,
        hostToPhoneIvPrefix: secrets.hostToPhoneIvPrefix,
        maxFramesPerKey,
      };
      activePhoneId = parsedHello.phoneId;
      activePhoneIdBytes = phoneIdBytes;
      activeSessionId = sessionId;
      activeSessionIdBytes = sessionIdBytes;
      activeMaxFrames = maxFramesPerKey;
      state = 'awaiting_client_confirm';

      return {
        ok: true,
        kind: 'server_hello',
        phoneId: parsedHello.phoneId,
        sessionId,
        serverHello: {
          type: 'server_hello',
          v: DIRECT_CHANNEL_VERSION,
          suite: DIRECT_CHANNEL_SUITE,
          trustMode: parsedHello.trustMode,
          sessionId,
          hostKeyId: hostKeys.hostKeyId,
          phoneId: parsedHello.phoneId,
          hostEphPub: encodeBase64Url(hostEphPub),
          serverNonce: issuedChallenge.serverNonce,
          clientNonce: parsedHello.clientNonce,
          maxFramesPerKey,
          hostAuthSig: encodeBase64Url(hostAuthSig),
          serverKeyConfirm: encodeBase64Url(serverKeyConfirm),
        },
      };
    },

    async acceptClientConfirm(confirmInput) {
      if (state !== 'awaiting_client_confirm' || pendingState === undefined) {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }
      const pending = pendingState;
      let parsed: ClientConfirmMessage;
      let confirmBytes: Bytes;
      try {
        parsed = parseClientConfirm(confirmInput.clientConfirm);
        if (parsed.sessionId !== pending.sessionId) {
          closeAll();
          return { ok: false, reason: 'handshake_rejected' };
        }
        confirmBytes = decodeBase64Url(parsed.clientKeyConfirm, 'clientKeyConfirm', 32);
      } catch {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const macOk = await hmacSha256Verify(
        pending.clientConfirmKey,
        confirmBytes,
        concatBytes(utf8(CLIENT_CONFIRM_DOMAIN), pending.transcriptHash),
      );
      if (!macOk || pendingState !== pending) {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      const fence = await confirmInput.registerAndCheckFence({
        sessionId: pending.sessionId,
        phoneId: pending.phoneId,
      });
      if (!fence.allowed) {
        const notice = fence.revokedAtMs !== undefined
          ? await issueHandshakeRevocation(
              pending.phoneId,
              pending.phoneIdBytes,
              pending.serverNonceBytes,
              pending.clientNonceBytes,
              fence.revokedAtMs,
            )
          : undefined;
        closeAll();
        if (notice !== undefined) {
          return { ok: true, kind: 'revocation_notice', notice };
        }
        return { ok: false, reason: 'handshake_rejected' };
      }

      const activateInput = concatBytes(pending.transcriptHash, pending.sessionIdBytes);
      const [hostActivateMac, hostActivateSig] = await Promise.all([
        hmacSha256Sign(pending.hostActivateKey, concatBytes(utf8(ACTIVATE_MAC_DOMAIN), activateInput)),
        signP256Raw(
          hostKeys.signingPublicJwk,
          hostKeys.signingPrivateKey,
          concatBytes(utf8(ACTIVATE_SIG_DOMAIN), activateInput),
        ),
      ]);

      // Closing, revoking or another confirm wipes `pending`; its zeroed keys must never reach a transport.
      if (pendingState !== pending) {
        closeAll();
        return { ok: false, reason: 'handshake_rejected' };
      }

      engine = new FramedTransportEngine({
        sessionIdBytes: pending.sessionIdBytes,
        sendDirection: 'host-to-phone',
        recvDirection: 'phone-to-host',
        sendKey: pending.hostToPhoneKey,
        sendIvPrefix: pending.hostToPhoneIvPrefix,
        recvKey: pending.phoneToHostKey,
        recvIvPrefix: pending.phoneToHostIvPrefix,
        maxFramesPerKey: pending.maxFramesPerKey,
      });
      wipePending();
      state = 'active';
      return {
        ok: true,
        kind: 'activated',
        serverActivate: {
          type: 'server_activate',
          v: DIRECT_CHANNEL_VERSION,
          sessionId: activeSessionId!,
          hostActivateMac: encodeBase64Url(hostActivateMac),
          hostActivateSig: encodeBase64Url(hostActivateSig),
        },
      };
    },

    async issueRevocationNotice(revokedAtMs: number): Promise<RevocationNoticeMessage> {
      if (!Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) {
        throw new DirectChannelError('invalid_input', 'revokedAtMs must be a non-negative safe integer');
      }
      if (state === 'active' && activeSessionId !== null && activeSessionIdBytes && activePhoneId && activePhoneIdBytes) {
        const phoneId = activePhoneId;
        const phoneIdBytes = activePhoneIdBytes;
        const sessionId = activeSessionId;
        const sessionIdBytes = activeSessionIdBytes;
        closeAll();
        const sig = await signP256Raw(
          hostKeys.signingPublicJwk,
          hostKeys.signingPrivateKey,
          buildRevocationSigningInput({
            hostKeyIdBytes: hostKeys.hostKeyIdBytes,
            phoneIdBytes,
            revokedAtMs,
            binding: { kind: 'session', sessionIdBytes },
          }),
        );
        return {
          type: 'revocation_notice',
          v: DIRECT_CHANNEL_VERSION,
          hostKeyId: hostKeys.hostKeyId,
          phoneId,
          bindingKind: 'session',
          sessionId,
          revokedAtMs,
          hostRevocationSig: encodeBase64Url(sig),
        };
      }
      if (state === 'awaiting_client_confirm' && pendingState !== undefined) {
        const { phoneId, phoneIdBytes, serverNonceBytes, clientNonceBytes } = pendingState;
        closeAll();
        return issueHandshakeRevocation(phoneId, phoneIdBytes, serverNonceBytes, clientNonceBytes, revokedAtMs);
      }
      throw new DirectChannelError('not_active', 'Cannot issue session revocation notice without an authenticated peer');
    },

    sealFrame(plaintext: Uint8Array): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Host direct-channel session is not active'));
      }
      return engine.sealFrame(plaintext);
    },

    sealJson(value: unknown): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Host direct-channel session is not active'));
      }
      let encoded: Bytes;
      try {
        encoded = utf8(JSON.stringify(sanitizeJsonValue(value, 'payload')));
      } catch (err) {
        return Promise.reject(err);
      }
      return engine.sealFrame(encoded);
    },

    openFrame(wireFrame: Uint8Array): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Host direct-channel session is not active'));
      }
      return engine.openFrame(wireFrame);
    },

    async openJson<T = unknown>(wireFrame: Uint8Array): Promise<T> {
      if (state !== 'active' || engine === undefined) {
        throw new DirectChannelError('not_active', 'Host direct-channel session is not active');
      }
      const bytes = await engine.openFrame(wireFrame);
      const text = decodeUtf8Fatal(bytes, 'frameJson');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw new DirectChannelError('invalid_input', 'Frame payload is not valid JSON', { cause });
      }
      return sanitizeJsonValue(parsed, 'frameJson') as T;
    },

    close(): void {
      closeAll();
    },
  };
}

/** Creates a Host-side direct-channel session state machine. */
export function createHostDirectChannelSession(input: {
  readonly hostKeys: HostStaticKeys;
}): HostDirectChannelSession {
  return createHostDirectChannelSessionWithRandomness(input);
}

/** @internal Used by golden vector tests only. Production always uses `createClientDirectChannelSession`. */
export function createClientDirectChannelSessionWithRandomness(
  input: {
    readonly pairedHost: PairedHostRecord;
    readonly phoneKeys: PhoneIdentityKeys;
  },
  randomness?: ClientSessionRandomnessOverride,
): ClientDirectChannelSession {
  const pairedHost = parsePairedHostRecord(input.pairedHost);
  const { phoneKeys } = input;
  if (pairedHost.phoneId !== phoneKeys.phoneId) {
    throw new DirectChannelError('invalid_input', 'PairedHostRecord phoneId does not match PhoneIdentityKeys');
  }

  let state: 'awaiting_challenge' | 'awaiting_server_hello' | 'awaiting_activation' | 'active' | 'revoked' | 'closed' =
    'awaiting_challenge';
  let hostSignPubCached: Bytes | undefined;
  let challengeState:
    | {
        readonly serverNonce: string;
        readonly serverNonceBytes: Bytes;
        readonly clientNonce: string;
        readonly clientNonceBytes: Bytes;
        readonly phoneEphPriv: WebCryptoKey;
        readonly phoneEphPub: Bytes;
        readonly trustContextBytes: Bytes;
        readonly clientHelloTranscript: Bytes;
      }
    | undefined;
  let awaitingActivation:
    | {
        readonly sessionId: string;
        readonly sessionIdBytes: Bytes;
        readonly serverNonce: string;
        readonly clientNonce: string;
        readonly transcriptHash: Bytes;
        readonly hostActivateKey: Bytes;
        readonly phoneToHostKey: Bytes;
        readonly hostToPhoneKey: Bytes;
        readonly phoneToHostIvPrefix: Bytes;
        readonly hostToPhoneIvPrefix: Bytes;
        readonly maxFramesPerKey: number;
      }
    | undefined;
  let engine: FramedTransportEngine | undefined;
  let activeSessionId: string | null = null;
  let activeMaxFrames = 0;

  const wipeAwaitingActivation = (): void => {
    if (!awaitingActivation) return;
    awaitingActivation.hostActivateKey.fill(0);
    awaitingActivation.phoneToHostKey.fill(0);
    awaitingActivation.hostToPhoneKey.fill(0);
    awaitingActivation.phoneToHostIvPrefix.fill(0);
    awaitingActivation.hostToPhoneIvPrefix.fill(0);
    awaitingActivation = undefined;
  };

  const closeAll = (nextState: 'closed' | 'revoked' = 'closed'): void => {
    state = nextState;
    challengeState = undefined;
    wipeAwaitingActivation();
    engine?.close();
    engine = undefined;
  };

  /** The session closed, was revoked or moved on while a handshake step was awaiting. */
  const handshakeSuperseded = (): DirectChannelError =>
    new DirectChannelError('not_active', 'Client session changed while a handshake step was in progress');

  const ensureHostSignPub = async (): Promise<Bytes> => {
    if (hostSignPubCached !== undefined) return hostSignPubCached;
    hostSignPubCached = await validateP256PublicKey(
      decodeBase64Url(pairedHost.hostSignPublicKey, 'hostSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
    );
    return hostSignPubCached;
  };

  return {
    get state() {
      return state;
    },
    get sessionId() {
      return activeSessionId;
    },
    get sendSeq() {
      return engine?.sendSeq ?? 0;
    },
    get recvSeq() {
      return engine?.recvSeq ?? 0;
    },
    get maxFramesPerKey() {
      return activeMaxFrames;
    },

    async acceptChallenge(challengeInput) {
      if (state !== 'awaiting_challenge') {
        throw new DirectChannelError('invalid_input', 'Client session is not awaiting challenge');
      }
      const challenge = parseServerChallenge(challengeInput.challenge);
      if (challenge.hostKeyId !== pairedHost.hostKeyId) {
        throw new DirectChannelError('handshake_rejected', 'ServerChallenge hostKeyId does not match paired Host');
      }
      const hostSignPub = await ensureHostSignPub();
      const hostKemPub = await validateP256PublicKey(
        decodeBase64Url(pairedHost.hostKemPublicKey, 'hostKemPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
      );
      const phoneSignPub = await validateP256PublicKey(phoneKeys.signingPublicKey);
      const trustMode = assertSupportedTrustMode(pairedHost.trustMode);
      const verifier = challengeInput.trustVerifier ?? createQrPinnedPeerTrustVerifier();
      const trustResult = await verifier.verify({
        role: 'phone',
        trustMode,
        hostKeyId: pairedHost.hostKeyId,
        hostSignPublicKey: hostSignPub,
        hostKemPublicKey: hostKemPub,
        phoneId: phoneKeys.phoneId,
        phoneSignPublicKey: phoneSignPub,
      });
      if (!trustResult.trusted) {
        if (trustResult.reason === 'trust_mode_unsupported') {
          throw new DirectChannelError('unsupported_trust_mode', 'PeerTrustVerifier rejected trustMode');
        }
        throw new DirectChannelError('trust_verification_failed', 'PeerTrustVerifier rejected Host identity');
      }
      const trustContextBytes = validateTrustContextBytes(trustResult.trustContextBytes);
      const eph = randomness?.phoneEph ?? (await generateEcdhP256EphemeralRaw());
      const phoneEphPub = await validateP256PublicKey(eph.publicKey);
      const clientNonceBytes = randomness?.clientNonce
        ? copyBytes(randomness.clientNonce)
        : (randomBytes(32) as Bytes);
      if (clientNonceBytes.byteLength !== 32) {
        throw new DirectChannelError('invalid_input', 'clientNonce must be 32 bytes');
      }
      const clientNonce = encodeBase64Url(clientNonceBytes);
      const serverNonceBytes = decodeBase64Url(challenge.serverNonce, 'serverNonce', 32);
      const hostKeyIdBytes = decodeBase64Url(pairedHost.hostKeyId, 'hostKeyId', DIRECT_CHANNEL_ID_BYTES);
      const clientHelloTranscript = buildClientHelloTranscript({
        trustMode,
        trustContextBytes,
        hostKeyIdBytes,
        phoneIdBytes: phoneKeys.phoneIdBytes,
        serverNonceBytes,
        clientNonceBytes,
        phoneEphPub,
      });
      const phoneAuthSig = await signP256Raw(
        phoneKeys.signingPublicJwk,
        phoneKeys.signingPrivateKey,
        clientHelloTranscript,
      );
      if (state !== 'awaiting_challenge') throw handshakeSuperseded();
      challengeState = {
        serverNonce: challenge.serverNonce,
        serverNonceBytes,
        clientNonce,
        clientNonceBytes,
        phoneEphPriv: eph.privateKey,
        phoneEphPub,
        trustContextBytes,
        clientHelloTranscript,
      };
      state = 'awaiting_server_hello';
      return {
        type: 'client_hello',
        v: DIRECT_CHANNEL_VERSION,
        suite: DIRECT_CHANNEL_SUITE,
        trustMode,
        hostKeyId: pairedHost.hostKeyId,
        phoneId: phoneKeys.phoneId,
        phoneEphPub: encodeBase64Url(phoneEphPub),
        clientNonce,
        phoneAuthSig: encodeBase64Url(phoneAuthSig),
        ...(challengeInput.includePhoneSignPublicKey
          ? { phoneSignPublicKey: encodeBase64Url(phoneSignPub) }
          : {}),
      };
    },

    async acceptServerMessage(message: unknown) {
      if (state !== 'awaiting_server_hello' || challengeState === undefined) {
        throw new DirectChannelError('invalid_input', 'Client session is not awaiting server message');
      }
      const challenge = challengeState;
      const hostSignPub = await ensureHostSignPub();
      const parsed = parseHandshakeMessage(message);
      if (parsed.type === 'revocation_notice') {
        const verified = await verifyRevocationNotice({
          notice: parsed,
          hostSignPublicKey: hostSignPub,
          hostKeyId: pairedHost.hostKeyId,
          phoneId: phoneKeys.phoneId,
          expectedBinding: {
            kind: 'handshake',
            serverNonce: challenge.serverNonce,
            clientNonce: challenge.clientNonce,
          },
        });
        closeAll('revoked');
        return { kind: 'revoked', notice: verified };
      }
      if (parsed.type !== 'server_hello') {
        throw new DirectChannelError('handshake_rejected', `Expected server_hello or revocation_notice, got ${parsed.type}`);
      }
      if (
        parsed.trustMode !== pairedHost.trustMode
        || parsed.hostKeyId !== pairedHost.hostKeyId
        || parsed.phoneId !== phoneKeys.phoneId
        || parsed.serverNonce !== challenge.serverNonce
        || parsed.clientNonce !== challenge.clientNonce
      ) {
        throw new DirectChannelError('handshake_rejected', 'ServerHello identity or nonce mismatch');
      }

      const sessionIdBytes = decodeBase64Url(parsed.sessionId, 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
      const hostEphPub = await validateP256PublicKey(
        decodeBase64Url(parsed.hostEphPub, 'hostEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
      );
      const hostAuthSig = decodeBase64Url(parsed.hostAuthSig, 'hostAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
      const serverKeyConfirm = decodeBase64Url(parsed.serverKeyConfirm, 'serverKeyConfirm', 32);

      const fullTranscript = buildFullTranscript({
        clientHelloTranscript: challenge.clientHelloTranscript,
        sessionIdBytes,
        hostEphPub,
        maxFramesPerKey: parsed.maxFramesPerKey,
      });
      const hostEphKey = await importP256PublicKey(hostEphPub);
      const dh = await deriveEcdhP256Bits(challenge.phoneEphPriv, hostEphKey);
      let secrets: SessionSecrets;
      try {
        secrets = await deriveHandshakeSecrets({
          dh,
          trustMode: parsed.trustMode,
          trustContextBytes: challenge.trustContextBytes,
          fullTranscript,
        });
      } finally {
        dh.fill(0);
      }

      try {
        const hostSigOk = await verifyP256Raw(
          hostSignPub,
          hostAuthSig,
          concatBytes(utf8(HOST_AUTH_DOMAIN), secrets.transcriptHash),
        );
        if (!hostSigOk) {
          throw new DirectChannelError('handshake_rejected', 'ServerHello Host signature verification failed');
        }
        const serverMacOk = await hmacSha256Verify(
          secrets.serverConfirmKey,
          serverKeyConfirm,
          concatBytes(utf8(SERVER_CONFIRM_DOMAIN), secrets.transcriptHash),
        );
        if (!serverMacOk) {
          throw new DirectChannelError('handshake_rejected', 'ServerHello key confirmation MAC failed');
        }
        const clientKeyConfirm = await hmacSha256Sign(
          secrets.clientConfirmKey,
          concatBytes(utf8(CLIENT_CONFIRM_DOMAIN), secrets.transcriptHash),
        );
        if (challengeState !== challenge) throw handshakeSuperseded();
        awaitingActivation = {
          sessionId: parsed.sessionId,
          sessionIdBytes,
          serverNonce: challenge.serverNonce,
          clientNonce: challenge.clientNonce,
          transcriptHash: secrets.transcriptHash,
          hostActivateKey: secrets.hostActivateKey,
          phoneToHostKey: secrets.phoneToHostKey,
          hostToPhoneKey: secrets.hostToPhoneKey,
          phoneToHostIvPrefix: secrets.phoneToHostIvPrefix,
          hostToPhoneIvPrefix: secrets.hostToPhoneIvPrefix,
          maxFramesPerKey: parsed.maxFramesPerKey,
        };
        activeSessionId = parsed.sessionId;
        activeMaxFrames = parsed.maxFramesPerKey;
        challengeState = undefined;
        state = 'awaiting_activation';
        return {
          kind: 'client_confirm',
          clientConfirm: {
            type: 'client_confirm',
            v: DIRECT_CHANNEL_VERSION,
            sessionId: parsed.sessionId,
            clientKeyConfirm: encodeBase64Url(clientKeyConfirm),
          },
        };
      } catch (err) {
        wipeSessionSecrets(secrets);
        throw err;
      } finally {
        secrets.serverConfirmKey.fill(0);
        secrets.clientConfirmKey.fill(0);
      }
    },

    async acceptActivation(serverActivate: unknown): Promise<void> {
      if (state !== 'awaiting_activation' || awaitingActivation === undefined) {
        throw new DirectChannelError('invalid_input', 'Client session is not awaiting activation');
      }
      const pending = awaitingActivation;
      const hostSignPub = await ensureHostSignPub();
      const parsed = parseHandshakeMessage(serverActivate);
      if (parsed.type === 'revocation_notice') {
        throw new DirectChannelError('handshake_rejected', 'Received revocation notice instead of server_activate');
      }
      if (parsed.type !== 'server_activate') {
        throw new DirectChannelError('handshake_rejected', `Expected server_activate, got ${parsed.type}`);
      }
      if (parsed.sessionId !== pending.sessionId) {
        throw new DirectChannelError('handshake_rejected', 'ServerActivate sessionId mismatch');
      }
      const macBytes = decodeBase64Url(parsed.hostActivateMac, 'hostActivateMac', 32);
      const sigBytes = decodeBase64Url(parsed.hostActivateSig, 'hostActivateSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
      const activateInput = concatBytes(pending.transcriptHash, pending.sessionIdBytes);

      const macOk = await hmacSha256Verify(
        pending.hostActivateKey,
        macBytes,
        concatBytes(utf8(ACTIVATE_MAC_DOMAIN), activateInput),
      );
      const sigOk = await verifyP256Raw(
        hostSignPub,
        sigBytes,
        concatBytes(utf8(ACTIVATE_SIG_DOMAIN), activateInput),
      );
      if (!macOk || !sigOk) {
        throw new DirectChannelError('handshake_rejected', 'ServerActivate authentication failed');
      }
      // Closing or a verified revocation wipes `pending`; its zeroed keys must never reach a transport.
      if (awaitingActivation !== pending) throw handshakeSuperseded();

      engine = new FramedTransportEngine({
        sessionIdBytes: pending.sessionIdBytes,
        sendDirection: 'phone-to-host',
        recvDirection: 'host-to-phone',
        sendKey: pending.phoneToHostKey,
        sendIvPrefix: pending.phoneToHostIvPrefix,
        recvKey: pending.hostToPhoneKey,
        recvIvPrefix: pending.hostToPhoneIvPrefix,
        maxFramesPerKey: pending.maxFramesPerKey,
      });
      wipeAwaitingActivation();
      state = 'active';
    },

    async verifySessionRevocationNotice(notice: unknown): Promise<RevocationNoticeMessage> {
      if (activeSessionId === null || (state !== 'active' && state !== 'awaiting_activation')) {
        throw new DirectChannelError('invalid_input', 'Client session has no active sessionId to verify revocation against');
      }
      const hostSignPub = await ensureHostSignPub();
      const parsed = parseRevocationNotice(notice);
      const expectedBinding =
        state === 'awaiting_activation' && awaitingActivation !== undefined && parsed.bindingKind === 'handshake'
          ? {
              kind: 'handshake' as const,
              serverNonce: awaitingActivation.serverNonce,
              clientNonce: awaitingActivation.clientNonce,
            }
          : { kind: 'session' as const, sessionId: activeSessionId };
      const verified = await verifyRevocationNotice({
        notice: parsed,
        hostSignPublicKey: hostSignPub,
        hostKeyId: pairedHost.hostKeyId,
        phoneId: phoneKeys.phoneId,
        expectedBinding,
      });
      closeAll('revoked');
      return verified;
    },

    sealFrame(plaintext: Uint8Array): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Client direct-channel session is not active'));
      }
      return engine.sealFrame(plaintext);
    },

    sealJson(value: unknown): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Client direct-channel session is not active'));
      }
      let encoded: Bytes;
      try {
        encoded = utf8(JSON.stringify(sanitizeJsonValue(value, 'payload')));
      } catch (err) {
        return Promise.reject(err);
      }
      return engine.sealFrame(encoded);
    },

    openFrame(wireFrame: Uint8Array): Promise<Uint8Array> {
      if (state !== 'active' || engine === undefined) {
        return Promise.reject(new DirectChannelError('not_active', 'Client direct-channel session is not active'));
      }
      return engine.openFrame(wireFrame);
    },

    async openJson<T = unknown>(wireFrame: Uint8Array): Promise<T> {
      if (state !== 'active' || engine === undefined) {
        throw new DirectChannelError('not_active', 'Client direct-channel session is not active');
      }
      const bytes = await engine.openFrame(wireFrame);
      const text = decodeUtf8Fatal(bytes, 'frameJson');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw new DirectChannelError('invalid_input', 'Frame payload is not valid JSON', { cause });
      }
      return sanitizeJsonValue(parsed, 'frameJson') as T;
    },

    close(): void {
      closeAll('closed');
    },
  };
}

/** Creates a Client-side direct-channel session state machine. */
export function createClientDirectChannelSession(input: {
  readonly pairedHost: PairedHostRecord;
  readonly phoneKeys: PhoneIdentityKeys;
}): ClientDirectChannelSession {
  return createClientDirectChannelSessionWithRandomness(input);
}
