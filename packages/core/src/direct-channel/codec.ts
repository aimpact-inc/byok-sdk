import { DirectChannelError } from './errors.js';

export type Bytes = Uint8Array<ArrayBuffer>;

export type DirectChannelJsonPrimitive = string | number | boolean | null;
export type DirectChannelJsonValue =
  | DirectChannelJsonPrimitive
  | readonly DirectChannelJsonValue[]
  | { readonly [key: string]: DirectChannelJsonValue };
export type DirectChannelJsonObject = { readonly [key: string]: DirectChannelJsonValue };

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

const FRAME_LENGTH_PREFIX_BYTES = 4;
const ALIGNED_FRAME_LIMIT = 16 * 1024;
const FRAME_ALIGNMENT = 256;
const MAX_U32 = 0xffff_ffff;

export const DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES = 2 * 1024 * 1024;
export const DIRECT_CHANNEL_MAX_WIRE_FRAME_BYTES = 4 * 1024 * 1024;

export function utf8(value: string): Bytes {
  return new TextEncoder().encode(value) as Bytes;
}

export function decodeUtf8Fatal(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (cause) {
    throw new DirectChannelError('invalid_input', `${label} is not valid UTF-8`, { cause });
  }
}

export function copyBytes(bytes: Uint8Array): Bytes {
  return new Uint8Array(bytes) as Bytes;
}

export function concatBytes(...parts: readonly Uint8Array[]): Bytes {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out as Bytes;
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

export function u32be(value: number): Bytes {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_U32) {
    throw new DirectChannelError('invalid_input', 'Unsigned 32-bit integer out of range');
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out as Bytes;
}

export function u64be(value: number): Bytes {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DirectChannelError('invalid_input', 'Unsigned 64-bit safe integer out of range');
  }
  const out = new Uint8Array(8);
  const hi = Math.floor(value / 0x1_0000_0000);
  const lo = value >>> 0;
  const view = new DataView(out.buffer);
  view.setUint32(0, hi, false);
  view.setUint32(4, lo, false);
  return out as Bytes;
}

export function readU32be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

export function readU64be(bytes: Uint8Array, offset: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
  const hi = view.getUint32(0, false);
  const lo = view.getUint32(4, false);
  const value = hi * 0x1_0000_0000 + lo;
  if (!Number.isSafeInteger(value)) {
    throw new DirectChannelError('decrypt_failed', 'Unsigned 64-bit integer exceeds safe integer range');
  }
  return value;
}

export function lenPrefixed(bytes: Uint8Array): Bytes {
  return concatBytes(u32be(bytes.byteLength), bytes);
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  let index = 0;
  for (; index + 3 <= bytes.length; index += 3) {
    const value = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out += B64URL_ALPHABET[(value >> 18) & 63]! + B64URL_ALPHABET[(value >> 12) & 63]!
      + B64URL_ALPHABET[(value >> 6) & 63]! + B64URL_ALPHABET[value & 63]!;
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const value = bytes[index]! << 16;
    out += B64URL_ALPHABET[(value >> 18) & 63]! + B64URL_ALPHABET[(value >> 12) & 63]!;
  } else if (rest === 2) {
    const value = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    out += B64URL_ALPHABET[(value >> 18) & 63]! + B64URL_ALPHABET[(value >> 12) & 63]!
      + B64URL_ALPHABET[(value >> 6) & 63]!;
  }
  return out;
}

export function decodeBase64Url(value: unknown, field: string, exactBytes?: number): Bytes {
  if (typeof value !== 'string' || !B64URL_PATTERN.test(value) || value.length % 4 === 1) {
    throw new DirectChannelError('invalid_input', `${field} is not canonical base64url`);
  }
  const out = new Uint8Array(Math.floor((value.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (const char of value) {
    buffer = (buffer << 6) | B64URL_ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset] = (buffer >> bits) & 0xff;
      offset += 1;
    }
  }
  if (encodeBase64Url(out) !== value) {
    throw new DirectChannelError('invalid_input', `${field} is not canonical base64url`);
  }
  if (exactBytes !== undefined && out.byteLength !== exactBytes) {
    throw new DirectChannelError('invalid_input', `${field} must decode to ${exactBytes} bytes`);
  }
  return out as Bytes;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sanitizeJsonValue(value: unknown, path = '<root>', seen = new Set<object>()): DirectChannelJsonValue {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (!Number.isFinite(value)) {
        throw new DirectChannelError('invalid_input', `Cannot encode non-finite number at ${path}`);
      }
      return value === 0 ? 0 : value;
    case 'object':
      break;
    default:
      throw new DirectChannelError('invalid_input', `Unsupported JSON type ${typeof value} at ${path}`);
  }
  if (seen.has(value)) {
    throw new DirectChannelError('invalid_input', `Circular reference at ${path}`);
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, idx) => sanitizeJsonValue(item, `${path}[${idx}]`, seen));
    }
    if (!isPlainObject(value)) {
      throw new DirectChannelError('invalid_input', `Only plain objects and arrays are valid JSON at ${path}`);
    }
    const out: Record<string, DirectChannelJsonValue> = {};
    for (const key of Object.keys(value).sort()) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new DirectChannelError('invalid_input', `Forbidden object key ${key} at ${path}`);
      }
      out[key] = sanitizeJsonValue(value[key], `${path}.${key}`, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeJsonObject(value: unknown, label: string): DirectChannelJsonObject {
  const sanitized = sanitizeJsonValue(value, label);
  if (!isPlainObject(sanitized)) {
    throw new DirectChannelError('invalid_input', `${label} must be a plain JSON object`);
  }
  return sanitized as DirectChannelJsonObject;
}

export function parseStrictJsonObject(bytes: Uint8Array, label: string): DirectChannelJsonObject {
  const text = decodeUtf8Fatal(bytes, label);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new DirectChannelError('invalid_input', `${label} is not valid JSON`, { cause });
  }
  return sanitizeJsonObject(parsed, label);
}

