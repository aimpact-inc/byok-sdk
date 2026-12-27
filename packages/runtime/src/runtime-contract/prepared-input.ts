import { createHash } from 'node:crypto';
import type {
  InputPreparationCompiledSnapshotV1,
  InputPreparationMessageV1,
  InputPreparationModelV1,
  InputPreparationOptionsV1,
  InputPreparationProjectionV1,
  InputPreparationResidualKeyV1,
  InputPreparationRuntimeIdentityV1,
  InputPreparationToolV1,
} from '../input-preparation.js';

/**
 * Pure prepared-input compiler contract, canonical digest, text-only check,
 * and tool observation fingerprinting (`runtime`).
 * The Pi-specific official `streamSimple` compiler stays in
 * `../adapters/pi/input-preparation.ts` (`worker`).
 */

/**
 * The ONE prepared-request compiler version this SDK produces and consumes.
 *
 * 4 is the first SDK-owned compiler (A1' on official Pi; unchanged on 1.0.4). Version 3
 * artifacts were compiled by the retired fork and are not read forward.
 */
export const SUPPORTED_PREPARED_COMPILER_VERSION = 4;

/** The SDK-owned envelope and request format tags this module is the authority for. */
export const PREPARED_ENVELOPE_FORMAT = 'byok.pi.prepared-input' as const;
export const PREPARED_REQUEST_FORMAT = 'byok.pi.openai-completions.request' as const;
const PREPARED_ENVELOPE_VERSION = 4 as const;

/** Key-sorted serialization; `undefined` members are omitted. Same rule the retired fork helper used. */
export function canonicalPreparedValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalPreparedValue).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalPreparedValue(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function canonicalPreparedDigest(value: unknown): string {
  return sha256Hex(canonicalPreparedValue(value));
}

/** The Host-owned request content: the whole system message, the tools it declares, and the history. */
export interface PreparedTranscriptV1 {
  readonly systemPrompt: string;
  readonly tools: readonly InputPreparationToolV1[];
  readonly messages: readonly InputPreparationMessageV1[];
}

/** The body-affecting option set D is compiled from, forced again on every live request. */
export interface PreparedRequestOptionsV1 extends InputPreparationOptionsV1 {
  readonly sessionId: string;
}

/** The compile binding the record's request was compiled under. */
export interface PreparedPiBindingV1 {
  readonly inputIdentity: string;
  readonly runtimeIdentity: string;
  readonly policyIdentity: string;
  readonly profileRevision: string;
}

/** Model-visible tool order bound to executor identity. */
export interface PreparedPiToolManifestV1 {
  readonly order: readonly string[];
  readonly executors: readonly string[];
  /** SHA-256 over the canonical `{ order, executors }`. */
  readonly digest: string;
}

/** D and everything the compile proved about it. `digest` binds every other field. */
export interface PreparedPiProviderRequestV1 {
  readonly format: typeof PREPARED_REQUEST_FORMAT;
  readonly compilerVersion: number;
  readonly model: InputPreparationModelV1;
  readonly binding: PreparedPiBindingV1;
  readonly options: PreparedRequestOptionsV1;
  /** The URL the official client addressed for D; the live gate compares it. */
  readonly endpoint: string;
  /** Exact JSON request body D. */
  readonly body: string;
  /** P(D): `model`, `messages` and `tools` of D. Not a token count. */
  readonly counterProjection: string;
  readonly projection: InputPreparationProjectionV1;
  readonly residual: readonly InputPreparationResidualKeyV1[];
  readonly digest: string;
}

/**
 * The SDK-owned prepared-input envelope. `digest` binds every other field.
 *
 * `transcript` is the Host-owned content in the SDK's own vocabulary. It never
 * carries the A2' sentinel provenance: that exists only inside
 * `buildPreparedTranscriptMessages`' return value.
 */
export interface PreparedPiInputV1 {
  readonly format: typeof PREPARED_ENVELOPE_FORMAT;
  readonly version: typeof PREPARED_ENVELOPE_VERSION;
  readonly transcript: PreparedTranscriptV1;
  readonly providerRequest: PreparedPiProviderRequestV1;
  readonly toolManifest: PreparedPiToolManifestV1;
  readonly digest: string;
}

/** Independently trusted expectations, from the durable record, never from the envelope. */
export interface PreparedPiExpectedV1 {
  readonly digest: string;
  readonly model: InputPreparationModelV1;
  readonly binding: PreparedPiBindingV1;
  readonly toolManifestDigest: string;
}

/** The immutable compile output, in this package's own vocabulary. */
export interface CompiledPreparedInput {
  /** The exact low-level provider request body D. */
  readonly requestBody: string;
  /** P(D): the counted projection. */
  readonly counterProjection: string;
  readonly requestBytes: number;
  readonly projectionBytes: number;
  /** Digest of the provider request record (D plus what was proved about it). */
  readonly requestDigest: string;
  /** Digest of the whole envelope. */
  readonly envelopeDigest: string;
  readonly toolManifestDigest: string;
  readonly projection: InputPreparationProjectionV1;
  /** Every top-level key of D outside P(D), classified. */
  readonly residual: readonly InputPreparationResidualKeyV1[];
  /** The whole envelope, retained verbatim for the durable artifact. */
  readonly envelope: PreparedPiInputV1;
}

/** Explicit, already-authorized and already-authority-resolved compile input. */
export interface CompilePreparedInputRequest {
  readonly snapshot: InputPreparationCompiledSnapshotV1;
  readonly model: InputPreparationModelV1;
  readonly options: InputPreparationOptionsV1;
  readonly binding: PreparedPiBindingV1;
  readonly toolExecutors: Readonly<Record<string, string>>;
}

/**
 * Raised when the compiler refuses the input. The service maps it to the
 * `unsupported_input` wire code: nothing is filled in, defaulted or downgraded.
 */
export class InputPreparationCompileError extends Error {
  /** A stable code naming the broken contract, so the durable record says WHICH one. */
  readonly detail?: string;

  constructor(message: string, options?: { cause?: unknown; detail?: string }) {
    super(message, options);
    this.name = 'InputPreparationCompileError';
    if (options?.detail !== undefined) this.detail = options.detail;
  }
}

/** Raised when the installed runtime closure cannot be verified or loaded. */
export class InputPreparationRuntimeIdentityError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InputPreparationRuntimeIdentityError';
  }
}

