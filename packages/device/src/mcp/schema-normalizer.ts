/** Maximum UTF-8 JSON size allowed during MCP tool schema normalization (16 MiB). */
export const MCP_SCHEMA_NORMALIZE_MAX_BYTES = 16 * 1024 * 1024;

function normalizeNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNode);
  if (value === null || typeof value !== 'object') return value;
  const source = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key === '$schema') continue;
    if (key === 'type' && Array.isArray(entry) && entry.every((item): item is string => typeof item === 'string')) {
      const hasNull = entry.includes('null');
      const nonNull = entry.filter((item) => item !== 'null');
      if (nonNull.length === 1) {
        out.type = nonNull[0];
        if (hasNull) out.nullable = true;
      } else if (nonNull.length > 1) {
        out.anyOf = nonNull.map((item) => ({ type: item }));
        if (hasNull) out.nullable = true;
      } else if (hasNull) {
        out.nullable = true;
      }
      continue;
    }
    out[key] = normalizeNode(entry);
  }
  return out;
}

/**
 * Pure bounded normalization for Gemini/Antigravity MCP tool schemas:
 * strips `$schema` and rewrites JSON Schema union array `type` fields into
 * `nullable: true` / `anyOf` without mutating the caller's object.
 */
export function normalizeMcpToolSchemaForGemini(
  schema: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const bytes = Buffer.byteLength(JSON.stringify(schema), 'utf8');
  if (bytes > MCP_SCHEMA_NORMALIZE_MAX_BYTES) {
    throw new RangeError(`MCP tool schema (${bytes} bytes) exceeds ${MCP_SCHEMA_NORMALIZE_MAX_BYTES}-byte budget`);
  }
  return normalizeNode(schema) as Record<string, unknown>;
}
