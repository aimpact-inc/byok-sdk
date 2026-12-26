/**
 * `@byok-sdk/core/direct-channel` — ADR-0079 direct-channel E2EE pairing,
 * handshake, activation, framed AEAD transport, and `qr-pinned` trust anchor.
 *
 * Normative wire specification: {@link ./SPEC.md}.
 *
 * Runs unmodified in Node, Bun, browsers, Workers, and hardened QuickJS
 * (`Policy::harden`) with zero `node:` imports, zero `Buffer`, zero `zod`,
 * and zero hosted relay/chunking coupling.
 */

export {
  type DirectChannelJsonObject,
  type DirectChannelJsonPrimitive,
  type DirectChannelJsonValue,
  MAX_PLAINTEXT_BYTES,
  MAX_WIRE_FRAME_BYTES,
} from './codec.js';

export {
  DirectChannelError,
  isDirectChannelError,
  type DirectChannelFailureReason,
} from './errors.js';

export {
  DEFAULT_MAX_FRAMES_PER_KEY,
  DIRECT_CHANNEL_AEAD_TAG_BYTES,
  DIRECT_CHANNEL_FRAME_HEADER_BYTES,
  DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY,
  type DirectChannelDirection,
  type DirectChannelRole,
  deriveFrameNonce,
} from './framing.js';

export {
  loadPairedHostFromStore,
  loadPhoneIdentityFromStore,
  parsePairedHostRecord,
  savePairedHostToStore,
  savePhoneIdentityToStore,
  type ClientKeyStore,
  type PairedHostRecord,
} from './key-store.js';

export {
  DIRECT_CHANNEL_ECDSA_SIGNATURE_BYTES,
  DIRECT_CHANNEL_ID_BYTES,
  DIRECT_CHANNEL_P256_PUBLIC_KEY_BYTES,
  deriveHostKeyId,
  deriveHostKeyIdBytes,
  derivePhoneId,
  derivePhoneIdBytes,
  generateHostStaticKeyRecord,
  generatePhoneIdentityKeyRecord,
  openHostStaticKeys,
  openPhoneIdentityKeys,
  p256BytesToPublicJwk,
  p256PublicJwkToBytes,
  validateP256PublicKey,
  type HostStaticKeyRecord,
  type HostStaticKeys,
  type PhoneIdentityKeyRecord,
  type PhoneIdentityKeys,
} from './keys.js';

export {
  DIRECT_CHANNEL_NONCE_BYTES,
  DIRECT_CHANNEL_PAIRING_SECRET_BYTES,
  MAX_CLOCK_SKEW_MS,
  type PairingCommitInput,
  type PairingCommitResult,
  type PairingConfirmationMessage,
  type PairingRequestMessage,
  type PendingPairingState,
  type QrPairingPayload,
  createPairingRequest,
  decodeQrPairingPayload,
  encodeQrPairingPayload,
  generatePairingSecret,
  redeemPairingRequest,
  verifyPairingConfirmation,
} from './pairing.js';

export {
  type ClientConfirmMessage,
  type ClientDirectChannelSession,
  type ClientHelloMessage,
  DIRECT_CHANNEL_SESSION_ID_BYTES,
  type DirectChannelHandshakeMessage,
  type HostActivationFenceResult,
  type HostDirectChannelSession,
  type HostPhoneLookupResult,
  MAX_CHALLENGE_AGE_MS,
  type RevocationNoticeMessage,
  type ServerActivateMessage,
  type ServerChallengeMessage,
  type ServerHelloMessage,
  createClientDirectChannelSession,
  createHostDirectChannelSession,
  extractClaimedPhoneId,
  parseHandshakeMessage,
  verifyRevocationNotice,
} from './session.js';

export {
  DIRECT_CHANNEL_SUITE,
  DIRECT_CHANNEL_TRUST_MODES,
  DIRECT_CHANNEL_VERSION,
  createQrPinnedPeerTrustVerifier,
  deriveQrPinnedTrustContextBytes,
  type DirectChannelTrustMode,
  type PeerTrustVerifier,
  type PeerTrustVerifyInput,
  type PeerTrustVerifyResult,
} from './trust.js';
