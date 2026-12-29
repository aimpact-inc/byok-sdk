/**
 * #654 §9.2: the Host compares two sealed steers by their comparison
 * projection, not by their bytes. A sender may seal the same steer again,
 * with a new salt and nonce, when it retries. An offer has to repeat its bytes. The projection keeps every
 * plaintext field and the stable outer fields of `sealed`. It drops `salt`,
 * `nonce`, `sig`, `ciphertext`, `ciphertextRef` and `sender`. The content MAC binds
 * the scope, the epoch, the category, the family, the identity and the
 * plaintext, so an equal projection names the same content.
 */
const STABLE_SEALED_FIELDS = ['v', 'suite', 'category', 'scope', 'paddedLength', 'contentMac'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sealedComparisonProjection(payload: Record<string, unknown>): Record<string, unknown> {
  const { sealed, ...plain } = payload;
  if (!isRecord(sealed)) return payload;
  return { ...plain, sealed: Object.fromEntries(STABLE_SEALED_FIELDS.map((field) => [field, sealed[field]])) };
}

/** True when two payloads of one sealed type have the same comparison projection. */
export function sameSealedProjection(first: object, proposed: object): boolean {
  return JSON.stringify(sealedComparisonProjection(first as Record<string, unknown>)) === JSON.stringify(sealedComparisonProjection(proposed as Record<string, unknown>));
}
