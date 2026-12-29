import { hmacSha256Sign, hmacSha256Verify, randomBytes, sha256 } from '../crypto.js';
import { importP256PublicKey } from '../hpke.js';
import { deriveEcdhP256Bits, generateEcdhP256EphemeralRaw, hkdfSha256, type WebCryptoKey } from '../webcrypto.js';
import {
  assertExactKeys,
  concatBytes,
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
  DEFAULT_MAX_FRAMES_PER_KEY,
  DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY,
  FramedTransportEngine,
} from './framing.js';
import {
  DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  DIRECT_CHANNEL_ID_BYTES,
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  hostPrivateKeys,
  idBytes,
  phoneIdOf,
  phoneSigningKey,
  signP256Raw,
  validateP256PublicKey,
  verifyP256Raw,
  type HostIdentity,
  type HostKeys,
  type PhoneId,
  type PhoneKeys,
} from './keys.js';
import type { PairedHost } from './paired-host.js';
import {
  DIRECT_CHANNEL_SUITE,
  DIRECT_CHANNEL_TRUST_MODE,
  DIRECT_CHANNEL_VERSION,
  assertSupportedTrustMode,
  trustContext,
  type DirectChannelTrustMode,
} from './trust.js';

export const DIRECT_CHANNEL_SESSION_ID_BYTES = 16;
export const MAX_CHALLENGE_AGE_MS = 30_000;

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

