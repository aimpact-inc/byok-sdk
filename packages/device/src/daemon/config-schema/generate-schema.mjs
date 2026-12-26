#!/usr/bin/env node
// Generates the DaemonConfig JSON schema from the `DaemonConfig` TypeScript
// interface (#1094). The interface is the one source: this script reads it
// through the TypeScript checker and writes generated files that must
// never be edited by hand.
//
//   packages/client/daemon-config.schema.json
//       The published schema, with field documentation. Shipped in the
//       package beside package.json (like upgrade-manifest.json; not an
//       export, because workspace exports resolve into dist/) and read, with
//       no build, by the upgrade-manifest snapshot for `config:<field>` items.
//   packages/client/src/daemon/config-schema/schema.generated.ts
//       The same schema without documentation, for the runtime validator.
//   packages/client/src/daemon-config-runtime-ids.generated.ts
//       The ordered runtime property keys for layer-0 version-policy validation.
//
// Usage (from the repo root or anywhere):
//   node packages/client/src/daemon/config-schema/generate-schema.mjs           write generated files
//   node packages/client/src/daemon/config-schema/generate-schema.mjs --check   exit 1 if any is stale
//
// Mapping rules:
// - A required property is in `required`, except a distribution-owned one.
// - A function, or an object whose members are all functions, or an object
//   that requires such a member, is not JSON-expressible: the property is
//   `x-byok-surface: "embedded-only"` with `not: {}`, so a config file that
//   sets it fails any JSON Schema validator.
// - Host-reserved toolsets and their reader defaults are embedded-only.
// - A union of a function and one JSON-expressible object type is the
//   object's schema plus `x-byok-embeddedAlternative: "function"`: a config
//   file sets the object form, and an embedded Host may pass the function
//   instead. A boolean works the same way. Any other union of embedded-only
//   and JSON-expressible members is an error.
// - `localAgentRelease` is `x-byok-surface: "distribution-owned"`: the
//   distribution (the `byok-agent` bin) supplies it, a config file must not.
// - An object without a string index signature is closed
//   (`additionalProperties: false`), as the runtime validator (`validate.ts`)
//   refuses every unknown field. The root declares `$schema`, so a config
//   file may name this schema for editors.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API, SymbolFlags, TypeFlags } from 'typescript/unstable/sync';

/** Bump when the shape of the generated schema (not of DaemonConfig) changes. */
export const DAEMON_CONFIG_SCHEMA_VERSION = 1;
const DISTRIBUTION_OWNED = new Set(['localAgentRelease']);
const HOST_OWNED = new Set(['hostReservedToolsets', 'readerToolsetDefaults', 'resolveOfferOptions']);

const here = path.dirname(fileURLToPath(import.meta.url));
const clientRoot = path.resolve(here, '../../..');
const tsconfig = path.join(clientRoot, 'tsconfig.json');
const sourceFile = path.join(clientRoot, 'src/daemon/create-daemon.ts');
export const SCHEMA_JSON_PATH = path.join(clientRoot, 'daemon-config.schema.json');
export const SCHEMA_TS_PATH = path.join(here, 'schema.generated.ts');
export const RUNTIME_IDS_TS_PATH = path.join(clientRoot, 'src/daemon-config-runtime-ids.generated.ts');

async function generate() {
  const api = new API({ cwd: clientRoot });
  try {
    const snapshot = api.updateSnapshot({ openProject: tsconfig });
    const project = snapshot.getProject(tsconfig);
    if (project === undefined) throw new Error(`no TypeScript project for ${tsconfig}`);
    const checker = project.checker;
    const file = project.program.getSourceFile(sourceFile);
    if (file === undefined) throw new Error(`${sourceFile} is not in the client project`);
    const marker = 'export interface DaemonConfig {';
    const at = file.text.indexOf(marker);
    if (at < 0) throw new Error(`${sourceFile}: "${marker}" not found`);
    const symbol = checker.getSymbolAtPosition(sourceFile, at + 'export interface '.length);
    if (symbol?.name !== 'DaemonConfig') throw new Error('DaemonConfig symbol not found');
    const root = new SchemaBuilder(checker).objectSchema(checker.getDeclaredTypeOfSymbol(symbol), { root: true });
    return {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'DaemonConfig',
      description: 'Configuration of one @byok-sdk/client daemon (byok-agent config file or createDaemon argument). Generated from the DaemonConfig TypeScript interface; do not edit.',
      'x-byok-schemaVersion': DAEMON_CONFIG_SCHEMA_VERSION,
      ...root,
    };
  } finally {
    api.close();
  }
}

class SchemaBuilder {
  constructor(checker) {
    this.checker = checker;
    this.stack = new Set();
  }

