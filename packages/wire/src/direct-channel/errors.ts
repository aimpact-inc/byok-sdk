import { ByokCoreError, type CoreErrorCode } from '@byok-sdk/kernel';

export type DirectChannelFailureReason =
  | 'invalid_input'
  | 'invalid_public_key'
  | 'unsupported_trust_mode'
  | 'pairing_invalid'
  | 'pairing_commit_rejected'
  | 'handshake_rejected'
  | 'trust_verification_failed'
  | 'revoked'
  | 'not_active'
  | 'replay_detected'
  | 'out_of_order'
  | 'frame_limit_reached'
  | 'frame_too_large'
  | 'decrypt_failed';

function codeForReason(reason: DirectChannelFailureReason): CoreErrorCode {
  switch (reason) {
    case 'decrypt_failed':
    case 'handshake_rejected':
    case 'pairing_commit_rejected':
    case 'trust_verification_failed':
    case 'revoked':
      return 'sealed_secret_open_failed';
    default:
      return 'sealed_secret_invalid';
  }
}

/** Typed failure raised by `@byok-sdk/core/direct-channel`, preserving `ByokCoreError` compatibility. */
export class DirectChannelError extends ByokCoreError {
  public readonly reason: DirectChannelFailureReason;

  constructor(reason: DirectChannelFailureReason, message: string, options?: ErrorOptions) {
    super(codeForReason(reason), message, options);
    this.name = 'DirectChannelError';
    this.reason = reason;
  }
}

/** Narrows an unknown thrown value to `DirectChannelError`, optionally matching one `reason`. */
export function isDirectChannelError(value: unknown, reason?: DirectChannelFailureReason): value is DirectChannelError {
  if (!(value instanceof DirectChannelError)) return false;
  return reason === undefined || value.reason === reason;
}
