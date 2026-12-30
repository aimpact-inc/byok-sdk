/** Shorter pieces of base64 stand in ordinary text too. */
const PIECE_MIN = 8;
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  ' ': '+', '\n': 'n', '\r': 'r', '\t': 't', '\b': 'b', '\f': 'f', '\0': '0',
};

export const REDACTED = '[redacted]';

/** One character of a secret, in the spellings that need work. */
interface Wanted {
  readonly char: string;
  readonly bytes: Uint8Array;
  readonly short: string | undefined;
}

/**
 * The text without a secret: as it is, escaped for JSON, Rust or a URL, and inside of base64. Every
 * client escapes other characters, and some texts are escaped twice. So this compares character by
 * character, each as it is or in any escape, instead of listing the spellings.
 */
export function hideSecret(text: string, secret: string): string {
  const forms = [secret, ...base64Pieces(secret)].map(wantedOf).filter((form) => form.length > 0);
  const plain = text.replaceAll(secret, () => REDACTED);
  const escaped = new Escaped(plain);
  let hidden = '';
  let kept = 0;
  for (let at = 0; at < plain.length;) {
    let end: number | null = null;
    for (const form of forms) {
      end = escaped.endOf(form, at);
      if (end !== null) break;
    }
    if (end === null) {
      at += 1;
    } else {
      hidden += plain.slice(kept, at) + REDACTED;
      at = end;
      kept = end;
    }
  }
  return hidden + plain.slice(kept);
}

/** Backslashes do not count on either side, because one level of escapes doubles them. */
function wantedOf(secret: string): Wanted[] {
  const encoder = new TextEncoder();
  return Array.from(secret)
    .filter((char) => char !== '\\')
    .map((char) => ({ char, bytes: encoder.encode(char), short: SHORT_ESCAPES[char] }));
}

/**
 * A text from outside can be long and hold anything, so no part of it is read again for every place at
 * which the secret could start.
 */
class Escaped {
  /** For every place the end of the backslashes that start there. */
  readonly #after: Uint32Array;

  constructor(readonly text: string) {
    this.#after = Uint32Array.from({ length: text.length + 1 }, (_, at) => at);
    for (let at = text.length - 1; at >= 0; at -= 1) {
      const length = backslash(text, at);
      if (length > 0) this.#after[at] = this.#after[at + length]!;
    }
  }

  /** The end of the secret that starts at this place. */
  endOf(secret: readonly Wanted[], start: number): number | null {
    // `%2525` can be one `%` that was escaped twice, or an escaped `%25`.
    let ends = new Set(this.#endsOf(secret[0]!, start));
    for (let index = 1; index < secret.length && ends.size > 0; index += 1) {
      const next = new Set<number>();
      for (const at of ends) for (const end of this.#endsOf(secret[index]!, at)) next.add(end);
      ends = next;
    }
    let last: number | null = null;
    for (const end of ends) if (last === null || end > last) last = end;
    return last;
  }

  /** Where one character of a secret can end, after its backslashes. */
  #endsOf({ char, bytes, short }: Wanted, from: number): readonly number[] {
    const { text } = this;
    const at = this.#after[from]!;
    const first = text[at];
    // Most places end here, and a long text has many.
    if (first === undefined || (first !== char[0] && first !== short && first !== '%' && first !== 'u')) return NOWHERE;
    const ends: number[] = [];
    if (text.startsWith(char, at)) ends.push(at + char.length);
    if (first === short) ends.push(at + 1);
    const length = percent(text, at, bytes);
    if (length > 0) ends.push(at + length);
    const code = this.#endOfCode(char, at);
    if (code !== null) ends.push(code);
    if (char === '%') for (let level = levels(text, at); level > 0; level -= 1) ends.push(at + 1 + 2 * level);
    return ends;
  }

  /** `\u001b` of JSON, which writes some characters as two codes, or `\u{1b}` of Rust. */
  #endOfCode(char: string, at: number): number | null {
    const { text } = this;
    if (text.startsWith('u{', at)) {
      const code = text.slice(at + 2, at + 9);
      const length = code.indexOf('}');
      return length > 0 && hex(code.slice(0, length)) === char.codePointAt(0) ? at + length + 3 : null;
    }
    let end = at;
    for (let unit = 0; unit < char.length; unit += 1) {
      const start = this.#after[end]!;
      const code = text.slice(start + 1, start + 5);
      if (text[start] !== 'u' || code.length < 4 || hex(code) !== char.charCodeAt(unit)) return null;
      end = start + 5;
    }
    return end;
  }
}

const NOWHERE: readonly number[] = [];
const BACKSLASH = Uint8Array.of(0x5c);

/** The length of a backslash as it is or in a URL, or 0. Some clients write it into JSON as `\u005c`. */
function backslash(text: string, at: number): number {
  const length = text[at] === '\\' ? 1 : percent(text, at, BACKSLASH);
  if (length === 0) return 0;
  return text.slice(at + length, at + length + 5).toLowerCase() === 'u005c' ? length + 5 : length;
}

/** The length of these bytes in a URL, or 0. Each further level of escapes puts one more `25` between the `%` and the digits. */
function percent(text: string, at: number, bytes: Uint8Array): number {
  let end = at;
  for (const byte of bytes) {
    if (text[end] !== '%') return 0;
    const start = end + 1 + 2 * levels(text, end);
    const digits = text.slice(start, start + 2);
    if (digits.length < 2 || hex(digits) !== byte) return 0;
    end = start + 2;
  }
  return end - at;
}

/** How often a `%` at this place can have been escaped. */
function levels(text: string, at: number): number {
  if (text[at] !== '%') return 0;
  let level = 0;
  while (text[at + 1 + 2 * level] === '2' && text[at + 2 + 2 * level] === '5') level += 1;
  return level;
}

function hex(digits: string): number | null {
  return /^[0-9a-f]+$/iu.test(digits) ? Number.parseInt(digits, 16) : null;
}

/**
 * What base64 makes of the secret wherever it stands in a longer text, such as the header
 * `Authorization: Basic`. The characters at both ends also hold bits of its neighbours, so they are
 * left out.
 */
function base64Pieces(secret: string): string[] {
  const bytes = Array.from(new TextEncoder().encode(secret), (byte) => String.fromCharCode(byte)).join('');
  const pieces = new Set<string>();
  for (let before = 0; before < 3; before += 1) {
    const from = Math.ceil((8 * before) / 6);
    const to = Math.floor((8 * (before + bytes.length)) / 6);
    if (to - from < PIECE_MIN) continue;
    const piece = btoa('\0'.repeat(before) + bytes).slice(from, to);
    pieces.add(piece);
    pieces.add(piece.replaceAll('+', '-').replaceAll('/', '_'));
  }
  return [...pieces];
}
