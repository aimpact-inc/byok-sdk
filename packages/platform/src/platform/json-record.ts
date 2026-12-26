export type JsonRecord = Record<string, unknown>;

/** A shallow copy of a JSON object's own fields, or null for any other value. */
export function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}