/**
 * The seam `input-preparation-service.ts` depends on. A test can supply a stub
 * compiler without pulling the official provider graph into its module graph.
 */
export interface InputPreparationCompiler {
  readonly runtime: InputPreparationRuntimeIdentityV1;
  compile(request: CompilePreparedInputRequest): Promise<CompiledPreparedInput>;
}

// A registered symbol: the daemon and a Host-built adapter can come from different bundles, so neither class identity nor a WeakMap crosses.
const INPUT_PREPARATION_COMPILER = Symbol.for('byok.adapters.input-preparation-compiler');

/** Brands an adapter with the compiler for its pinned runtime; the daemon that gets the adapter prepares input with it. Not on the public type. */
export function brandInputPreparationCompiler(adapter: object, factory: () => InputPreparationCompiler): void {
  Object.defineProperty(adapter, INPUT_PREPARATION_COMPILER, { value: factory });
}

export function inputPreparationCompilerOf(adapter: object): (() => InputPreparationCompiler) | undefined {
  return (adapter as Record<symbol, (() => InputPreparationCompiler) | undefined>)[INPUT_PREPARATION_COMPILER];
}

/** Whether the frozen provider request D carries text content parts only. */
export function preparedRequestContentIsTextOnly(requestBody: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(requestBody);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const messages = (parsed as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return false;
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return false;
    const content = (message as Record<string, unknown>).content;
    if (content === undefined || content === null || typeof content === 'string') continue;
    if (!Array.isArray(content)) return false;
    for (const part of content) {
      if (part === null || typeof part !== 'object' || Array.isArray(part)) return false;
      if ((part as Record<string, unknown>).type !== 'text') return false;
    }
  }
  return true;
}

/** Everything one MCP tool's fingerprint binds. */
export interface McpToolFingerprintInput {
  readonly toolsetId: string;
  /** `toolset-registry.ts`'s digest of the toolset's canonical server list. */
  readonly toolsetDefinitionRevision: string;
  readonly serverName: string;
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly protocolVersion: string;
  readonly toolName: string;
  /** The server's own schema; digested, not embedded. */
  readonly inputSchema: unknown;
  /** The resolved native runtime identity string the binding already uses. */
  readonly runtimeIdentity: string;
}

/** Everything one Pi-native tool's fingerprint binds. */
export interface NativeToolFingerprintInput {
  readonly toolName: string;
  /** The tool's model-visible schema; digested, not embedded. */
  readonly parameters: unknown;
  readonly runtimeIdentity: string;
}

async function canonicalDigest(value: unknown): Promise<string> {
  return canonicalPreparedDigest(value);
}

export async function mcpToolObservationFingerprint(input: McpToolFingerprintInput): Promise<string> {
  return canonicalDigest({
    v: 3,
    source: 'mcp',
    toolsetId: input.toolsetId,
    toolsetDefinitionRevision: input.toolsetDefinitionRevision,
    serverName: input.serverName,
    serverInfo: { name: input.serverInfo.name, version: input.serverInfo.version },
    protocolVersion: input.protocolVersion,
    toolName: input.toolName,
    toolSchemaDigest: await canonicalDigest(input.inputSchema),
    runtimeIdentity: input.runtimeIdentity,
  });
}

export async function nativeToolObservationFingerprint(input: NativeToolFingerprintInput): Promise<string> {
  return canonicalDigest({
    v: 2,
    source: 'pi-native',
    toolName: input.toolName,
    toolSchemaDigest: await canonicalDigest(input.parameters),
    runtimeIdentity: input.runtimeIdentity,
  });
}