  /** `{ schema, embeddedOnly }` for one type, `undefined` stripped. */
  typeSchema(type) {
    const flags = type.flags;
    if (flags & TypeFlags.Union) return this.unionSchema(type.getTypes());
    if (flags & (TypeFlags.Any | TypeFlags.Unknown)) return { schema: {}, embeddedOnly: false };
    if (flags & TypeFlags.String || flags & (TypeFlags.TemplateLiteral | TypeFlags.StringMapping)) return data({ type: 'string' });
    if (flags & TypeFlags.Number) return data({ type: 'number' });
    if (flags & TypeFlags.Boolean) return data({ type: 'boolean' });
    if (flags & TypeFlags.Null) return data({ type: 'null' });
    if (flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral)) return data({ const: type.value });
    if (flags & TypeFlags.BooleanLiteral) return data({ const: type.value === true });
    if (flags & TypeFlags.Intersection) {
      // A branded primitive (`string & { __brand }`) is its primitive.
      const primitive = type.getTypes().find((member) => member.flags & (TypeFlags.String | TypeFlags.Number | TypeFlags.Boolean));
      if (primitive !== undefined) return this.typeSchema(primitive);
      return this.objectResult(type);
    }
    if (flags & (TypeFlags.Object | TypeFlags.NonPrimitive)) return this.objectResult(type);
    throw new Error(`unsupported type ${this.checker.typeToString(type)} (flags ${flags})`);
  }

  unionSchema(members) {
    const present = members.filter((member) => !(member.flags & TypeFlags.Undefined));
    const literals = present.filter((member) => member.flags & (TypeFlags.StringLiteral | TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral));
    const booleans = literals.filter((member) => member.flags & TypeFlags.BooleanLiteral);
    const rest = present.filter((member) => !literals.includes(member));
    const options = [];
    if (booleans.length === 2) options.push({ type: 'boolean' });
    const values = literals
      .filter((member) => booleans.length !== 2 || !(member.flags & TypeFlags.BooleanLiteral))
      .map((member) => (member.flags & TypeFlags.BooleanLiteral ? member.value === true : member.value));
    // Union member order follows checker type ids; sort so output is stable.
    values.sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
    if (values.length === 1) options.push({ const: values[0] });
    else if (values.length > 1) options.push({ enum: values });
    const embedded = [];
    let connection;
    for (const member of rest) {
      const result = this.typeSchema(member);
      if (result.embeddedOnly) embedded.push(member);
      // The CLI admits only stdio. A connection needs the embedded Host's resolver.
      else if (member.getSymbol()?.name === 'McpToolsetConnectionRef') connection = result.schema;
      else options.push(result.schema);
    }
    if (connection) {
      if (embedded.length || options.length !== 1 || !options[0].properties?.command) {
        throw new Error('Expected a user toolset server to be stdio or a Host connection');
      }
      return data({ ...options[0], 'x-byok-embeddedAlternative': connection });
    }
    if (options.length === 0) return embedded.length > 0 ? embeddedOnly() : { schema: {}, embeddedOnly: false };
    const schema = options.length === 1 ? options[0] : { anyOf: options };
    if (embedded.length === 0) return data(schema);
    const functions = embedded.filter((member) => this.checker.getSignaturesOfType(member, 0).length > 0);
    if (functions.length !== embedded.length || (schema.type !== 'object' && schema.type !== 'boolean')) {
      const union = present.map((member) => this.checker.typeToString(member)).join(' | ');
      throw new Error(`unsupported union of embedded-only and JSON members: ${union}; only a function with one object type or a boolean is supported`);
    }
    return data({ ...schema, 'x-byok-embeddedAlternative': 'function' });
  }

  objectResult(type) {
    const checker = this.checker;
    if (checker.isArrayType(type)) {
      const [element] = checker.getTypeArguments(type);
      const items = this.typeSchema(element);
      return items.embeddedOnly ? embeddedOnly() : data({ type: 'array', items: items.schema });
    }
    if (checker.isTupleType(type)) {
      const elements = checker.getTypeArguments(type).map((element) => this.typeSchema(element));
      if (elements.some((element) => element.embeddedOnly)) return embeddedOnly();
      return data({ type: 'array', prefixItems: elements.map((element) => element.schema), minItems: elements.length, maxItems: elements.length });
    }
    if (this.stack.has(type.id)) throw new Error(`recursive DaemonConfig type ${checker.typeToString(type)} is not supported`);
    this.stack.add(type.id);
    try {
      const schema = this.objectSchema(type, { root: false });
      return schema === undefined ? embeddedOnly() : data(schema);
    } finally {
      this.stack.delete(type.id);
    }
  }

  /**
   * The object schema, or `undefined` when the object is not JSON-expressible
   * (callable, all members functions, or a required member embedded-only).
   */
  objectSchema(type, { root }) {
    const checker = this.checker;
    const properties = {};
    const required = [];
    let dataMembers = 0;
    let requiresEmbedded = false;
    const symbols = checker.getPropertiesOfType(type);
    for (const symbol of symbols) {
      const optional = (symbol.flags & SymbolFlags.Optional) !== 0;
      const description = normalizeDoc(checker.getDocumentationCommentOfSymbol(symbol));
      let property;
      if (root && DISTRIBUTION_OWNED.has(symbol.name)) {
        property = { 'x-byok-surface': 'distribution-owned', not: {} };
      } else {
        const result = (root && HOST_OWNED.has(symbol.name)) || (symbol.flags & SymbolFlags.Method)
          ? embeddedOnly()
          : this.typeSchema(checker.getTypeOfSymbol(symbol));
        if (result.embeddedOnly) {
          property = { 'x-byok-surface': 'embedded-only', not: {} };
          if (!optional) requiresEmbedded = true;
        } else {
          property = result.schema;
          dataMembers += 1;
          if (!optional) required.push(symbol.name);
        }
      }
      properties[symbol.name] = description === '' ? property : { ...property, description };
    }
    const indexes = checker.getIndexInfosOfType(type);
    let additionalProperties;
    for (const index of indexes) {
      if (!(index.keyType.flags & TypeFlags.String)) continue;
      const value = this.typeSchema(index.valueType);
      if (value.embeddedOnly) return undefined;
      additionalProperties = value.schema;
      dataMembers += 1;
    }
    const callable = checker.getSignaturesOfType(type, 0).length > 0 || checker.getSignaturesOfType(type, 1).length > 0;
    if (!root && (callable || requiresEmbedded || (symbols.length > 0 && dataMembers === 0))) return undefined;
    const hasProperties = Object.keys(properties).length > 0;
    const declared = root ? { $schema: { type: 'string', description: 'The JSON schema this config file names for editors.' }, ...properties } : properties;
    return {
      type: 'object',
      ...(hasProperties || additionalProperties === undefined ? { properties: declared } : {}),
      ...(required.length === 0 ? {} : { required }),
      additionalProperties: additionalProperties ?? false,
    };
  }
}

