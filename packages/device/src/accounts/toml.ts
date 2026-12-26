/**
 * Minimal, strict TOML 1.0 parser and deterministic formatter for projecting
 * rule keys from the user's Codex `config.toml` into managed account folders.
 *
 * Fails closed (`TomlSyntaxError`) on malformed TOML so a broken user rule
 * file never silently drops guardrails. All parsed tables use null prototypes.
 */

export class TomlSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TomlSyntaxError';
  }
}

/** Preserves RFC 3339 date/time literals verbatim across parse/format. */
export class TomlDateTime {
  constructor(readonly raw: string) {}
}

export type TomlScalar = string | number | boolean | TomlDateTime;
export type TomlValue = TomlScalar | TomlArray | TomlTable;
export type TomlArray = TomlValue[];
export type TomlTable = { [key: string]: TomlValue };

const BARE_KEY = /^[A-Za-z0-9_-]+$/u;
const BARE_KEY_CHAR = /[A-Za-z0-9_-]/u;
const HEX_DIGIT = /^[0-9A-Fa-f]+$/u;
const DATETIME_LITERAL = /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/u;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const TIME_START = /^\d{2}:\d{2}:\d{2}/u;
const DECIMAL_INT = /^[+-]?(?:0|[1-9](?:_?\d)*)$/u;
const DECIMAL_FLOAT = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*)$/u;

function emptyTable(): TomlTable {
  return Object.create(null) as TomlTable;
}

function isPlainTable(value: unknown): value is TomlTable {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof TomlDateTime);
}

class TomlParser {
  readonly #src: string;
  #pos = 0;
  readonly #root: TomlTable = emptyTable();
  /** Tables explicitly opened by `[header]`; reopening one is a TOML error. */
  readonly #explicitTables = new WeakSet<TomlTable>();
  /** Inline tables are immutable once closed. */
  readonly #closedTables = new WeakSet<TomlTable>();
  /** Arrays created by `[[header]]`, distinct from static `[...]` value arrays. */
  readonly #arrayOfTables = new WeakSet<TomlArray>();
  /** Tables created implicitly by dotted keys (cannot be reopened by `[header]`). */
  readonly #dottedTables = new WeakSet<TomlTable>();

  constructor(src: string) {
    this.#src = src.startsWith('\uFEFF') ? src.slice(1) : src;
  }

  parse(): TomlTable {
    let current = this.#root;
    while (this.#pos < this.#src.length) {
      this.#skipWsAndNewlines();
      if (this.#pos >= this.#src.length) break;
      const ch = this.#src[this.#pos]!;
      if (ch === '[') {
        current = this.#parseHeader();
        this.#expectEndOfLine();
      } else {
        this.#parseKeyValue(current, false);
        this.#expectEndOfLine();
      }
    }
    return this.#root;
  }

  #fail(message: string): never {
    throw new TomlSyntaxError(message);
  }

