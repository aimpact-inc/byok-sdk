/**
 * Content addressing primitives (`sha256:<64 lowercase hex>`).
 *
 * Kept in its own kernel-layer module so store ports, runtime contracts, and
 * compositions can share {@link ContentHash} without depending on the object
 * manifest store port (`blob.ts`).
 */
import { ByokCoreError } from './errors.js';

/** `sha256:<64 lowercase hex>`. The only content-address form core accepts. */
export const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** A validated content address. Branded so an unvalidated digest cannot stand in for one. */
export type ContentHash = string & { readonly __byokContentHash: unique symbol };

/**
 * The single mint point for {@link ContentHash}.
 *
 * Fail-closed on uppercase hex: accepting both cases would make the same bytes
 * addressable under two keys, which breaks per-tenant deduplication and the
 * "count each hash once" billing rule (§12.7.6).
 *
 * @throws {ByokCoreError} code `content_hash_invalid`.
 */
export function contentHash(value: string): ContentHash {
  if (!CONTENT_HASH_PATTERN.test(value)) {
    throw new ByokCoreError(
      'content_hash_invalid',
      `Content hash must match ${CONTENT_HASH_PATTERN.source}, received ${JSON.stringify(value)}.`,
    );
  }
  return value as ContentHash;
}

/** Non-throwing form of {@link contentHash}. */
export function isContentHash(value: unknown): value is ContentHash {
  return typeof value === 'string' && CONTENT_HASH_PATTERN.test(value);
}
