/**
 * Vertical plugin manifest (`byok.plugin.json`): the pure-data contract and
 * its Stage 1 parse (#3401; manifest proposal §3.1, §4 Stage 1 and §5).
 *
 * {@link parsePluginManifest} is the zero-I/O check that the Personal Host,
 * the SaaS Host, Creator introspection and offline preview share. It returns
 * the author's declarations, or issues that each carry an RFC 6901 pointer
 * into the manifest and a code. It resolves no binding, reads no file and
 * grants nothing: an operation's `effect` or `snapshotSource` is a request
 * the Host reviews later. Trust, engine ranges, snapshots, cross-plugin
 * conflicts and Host policy are Stages 2–5 of the Host Loader.
 *
 * {@link PLUGIN_MANIFEST_JSON_SCHEMA} is the one structural authority: the
 * parse validates against it, and a type-level test keeps the declarations
 * below equal to it.
 *
 * Zod-free and free of node builtins.
 */
import { Validator, type OutputUnit } from '@cfworker/json-schema';
import type { RoutineScheduleFields } from './bot-turn-outcome.js';
import { LONE_SURROGATE, canonicalizePlainJson, isSameJsonData, withoutPrototypes } from './plain-json.js';
import { PLUGIN_MANIFEST_SCHEMA } from './plugin-manifest-schema.js';
import { checkResultSchema, type ResultSchema } from './result-schema.js';
import { checkRoutineSchedule } from './routine-schedule.js';

export type PluginSchemaVersion = '1.0';
export type PluginLogicalRuntime = 'byok-node' | 'byok-node-ts' | 'uv-python';

/**
 * Where a manifest comes from. `local-creator`: drafted by Creator on this
 * device. `peer-tofu`: a package shared by a person, trusted on first use.
 * `official-index`: a package from the reviewed official index.
 */
export const PLUGIN_TRUST_DOMAINS = Object.freeze(['local-creator', 'peer-tofu', 'official-index'] as const);
export type PluginTrustDomain = (typeof PLUGIN_TRUST_DOMAINS)[number];

/** First plugin-ID segments no plugin may use. */
export const PLUGIN_RESERVED_ID_PREFIXES = Object.freeze(['byok', 'host', 'system', 'watch', 'k8', 'rule', 'bot', 'remote'] as const);
/** Plugin-ID prefixes that only `official-index` packages may use. */
export const PLUGIN_OFFICIAL_ID_PREFIXES = Object.freeze(['com.aimpact.'] as const);
/** The only `local.*` namespace: Creator drafts on this device. */
export const PLUGIN_LOCAL_CREATOR_ID_PREFIX = 'local.creator.';

/**
 * Maximum canonical JSON UTF-8 size of a manifest. Every operation's input
 * schema counts toward it, so the manifest cap is tighter than 64 schemas at
 * the 32 KiB result-schema cap.
 */
export const PLUGIN_MANIFEST_MAX_BYTES = 1_048_576;
/** Maximum issues one failed parse reports. */
export const PLUGIN_MANIFEST_MAX_ISSUES = 64;
/**
 * Maximum JSON container nesting: an input schema may nest 128 deep
 * (RESULT_JSON_MAX_DEPTH) and sits three levels below the root.
 */
const MANIFEST_MAX_DEPTH = 136;
/** Every JSON value takes at least one byte and a separator. */
const MANIFEST_MAX_NODES = PLUGIN_MANIFEST_MAX_BYTES / 2;
const PLUGIN_ID_MAX_LENGTH = 48;
const LOCAL_ID_MAX_LENGTH = 32;
const ISSUE_DETAIL_MAX_LENGTH = 256;
const ISSUE_POINTER_MAX_LENGTH = 512;

export type HostCapabilityDependency =
  | 'secretStore'
  | 'mcpHub'
  | 'skillSelection'
  | 'routines'
  | 'genUi'
  | 'dynamicNshpkgUi'
  | 'runtime.byokNode'
  | 'runtime.byokNodeTs'
  | 'runtime.uvPython'
  | 'officeEditors.excel'
  | 'officeEditors.word'
  | 'officeEditors.pdf';

export type PluginUiSlotName =
  | 'plugin.settings'
  | 'session.header.actions'
  | 'composer.toolbar'
  | 'chat.toolview'
  | 'workspace.panel'
  | 'sidebar.nav'
  | 'shell.overlay';

export type SupportedGenUiCatalogId =
  | 'aimpact-inc/gen-ui/standard/v1'
  | 'aimpact-inc/byok/data/v1'
  | 'aimpact-inc/fin-ui/finance/v1'
  | 'aimpact-inc/nsh-dev-ui/dev/v1';

export interface PluginStdioPermissions {
  readonly network?: { readonly hosts?: readonly string[] };
  readonly filesystem?: {
    readonly pluginData?: 'none' | 'read' | 'read-write';
    readonly taskWorkspace?: 'none' | 'read' | 'read-write';
  };
  readonly limits?: {
    readonly maxMemoryMb?: number;
    readonly callTimeoutMs?: number;
  };
}

/** Where the Host's proxy places one Host-held secret on requests to one approved host. */
export interface PluginCredentialBinding {
  readonly secret: string;
  readonly host: string;
  readonly placement:
    | { readonly in: 'header'; readonly name: string; readonly prefix?: string }
    | { readonly in: 'query'; readonly name: string }
    | { readonly in: 'json-body'; readonly pointer: string };
}