/** The bytes that the phone signs. */
async function helloTranscript(
  host: HostIdentity,
  phoneKey: Uint8Array,
  nonces: Nonces,
  phoneEphPub: Uint8Array,
): Promise<{ readonly trust: Bytes; readonly transcript: Bytes }> {
  const trust = await trustContext(host, phoneKey);
  const transcript = concatBytes(
    utf8(CLIENT_HELLO_DOMAIN),
    Uint8Array.of(DIRECT_CHANNEL_VERSION),
    lenPrefixed(utf8(DIRECT_CHANNEL_SUITE)),
    lenPrefixed(utf8(DIRECT_CHANNEL_TRUST_MODE)),
    lenPrefixed(trust),
    idBytes(host.id),
    idBytes(await phoneIdOf(phoneKey)),
    nonces.server,
    nonces.client,
    phoneEphPub,
  );
  return { trust, transcript };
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
  readonly trustContextBytes: Uint8Array;
  readonly fullTranscript: Uint8Array;
}): Promise<SessionSecrets> {
  const transcriptHash = (await sha256(params.fullTranscript)) as Bytes;
  const trustContextHash = await sha256(params.trustContextBytes);
  const modeBytes = utf8(DIRECT_CHANNEL_TRUST_MODE);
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

interface Nonces {
  readonly server: Bytes;
  readonly client: Bytes;
}

/** What a revocation notice is bound to. */
type NoticeBinding =
  | { readonly kind: 'handshake'; readonly nonces: Nonces }
  | { readonly kind: 'session'; readonly sessionId: Bytes };

function noticeSigningInput(host: HostIdentity, phoneId: PhoneId, binding: NoticeBinding, revokedAtMs: number): Bytes {
  const bound = binding.kind === 'handshake'
    ? concatBytes(binding.nonces.server, binding.nonces.client)
    : binding.sessionId;
  return concatBytes(
    utf8(binding.kind === 'handshake' ? REVOKE_HANDSHAKE_DOMAIN : REVOKE_SESSION_DOMAIN),
    idBytes(host.id),
    idBytes(phoneId),
    bound,
    u64be(revokedAtMs),
  );
}

async function revocationNotice(
  keys: HostKeys,
  phoneId: PhoneId,
  binding: NoticeBinding,
  revokedAtMs: number,
): Promise<RevocationNoticeMessage> {
  const { signing } = hostPrivateKeys(keys);
  const signature = await signP256Raw(
    signing.publicJwk,
    signing.privateKey,
    noticeSigningInput(keys.identity, phoneId, binding, revokedAtMs),
  );
  const notice = {
    type: 'revocation_notice',
    v: DIRECT_CHANNEL_VERSION,
    hostKeyId: keys.identity.id,
    phoneId,
  } as const;
  const hostRevocationSig = encodeBase64Url(signature);
  return binding.kind === 'handshake'
    ? {
        ...notice,
        bindingKind: 'handshake',
        serverNonce: encodeBase64Url(binding.nonces.server),
        clientNonce: encodeBase64Url(binding.nonces.client),
        revokedAtMs,
        hostRevocationSig,
      }
    : { ...notice, bindingKind: 'session', sessionId: encodeBase64Url(binding.sessionId), revokedAtMs, hostRevocationSig };
}

/** Returns the time of the revocation if the notice is signed by `host` for exactly `expected`. */
async function checkedNotice(
  notice: RevocationNoticeMessage,
  host: HostIdentity,
  phoneId: PhoneId,
  expected: NoticeBinding,
): Promise<number> {
  const bound = expected.kind === 'handshake'
    ? notice.bindingKind === 'handshake'
      && notice.serverNonce === encodeBase64Url(expected.nonces.server)
      && notice.clientNonce === encodeBase64Url(expected.nonces.client)
    : notice.bindingKind === 'session' && notice.sessionId === encodeBase64Url(expected.sessionId);
  if (!bound || notice.hostKeyId !== host.id || notice.phoneId !== phoneId) {
    throw new DirectChannelError('handshake_rejected', 'Revocation notice is for another handshake, session, Host or phone');
  }
  const signature = decodeBase64Url(notice.hostRevocationSig, 'hostRevocationSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
  const signed = noticeSigningInput(host, phoneId, expected, notice.revokedAtMs);
  if (!(await verifyP256Raw(host.signingKey, signature, signed))) {
    throw new DirectChannelError('handshake_rejected', 'Revocation notice Host signature failed verification');
  }
  return notice.revokedAtMs;
}

/** The keys of a session that is not open yet. */
interface Handshake {
  readonly phoneId: PhoneId;
  readonly sessionId: Bytes;
  readonly nonces: Nonces;
  readonly maxFramesPerKey: number;
  readonly secrets: SessionSecrets;
}

async function sessionSecrets(
  ours: WebCryptoKey,
  theirs: Uint8Array,
  trustContextBytes: Bytes,
  fullTranscript: Bytes,
): Promise<SessionSecrets> {
  const dh = await deriveEcdhP256Bits(ours, await importP256PublicKey(theirs));
  try {
    return await deriveHandshakeSecrets({ dh, trustContextBytes, fullTranscript });
  } finally {
    dh.fill(0);
  }
}

function openTransport(role: 'host' | 'phone', { sessionId, secrets, maxFramesPerKey }: Handshake): FramedTransportEngine {
  const toHost = { key: secrets.phoneToHostKey, prefix: secrets.phoneToHostIvPrefix, direction: 'phone-to-host' } as const;
  const toPhone = { key: secrets.hostToPhoneKey, prefix: secrets.hostToPhoneIvPrefix, direction: 'host-to-phone' } as const;
  const [send, recv] = role === 'host' ? [toPhone, toHost] : [toHost, toPhone];
  return new FramedTransportEngine({
    sessionIdBytes: sessionId,
    sendDirection: send.direction,
    recvDirection: recv.direction,
    sendKey: send.key,
    sendIvPrefix: send.prefix,
    recvKey: recv.key,
    recvIvPrefix: recv.prefix,
    maxFramesPerKey,
  });
}

async function openJsonFrame<T>(transport: FramedTransportEngine, wireFrame: Uint8Array): Promise<T> {
  const text = decodeUtf8Fatal(await transport.openFrame(wireFrame), 'frameJson');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new DirectChannelError('invalid_input', 'Frame payload is not valid JSON', { cause });
  }
  return sanitizeJsonValue(parsed, 'frameJson') as T;
}

function requireTime(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DirectChannelError('invalid_input', `${label} must be a non-negative safe integer`);
  }
}

/** What the store of the Host says about a phone. */
export type PhoneStatus =
  | { readonly status: 'unknown' }
  | { readonly status: 'active'; readonly signingKey: Uint8Array }
  /** Without a key, the one that the phone sends is used if it hashes to the phone id. */
  | { readonly status: 'revoked'; readonly signingKey?: Uint8Array; readonly revokedAtMs: number };