const data = (schema) => ({ schema, embeddedOnly: false });
const embeddedOnly = () => ({ schema: undefined, embeddedOnly: true });

/** Doc comments with tsc's indentation and trailing spaces removed. */
function normalizeDoc(text) {
  return text.split('\n').map((line) => line.trimEnd()).join('\n').trim();
}

/**
 * Documentation removed: each schema's `description` annotation, and the root's
 * `$schema` and `title`. Keys of `properties` are field names, not annotations,
 * so a field named `description` keeps its schema.
 */
function stripDescriptions(schema, root = true) {
  if (Array.isArray(schema)) return schema.map((child) => stripDescriptions(child, false));
  if (schema === null || typeof schema !== 'object') return schema;
  return Object.fromEntries(Object.entries(schema)
    .filter(([key]) => key !== 'description' && !(root && (key === '$schema' || key === 'title')))
    .map(([key, child]) => [key, key === 'properties'
      ? Object.fromEntries(Object.entries(child).map(([name, property]) => [name, stripDescriptions(property, false)]))
      : stripDescriptions(child, false)]));
}

export function renderSchemaFiles(schema) {
  const json = `${JSON.stringify(schema, null, 2)}\n`;
  const runtime = stripDescriptions(schema);
  const ts = [
    '// GENERATED by generate-schema.mjs from the DaemonConfig interface (#1094). Do not edit.',
    '// Regenerate: node packages/client/src/daemon/config-schema/generate-schema.mjs',
    "import type { DaemonConfigJsonSchema } from './schema-types.js';",
    '',
    `export const DAEMON_CONFIG_SCHEMA_VERSION = ${DAEMON_CONFIG_SCHEMA_VERSION};`,
    '',
    `export const DAEMON_CONFIG_SCHEMA: DaemonConfigJsonSchema = ${JSON.stringify(runtime, null, 2)};`,
    '',
  ].join('\n');
  const runtimeProperties = schema.properties?.runtimes?.properties;
  if (!runtimeProperties) throw new Error('DaemonConfig schema has no runtimes.properties');
  const runtimeIds = [
    '// GENERATED by generate-schema.mjs from the DaemonConfig interface (#1094). Do not edit.',
    '// Regenerate: node packages/client/src/daemon/config-schema/generate-schema.mjs',
    '',
    `export const DAEMON_CONFIG_RUNTIME_IDS: readonly string[] = ${JSON.stringify(Object.keys(runtimeProperties))};`,
    '',
  ].join('\n');
  return { json, ts, runtimeIds };
}

async function main() {
  const { json, ts, runtimeIds } = renderSchemaFiles(await generate());
  const check = process.argv.includes('--check');
  const files = [[SCHEMA_JSON_PATH, json], [SCHEMA_TS_PATH, ts], [RUNTIME_IDS_TS_PATH, runtimeIds]];
  const stale = [];
  for (const [file, content] of files) {
    let current;
    try { current = readFileSync(file, 'utf8'); } catch { current = undefined; }
    if (current === content) continue;
    if (check) stale.push(path.relative(process.cwd(), file));
    else writeFileSync(file, content);
  }
  if (stale.length > 0) {
    console.error(`stale generated DaemonConfig schema: ${stale.join(', ')}\nrun node packages/client/src/daemon/config-schema/generate-schema.mjs`);
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
