/**
 * Strict runtime-contract validation for `TerminalProjectionSelection` without
 * Zod or `@byok-sdk/protocol`. Enforces the same contract-id format, plain-JSON
 * canonicalization, byte/depth limits, and JSON Schema subset rules as the wire
 * schema, pinned by parity tests.
 */
import {
  RESULT_SCHEMA_INSTANCE_TYPES,
  RESULT_SCHEMA_KEYWORDS,
  type ResultSchema,
  type TerminalProjectionSelection,
} from './types.js';

const TERMINAL_PROJECTION_CONTRACT_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const TERMINAL_PROJECTION_CONTRACT_MAX_LENGTH = 128;
const RESULT_SCHEMA_MAX_BYTES = 32_768;
const RESULT_SCHEMA_MAX_DEPTH = 32;
const RESULT_JSON_MAX_DEPTH = 128;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const KEYWORDS = new Set<string>(RESULT_SCHEMA_KEYWORDS);
const INSTANCE_TYPES = new Set<string>(RESULT_SCHEMA_INSTANCE_TYPES);
const encoder = new TextEncoder();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSameJsonData(a: unknown, b: unknown): boolean {
  if (a === null || b === null) return a === b;
  const typeOfA = typeof a;
  if (typeOfA !== typeof b) return false;
  if (typeOfA !== 'object') return a === b;
  const aIsArray = Array.isArray(a);
  if (aIsArray !== Array.isArray(b)) return false;
  if (aIsArray) {
    const arrayA = a as unknown[];
    const arrayB = b as unknown[];
    if (arrayA.length !== arrayB.length) return false;
    for (let index = 0; index < arrayA.length; index += 1) {
      if (!isSameJsonData(arrayA[index], arrayB[index])) return false;
    }
    return true;
  }
  const objectA = a as Record<string, unknown>;
  const objectB = b as Record<string, unknown>;
  const keysA = Object.keys(objectA);
  const keysB = Object.keys(objectB);
  if (keysA.length === 0) {
    const prototypeA: unknown = Object.getPrototypeOf(objectA);
    if (prototypeA !== Object.prototype && prototypeA !== null) return false;
  }
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objectB, key)) return false;
    if (!isSameJsonData(objectA[key], objectB[key])) return false;
  }
  return true;
}

function jsonDepthExceeds(value: unknown, limit: number): boolean {
  const stack: { readonly node: unknown; readonly depth: number }[] = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node === null || typeof node !== 'object') continue;
    const next = depth + 1;
    if (next > limit) return true;
    const children = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
    for (const child of children) stack.push({ node: child, depth: next });
  }
  return false;
}

function hasLoneSurrogate(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (LONE_SURROGATE.test(node)) return true;
    } else if (Array.isArray(node)) {
      for (const member of node) stack.push(member);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, member] of Object.entries(node)) {
        if (LONE_SURROGATE.test(key)) return true;
        stack.push(member);
      }
    }
  }
  return false;
}