/** The message to send back for a client hello. */
export type HelloAnswer =
  | { readonly kind: 'server_hello'; readonly message: ServerHelloMessage }
  /** The phone proved its key but is revoked. The session is closed. */
  | { readonly kind: 'revocation_notice'; readonly message: RevocationNoticeMessage };

/** The outcome of the step in which the caller registers the session and checks the revocation of the phone. */
export type FenceResult =
  | { readonly status: 'registered' }
  /** The phone was revoked after the lookup. */
  | { readonly status: 'revoked'; readonly revokedAtMs: number }
  | { readonly status: 'refused' };

/** The message to send back for a client confirm. */
export type ConfirmAnswer =
  | { readonly kind: 'server_activate'; readonly message: ServerActivateMessage }
  /** The phone is revoked. The session is closed. */
  | { readonly kind: 'revocation_notice'; readonly message: RevocationNoticeMessage };

type HostState =
  | { readonly name: 'awaiting_hello'; readonly serverNonce: Bytes; readonly issuedAtMs: number }
  | { readonly name: 'awaiting_lookup'; readonly serverNonce: Bytes; readonly hello: ClientHelloMessage }
  | { readonly name: 'awaiting_confirm'; readonly handshake: Handshake }
  /** The phone has the keys. Nothing is sent before the caller has registered the session. */
  | { readonly name: 'awaiting_registration'; readonly handshake: Handshake }
  /** A step awaits. Closing, revoking or another step replaces this state, and the step then fails. */
  | { readonly name: 'busy'; readonly handshake: Handshake | undefined }
  | { readonly name: 'active'; readonly phoneId: PhoneId; readonly sessionId: Bytes; readonly transport: FramedTransportEngine }
  | { readonly name: 'closed' };

function wipeHostState(state: HostState): void {
  if ('handshake' in state && state.handshake !== undefined) wipeSessionSecrets(state.handshake.secrets);
  if (state.name === 'active') state.transport.close();
}

/** One text for each refusal: an unknown phone and a revoked phone without a valid signature look the same. */
function hostRejection(cause?: unknown): DirectChannelError {
  return new DirectChannelError('handshake_rejected', 'The handshake was rejected', { cause });
}

/**
 * The Host side of one connection.
 *
 * The order is `new`, `receiveHello`, `answerHello`, `receiveConfirm`, `activate`. A step out of
 * order or a rejected message closes the session, and a closed session stays closed.
 */
export class HostSession {
  /** The first message to send. */
  readonly challenge: ServerChallengeMessage;
  readonly #keys: HostKeys;
  #state: HostState;

  constructor(keys: HostKeys, nowMs: number) {
    requireTime(nowMs, 'nowMs');
    const serverNonce = randomBytes(32) as Bytes;
    this.#keys = keys;
    this.#state = { name: 'awaiting_hello', serverNonce, issuedAtMs: nowMs };
    this.challenge = {
      type: 'server_challenge',
      v: DIRECT_CHANNEL_VERSION,
      suite: DIRECT_CHANNEL_SUITE,
      hostKeyId: keys.identity.id,
      serverNonce: encodeBase64Url(serverNonce),
      issuedAtMs: nowMs,
    };
  }