  #skipHorizontalWs(): void {
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === ' ' || ch === '\t') this.#pos += 1;
      else break;
    }
  }

  #skipComment(): void {
    if (this.#src[this.#pos] !== '#') return;
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === '\n') break;
      if (ch === '\r' && this.#src[this.#pos + 1] === '\n') break;
      this.#pos += 1;
    }
  }

  #skipWsAndNewlines(): void {
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.#pos += 1;
      } else if (ch === '#') {
        this.#skipComment();
      } else {
        break;
      }
    }
  }

  #expectEndOfLine(): void {
    this.#skipHorizontalWs();
    if (this.#pos >= this.#src.length) return;
    if (this.#src[this.#pos] === '#') this.#skipComment();
    if (this.#pos >= this.#src.length) return;
    if (this.#src[this.#pos] === '\r' && this.#src[this.#pos + 1] === '\n') {
      this.#pos += 2;
      return;
    }
    if (this.#src[this.#pos] === '\n') {
      this.#pos += 1;
      return;
    }
    this.#fail('unexpected trailing token on line');
  }

  #parseHeader(): TomlTable {
    const isArray = this.#src[this.#pos + 1] === '[';
    this.#pos += isArray ? 2 : 1;
    const keys = this.#parseDottedKey();
    this.#skipHorizontalWs();
    if (isArray) {
      if (this.#src[this.#pos] !== ']' || this.#src[this.#pos + 1] !== ']') this.#fail('unterminated array-of-tables header');
      this.#pos += 2;
      return this.#openArrayOfTables(keys);
    }
    if (this.#src[this.#pos] !== ']') this.#fail('unterminated table header');
    this.#pos += 1;
    return this.#openTable(keys);
  }

  #openTable(keys: readonly string[]): TomlTable {
    let cursor = this.#root;
    for (let i = 0; i < keys.length - 1; i += 1) {
      cursor = this.#descendHeaderParent(cursor, keys[i]!);
    }
    const last = keys[keys.length - 1]!;
    if (Object.hasOwn(cursor, last)) {
      const existing = cursor[last]!;
      if (!isPlainTable(existing) || this.#explicitTables.has(existing) || this.#closedTables.has(existing) || this.#dottedTables.has(existing)) {
        this.#fail(`cannot redefine table "${last}"`);
      }
      this.#explicitTables.add(existing);
      return existing;
    }
    const created = emptyTable();
    cursor[last] = created;
    this.#explicitTables.add(created);
    return created;
  }

  #openArrayOfTables(keys: readonly string[]): TomlTable {
    let cursor = this.#root;
    for (let i = 0; i < keys.length - 1; i += 1) {
      cursor = this.#descendHeaderParent(cursor, keys[i]!);
    }
    const last = keys[keys.length - 1]!;
    let list: TomlArray;
    if (Object.hasOwn(cursor, last)) {
      const existing = cursor[last]!;
      if (!Array.isArray(existing) || !this.#arrayOfTables.has(existing)) {
        this.#fail(`cannot redefine "${last}" as array of tables`);
      }
      list = existing;
    } else {
      list = [];
      this.#arrayOfTables.add(list);
      cursor[last] = list;
    }
    const entry = emptyTable();
    list.push(entry);
    return entry;
  }

  #descendHeaderParent(table: TomlTable, key: string): TomlTable {
    if (!Object.hasOwn(table, key)) {
      const created = emptyTable();
      table[key] = created;
      return created;
    }
    const existing = table[key]!;
    if (isPlainTable(existing)) {
      if (this.#closedTables.has(existing)) this.#fail(`cannot extend inline table "${key}"`);
      return existing;
    }
    if (Array.isArray(existing) && this.#arrayOfTables.has(existing) && existing.length > 0) {
      const last = existing[existing.length - 1]!;
      if (isPlainTable(last)) return last;
    }
    this.#fail(`"${key}" is not a table`);
  }

  #parseKeyValue(target: TomlTable, inInlineTable: boolean): void {
    const keys = this.#parseDottedKey();
    this.#skipHorizontalWs();
    if (this.#src[this.#pos] !== '=') this.#fail('expected "=" after key');
    this.#pos += 1;
    this.#skipHorizontalWs();
    const value = this.#parseValue();
    let cursor = target;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const segment = keys[i]!;
      if (!Object.hasOwn(cursor, segment)) {
        const created = emptyTable();
        if (!inInlineTable) this.#dottedTables.add(created);
        cursor[segment] = created;
        cursor = created;
      } else {
        const existing = cursor[segment]!;
        if (!isPlainTable(existing) || this.#closedTables.has(existing)) {
          this.#fail(`cannot assign through non-table "${segment}"`);
        }
        if (!inInlineTable && this.#explicitTables.has(existing)) {
          this.#fail(`cannot extend explicitly defined table "${segment}" with dotted key`);
        }
        cursor = existing;
      }
    }
    const leaf = keys[keys.length - 1]!;
    if (Object.hasOwn(cursor, leaf)) this.#fail(`duplicate key "${leaf}"`);
    cursor[leaf] = value;
  }

  #parseDottedKey(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.#skipHorizontalWs();
      keys.push(this.#parseSimpleKey());
      this.#skipHorizontalWs();
      if (this.#src[this.#pos] === '.') {
        this.#pos += 1;
        continue;
      }
      return keys;
    }
  }

  #parseSimpleKey(): string {
    const ch = this.#src[this.#pos];
    if (ch === '"') return this.#parseBasicString(false);
    if (ch === "'") return this.#parseLiteralString(false);
    const start = this.#pos;
    while (this.#pos < this.#src.length && BARE_KEY_CHAR.test(this.#src[this.#pos]!)) {
      this.#pos += 1;
    }
    if (this.#pos === start) this.#fail('expected key');
    return this.#src.slice(start, this.#pos);
  }

  #parseValue(): TomlValue {
    const ch = this.#src[this.#pos];
    if (ch === undefined) this.#fail('expected value');
    if (ch === '"') {
      if (this.#src.startsWith('"""', this.#pos)) return this.#parseBasicString(true);
      return this.#parseBasicString(false);
    }
    if (ch === "'") {
      if (this.#src.startsWith("'''", this.#pos)) return this.#parseLiteralString(true);
      return this.#parseLiteralString(false);
    }
    if (ch === '[') return this.#parseArray();
    if (ch === '{') return this.#parseInlineTable();
    return this.#parseBareValue();
  }

  #parseBasicString(multiline: boolean): string {
    this.#pos += multiline ? 3 : 1;
    if (multiline) {
      if (this.#src[this.#pos] === '\r' && this.#src[this.#pos + 1] === '\n') this.#pos += 2;
      else if (this.#src[this.#pos] === '\n') this.#pos += 1;
    }
    let out = '';
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (multiline && ch === '"' && this.#src[this.#pos + 1] === '"' && this.#src[this.#pos + 2] === '"') {
        let quotes = 3;
        while (quotes < 5 && this.#src[this.#pos + quotes] === '"') quotes += 1;
        if (this.#src[this.#pos + quotes] === '"') this.#fail('too many consecutive quotes in multiline basic string');
        out += '"'.repeat(quotes - 3);
        this.#pos += quotes;
        return out;
      }
      if (!multiline && ch === '"') {
        this.#pos += 1;
        return out;
      }
      if (!multiline && (ch === '\n' || ch === '\r')) this.#fail('unterminated basic string');
      if (ch === '\\') {
        this.#pos += 1;
        const esc = this.#src[this.#pos];
        if (esc === undefined) this.#fail('unterminated escape sequence');
        if (multiline && (esc === ' ' || esc === '\t' || esc === '\r' || esc === '\n')) {
          let sawNewline = false;
          while (this.#pos < this.#src.length) {
            const c = this.#src[this.#pos]!;
            if (c === '\n') { sawNewline = true; this.#pos += 1; }
            else if (c === '\r' && this.#src[this.#pos + 1] === '\n') { sawNewline = true; this.#pos += 2; }
            else if (c === ' ' || c === '\t') this.#pos += 1;
            else break;
          }
          if (!sawNewline) this.#fail('invalid line-ending backslash escape');
          continue;
        }
        out += this.#parseEscape();
        continue;
      }
      out += ch;
      this.#pos += 1;
    }
    this.#fail('unterminated basic string');
  }

  #parseEscape(): string {
    const ch = this.#src[this.#pos]!;
    this.#pos += 1;
    switch (ch) {
      case 'b': return '\b';
      case 't': return '\t';
      case 'n': return '\n';
      case 'f': return '\f';
      case 'r': return '\r';
      case '"': return '"';
      case '\\': return '\\';
      case 'u':
      case 'U': {
        const len = ch === 'u' ? 4 : 8;
        const hex = this.#src.slice(this.#pos, this.#pos + len);
        if (hex.length !== len || !HEX_DIGIT.test(hex)) this.#fail(`invalid \\${ch} unicode escape`);
        this.#pos += len;
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.#fail('invalid unicode scalar value');
        return String.fromCodePoint(code);
      }
      default:
        this.#fail(`unknown escape sequence \\${ch}`);
    }
  }

  #parseLiteralString(multiline: boolean): string {
    this.#pos += multiline ? 3 : 1;
    if (multiline) {
      if (this.#src[this.#pos] === '\r' && this.#src[this.#pos + 1] === '\n') this.#pos += 2;
      else if (this.#src[this.#pos] === '\n') this.#pos += 1;
    }
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (multiline && ch === "'" && this.#src[this.#pos + 1] === "'" && this.#src[this.#pos + 2] === "'") {
        let quotes = 3;
        while (quotes < 5 && this.#src[this.#pos + quotes] === "'") quotes += 1;
        if (this.#src[this.#pos + quotes] === "'") this.#fail('too many consecutive quotes in multiline literal string');
        const content = this.#src.slice(start, this.#pos) + "'".repeat(quotes - 3);
        this.#pos += quotes;
        return content;
      }
      if (!multiline && ch === "'") {
        const content = this.#src.slice(start, this.#pos);
        this.#pos += 1;
        return content;
      }
      if (!multiline && (ch === '\n' || ch === '\r')) this.#fail('unterminated literal string');
      this.#pos += 1;
    }
    this.#fail('unterminated literal string');
  }

  #parseArray(): TomlArray {
    this.#pos += 1;
    const items: TomlArray = [];
    for (;;) {
      this.#skipWsAndNewlines();
      if (this.#pos >= this.#src.length) this.#fail('unterminated array');
      if (this.#src[this.#pos] === ']') {
        this.#pos += 1;
        return items;
      }
      items.push(this.#parseValue());
      this.#skipWsAndNewlines();
      if (this.#src[this.#pos] === ',') {
        this.#pos += 1;
        continue;
      }
      if (this.#src[this.#pos] === ']') {
        this.#pos += 1;
        return items;
      }
      this.#fail('expected "," or "]" in array');
    }
  }

  #parseInlineTable(): TomlTable {
    this.#pos += 1;
    const table = emptyTable();
    for (;;) {
      this.#skipWsAndNewlines();
      if (this.#pos >= this.#src.length) this.#fail('unterminated inline table');
      if (this.#src[this.#pos] === '}') {
        this.#pos += 1;
        this.#closedTables.add(table);
        return table;
      }
      this.#parseKeyValue(table, true);
      this.#skipWsAndNewlines();
      if (this.#src[this.#pos] === ',') {
        this.#pos += 1;
        continue;
      }
      if (this.#src[this.#pos] === '}') {
        this.#pos += 1;
        this.#closedTables.add(table);
        return table;
      }
      this.#fail('expected "," or "}" in inline table');
    }
  }

  #parseBareValue(): TomlScalar {
    const start = this.#pos;
    while (this.#pos < this.#src.length) {
      const ch = this.#src[this.#pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '#' || ch === ',' || ch === ']' || ch === '}') break;
      this.#pos += 1;
    }
    let raw = this.#src.slice(start, this.#pos);
    if (raw.length === 0) this.#fail('expected value');
    // RFC 3339 allows a single space between date and time (`2026-12-24 12:00:00Z`).
    if (DATE_ONLY.test(raw) && this.#src[this.#pos] === ' ' && TIME_START.test(this.#src.slice(this.#pos + 1))) {
      this.#pos += 1;
      const timeStart = this.#pos;
      while (this.#pos < this.#src.length) {
        const ch = this.#src[this.#pos]!;
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '#' || ch === ',' || ch === ']' || ch === '}') break;
        this.#pos += 1;
      }
      raw = `${raw} ${this.#src.slice(timeStart, this.#pos)}`;
    }
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (raw === 'inf' || raw === '+inf') return Number.POSITIVE_INFINITY;
    if (raw === '-inf') return Number.NEGATIVE_INFINITY;
    if (raw === 'nan' || raw === '+nan' || raw === '-nan') return Number.NaN;
    if (DATETIME_LITERAL.test(raw)) return new TomlDateTime(raw);
    if (/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/u.test(raw)) return Number.parseInt(raw.slice(2).replaceAll('_', ''), 16);
    if (/^0o[0-7](?:_?[0-7])*$/u.test(raw)) return Number.parseInt(raw.slice(2).replaceAll('_', ''), 8);
    if (/^0b[01](?:_?[01])*$/u.test(raw)) return Number.parseInt(raw.slice(2).replaceAll('_', ''), 2);
    if (DECIMAL_INT.test(raw)) return Number(raw.replaceAll('_', ''));
    if (DECIMAL_FLOAT.test(raw)) return Number(raw.replaceAll('_', ''));
    this.#fail(`invalid TOML value "${raw}"`);
  }
}

export function parseToml(text: string): TomlTable {
  return new TomlParser(text).parse();
}

function encodeTomlString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function encodeTomlKey(key: string): string {
  return BARE_KEY.test(key) ? key : encodeTomlString(key);
}

function encodeInlineValue(value: unknown): string {
  if (typeof value === 'string') return encodeTomlString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan';
    if (value === Number.POSITIVE_INFINITY) return 'inf';
    if (value === Number.NEGATIVE_INFINITY) return '-inf';
    return Object.is(value, -0) ? '-0.0' : String(value);
  }
  if (value instanceof TomlDateTime) return value.raw;
  if (Array.isArray(value)) return `[${value.map(encodeInlineValue).join(', ')}]`;
  if (isPlainTable(value)) {
    const entries = Object.keys(value).sort().map(key => `${encodeTomlKey(key)} = ${encodeInlineValue(value[key])}`);
    return entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`;
  }
  throw new TypeError(`unsupported TOML value: ${typeof value}`);
}

/** Deterministic TOML formatter: sorted keys, scalars/arrays before subtables. */
export function formatToml(table: Readonly<Record<string, unknown>>): string {
  const sections: string[] = [];

  const emitSection = (path: readonly string[], node: Readonly<Record<string, unknown>>): void => {
    const keys = Object.keys(node).sort();
    const direct: string[] = [];
    const subtables: [string, TomlTable][] = [];
    for (const key of keys) {
      const value = node[key];
      if (value === undefined) continue;
      if (isPlainTable(value) && Object.keys(value).length > 0) {
        subtables.push([key, value]);
      } else {
        direct.push(`${encodeTomlKey(key)} = ${encodeInlineValue(value)}`);
      }
    }
    if (direct.length > 0) {
      sections.push(path.length === 0 ? direct.join('\n') : `[${path.map(encodeTomlKey).join('.')}]\n${direct.join('\n')}`);
    }
    for (const [key, child] of subtables) {
      emitSection([...path, key], child);
    }
  };

  emitSection([], table);
  return sections.length === 0 ? '' : `${sections.join('\n\n')}\n`;
}