export function assertExactKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new DirectChannelError('invalid_input', `${label} contains unexpected field "${key}"`);
    }
  }
}

export function floorLog2(value: number): number {
  let exponent = 0;
  for (let remaining = value; remaining >= 2; remaining = Math.floor(remaining / 2)) exponent += 1;
  return exponent;
}

export function directPaddedLength(frameLength: number): number {
  if (!Number.isSafeInteger(frameLength) || frameLength < FRAME_LENGTH_PREFIX_BYTES) {
    throw new DirectChannelError('invalid_input', 'Direct-channel padded frame length must be >= 4');
  }
  if (frameLength <= ALIGNED_FRAME_LIMIT) {
    return Math.ceil(frameLength / FRAME_ALIGNMENT) * FRAME_ALIGNMENT;
  }
  const exponent = floorLog2(frameLength);
  const step = 2 ** (exponent - (floorLog2(exponent) + 1));
  return Math.ceil(frameLength / step) * step;
}

export const DIRECT_CHANNEL_MAX_PADDED_BYTES = directPaddedLength(
  FRAME_LENGTH_PREFIX_BYTES + DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES,
);

export function isLegalDirectPaddedLength(paddedLength: number): boolean {
  return Number.isSafeInteger(paddedLength)
    && paddedLength >= FRAME_ALIGNMENT
    && paddedLength <= DIRECT_CHANNEL_MAX_PADDED_BYTES
    && directPaddedLength(paddedLength) === paddedLength;
}

export function encodePaddedPlaintext(content: Uint8Array, maxPlaintextBytes = DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES): Bytes {
  if (!(content instanceof Uint8Array)) {
    throw new DirectChannelError('invalid_input', 'Plaintext must be a Uint8Array');
  }
  if (content.byteLength > maxPlaintextBytes) {
    throw new DirectChannelError('frame_too_large', `Plaintext exceeds ${maxPlaintextBytes} byte limit`);
  }
  const total = directPaddedLength(FRAME_LENGTH_PREFIX_BYTES + content.byteLength);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, content.byteLength, false);
  out.set(content, FRAME_LENGTH_PREFIX_BYTES);
  return out as Bytes;
}

export function decodePaddedPlaintext(
  padded: Uint8Array,
  maxPlaintextBytes = DIRECT_CHANNEL_MAX_PLAINTEXT_BYTES,
): Bytes {
  if (!isLegalDirectPaddedLength(padded.byteLength)) {
    throw new DirectChannelError('decrypt_failed', 'Padded frame length is invalid');
  }
  const contentLength = readU32be(padded, 0);
  if (contentLength > maxPlaintextBytes) {
    throw new DirectChannelError('frame_too_large', `Decrypted plaintext exceeds ${maxPlaintextBytes} byte limit`);
  }
  if (contentLength > padded.byteLength - FRAME_LENGTH_PREFIX_BYTES) {
    throw new DirectChannelError('decrypt_failed', 'Decrypted frame length exceeds padded container');
  }
  if (directPaddedLength(FRAME_LENGTH_PREFIX_BYTES + contentLength) !== padded.byteLength) {
    throw new DirectChannelError('decrypt_failed', 'Decrypted frame padding does not match canonical Padmé length');
  }
  for (let index = FRAME_LENGTH_PREFIX_BYTES + contentLength; index < padded.byteLength; index += 1) {
    if (padded[index] !== 0) {
      throw new DirectChannelError('decrypt_failed', 'Decrypted frame contains non-zero padding');
    }
  }
  return copyBytes(padded.subarray(FRAME_LENGTH_PREFIX_BYTES, FRAME_LENGTH_PREFIX_BYTES + contentLength));
}
