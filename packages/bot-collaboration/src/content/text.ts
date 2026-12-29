/** Text for an agent, and names that come from text. */
import { hash } from '@byok-sdk/kernel';

/** JSON on one line, so that words of others cannot look like a heading of the Host. */
export function data(value: unknown): string {
  return JSON.stringify(value);
}

/** The first `bytes` bytes of the text in UTF-8, with `…` where something is left out. No character is split. */
export function cut(text: string, bytes: number): string {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(bytes));
  return read === text.length ? text : `${text.slice(0, read)}…`;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * The name of something new that comes from `of`, for example of the second thread that a turn opens. The same
 * place gets the same name again, so a repeated step makes nothing twice.
 */
export function name(of: string, what: string, index: number): string {
  return hash([of, what, String(index)]).slice(0, 32);
}

/** Digest of a value that JSON can hold. The order of the keys of an object does not matter. */
export function digestOf(value: unknown): string {
  return hash(value);
}