function assertValidSubschema(node: unknown, depth: number): void {
  if (!isObject(node)) throw new TypeError('result schema subschema must be a JSON object');
  if (depth > RESULT_SCHEMA_MAX_DEPTH) throw new TypeError(`result schema nests deeper than ${RESULT_SCHEMA_MAX_DEPTH} levels`);
  for (const key of Object.keys(node)) {
    if (!KEYWORDS.has(key)) throw new TypeError(`result schema keyword "${key}" is outside the admitted subset`);
  }
  if (depth === 0 && node.type !== 'object') {
    throw new TypeError("result schema root must declare type: 'object'");
  }
  if (Object.hasOwn(node, 'type')) {
    const type = node.type;
    const valid = typeof type === 'string'
      ? INSTANCE_TYPES.has(type)
      : Array.isArray(type) && type.length > 0
        && type.every((member) => typeof member === 'string' && INSTANCE_TYPES.has(member))
        && new Set(type).size === type.length;
    if (!valid) throw new TypeError('result schema type must be a JSON type name or unique array of type names');
  }
  if (Object.hasOwn(node, 'properties')) {
    if (!isObject(node.properties)) throw new TypeError('result schema properties must be an object');
    for (const subschema of Object.values(node.properties)) assertValidSubschema(subschema, depth + 1);
  }
  if (Object.hasOwn(node, 'required')) {
    const required = node.required;
    if (!Array.isArray(required) || !required.every((name) => typeof name === 'string') || new Set(required).size !== required.length) {
      throw new TypeError('result schema required must be an array of unique strings');
    }
  }
  if (Object.hasOwn(node, 'additionalProperties') && node.additionalProperties !== false) {
    throw new TypeError('result schema only allows additionalProperties: false');
  }
  if (Object.hasOwn(node, 'items')) {
    if (!isObject(node.items)) throw new TypeError('result schema items must be one subschema object');
    assertValidSubschema(node.items, depth + 1);
  }
  if (Object.hasOwn(node, 'enum') && (!Array.isArray(node.enum) || node.enum.length === 0)) {
    throw new TypeError('result schema enum must be a non-empty array');
  }
  if (Object.hasOwn(node, 'oneOf')) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length === 0) throw new TypeError('result schema oneOf must be a non-empty array');
    for (const subschema of node.oneOf) assertValidSubschema(subschema, depth + 1);
  }
  for (const keyword of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (Object.hasOwn(node, keyword) && !isNonNegativeInteger(node[keyword])) {
      throw new TypeError(`result schema ${keyword} must be a non-negative integer`);
    }
  }
  for (const keyword of ['minimum', 'maximum'] as const) {
    if (Object.hasOwn(node, keyword) && typeof node[keyword] !== 'number') {
      throw new TypeError(`result schema ${keyword} must be a number`);
    }
  }
  if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') {
    throw new TypeError('result schema description must be a string');
  }
}

function parseResultSchema(value: unknown): ResultSchema {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new TypeError('result schema is not JSON-serializable');
  }
  if (json === undefined) throw new TypeError('result schema is not JSON-serializable');
  const bytes = encoder.encode(json).length;
  if (bytes > RESULT_SCHEMA_MAX_BYTES) {
    throw new TypeError(`result schema exceeds ${RESULT_SCHEMA_MAX_BYTES} canonical UTF-8 bytes`);
  }
  const canonical: unknown = JSON.parse(json);
  if (jsonDepthExceeds(canonical, RESULT_JSON_MAX_DEPTH)) {
    throw new TypeError(`result schema nests deeper than ${RESULT_JSON_MAX_DEPTH} JSON levels`);
  }
  if (!isSameJsonData(value, canonical) || hasLoneSurrogate(canonical)) {
    throw new TypeError('result schema is not plain JSON data in well-formed Unicode');
  }
  assertValidSubschema(canonical, 0);
  return canonical as ResultSchema;
}

/** Validate and return a strict `TerminalProjectionSelection` or throw `TypeError`. */
export function parseTerminalProjectionSelection(value: unknown): TerminalProjectionSelection {
  if (!isObject(value)) throw new TypeError('terminalProjection must be an object');
  const keys = Object.keys(value);
  if (value.mode === 'none') {
    if (keys.length !== 1) throw new TypeError('terminalProjection mode "none" forbids extra keys');
    return { mode: 'none' };
  }
  if (value.mode === 'result-document') {
    if (keys.length !== 3 || !Object.hasOwn(value, 'contract') || !Object.hasOwn(value, 'schema')) {
      throw new TypeError('terminalProjection mode "result-document" requires exact keys mode, contract, schema');
    }
    const { contract } = value;
    if (typeof contract !== 'string' || contract.length === 0 || contract.length > TERMINAL_PROJECTION_CONTRACT_MAX_LENGTH
      || !TERMINAL_PROJECTION_CONTRACT_RE.test(contract)) {
      throw new TypeError('terminalProjection contract must be an opaque lowercase identifier');
    }
    return { mode: 'result-document', contract, schema: parseResultSchema(value.schema) };
  }
  throw new TypeError('terminalProjection mode must be "none" or "result-document"');
}
