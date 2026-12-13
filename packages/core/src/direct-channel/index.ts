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
  DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES,
  DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES,
  type DirectChannelJsonObject,
  type DirectChannelJsonPrimitive,
  type DirectChannelJsonValue,
} from './codec.js';

export {
  DirectChannelError,
  isDirectChannelError,
  type DirectChannelFailureReason,
} from './errors.js';

export {
  DIRECT_CHANNEL_AEAD_TAG_BYTES,
  DIRECT_CHANNEL_DEFAULT_MAX_FRAMES_PER_KEY,
  DIRECT_CHANNEL_FRAME_HEADER_BYTES,
  DIRECT_CHANNEL_PROTOCOL_MAX_FRAMES_PER_KEY,
  deriveFrameNonce,
  type DirectChannelDirection,
  type DirectChannelRole,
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
  DIRECT_CHANNEL_DEFAULT_CLOCK_SKEW_MS,
  DIRECT_CHANNEL_NONCE_BYTES,
  DIRECT_CHANNEL_PAIRING_SECRET_BYTES,
  createPairingRequest,
  decodeQrPairingPayload,
  encodeQrPairingPayload,
  generatePairingSecret,
  redeemPairingRequest,
  verifyPairingConfirmation,
  type PairingCommitInput,
  type PairingCommitResult,
  type PairingConfirmationMessage,
  type PairingRequestMessage,
  type PendingPairingState,
  type QrPairingPayload,
} from './pairing.js';

export {
  DIRECT_CHANNEL_DEFAULT_MAX_CHALLENGE_AGE_MS,
  DIRECT_CHANNEL_SESSION_ID_BYTES,
  createClientDirectChannelSession,
  createHostDirectChannelSession,
  extractClaimedPhoneId,
  parseHandshakeMessage,
  verifyRevocationNotice,
  type ClientConfirmMessage,
  type ClientDirectChannelSession,
  type ClientHelloMessage,
  type DirectChannelHandshakeMessage,
  type HostActivationFenceResult,
  type HostDirectChannelSession,
  type HostPhoneLookupResult,
  type RevocationNoticeMessage,
  type ServerActivateMessage,
  type ServerChallengeMessage,
  type ServerHelloMessage,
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
