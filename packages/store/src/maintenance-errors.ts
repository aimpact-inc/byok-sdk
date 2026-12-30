export const CLOUD_CLEANUP_ERROR_CODES = {
  cleanup_invalid_input: 'cleanup_invalid_input',
  cleanup_policy_missing: 'cleanup_policy_missing',
} as const;

export type CloudCleanupErrorCode =
  (typeof CLOUD_CLEANUP_ERROR_CODES)[keyof typeof CLOUD_CLEANUP_ERROR_CODES];

export class CloudCleanupError extends Error {
  readonly code: CloudCleanupErrorCode;

  constructor(code: CloudCleanupErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CloudCleanupError';
    this.code = code;
  }
}