export interface PluginRequestShape {
  readonly host: string;
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[];
  readonly pathPrefix: string;
}

export interface PluginStdioToolsetDeclaration {
  readonly id: string;
  readonly label?: string;
  readonly transport: 'stdio';
  readonly runtime: PluginLogicalRuntime;
  readonly entry: string;
  readonly permissions?: PluginStdioPermissions;
  readonly credentials?: readonly PluginCredentialBinding[];
}

export interface PluginHttpToolsetDeclaration {
  readonly id: string;
  readonly label?: string;
  readonly transport: 'http';
  readonly url: string;
  readonly auth: {
    readonly kind: 'none' | 'oauth-dcr' | 'bearer-secret';
    readonly secretKey?: string;
  };
}

export type PluginToolsetDeclaration = PluginStdioToolsetDeclaration | PluginHttpToolsetDeclaration;

/**
 * The approved input definition of one tool. The root is `type: 'object'`,
 * inside the result-document subset and 32 KiB cap (checkResultSchema).
 */
export type PluginToolInputSchema = ResultSchema;

/** One tool as the manifest declares it: the only definition the model ever sees. */
interface PluginToolDeclaration {
  readonly id: string;
  readonly toolset: string;
  readonly tool: string;
  readonly description: string;
  readonly inputSchema: PluginToolInputSchema;
}

export interface PluginReadOperationDeclaration extends PluginToolDeclaration {
  readonly effect: 'read';
  readonly label?: string;
  readonly scopeSummary?: string;
  readonly snapshotSource?: boolean;
  readonly requests?: readonly PluginRequestShape[];
}

export interface PluginWriteOperationDeclaration extends PluginToolDeclaration {
  readonly effect: 'write';
  readonly confirmable: {
    readonly title: string;
    readonly risk: 'low' | 'medium' | 'high';
    readonly recovery: 'confirm' | 'read-back';
    readonly idempotencyKeyField?: string;
    readonly readbackOperationId?: string;
  };
}

export type PluginOperationDeclaration = PluginReadOperationDeclaration | PluginWriteOperationDeclaration;

export interface PluginSkillDeclaration {
  readonly id: string;
  readonly path: string;
  readonly defaultForPluginRoutines?: boolean;
}

export interface PluginReportDeclaration {
  readonly kind: string;
  readonly catalogId: SupportedGenUiCatalogId;
  readonly component: string;
  readonly label?: string;
}

export interface PluginRoutineDeclaration {
  readonly id: string;
  readonly title: string;
  readonly schedule: RoutineScheduleFields;
  readonly prompt: string;
  readonly requiredSkills?: readonly string[];
}

export interface PluginA2UiSlotBinding {
  readonly id: string;
  readonly slot: PluginUiSlotName;
  readonly title?: string;
  readonly mode: 'a2ui';
  readonly whenOperation?: string;
  readonly surfaceId?: string;
  readonly catalogId?: SupportedGenUiCatalogId;
  readonly component?: string;
  readonly propsPointer?: string;
}

export interface PluginBuiltinSlotBinding {
  readonly id: string;
  readonly slot: 'workspace.panel';
  readonly title?: string;
  readonly mode: 'builtin';
  readonly whenArtifactMime: string;
  readonly widget: 'officers/excelrs-nsh' | 'officers/wordrs-nsh' | 'officers/pdfrs-nsh';
}

/** Phase B only: Stage 2 refuses it with `phase_b_dynamic_ui_disabled`. */
export interface PluginNshpkgSlotBinding {
  readonly id: string;
  readonly slot: 'workspace.panel' | 'sidebar.nav';
  readonly title: string;
  readonly mode: 'nshpkg';
  readonly entry: string;
  readonly entryView: string;
  readonly capabilities?: {
    readonly host?: readonly ('byok.slot.readState' | 'byok.slot.dispatchIntent' | 'byok.artifact.open')[];
  };
}

export type PluginSlotBinding = PluginA2UiSlotBinding | PluginBuiltinSlotBinding | PluginNshpkgSlotBinding;

