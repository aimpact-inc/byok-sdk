/**
 * `@byok-sdk/wire/direct-channel` — ADR-0079 direct-channel E2EE pairing,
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

export { DirectChannelError, isDirectChannelError, type DirectChannelFailureReason } from './errors.js';

export { DEFAULT_MAX_FRAMES_PER_KEY } from './framing.js';

export {
  HostIdentity,
  type HostKeyId,
  type HostKeyRecord,
  HostKeys,
  type PhoneId,
  type PhoneKeyRecord,
  PhoneKeys,
} from './keys.js';

export { PairedHost } from './paired-host.js';

export {
  MAX_CLOCK_SKEW_MS,
  type PairingConfirmationMessage,
  type PairingRequestMessage,
  PairingSecret,
  PendingPairing,
  QrPayload,
  Redemption,
  redeem,
} from './pairing.js';

export {
  type ClientConfirmMessage,
  type ClientHelloMessage,
  type ConfirmAnswer,
  type FenceResult,
  type HelloAnswer,
  HostSession,
  MAX_CHALLENGE_AGE_MS,
  PhoneSession,
  type PhoneStatus,
  type RevocationNoticeMessage,
  type ServerActivateMessage,
  type ServerAnswer,
  type ServerChallengeMessage,
  type ServerHelloMessage,
} from './session.js';