  /**
   * Returns the phone that the message claims to come from, for the rate limit and the lookup.
   * Nothing is proven yet, and no key was used.
   */
  receiveHello(message: unknown, nowMs: number): PhoneId {
    requireTime(nowMs, 'nowMs');
    const { serverNonce, issuedAtMs } = this.#take('awaiting_hello');
    try {
      const hello = parseClientHello(message);
      const age = nowMs - issuedAtMs;
      if (hello.hostKeyId !== this.#keys.identity.id || age < 0 || age > MAX_CHALLENGE_AGE_MS) throw hostRejection();
      this.#state = { name: 'awaiting_lookup', serverNonce, hello };
      return hello.phoneId as PhoneId;
    } catch (cause) {
      this.close();
      throw hostRejection(cause);
    }
  }

  /** Checks the proof of the phone against the key that the lookup found. */
  async answerHello(phone: PhoneStatus, maxFramesPerKey: number = DEFAULT_MAX_FRAMES_PER_KEY): Promise<HelloAnswer> {
    parseMaxFramesPerKey(maxFramesPerKey);
    if (phone.status === 'revoked') requireTime(phone.revokedAtMs, 'revokedAtMs');
    return this.#step<'awaiting_lookup', HelloAnswer>('awaiting_lookup', async ({ serverNonce, hello }) => {
      if (phone.status === 'unknown') throw hostRejection();
      const phoneId = hello.phoneId as PhoneId;
      const host = this.#keys.identity;
      const claimed = phone.status === 'revoked' && phone.signingKey === undefined && hello.phoneSignPublicKey !== undefined
        ? decodeBase64Url(hello.phoneSignPublicKey, 'phoneSignPublicKey', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES)
        : phone.signingKey;
      if (claimed === undefined) throw hostRejection();
      const phoneKey = await validateP256PublicKey(claimed);
      const phoneEphPub = await validateP256PublicKey(
        decodeBase64Url(hello.phoneEphPub, 'phoneEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
      );
      const nonces: Nonces = { server: serverNonce, client: decodeBase64Url(hello.clientNonce, 'clientNonce', 32) };
      const { trust, transcript } = await helloTranscript(host, phoneKey, nonces, phoneEphPub);
      const signature = decodeBase64Url(hello.phoneAuthSig, 'phoneAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
      if ((await phoneIdOf(phoneKey)) !== phoneId || !(await verifyP256Raw(phoneKey, signature, transcript))) {
        throw hostRejection();
      }
      // Only a phone that proved its key learns that it is revoked.
      if (phone.status === 'revoked') {
        const message = await revocationNotice(this.#keys, phoneId, { kind: 'handshake', nonces }, phone.revokedAtMs);
        return [{ name: 'closed' }, { kind: 'revocation_notice', message }];
      }

      const ephemeral = await generateEcdhP256EphemeralRaw();
      const hostEphPub = await validateP256PublicKey(ephemeral.publicKey);
      const sessionId = randomBytes(DIRECT_CHANNEL_SESSION_ID_BYTES) as Bytes;
      const secrets = await sessionSecrets(ephemeral.privateKey, phoneEphPub, trust, buildFullTranscript({
        clientHelloTranscript: transcript,
        sessionIdBytes: sessionId,
        hostEphPub,
        maxFramesPerKey,
      }));
      try {
        const { signing } = hostPrivateKeys(this.#keys);
        const hostAuthSig = await signP256Raw(
          signing.publicJwk,
          signing.privateKey,
          concatBytes(utf8(HOST_AUTH_DOMAIN), secrets.transcriptHash),
        );
        const serverKeyConfirm = await hmacSha256Sign(
          secrets.serverConfirmKey,
          concatBytes(utf8(SERVER_CONFIRM_DOMAIN), secrets.transcriptHash),
        );
        const message: ServerHelloMessage = {
          type: 'server_hello',
          v: DIRECT_CHANNEL_VERSION,
          suite: DIRECT_CHANNEL_SUITE,
          trustMode: DIRECT_CHANNEL_TRUST_MODE,
          sessionId: encodeBase64Url(sessionId),
          hostKeyId: host.id,
          phoneId,
          hostEphPub: encodeBase64Url(hostEphPub),
          serverNonce: encodeBase64Url(serverNonce),
          clientNonce: hello.clientNonce,
          maxFramesPerKey,
          hostAuthSig: encodeBase64Url(hostAuthSig),
          serverKeyConfirm: encodeBase64Url(serverKeyConfirm),
        };
        secrets.serverConfirmKey.fill(0);
        const handshake: Handshake = { phoneId, sessionId, nonces, maxFramesPerKey, secrets };
        return [{ name: 'awaiting_confirm', handshake }, { kind: 'server_hello', message }];
      } catch (err) {
        wipeSessionSecrets(secrets);
        throw err;
      }
    });
  }

  /**
   * Checks that the phone has the session keys, and returns the id of the session.
   *
   * The caller now registers the session and checks the revocation of the phone in one atomic step,
   * and passes the result to `activate`.
   */
  receiveConfirm(message: unknown): Promise<string> {
    return this.#step('awaiting_confirm', async ({ handshake }) => {
      const confirm = parseClientConfirm(message);
      const sessionId = encodeBase64Url(handshake.sessionId);
      const mac = decodeBase64Url(confirm.clientKeyConfirm, 'clientKeyConfirm', 32);
      const signed = concatBytes(utf8(CLIENT_CONFIRM_DOMAIN), handshake.secrets.transcriptHash);
      if (confirm.sessionId !== sessionId || !(await hmacSha256Verify(handshake.secrets.clientConfirmKey, mac, signed))) {
        throw hostRejection();
      }
      return [{ name: 'awaiting_registration', handshake }, sessionId];
    });
  }

  /** Opens the session if the caller registered it. Every other result closes it. */
  async activate(fence: FenceResult): Promise<ConfirmAnswer> {
    if (fence.status === 'revoked') requireTime(fence.revokedAtMs, 'revokedAtMs');
    return this.#step<'awaiting_registration', ConfirmAnswer>('awaiting_registration', async ({ handshake }) => {
      const { phoneId, sessionId, nonces, secrets } = handshake;
      // Without types a caller can forget to await its registration, and a promise has no status.
      if (fence.status !== 'registered' && fence.status !== 'revoked') throw hostRejection();
      if (fence.status === 'revoked') {
        const message = await revocationNotice(this.#keys, phoneId, { kind: 'handshake', nonces }, fence.revokedAtMs);
        wipeSessionSecrets(secrets);
        return [{ name: 'closed' }, { kind: 'revocation_notice', message }];
      }
      const { signing } = hostPrivateKeys(this.#keys);
      const activateInput = concatBytes(secrets.transcriptHash, sessionId);
      const [mac, signature] = await Promise.all([
        hmacSha256Sign(secrets.hostActivateKey, concatBytes(utf8(ACTIVATE_MAC_DOMAIN), activateInput)),
        signP256Raw(signing.publicJwk, signing.privateKey, concatBytes(utf8(ACTIVATE_SIG_DOMAIN), activateInput)),
      ]);
      // Closing or revoking wiped the keys: a zeroed key must never reach a transport.
      if (this.#state.name !== 'busy') throw hostRejection();
      const transport = openTransport('host', handshake);
      wipeSessionSecrets(secrets);
      const message: ServerActivateMessage = {
        type: 'server_activate',
        v: DIRECT_CHANNEL_VERSION,
        sessionId: encodeBase64Url(sessionId),
        hostActivateMac: encodeBase64Url(mac),
        hostActivateSig: encodeBase64Url(signature),
      };
      return [{ name: 'active', phoneId, sessionId, transport }, { kind: 'server_activate', message }];
    });
  }

  /**
   * Closes the session at once and returns the signed notice to send. Before the phone has proven
   * its key there is nobody to tell, and this throws `not_active`.
   */
  async revoke(revokedAtMs: number): Promise<RevocationNoticeMessage> {
    requireTime(revokedAtMs, 'revokedAtMs');
    const state = this.#state;
    let phoneId: PhoneId;
    let binding: NoticeBinding;
    if (state.name === 'active') {
      phoneId = state.phoneId;
      binding = { kind: 'session', sessionId: state.sessionId };
    } else if ('handshake' in state && state.handshake !== undefined) {
      phoneId = state.handshake.phoneId;
      binding = { kind: 'handshake', nonces: state.handshake.nonces };
    } else {
      throw new DirectChannelError('not_active', 'No phone has proven its key in this session');
    }
    this.close();
    return revocationNotice(this.#keys, phoneId, binding, revokedAtMs);
  }

  get isActive(): boolean {
    return this.#state.name === 'active';
  }

  async sealFrame(plaintext: Uint8Array): Promise<Uint8Array> {
    return this.#transport().sealFrame(plaintext);
  }

  /** Frames open in the order they were sealed. A refused frame does not move the order. */
  async openFrame(wireFrame: Uint8Array): Promise<Uint8Array> {
    return this.#transport().openFrame(wireFrame);
  }

  async sealJson(value: unknown): Promise<Uint8Array> {
    return this.#transport().sealFrame(utf8(JSON.stringify(sanitizeJsonValue(value, 'payload'))));
  }

  async openJson<T = unknown>(wireFrame: Uint8Array): Promise<T> {
    return openJsonFrame<T>(this.#transport(), wireFrame);
  }

  /** Wipes every key of the session. */
  close(): void {
    wipeHostState(this.#state);
    this.#state = { name: 'closed' };
  }

  #transport(): FramedTransportEngine {
    if (this.#state.name !== 'active') {
      throw new DirectChannelError('not_active', 'Host direct-channel session is not active');
    }
    return this.#state.transport;
  }

  #take<N extends HostState['name']>(name: N): Extract<HostState, { readonly name: N }> {
    const state = this.#state;
    if (state.name !== name) {
      this.close();
      throw hostRejection();
    }
    this.#state = { name: 'busy', handshake: 'handshake' in state ? state.handshake : undefined };
    return state as Extract<HostState, { readonly name: N }>;
  }

  async #step<N extends HostState['name'], R>(
    name: N,
    run: (state: Extract<HostState, { readonly name: N }>) => Promise<readonly [HostState, R]>,
  ): Promise<R> {
    const state = this.#take(name);
    const busy = this.#state;
    try {
      const [next, result] = await run(state);
      if (this.#state !== busy) {
        wipeHostState(next);
        throw hostRejection();
      }
      this.#state = next;
      return result;
    } catch (cause) {
      this.close();
      throw hostRejection(cause);
    }
  }
}

/** What the answer to a client hello means for the phone. */
export type ServerAnswer =
  /** The message to send. */
  | { readonly kind: 'client_confirm'; readonly message: ClientConfirmMessage }
  /** The Host revoked this phone. The caller deletes the pairing. The session is closed. */
  | { readonly kind: 'revoked'; readonly revokedAtMs: number };

type PhoneState =
  | { readonly name: 'awaiting_challenge' }
  | {
      readonly name: 'awaiting_answer';
      readonly nonces: Nonces;
      readonly ephemeral: WebCryptoKey;
      readonly trust: Bytes;
      readonly transcript: Bytes;
    }
  | { readonly name: 'awaiting_activation'; readonly handshake: Handshake }
  | { readonly name: 'active'; readonly handshake: Pick<Handshake, 'sessionId' | 'maxFramesPerKey'>; readonly transport: FramedTransportEngine }
  | { readonly name: 'closed' };

/**
 * The phone side of one connection.
 *
 * The order is `new`, `receiveChallenge`, `receiveAnswer`, `receiveActivation`. A rejected message
 * leaves the session as it was, so a forged one cannot end a handshake.
 */
export class PhoneSession {
  readonly #host: HostIdentity;
  readonly #keys: PhoneKeys;
  #state: PhoneState = { name: 'awaiting_challenge' };

  constructor(host: PairedHost, keys: PhoneKeys) {
    if (host.phoneId !== keys.id) {
      throw new DirectChannelError('invalid_input', 'The Host was paired with other phone keys');
    }
    this.#host = host.host;
    this.#keys = keys;
  }

  /** Which message comes next. */
  get state(): 'awaiting_challenge' | 'awaiting_answer' | 'awaiting_activation' | 'active' | 'closed' {
    return this.#state.name;
  }

  get isActive(): boolean {
    return this.#state.name === 'active';
  }

  /** The id that the Host chose, or null before its answer and after the session is closed. */
  get sessionId(): string | null {
    return 'handshake' in this.#state ? encodeBase64Url(this.#state.handshake.sessionId) : null;
  }

  /** How many frames this side can still seal before a new handshake is needed. */
  get framesLeft(): number {
    return this.#state.name === 'active' ? this.#state.handshake.maxFramesPerKey - this.#state.transport.sendSeq : 0;
  }

  /**
   * Returns the client hello to send. With `includeSigningKey`, a Host that kept only the id of a
   * revoked phone can still check the proof and send a notice.
   */
  async receiveChallenge(message: unknown, includeSigningKey = false): Promise<ClientHelloMessage> {
    const state = this.#expect('awaiting_challenge');
    const host = this.#host;
    const challenge = parseServerChallenge(message);
    if (challenge.hostKeyId !== host.id) {
      throw new DirectChannelError('handshake_rejected', 'ServerChallenge hostKeyId does not match paired Host');
    }
    const phoneKey = this.#keys.signingKey;
    const ephemeral = await generateEcdhP256EphemeralRaw();
    const phoneEphPub = await validateP256PublicKey(ephemeral.publicKey);
    const nonces: Nonces = {
      server: decodeBase64Url(challenge.serverNonce, 'serverNonce', 32),
      client: randomBytes(32) as Bytes,
    };
    const { trust, transcript } = await helloTranscript(host, phoneKey, nonces, phoneEphPub);
    const signing = phoneSigningKey(this.#keys);
    const signature = await signP256Raw(signing.publicJwk, signing.privateKey, transcript);
    this.#advance(state, { name: 'awaiting_answer', nonces, ephemeral: ephemeral.privateKey, trust, transcript });
    return {
      type: 'client_hello',
      v: DIRECT_CHANNEL_VERSION,
      suite: DIRECT_CHANNEL_SUITE,
      trustMode: DIRECT_CHANNEL_TRUST_MODE,
      hostKeyId: host.id,
      phoneId: this.#keys.id,
      phoneEphPub: encodeBase64Url(phoneEphPub),
      clientNonce: encodeBase64Url(nonces.client),
      phoneAuthSig: encodeBase64Url(signature),
      ...(includeSigningKey ? { phoneSignPublicKey: encodeBase64Url(phoneKey) } : {}),
    };
  }

  /** Takes the server hello or the revocation notice that answers the client hello. */
  async receiveAnswer(message: unknown): Promise<ServerAnswer> {
    const state = this.#expect('awaiting_answer');
    const { nonces } = state;
    const host = this.#host;
    const phoneId = this.#keys.id;
    const answer = parseHandshakeMessage(message);
    if (answer.type === 'revocation_notice') {
      const revokedAtMs = await checkedNotice(answer, host, phoneId, { kind: 'handshake', nonces });
      this.close();
      return { kind: 'revoked', revokedAtMs };
    }
    if (answer.type !== 'server_hello') {
      throw new DirectChannelError('handshake_rejected', `Expected server_hello or revocation_notice, got ${answer.type}`);
    }
    if (
      answer.hostKeyId !== host.id
      || answer.phoneId !== phoneId
      || answer.serverNonce !== encodeBase64Url(nonces.server)
      || answer.clientNonce !== encodeBase64Url(nonces.client)
    ) {
      throw new DirectChannelError('handshake_rejected', 'ServerHello identity or nonce mismatch');
    }
    const { maxFramesPerKey } = answer;
    const sessionId = decodeBase64Url(answer.sessionId, 'sessionId', DIRECT_CHANNEL_SESSION_ID_BYTES);
    const hostEphPub = await validateP256PublicKey(
      decodeBase64Url(answer.hostEphPub, 'hostEphPub', DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES),
    );
    const signature = decodeBase64Url(answer.hostAuthSig, 'hostAuthSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
    const mac = decodeBase64Url(answer.serverKeyConfirm, 'serverKeyConfirm', 32);
    const secrets = await sessionSecrets(state.ephemeral, hostEphPub, state.trust, buildFullTranscript({
      clientHelloTranscript: state.transcript,
      sessionIdBytes: sessionId,
      hostEphPub,
      maxFramesPerKey,
    }));
    try {
      const signed = concatBytes(utf8(HOST_AUTH_DOMAIN), secrets.transcriptHash);
      if (!(await verifyP256Raw(host.signingKey, signature, signed))) {
        throw new DirectChannelError('handshake_rejected', 'ServerHello Host signature verification failed');
      }
      const confirmed = concatBytes(utf8(SERVER_CONFIRM_DOMAIN), secrets.transcriptHash);
      if (!(await hmacSha256Verify(secrets.serverConfirmKey, mac, confirmed))) {
        throw new DirectChannelError('handshake_rejected', 'ServerHello key confirmation MAC failed');
      }
      const clientKeyConfirm = await hmacSha256Sign(
        secrets.clientConfirmKey,
        concatBytes(utf8(CLIENT_CONFIRM_DOMAIN), secrets.transcriptHash),
      );
      this.#advance(state, { name: 'awaiting_activation', handshake: { phoneId, sessionId, nonces, maxFramesPerKey, secrets } });
      return {
        kind: 'client_confirm',
        message: {
          type: 'client_confirm',
          v: DIRECT_CHANNEL_VERSION,
          sessionId: answer.sessionId,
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
  }

  /** Opens the session. */
  async receiveActivation(message: unknown): Promise<void> {
    const state = this.#expect('awaiting_activation');
    const { handshake } = state;
    const { secrets } = handshake;
    const activate = parseServerActivate(message);
    if (activate.sessionId !== encodeBase64Url(handshake.sessionId)) {
      throw new DirectChannelError('handshake_rejected', 'ServerActivate sessionId mismatch');
    }
    const mac = decodeBase64Url(activate.hostActivateMac, 'hostActivateMac', 32);
    const signature = decodeBase64Url(activate.hostActivateSig, 'hostActivateSig', DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES);
    const activateInput = concatBytes(secrets.transcriptHash, handshake.sessionId);
    const macOk = await hmacSha256Verify(
      secrets.hostActivateKey,
      mac,
      concatBytes(utf8(ACTIVATE_MAC_DOMAIN), activateInput),
    );
    const signed = concatBytes(utf8(ACTIVATE_SIG_DOMAIN), activateInput);
    const signatureOk = await verifyP256Raw(this.#host.signingKey, signature, signed);
    // Closing or a verified revocation wiped the keys: a zeroed key must never reach a transport.
    this.#current(state);
    if (!macOk || !signatureOk) {
      throw new DirectChannelError('handshake_rejected', 'ServerActivate authentication failed');
    }
    const { sessionId, maxFramesPerKey } = handshake;
    this.#state = { name: 'active', handshake: { sessionId, maxFramesPerKey }, transport: openTransport('phone', handshake) };
    wipeSessionSecrets(secrets);
  }

  /**
   * Checks a notice that arrives after the server hello, closes the session and returns the time of
   * the revocation. The caller deletes the pairing.
   */
  async receiveRevocation(message: unknown): Promise<number> {
    const state = this.#state;
    if (state.name !== 'awaiting_activation' && state.name !== 'active') {
      throw new DirectChannelError('not_active', 'The session has no answer of the Host yet, or it is closed');
    }
    const notice = parseRevocationNotice(message);
    // The Host may have activated already when the phone still waits for the activation.
    const expected: NoticeBinding = state.name === 'awaiting_activation' && notice.bindingKind === 'handshake'
      ? { kind: 'handshake', nonces: state.handshake.nonces }
      : { kind: 'session', sessionId: state.handshake.sessionId };
    const revokedAtMs = await checkedNotice(notice, this.#host, this.#keys.id, expected);
    this.close();
    return revokedAtMs;
  }

  async sealFrame(plaintext: Uint8Array): Promise<Uint8Array> {
    return this.#transport().sealFrame(plaintext);
  }

  /** Frames open in the order they were sealed. A refused frame does not move the order. */
  async openFrame(wireFrame: Uint8Array): Promise<Uint8Array> {
    return this.#transport().openFrame(wireFrame);
  }

  async sealJson(value: unknown): Promise<Uint8Array> {
    return this.#transport().sealFrame(utf8(JSON.stringify(sanitizeJsonValue(value, 'payload'))));
  }

  async openJson<T = unknown>(wireFrame: Uint8Array): Promise<T> {
    return openJsonFrame<T>(this.#transport(), wireFrame);
  }

  /** Wipes every key of the session. */
  close(): void {
    if (this.#state.name === 'awaiting_activation') wipeSessionSecrets(this.#state.handshake.secrets);
    if (this.#state.name === 'active') this.#state.transport.close();
    this.#state = { name: 'closed' };
  }

  #transport(): FramedTransportEngine {
    if (this.#state.name !== 'active') {
      throw new DirectChannelError('not_active', 'Client direct-channel session is not active');
    }
    return this.#state.transport;
  }

  #expect<N extends PhoneState['name']>(name: N): Extract<PhoneState, { readonly name: N }> {
    if (this.#state.name !== name) {
      throw new DirectChannelError('not_active', `The session is ${this.#state.name}, not ${name}`);
    }
    return this.#state as Extract<PhoneState, { readonly name: N }>;
  }

  #current(state: PhoneState): void {
    if (this.#state !== state) {
      throw new DirectChannelError('not_active', 'Client session changed while a handshake step was in progress');
    }
  }

  #advance(from: PhoneState, to: PhoneState): void {
    this.#current(from);
    this.#state = to;
  }
}
