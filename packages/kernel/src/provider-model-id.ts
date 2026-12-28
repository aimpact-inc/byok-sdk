/** A profile model is passed as one Pi launcher argument. */
export function isProviderProfileModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && value.trim().length > 0
    && !value.startsWith('--') && !/\p{Cc}/u.test(value);
}
