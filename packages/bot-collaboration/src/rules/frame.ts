import { canonical } from '@byok-sdk/server/execution-core/canonical';
import { utf8ByteLength } from './utf8.js';

/** Bound of one canonical metadata line in the Request section, asserted when the line is built. */
export const FRAME_META_MAX_BYTES = 2048;
/** One length-framed block of raw UTF-8: a header with the body size, one canonical metadata line, the body and an end line. */
export function frame(label: string, meta: Record<string, unknown>, body: string): string {
  const line = canonical(meta);
  if (utf8ByteLength(line) > FRAME_META_MAX_BYTES) throw new Error(`Frame metadata exceeds ${FRAME_META_MAX_BYTES} bytes`);
  return `--- ${label} (${utf8ByteLength(body)} bytes) ---\n${line}\n${body}\n--- end ${label} ---`;
}
