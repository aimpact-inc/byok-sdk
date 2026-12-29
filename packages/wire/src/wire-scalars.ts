/**
 * Wire-format scalar validators for core's wire modules (`attestation`,
 * `sealed-payload`, `sealed-provider-secret`).
 *
 * `byok-wire` has no dependency on `byok-kernel` or `byok-store` (matching
 * `byok-rust`'s `crates/byok-wire/src/scalar.rs`), so wire schemas validate
 * digest and canonical timestamp syntax here rather than importing from store
 * or kernel modules. `src/__tests__/constraints.test.ts` asserts exact parity
 * with `digest.ts` and `time.ts`.
 */

/** Padded frames of a sealed content above this length travel as a ciphertext blob (#654 §8.6). */
export const SEALED_INLINE_MAX_PADDED_LENGTH = 256 * 1024;

/** Wire syntax for a SHA-256 content digest: `sha256:<64 lowercase hex>`. */
export const WIRE_CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const WIRE_CANONICAL_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** True when `value` is a canonical ISO-8601 UTC instant (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
export function isWireCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (!WIRE_CANONICAL_TIMESTAMP_PATTERN.test(value)) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}
