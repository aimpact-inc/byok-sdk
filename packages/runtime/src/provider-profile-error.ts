/**
 * Validation error raised by runtime-level provider profile, binding, and URL
 * checks (`provider-profile.ts`, `provider-profile-binding.ts`, `url.ts`).
 *
 * Kept separate from `ByokKeysError` (which belongs to the `platform` key-store
 * boundary) so `runtime` modules never depend on `platform`. Consumers branch
 * on `error.code`.
 */
export class ProviderProfileError extends Error {
  public readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProviderProfileError';
    this.code = code;
  }
}