export interface PluginSecretDeclaration {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface ByokPluginManifest {
  readonly $schema?: string;
  readonly schemaVersion: PluginSchemaVersion;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: {
    readonly name: string;
    readonly url?: string;
    readonly publicKeyFingerprint?: string;
  };
  readonly engines: {
    readonly byok: string;
    readonly nshRuntime?: string;
  };
  readonly requires?: readonly HostCapabilityDependency[];
  readonly optionalRequires?: readonly HostCapabilityDependency[];
  readonly secrets?: readonly PluginSecretDeclaration[];
  readonly toolsets?: readonly PluginToolsetDeclaration[];
  readonly operations?: readonly PluginOperationDeclaration[];
  readonly skills?: readonly PluginSkillDeclaration[];
  readonly reports?: readonly PluginReportDeclaration[];
  readonly routines?: readonly PluginRoutineDeclaration[];
  readonly ui?: {
    readonly activationWizard?: boolean;
    readonly surfacesPath?: string;
    readonly slots?: readonly PluginSlotBinding[];
  };
}

/**
 * Every code the Loader reports. Stage 1 reports `manifest_invalid_schema`,
 * `manifest_prototype_polluted`, `manifest_namespace_reserved`,
 * `manifest_trust_domain_mismatch`, `manifest_duplicate_local_id`,
 * `manifest_unresolved_reference`, `manifest_invalid_derived_id`,
 * `manifest_invalid_tool_schema` and `manifest_invalid_recovery`; the Host
 * Loader stages report the rest.
 */
export const PLUGIN_MANIFEST_ERROR_CODES = Object.freeze([
  'manifest_invalid_schema',
  'manifest_prototype_polluted',
  'manifest_namespace_reserved',
  'manifest_trust_domain_mismatch',
  'manifest_duplicate_local_id',
  'manifest_unresolved_reference',
  'manifest_engine_incompatible',
  'manifest_missing_required_capability',
  'phase_b_dynamic_ui_disabled',
  'manifest_path_escape',
  'skill_frontmatter_forbidden_field',
  'skill_registry_capacity_exceeded',
  'genui_surface_invalid',
  'manifest_cross_plugin_conflict',
  'manifest_invalid_derived_id',
  'manifest_snapshot_mismatch',
  'manifest_invalid_tool_schema',
  'manifest_invalid_recovery',
  'manifest_runtime_unavailable',
  'manifest_approval_required',
  'manifest_reapproval_required',
  'skill_executable_forbidden',
] as const);
export type PluginManifestErrorCode = (typeof PLUGIN_MANIFEST_ERROR_CODES)[number];

/** One finding: `pointer` is an RFC 6901 JSON Pointer into the manifest (`''` is the root). */
export interface PluginManifestIssue {
  readonly code: PluginManifestErrorCode;
  readonly pointer: string;
  readonly detail: string;
}

export type ParsedPluginManifestResult =
  | {
      readonly ok: true;
      /** A deep-frozen canonical copy; later changes to the input do not reach it. */
      readonly manifest: Readonly<ByokPluginManifest>;
      readonly declaredOperations: readonly PluginOperationDeclaration[];
    }
  | {
      readonly ok: false;
      /** At least one issue, at most {@link PLUGIN_MANIFEST_MAX_ISSUES}. */
      readonly issues: readonly PluginManifestIssue[];
    };

/** A read-only view of a JSON Schema document. */
export type PluginManifestJsonSchema = { readonly [keyword: string]: unknown };

function deepFreeze<T>(value: T): T {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object' || Object.isFrozen(node)) continue;
    Object.freeze(node);
    for (const member of Object.values(node)) stack.push(member);
  }
  return value;
}

/** The `byok.plugin.json` JSON Schema (Draft 2020-12), deep-frozen. */
export const PLUGIN_MANIFEST_JSON_SCHEMA: PluginManifestJsonSchema = deepFreeze(PLUGIN_MANIFEST_SCHEMA);

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const escapeToken = (token: string | number) => String(token).replace(/~/g, '~0').replace(/\//g, '~1');
const pointerOf = (...tokens: readonly (string | number)[]) => tokens.map((token) => `/${escapeToken(token)}`).join('');
const cut = (value: string, max: number) => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);

class IssueSink {
  readonly issues: PluginManifestIssue[] = [];
  private readonly seen = new Set<string>();

  add(code: PluginManifestErrorCode, pointer: string, detail: string): void {
    const issue = { code, pointer: cut(pointer, ISSUE_POINTER_MAX_LENGTH), detail: cut(detail, ISSUE_DETAIL_MAX_LENGTH) };
    const key = `${issue.code}\u0000${issue.pointer}\u0000${issue.detail}`;
    if (this.full || this.seen.has(key)) return;
    this.seen.add(key);
    this.issues.push(issue);
  }

  get full(): boolean {
    return this.issues.length >= PLUGIN_MANIFEST_MAX_ISSUES;
  }

  get empty(): boolean {
    return this.issues.length === 0;
  }
}

// --- Plain data -------------------------------------------------------------

/** Own keys that would reach or replace a prototype in some consumer. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Walks the caller's value without invoking it: no getter runs, no
 * `toJSON` is called. Accepts plain objects (Object or null prototype),
 * dense arrays and JSON scalars, each as own enumerable data properties.
 */
