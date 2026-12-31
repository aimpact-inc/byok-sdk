/**
 * Opaque bearer access tokens for the hosted device surface (docs/protocol.md §6).
 *
 * Tokens are random 32-byte base64url strings minted by `AuthPlane`. Only the
 * SHA-256 hash of the token's UTF-8 bytes and its expiry epoch are persisted in
 * `DeviceDirectory`, so revoking or superseding a device deletes its tokens
 * atomically and a database snapshot never reveals a usable bearer credential.
 */

/** Access tokens are ~1h, see docs/protocol.md §6.1 and §6.2. */
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

/** Returns the 32-byte SHA-256 digest of the UTF-8 encoding of `token`. */
export async function hashAccessToken(token: string): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return new Uint8Array(digest);
}
