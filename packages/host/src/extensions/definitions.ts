import { sha256Hex } from '@byok-sdk/kernel/internal';

/**
 * What a model reads about a tool or an action. It must not hold what changes, such as a date or the
 * name of an account.
 */
export interface Definition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of an object. The model gets this text. */
  readonly inputSchema: string;
}

/** The schema, when it is one of an object. A vendor refuses the whole request for any other. */
export function objectSchema(text: string): string | null {
  let schema: unknown;
  try {
    schema = JSON.parse(text);
  } catch {
    return null;
  }
  const isObject = typeof schema === 'object' && schema !== null && !Array.isArray(schema)
    && (schema as { readonly type?: unknown }).type === 'object';
  return isObject ? text.trim() : null;
}

export function digestOf(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}