function inspectPlainData(raw: unknown, sink: IssueSink): void {
  const ancestors = new Set<object>();
  let nodes = 0;
  const visit = (value: unknown, pointer: string, depth: number): void => {
    if (sink.full) return;
    nodes += 1;
    if (nodes > MANIFEST_MAX_NODES) {
      sink.add('manifest_invalid_schema', '', `the manifest is larger than ${PLUGIN_MANIFEST_MAX_BYTES} bytes`);
      return;
    }
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'string') {
      if (LONE_SURROGATE.test(value)) sink.add('manifest_invalid_schema', pointer, 'is not well-formed Unicode');
      return;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) sink.add('manifest_invalid_schema', pointer, 'is not a finite number');
      return;
    }
    if (typeof value !== 'object') {
      sink.add('manifest_invalid_schema', pointer, `is not JSON data (${typeof value})`);
      return;
    }
    if (ancestors.has(value)) {
      sink.add('manifest_invalid_schema', pointer, 'refers back to a containing value');
      return;
    }
    if (depth >= MANIFEST_MAX_DEPTH) {
      sink.add('manifest_invalid_schema', pointer, `nests deeper than ${MANIFEST_MAX_DEPTH} levels`);
      return;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    const array = Array.isArray(value) ? (value as unknown[]) : undefined;
    const isArray = array !== undefined;
    if (isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      sink.add('manifest_prototype_polluted', pointer, isArray ? 'is not a plain array' : 'is not a plain object');
      return;
    }
    if (array && array.length > MANIFEST_MAX_NODES - nodes) {
      sink.add('manifest_invalid_schema', '', `the manifest is larger than ${PLUGIN_MANIFEST_MAX_BYTES} bytes`);
      return;
    }
    ancestors.add(value);
    for (const key of Reflect.ownKeys(value)) {
      if (sink.full) break;
      if (typeof key === 'symbol') {
        sink.add('manifest_invalid_schema', pointer, 'has a symbol-keyed property');
        continue;
      }
      if (isArray && key === 'length') continue;
      const at = `${pointer}/${escapeToken(key)}`;
      if (isArray && !/^(?:0|[1-9]\d*)$/.test(key)) {
        sink.add('manifest_invalid_schema', at, 'an array may hold only its items');
        continue;
      }
      if (!isArray && PROTOTYPE_KEYS.has(key)) {
        sink.add('manifest_prototype_polluted', at, `"${key}" is not allowed as a property name`);
        continue;
      }
      if (LONE_SURROGATE.test(key)) {
        sink.add('manifest_invalid_schema', at, 'the property name is not well-formed Unicode');
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) sink.add('manifest_invalid_schema', at, 'is an accessor, not a data property');
      else if (!descriptor.enumerable) sink.add('manifest_invalid_schema', at, 'is not enumerable');
      else visit(descriptor.value, at, depth + 1);
    }
    if (array) {
      for (let index = 0; index < array.length && !sink.full; index += 1) {
        if (!Object.hasOwn(array, index)) sink.add('manifest_invalid_schema', `${pointer}/${index}`, 'an array may not have holes');
      }
    }
    ancestors.delete(value);
  };
  visit(raw, '', 0);
}

// --- Identifiers that need their own code -----------------------------------

const RESERVED_ID = new RegExp(`^(?:${PLUGIN_RESERVED_ID_PREFIXES.join('|')})(?:[._-]|$)`);

/** Local-ID positions whose derived keys must map back to one plugin and one local ID. */
const LOCAL_ID_FIELDS: readonly (readonly [readonly string[], string])[] = [
  [['toolsets'], 'id'],
  [['operations'], 'id'],
  [['skills'], 'id'],
  [['routines'], 'id'],
  [['reports'], 'kind'],
  [['ui', 'slots'], 'id'],
];

/**
 * Plugin and local IDs get their own codes ahead of the schema. Returns the
 * pointers reported here; schema findings at those pointers are not repeated.
 */
function checkIdentifiers(document: Json, sink: IssueSink): Set<string> {
  const claimed = new Set<string>();
  const add = (code: PluginManifestErrorCode, pointer: string, detail: string) => {
    claimed.add(pointer);
    sink.add(code, pointer, detail);
  };
  if (!isObject(document)) return claimed;
  const id = document.id;
  if (typeof id === 'string') {
    if (RESERVED_ID.test(id)) add('manifest_namespace_reserved', '/id', `the first segment of a plugin ID cannot be ${PLUGIN_RESERVED_ID_PREFIXES.join(', ')}`);
    else if (id.length > PLUGIN_ID_MAX_LENGTH) add('manifest_invalid_derived_id', '/id', `a plugin ID is at most ${PLUGIN_ID_MAX_LENGTH} characters, so derived keys stay within 128`);
  }
  for (const [path, field] of LOCAL_ID_FIELDS) {
    let list: Json | undefined = document;
    for (const token of path) list = isObject(list) ? list[token] : undefined;
    if (!Array.isArray(list)) continue;
    list.forEach((item: Json, index: number) => {
      const value = isObject(item) ? item[field] : undefined;
      if (typeof value !== 'string') return;
      const pointer = pointerOf(...path, index, field);
      if (value.includes('.')) add('manifest_invalid_derived_id', pointer, 'a local ID cannot contain a dot, so each derived key maps back to one plugin and one local ID');
      else if (value.length > LOCAL_ID_MAX_LENGTH) add('manifest_invalid_derived_id', pointer, `a local ID is at most ${LOCAL_ID_MAX_LENGTH} characters, so derived keys stay within 128`);
    });
  }
  return claimed;
}

// --- Schema -----------------------------------------------------------------

type SchemaNode = { readonly [keyword: string]: unknown };

const SCHEMA_ROOT = PLUGIN_MANIFEST_SCHEMA as unknown as SchemaNode;
/** Library output that only reports a failure found deeper down. */
const WRAPPER_KEYWORDS = new Set(['$ref', 'properties', 'items', 'allOf', 'if', 'then', 'else', 'false']);

function followRefs(node: unknown): SchemaNode | undefined {
  let current = node;
  for (let hops = 0; isSchemaNode(current) && typeof current.$ref === 'string' && hops < 8; hops += 1) {
    current = resolveSchemaPath(current.$ref);
  }
  return isSchemaNode(current) ? current : undefined;
}

function isSchemaNode(node: unknown): node is SchemaNode {
  return node !== null && typeof node === 'object' && !Array.isArray(node);
}

