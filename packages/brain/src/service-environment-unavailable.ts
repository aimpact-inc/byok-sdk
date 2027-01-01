export const SERVICE_ENVIRONMENT_UNAVAILABLE_CODES = [
  'account-shell-unavailable',
  'unsupported-shell',
  'spawn-failed',
  'timeout',
  'output-too-large',
  'bad-frame',
  'shell-exit-nonzero',
  'logon-registry-unavailable',
] as const;

export type ServiceEnvironmentUnavailableCode = (typeof SERVICE_ENVIRONMENT_UNAVAILABLE_CODES)[number];