function decodeSegments(location: string): string[] {
  const path = location.startsWith('#') ? location.slice(1) : location;
  if (path === '') return [];
  return path.slice(1).split('/').map((segment) => decodeURIComponent(segment).replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** Resolves a keyword location (`#/properties/x/$ref/oneOf/0`) in the manifest schema; `$ref` steps into its target. */
function resolveSchemaPath(location: string): unknown {
  let node: unknown = SCHEMA_ROOT;
  for (const segment of decodeSegments(location)) {
    if (segment === '$ref' && isSchemaNode(node) && typeof node.$ref === 'string') {
      node = resolveSchemaPath(node.$ref);
      continue;
    }
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

function resolveInstance(document: Json, pointer: string): Json | undefined {
  let node: Json | undefined = document;
  for (const token of decodeSegments(pointer)) {
    if (Array.isArray(node)) node = node[Number(token)];
    else if (isObject(node)) node = Object.hasOwn(node, token) ? node[token] : undefined;
    else return undefined;
  }
  return node;
}

/** The property whose `const` tells the branches of a `oneOf` apart, if every branch has one. */
function discriminator(branches: readonly SchemaNode[]): { property: string; values: unknown[] } | undefined {
  const first = branches[0]?.properties;
  if (!isSchemaNode(first)) return undefined;
  for (const property of Object.keys(first)) {
    const values = branches.map((branch) => {
      const properties = branch.properties;
      const member = isSchemaNode(properties) ? properties[property] : undefined;
      return isSchemaNode(member) && Object.hasOwn(member, 'const') ? member.const : undefined;
    });
    if (values.every((value) => value !== undefined) && new Set(values).size === values.length) return { property, values };
  }
  return undefined;
}

function quoted(message: string, prefix: string, suffix: string): string | undefined {
  return message.startsWith(prefix) && message.endsWith(suffix) ? message.slice(prefix.length, message.length - suffix.length) : undefined;
}

function codeFor(pointer: string): PluginManifestErrorCode {
  return /^\/operations\/\d+\/inputSchema(?:\/|$)/.test(pointer) ? 'manifest_invalid_tool_schema' : 'manifest_invalid_schema';
}

/**
 * Validates against the manifest schema and reports what the author must
 * change. The library reports every branch of a `oneOf`; where a `const`
 * property names the branch (`transport`, `effect`, `mode`, `in`), only the
 * named branch's findings are kept.
 */
function checkSchema(document: Json, claimed: ReadonlySet<string>, sink: IssueSink): void {
  // The library annotates the schema it is given, so it gets a copy.
  const validator = new Validator(JSON.parse(JSON.stringify(PLUGIN_MANIFEST_SCHEMA)) as Record<string, unknown>, '2020-12', false);
  const result = validator.validate(withoutPrototypes(document));
  if (result.valid) return;

  const units = result.errors as readonly OutputUnit[];
  const instanceOf = (unit: OutputUnit) => decodeURI(unit.instanceLocation.replace(/^#/, ''));
  // A keyword location is the same for every array item, so a dropped branch
  // is keyed by the instance it was chosen for as well.
  const dropped: { readonly keyword: string; readonly instance: string }[] = [];
  const isDropped = (unit: OutputUnit) => {
    const instance = instanceOf(unit);
    return dropped.some((drop) => unit.keywordLocation.startsWith(drop.keyword)
      && (instance === drop.instance || instance.startsWith(`${drop.instance}/`)));
  };
  const findings: { pointer: string; detail: string }[] = [];
  // Outer combinators first, so a branch dropped at one level hides what lies inside it.
  const combinators = units.filter((unit) => unit.keyword === 'oneOf' || unit.keyword === 'anyOf')
    .sort((a, b) => a.keywordLocation.length - b.keywordLocation.length);
  for (const unit of combinators) {
    if (isDropped(unit)) continue;
    const location = unit.keywordLocation;
    const node = resolveSchemaPath(location);
    const branches = Array.isArray(node) ? node.map(followRefs).filter((branch): branch is SchemaNode => branch !== undefined) : [];
    const instancePointer = instanceOf(unit);
    if (unit.keyword === 'anyOf') {
      dropped.push({ keyword: `${location}/`, instance: instancePointer });
      const alternatives = branches.map((branch) => (Object.keys(branch).length === 1 && Array.isArray(branch.required) ? branch.required.join(' and ') : undefined));
      findings.push({ pointer: instancePointer, detail: alternatives.every((alternative) => alternative !== undefined) ? `needs ${alternatives.join(', or ')}` : unit.error });
      continue;
    }
    const tag = discriminator(branches);
    const instance = resolveInstance(document, instancePointer);
    const selected = tag && isObject(instance) ? tag.values.findIndex((value) => value === instance[tag.property]) : -1;
    if (tag && selected >= 0) {
      branches.forEach((_, index) => { if (index !== selected) dropped.push({ keyword: `${location}/${index}/`, instance: instancePointer }); });
      continue;
    }
    dropped.push({ keyword: `${location}/`, instance: instancePointer });
    if (!tag) findings.push({ pointer: instancePointer, detail: unit.error });
    else if (!isObject(instance)) findings.push({ pointer: instancePointer, detail: 'must be an object' });
    else if (!Object.hasOwn(instance, tag.property)) findings.push({ pointer: `${instancePointer}/${escapeToken(tag.property)}`, detail: 'is required' });
    else findings.push({ pointer: `${instancePointer}/${escapeToken(tag.property)}`, detail: `must be one of ${tag.values.map((value) => JSON.stringify(value)).join(', ')}` });
  }

  for (const unit of units) {
    const location = unit.keywordLocation;
    if (unit.keyword === 'oneOf' || unit.keyword === 'anyOf' || WRAPPER_KEYWORDS.has(unit.keyword) || isDropped(unit)) continue;
    const instancePointer = instanceOf(unit);
    const keywordValue = resolveSchemaPath(location);
    switch (unit.keyword) {
      case 'additionalProperties': {
        const property = quoted(unit.error, 'Property "', '" does not match additional properties schema.');
        const owner = resolveSchemaPath(location.slice(0, location.lastIndexOf('/')));
        const declared = property !== undefined && isSchemaNode(owner) && isSchemaNode(owner.properties) && Object.hasOwn(owner.properties, property);
        // A declared property that failed its own schema is reported there.
        if (!declared) findings.push({ pointer: property === undefined ? instancePointer : `${instancePointer}/${escapeToken(property)}`, detail: 'is not a known field' });
        break;
      }
      case 'required': {
        const property = quoted(unit.error, 'Instance does not have required property "', '".');
        findings.push(property === undefined ? { pointer: instancePointer, detail: unit.error } : { pointer: `${instancePointer}/${escapeToken(property)}`, detail: 'is required' });
        break;
      }
      case 'not': {
        const both = isSchemaNode(keywordValue) && Object.keys(keywordValue).length === 1 && Array.isArray(keywordValue.required) ? keywordValue.required : undefined;
        findings.push({ pointer: instancePointer, detail: both ? `cannot have both ${both.join(' and ')}` : unit.error });
        break;
      }
      case 'const':
        findings.push({ pointer: instancePointer, detail: `must be ${JSON.stringify(keywordValue)}` });
        break;
      case 'enum':
        findings.push({ pointer: instancePointer, detail: Array.isArray(keywordValue) ? `must be one of ${keywordValue.map((value) => JSON.stringify(value)).join(', ')}` : unit.error });
        break;
      case 'type':
        findings.push({ pointer: instancePointer, detail: `must be of type ${[keywordValue].flat().join(' or ')}` });
        break;
      case 'pattern':
        findings.push({ pointer: instancePointer, detail: `does not match the pattern ${String(keywordValue)}` });
        break;
      default:
        findings.push({ pointer: instancePointer, detail: unit.error });
    }
  }

  const before = sink.issues.length;
  for (const finding of findings) {
    if ([...claimed].some((pointer) => finding.pointer === pointer || finding.pointer.startsWith(`${pointer}/`))) continue;
    sink.add(codeFor(finding.pointer), finding.pointer, finding.detail);
  }
  if (sink.issues.length === before && claimed.size === 0) sink.add('manifest_invalid_schema', '', 'does not match the plugin manifest schema');
}

// --- Declarations -----------------------------------------------------------

/**
 * Hosts a URL parser may read as this device: loopback names and IPv4
 * literals (2130706433 is 127.0.0.1). The client's `loopbackUrl` keeps a copy
 * of this rule; change both together.
 */
function isLocalHost(host: string): boolean {
  const name = host.toLowerCase();
  const last = name.slice(name.lastIndexOf('.') + 1);
  return name === 'localhost' || name.endsWith('.localhost') || /^(?:\d+|0x[0-9a-f]*)$/u.test(last);
}

/**
 * The host a client opens for a toolset URL, read once with the WHATWG
 * parser every client uses, or why the URL is refused. The written host may
 * have no empty label: the parser drops an IPv4 literal's trailing dot
 * (`127.0.0.1.` reads as `127.0.0.1`), so a label check on the written host
 * and the client's view of it would disagree.
 */
function toolsetUrlHost(url: string): { readonly host: string } | { readonly refusal: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { refusal: 'is not a URL a client can open; a port is at most 65535 and an IP address has four parts' };
  }
  // The schema fixes the shape `scheme://host[:port][/...]`.
  const written = url.slice(url.indexOf('//') + 2).split(/[/:]/u, 1)[0] ?? '';
  if (written.split('.').includes('')) return { refusal: 'has an empty host label, such as a trailing dot' };
  return { host: parsed.hostname };
}

/** `*.example.com` covers `api.example.com` and `*.api.example.com`, not `example.com`. */
function hostCovered(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => pattern === host || (pattern.startsWith('*.') && host.endsWith(pattern.slice(1))));
}

function requiresTopLevel(schema: ResultSchema, property: string): boolean {
  return Array.isArray(schema.required) && schema.required.includes(property)
    && schema.properties !== undefined && Object.hasOwn(schema.properties, property);
}

/**
 * Whether two admitted input schemas accept the same values: the same
 * keywords with the same values, descriptions aside. `required` and `enum`
 * are compared as sets.
 */
function sameConstraint(a: unknown, b: unknown): boolean {
  if (!isObject(a) || !isObject(b)) return isSameJsonData(a, b);
  const keywords = (node: JsonObject) => Object.keys(node).filter((keyword) => keyword !== 'description').sort();
  const left = keywords(a);
  const right = keywords(b);
  if (left.length !== right.length || left.some((keyword, index) => keyword !== right[index])) return false;
  return left.every((keyword) => {
    const x = a[keyword];
    const y = b[keyword];
    switch (keyword) {
      case 'items':
        return sameConstraint(x, y);
      case 'oneOf':
        return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((branch, index) => sameConstraint(branch, y[index]));
      case 'properties': {
        if (!isObject(x) || !isObject(y)) return isSameJsonData(x, y);
        const names = Object.keys(x).sort();
        const others = Object.keys(y).sort();
        return names.length === others.length && names.every((name, index) => name === others[index] && sameConstraint(x[name], y[name]));
      }
      case 'required':
      case 'enum':
        return Array.isArray(x) && Array.isArray(y) && x.length === y.length
          && x.every((value) => y.some((other) => isSameJsonData(value, other)))
          && y.every((value) => x.some((other) => isSameJsonData(value, other)));
      default:
        return isSameJsonData(x, y);
    }
  });
}

function indexById<T>(items: readonly T[] | undefined, key: (item: T) => string, path: readonly string[], field: string, sink: IssueSink): Map<string, { item: T; index: number }> {
  const index = new Map<string, { item: T; index: number }>();
  (items ?? []).forEach((item, position) => {
    const id = key(item);
    const first = index.get(id);
    if (first) sink.add('manifest_duplicate_local_id', pointerOf(...path, position, field), `repeats ${pointerOf(...path, first.index, field)}`);
    else index.set(id, { item, index: position });
  });
  return index;
}

/** Cross-references, recovery and trust rules on a manifest the schema accepted. */
function checkDeclarations(manifest: ByokPluginManifest, trustDomain: PluginTrustDomain, sink: IssueSink): void {
  const local = trustDomain === 'local-creator';
  if (manifest.id.startsWith('local.') && !(local && manifest.id.startsWith(PLUGIN_LOCAL_CREATOR_ID_PREFIX))) {
    sink.add('manifest_trust_domain_mismatch', '/id', `only local-creator plugins use local.*, and only as ${PLUGIN_LOCAL_CREATOR_ID_PREFIX}*`);
  }
  for (const prefix of PLUGIN_OFFICIAL_ID_PREFIXES) {
    if (manifest.id.startsWith(prefix) && trustDomain !== 'official-index') sink.add('manifest_trust_domain_mismatch', '/id', `${prefix}* is reserved for official-index plugins`);
  }

  const secrets = indexById(manifest.secrets, (secret) => secret.key, ['secrets'], 'key', sink);
  const toolsets = indexById(manifest.toolsets, (toolset) => toolset.id, ['toolsets'], 'id', sink);
  const operations = indexById(manifest.operations, (operation) => operation.id, ['operations'], 'id', sink);
  const skills = indexById(manifest.skills, (skill) => skill.id, ['skills'], 'id', sink);
  indexById(manifest.reports, (report) => report.kind, ['reports'], 'kind', sink);
  indexById(manifest.routines, (routine) => routine.id, ['routines'], 'id', sink);
  indexById(manifest.ui?.slots, (slot) => slot.id, ['ui', 'slots'], 'id', sink);
  indexById(manifest.operations, (operation) => `${operation.toolset}\u0000${operation.tool}`, ['operations'], 'tool', sink);

  const localHost = (pointer: string, host: string) => {
    if (!local && isLocalHost(host)) sink.add('manifest_trust_domain_mismatch', pointer, 'only local-creator plugins may reach this device or an IP address');
  };
  manifest.toolsets?.forEach((toolset, index) => {
    if (toolset.transport === 'http') {
      const url = toolsetUrlHost(toolset.url);
      if ('refusal' in url) sink.add('manifest_invalid_schema', pointerOf('toolsets', index, 'url'), url.refusal);
      else localHost(pointerOf('toolsets', index, 'url'), url.host);
      const { kind, secretKey } = toolset.auth;
      if (kind === 'bearer-secret' && !secrets.has(secretKey!)) sink.add('manifest_unresolved_reference', pointerOf('toolsets', index, 'auth', 'secretKey'), 'names no declared secret');
      if (kind !== 'bearer-secret' && secretKey !== undefined) sink.add('manifest_invalid_schema', pointerOf('toolsets', index, 'auth', 'secretKey'), 'only bearer-secret auth takes a secretKey');
      return;
    }
    const hosts = toolset.permissions?.network?.hosts ?? [];
    hosts.forEach((host, position) => localHost(pointerOf('toolsets', index, 'permissions', 'network', 'hosts', position), host));
    toolset.credentials?.forEach((credential, position) => {
      if (!secrets.has(credential.secret)) sink.add('manifest_unresolved_reference', pointerOf('toolsets', index, 'credentials', position, 'secret'), 'names no declared secret');
      if (!hostCovered(credential.host, hosts)) sink.add('manifest_unresolved_reference', pointerOf('toolsets', index, 'credentials', position, 'host'), 'is not in permissions.network.hosts');
    });
  });

  const admittedSchemas = new Set<number>();
  manifest.operations?.forEach((operation, index) => {
    const check = checkResultSchema(operation.inputSchema);
    if (check.ok) admittedSchemas.add(index);
    else for (const issue of check.issues) sink.add('manifest_invalid_tool_schema', `${pointerOf('operations', index, 'inputSchema')}${issue.pointer}`, `${issue.keyword}: ${issue.message}`);
  });
  manifest.operations?.forEach((operation, index) => {
    const toolset = toolsets.get(operation.toolset)?.item;
    if (!toolset) sink.add('manifest_unresolved_reference', pointerOf('operations', index, 'toolset'), 'names no declared toolset');
    if (operation.effect === 'read') {
      const hosts = toolset?.transport === 'stdio' ? toolset.permissions?.network?.hosts ?? [] : undefined;
      operation.requests?.forEach((request, position) => {
        const pointer = pointerOf('operations', index, 'requests', position, 'host');
        localHost(pointer, request.host);
        if (hosts && !hostCovered(request.host, hosts)) sink.add('manifest_unresolved_reference', pointer, "is not in the toolset's permissions.network.hosts");
      });
      return;
    }
    const { idempotencyKeyField: key, readbackOperationId } = operation.confirmable;
    const base = pointerOf('operations', index, 'confirmable');
    const target = readbackOperationId === undefined ? undefined : operations.get(readbackOperationId);
    if (readbackOperationId !== undefined) {
      if (!target) sink.add('manifest_unresolved_reference', `${base}/readbackOperationId`, 'names no declared operation');
      else if (target.index === index) sink.add('manifest_invalid_recovery', `${base}/readbackOperationId`, 'a read-back cannot name its own operation');
      else if (target.item.effect !== 'read') sink.add('manifest_invalid_recovery', `${base}/readbackOperationId`, 'a read-back must name a read operation');
    }
    if (key === undefined) return;
    if (admittedSchemas.has(index) && !requiresTopLevel(operation.inputSchema, key)) {
      sink.add('manifest_invalid_recovery', `${base}/idempotencyKeyField`, `"${key}" must be a required top-level property of this operation's inputSchema`);
    }
    if (!target || target.index === index || target.item.effect !== 'read' || !admittedSchemas.has(target.index)) return;
    if (!requiresTopLevel(target.item.inputSchema, key)) {
      sink.add('manifest_invalid_recovery', `${base}/idempotencyKeyField`, `"${key}" must be a required top-level property of the read-back's inputSchema (${pointerOf('operations', target.index, 'inputSchema')})`);
    } else if (admittedSchemas.has(index) && requiresTopLevel(operation.inputSchema, key)
      && !sameConstraint(operation.inputSchema.properties![key], target.item.inputSchema.properties![key])) {
      // The read-back must accept every key the write accepted, or an unknown outcome cannot be checked.
      sink.add('manifest_invalid_recovery', `${base}/idempotencyKeyField`, `"${key}" must have the same schema in the read-back's inputSchema (${pointerOf('operations', target.index, 'inputSchema', 'properties', key)})`);
    }
  });

  manifest.routines?.forEach((routine, index) => {
    const check = checkRoutineSchedule(routine.schedule);
    if (!check.ok) sink.add('manifest_invalid_schema', pointerOf('routines', index, 'schedule'), check.message);
    routine.requiredSkills?.forEach((skill, position) => {
      if (!skills.has(skill)) sink.add('manifest_unresolved_reference', pointerOf('routines', index, 'requiredSkills', position), 'names no declared skill');
    });
  });

  manifest.ui?.slots?.forEach((slot, index) => {
    if (slot.mode !== 'a2ui') return;
    if (slot.whenOperation !== undefined && !operations.has(slot.whenOperation)) sink.add('manifest_unresolved_reference', pointerOf('ui', 'slots', index, 'whenOperation'), 'names no declared operation');
    if (slot.surfaceId !== undefined && manifest.ui?.surfacesPath === undefined) sink.add('manifest_unresolved_reference', pointerOf('ui', 'slots', index, 'surfaceId'), 'needs ui.surfacesPath, which declares the surfaces');
  });
}

// --- Entry point ------------------------------------------------------------

/**
 * Stage 1 of the manifest Loader: parse `raw` (a parsed `byok.plugin.json`,
 * as `JSON.parse` returns it) for a package from `trustDomain`. Zero I/O.
 *
 * Three passes, each only when the one before found nothing:
 * 1. Plain JSON data: no accessor, symbol, foreign prototype, cycle or
 *    prototype-reaching key, within {@link PLUGIN_MANIFEST_MAX_BYTES}.
 * 2. Plugin and local IDs (reserved names, the derived-key budget) and the
 *    manifest schema.
 * 3. Uniqueness, references, toolset URLs, trust-domain rules, each operation's
 *    `inputSchema` (checkResultSchema), write recovery and routine schedules.
 */
export function parsePluginManifest(raw: unknown, options: { readonly trustDomain: PluginTrustDomain }): ParsedPluginManifestResult {
  if (!(PLUGIN_TRUST_DOMAINS as readonly unknown[]).includes(options?.trustDomain)) {
    throw new TypeError(`trustDomain must be one of ${PLUGIN_TRUST_DOMAINS.join(', ')}`);
  }
  const sink = new IssueSink();
  inspectPlainData(raw, sink);
  if (!sink.empty) return { ok: false, issues: sink.issues };

  const canonical = canonicalizePlainJson(raw, PLUGIN_MANIFEST_MAX_BYTES, MANIFEST_MAX_DEPTH);
  if (!canonical.ok) {
    const detail = canonical.reason === 'over-cap' ? `is ${canonical.bytes} bytes as canonical JSON; the cap is ${PLUGIN_MANIFEST_MAX_BYTES}`
      : canonical.reason === 'too-deep' ? `nests deeper than ${MANIFEST_MAX_DEPTH} levels`
        : 'is not plain JSON data';
    return { ok: false, issues: [{ code: 'manifest_invalid_schema', pointer: '', detail }] };
  }
  const document = canonical.canonical as Json;

  const claimed = checkIdentifiers(document, sink);
  checkSchema(document, claimed, sink);
  if (!sink.empty) return { ok: false, issues: sink.issues };

  const manifest = deepFreeze(document as unknown as ByokPluginManifest);
  checkDeclarations(manifest, options.trustDomain, sink);
  if (!sink.empty) return { ok: false, issues: sink.issues };
  return { ok: true, manifest, declaredOperations: manifest.operations ?? [] };
}
