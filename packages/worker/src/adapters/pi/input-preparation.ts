import { OFFICIAL_PI_PROVENANCE } from './official-pi-installation.mjs';
import type {
  InputPreparationCompiledPromptSnapshotV1,
  InputPreparationModelV1,
  InputPreparationResidualKeyV1,
  InputPreparationRuntimeIdentityV1,
} from '@byok-sdk/runtime';
import {
  type CompilePreparedInputRequest,
  type CompiledPreparedInput,
  type InputPreparationCompiler,
  PREPARED_ENVELOPE_FORMAT,
  PREPARED_REQUEST_FORMAT,
  type PreparedPiBindingV1,
  type PreparedPiInputV1,
  type PreparedPiProviderRequestV1,
  type PreparedPiToolManifestV1,
} from '@byok-sdk/runtime';
import {
  InputPreparationCompileError,
  InputPreparationRuntimeIdentityError,
  type PreparedPiExpectedV1,
  SUPPORTED_PREPARED_COMPILER_VERSION,
} from '@byok-sdk/runtime/internal';
import { resolvePiRuntimeIdentity } from './resolve-bin.js';
import {
  buildPreparedTranscriptMessages,
  canonicalPreparedDigest,
  canonicalPreparedValue,
  compilePreparedProviderRequest,
  derivePreparedProjection,
  loadOfficialCompiler,
  PREPARED_PROVIDER_SESSION_ID,
  PreparedRequestError,
  PreparedSessionError,
  projectPreparedModel,
  sha256Hex,
  type PreparedRequestOptionsV1,
  type PreparedTranscriptV1,
} from './prepared-request.js';

export {
  type ToolExecutorsRequest,
  type ToolExecutorsResult,
  buildToolExecutorsFromObservation,
} from '@byok-sdk/runtime/internal';

export {
  type CompilePreparedInputRequest,
  type CompiledPreparedInput,
  type InputPreparationCompiler,
  PREPARED_ENVELOPE_FORMAT,
  PREPARED_REQUEST_FORMAT,
  type PreparedPiBindingV1,
  type PreparedPiInputV1,
  type PreparedPiProviderRequestV1,
  type PreparedPiToolManifestV1,
} from '@byok-sdk/runtime';
export {
  InputPreparationCompileError,
  InputPreparationRuntimeIdentityError,
  type McpToolFingerprintInput,
  type NativeToolFingerprintInput,
  type PreparedPiExpectedV1,
  SUPPORTED_PREPARED_COMPILER_VERSION,
  mcpToolObservationFingerprint,
  nativeToolObservationFingerprint,
  preparedRequestContentIsTextOnly,
} from '@byok-sdk/runtime/internal';

/**
 * The prepared-input compiler bound to the official Pi release the SDK pins.
 *
 * It does three things:
 *
 * 1. Derives the runtime / compiler identity from the exact version
 *    `packages/client/package.json` pins and the provenance recorded for that
 *    release. It does not read the installed closure.
 * 2. Compiles D through A1' (`./prepared-request.ts`): the Host transcript T
 *    and the projected model go through the official `streamSimple`, and the
 *    final body string is captured by an injected fetch that never sends.
 * 3. Wraps D, P(D), the residual classification, T and the tool manifest into
 *    one SDK-owned envelope with independent digests, and re-verifies that
 *    envelope on the consume side ({@link verifyPreparedPiInput}).
 *
 * The compile is PURE in the sense that matters: no home discovery, no
 * settings or resource loading, no session, no tool execution, no credential,
 * no network. The official provider module is loaded with a dynamic import on
 * first use, because this module is reachable from the SDK root through the
 * daemon.
 */

const PREPARED_ENVELOPE_VERSION = 4 as const;

// ---------------------------------------------------------------------------
// Runtime identity
// ---------------------------------------------------------------------------

/**
 * The runtime / compiler identity of the Pi release this SDK pins. The client
 * pin must name the official release whose provenance this build records.
 * The installed closure is not read: npm resolves the indirect Pi packages to
 * the newest compatible release, and a single-file product bundles Pi and has
 * no installed package. Artifact integrity of the direct dependencies is the
 * release identity gate's (`scripts/release/pi-runtime-identity.mjs`).
 */
export function resolvePinnedPiRuntimeIdentity(): InputPreparationRuntimeIdentityV1 {
  const pinned = resolvePiRuntimeIdentity();
  const official = `${OFFICIAL_PI_PROVENANCE.packageName}@${OFFICIAL_PI_PROVENANCE.packageVersion}`;
  if (`${pinned.name}@${pinned.version}` !== official) {
    throw new InputPreparationRuntimeIdentityError(
      `@byok-sdk/worker pins ${pinned.name}@${pinned.version}, but this build prepares input only against ${official}`,
    );
  }
  return Object.freeze({
    ...OFFICIAL_PI_PROVENANCE,
    envelopeFormat: PREPARED_ENVELOPE_FORMAT,
    requestFormat: PREPARED_REQUEST_FORMAT,
    compilerVersion: SUPPORTED_PREPARED_COMPILER_VERSION,
  });
}

// ---------------------------------------------------------------------------
// Compile
// ---------------------------------------------------------------------------

/** The complete Host system message; no Pi renderer or local resources participate. */
export function hostSystemPromptFromSnapshot(prompt: InputPreparationCompiledPromptSnapshotV1): string {
  if (prompt === null || typeof prompt !== 'object' || Object.keys(prompt).length !== 1
    || typeof prompt.systemPrompt !== 'string') {
    throw new InputPreparationCompileError('prompt must contain exactly the Host systemPrompt string', { detail: 'prompt_render_input_unsupported' });
  }
  return prompt.systemPrompt;
}

function validatePreparedModel(model: InputPreparationModelV1): void {
  if (typeof model.provider !== 'string' || model.provider.trim().length === 0) {
    throw new InputPreparationCompileError('provider id must be non-empty', { detail: 'model_provider_invalid' });
  }
  let endpoint: URL;
  try {
    endpoint = new URL(model.baseUrl);
  } catch {
    throw new InputPreparationCompileError('the model endpoint is not a URL', { detail: 'model_endpoint_invalid' });
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !['https:', 'http:'].includes(endpoint.protocol)) {
    throw new InputPreparationCompileError(
      'the model endpoint must be http(s) without credentials, query or fragment',
      { detail: 'model_endpoint_invalid' },
    );
  }
}

function toolManifestFor(
  transcript: PreparedTranscriptV1,
  toolExecutors: Readonly<Record<string, string>>,
): PreparedPiToolManifestV1 {
  const order = transcript.tools.map((tool) => tool.name);
  const declared = Object.keys(toolExecutors);
  if (declared.length !== order.length || declared.some((name) => !order.includes(name))) {
    throw new InputPreparationCompileError('tool executor identities must cover exactly the model-visible tools',
      { detail: 'tool_manifest_mismatch' });
  }
  const executors = order.map((name) => {
    const identity = toolExecutors[name];
    if (typeof identity !== 'string' || identity.trim().length === 0) {
      throw new InputPreparationCompileError(`tool ${JSON.stringify(name)} has no executor identity`,
        { detail: 'tool_manifest_mismatch' });
    }
    return identity;
  });
  return { order, executors, digest: canonicalPreparedDigest({ order, executors }) };
}

function asCompileError(cause: unknown): InputPreparationCompileError {
  if (cause instanceof InputPreparationCompileError) return cause;
  if (cause instanceof PreparedRequestError) {
    return new InputPreparationCompileError(cause.message, { cause, detail: cause.code });
  }
  return new InputPreparationCompileError(
    `the prepared request compiler refused this input: ${cause instanceof Error ? cause.message : String(cause)}`,
    { cause },
  );
}

function jsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Build the compiler bound to one runtime identity. The identity is fixed on
 * the instance; a compile call performs no filesystem work.
 */
export function createPiInputPreparationCompiler(
  runtime: InputPreparationRuntimeIdentityV1,
): InputPreparationCompiler {
  if (runtime === undefined) throw new InputPreparationRuntimeIdentityError('explicit runtime identity required');
  return {
    runtime,
    async compile(request: CompilePreparedInputRequest): Promise<CompiledPreparedInput> {
      // Outside the refusal path on purpose: an official module that cannot be
      // LOADED is a closure fault, not an input this compiler refused.
      try {
        await loadOfficialCompiler();
      } catch (cause) {
        throw new InputPreparationRuntimeIdentityError(
          '@earendil-works/pi-ai/api/openai-completions could not be loaded; no input can be prepared',
          { cause },
        );
      }
      let envelope: PreparedPiInputV1;
      try {
        envelope = await compilePreparedPiInput(request);
      } catch (cause) {
        throw asCompileError(cause);
      }
      return verifyCompiledPreparedInput(envelope, runtime);
    },
  };
}

/** Compile one request into the SDK-owned envelope. Exported for the purity probe and tests. */
export async function compilePreparedPiInput(request: CompilePreparedInputRequest): Promise<PreparedPiInputV1> {
  const snapshot = jsonClone(request.snapshot);
  const systemPrompt = hostSystemPromptFromSnapshot(snapshot.prompt);
  const model = jsonClone(request.model);
  validatePreparedModel(model);
  const transcript: PreparedTranscriptV1 = { systemPrompt, tools: snapshot.tools, messages: snapshot.messages };
  const options: PreparedRequestOptionsV1 = { ...jsonClone(request.options), sessionId: PREPARED_PROVIDER_SESSION_ID };
  const binding: PreparedPiBindingV1 = { ...request.binding };
  const toolManifest = toolManifestFor(transcript, request.toolExecutors);
  const captured = await compilePreparedProviderRequest({
    model: projectPreparedModel(model),
    messages: buildPreparedTranscriptMessages(transcript),
    options,
  });
  const derived = derivePreparedProjection(captured.body);
  const requestData = {
    format: PREPARED_REQUEST_FORMAT as typeof PREPARED_REQUEST_FORMAT,
    compilerVersion: SUPPORTED_PREPARED_COMPILER_VERSION,
    model,
    binding,
    options,
    endpoint: captured.endpoint,
    body: captured.body,
    counterProjection: derived.counterProjection,
    projection: { version: 3 as const, kind: derived.kind, digest: sha256Hex(derived.counterProjection) },
    residual: derived.residual,
  };
  const providerRequest: PreparedPiProviderRequestV1 = { ...requestData, digest: canonicalPreparedDigest(requestData) };
  const data = {
    format: PREPARED_ENVELOPE_FORMAT,
    version: PREPARED_ENVELOPE_VERSION,
    transcript,
    providerRequest,
    toolManifest,
  } as const;
  return deepFreeze({ ...data, digest: canonicalPreparedDigest(data) });
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

/**
 * Turn one envelope into this package's compile output, refusing anything that
 * is not the contract the runtime identity promises. Re-derives nothing about
 * token semantics; recomputes the projection digest over its own bytes.
 */
export function verifyCompiledPreparedInput(
  envelope: PreparedPiInputV1,
  runtime: InputPreparationRuntimeIdentityV1,
): CompiledPreparedInput {
  if (envelope.version !== PREPARED_ENVELOPE_VERSION || envelope.format !== runtime.envelopeFormat || envelope.providerRequest.format !== runtime.requestFormat) {
    throw new InputPreparationCompileError(
      `the compiler produced ${envelope.format}/${envelope.providerRequest.format}, not ${runtime.envelopeFormat}/${runtime.requestFormat}`,
      { detail: 'unsupported_envelope_format' },
    );
  }
  if (envelope.providerRequest.compilerVersion !== runtime.compilerVersion) {
    throw new InputPreparationCompileError(
      `the compiler produced prepared-request compiler version ${String(envelope.providerRequest.compilerVersion)},`
      + ` but this build consumes version ${String(runtime.compilerVersion)} only`,
      { detail: 'unsupported_compiler_version' },
    );
  }
  const projection = envelope.providerRequest.projection;
  if (
    projection === null ||
    typeof projection !== 'object' ||
    projection.version !== 3 ||
    (projection.kind !== 'content_complete' && projection.kind !== 'unknown') ||
    typeof projection.digest !== 'string'
  ) {
    throw new InputPreparationCompileError(
      'the compiler produced a projection outside the supported structural contract',
      { detail: 'unsupported_projection_shape' },
    );
  }
  if (sha256Hex(envelope.providerRequest.counterProjection) !== projection.digest) {
    throw new InputPreparationCompileError(
      'the prepared projection digest does not describe the counted projection bytes it travels with',
      { detail: 'projection_digest_mismatch' },
    );
  }
  if (projection.kind !== 'content_complete' || envelope.providerRequest.counterProjection !== envelope.providerRequest.body
    || !Array.isArray(envelope.providerRequest.residual) || envelope.providerRequest.residual.length !== 0) {
    throw new InputPreparationCompileError('envelope v4 requires P(D)=D and residual=[]', { detail: 'unsupported_projection_shape' });
  }
  const residual: InputPreparationResidualKeyV1[] = [];
  return {
    requestBody: envelope.providerRequest.body,
    counterProjection: envelope.providerRequest.counterProjection,
    requestBytes: Buffer.byteLength(envelope.providerRequest.body, 'utf8'),
    projectionBytes: Buffer.byteLength(envelope.providerRequest.counterProjection, 'utf8'),
    requestDigest: envelope.providerRequest.digest,
    envelopeDigest: envelope.digest,
    toolManifestDigest: envelope.toolManifest.digest,
    projection: { version: 3, kind: projection.kind, digest: projection.digest },
    residual,
    envelope,
  };
}

// ---------------------------------------------------------------------------
// Consume-side verification
// ---------------------------------------------------------------------------

const ENVELOPE_KEYS = ['format', 'version', 'transcript', 'providerRequest', 'toolManifest', 'digest'];
const REQUEST_KEYS = [
  'format', 'compilerVersion', 'model', 'binding', 'options', 'endpoint', 'body',
  'counterProjection', 'projection', 'residual', 'digest',
];
const EXPECTED_KEYS = ['digest', 'model', 'binding', 'toolManifestDigest'];
const SHA256 = /^[0-9a-f]{64}$/u;

function invalid(message: string): never {
  throw new PreparedSessionError('prepared_input_invalid', `Invalid prepared input: ${message}`);
}

function exactKeys(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(`${what} must be an object`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(record, key))) {
    invalid(`${what} has unsupported or missing fields`);
  }
  return record;
}

/**
 * Re-verify an envelope against independently supplied expectations, and
 * re-derive D from its own transcript with the official serializer.
 *
 * Returns a frozen private copy. Every check is a comparison: no replacement
 * D is ever built. The live byte gate remains the final enforcement point.
 */
export async function verifyPreparedPiInput(input: unknown, expectedInput: unknown): Promise<PreparedPiInputV1> {
  const envelope = exactKeys(jsonClone(input), ENVELOPE_KEYS, 'envelope') as unknown as PreparedPiInputV1;
  const expected = exactKeys(jsonClone(expectedInput), EXPECTED_KEYS, 'expectation') as unknown as PreparedPiExpectedV1;
  if (envelope.format !== PREPARED_ENVELOPE_FORMAT || envelope.version !== PREPARED_ENVELOPE_VERSION) {
    invalid('unsupported envelope format or version');
  }
  const request = exactKeys(envelope.providerRequest, REQUEST_KEYS, 'providerRequest') as unknown as PreparedPiProviderRequestV1;
  if (request.format !== PREPARED_REQUEST_FORMAT || request.compilerVersion !== SUPPORTED_PREPARED_COMPILER_VERSION
    || request.projection?.version !== 3) {
    invalid('unsupported provider request format or compiler version');
  }
  for (const digest of [envelope.digest, envelope.toolManifest?.digest, request.digest, expected.digest, expected.toolManifestDigest]) {
    if (typeof digest !== 'string' || !SHA256.test(digest)) invalid('malformed digest');
  }

  const { digest: requestDigest, ...requestData } = request;
  if (canonicalPreparedDigest(requestData) !== requestDigest) {
    throw new PreparedSessionError('prepared_digest_mismatch', 'Prepared provider request digest mismatch');
  }
  const manifest = exactKeys(envelope.toolManifest, ['order', 'executors', 'digest'], 'toolManifest');
  if (canonicalPreparedDigest({ order: manifest.order, executors: manifest.executors }) !== manifest.digest) {
    throw new PreparedSessionError('prepared_digest_mismatch', 'Prepared tool manifest digest mismatch');
  }
  const { digest, ...data } = envelope;
  if (canonicalPreparedDigest(data) !== digest) {
    throw new PreparedSessionError('prepared_digest_mismatch', 'Prepared envelope digest mismatch');
  }
  if (digest !== expected.digest) {
    throw new PreparedSessionError('prepared_expectation_mismatch', 'Prepared envelope digest is not the expected one');
  }
  if (manifest.digest !== expected.toolManifestDigest) {
    throw new PreparedSessionError('prepared_expectation_mismatch', 'Prepared tool manifest digest is not the expected one');
  }
  if (canonicalPreparedValue(request.model) !== canonicalPreparedValue(expected.model)) {
    throw new PreparedSessionError('prepared_expectation_mismatch', 'Prepared model is not the expected model');
  }
  if (canonicalPreparedValue(request.binding) !== canonicalPreparedValue(expected.binding)) {
    throw new PreparedSessionError('prepared_expectation_mismatch', 'Prepared binding is not the expected binding');
  }
  const order = envelope.transcript.tools.map((tool) => tool.name);
  if (canonicalPreparedValue(order) !== canonicalPreparedValue(manifest.order)) {
    throw new PreparedSessionError('prepared_context_drift', 'Prepared tool manifest order is not the transcript tool order');
  }

  // The transcript is the only authoring source: recompiling it with the same
  // model and options must reproduce D and its endpoint exactly.
  let recompiled;
  try {
    recompiled = await compilePreparedProviderRequest({
      model: projectPreparedModel(request.model),
      messages: buildPreparedTranscriptMessages(envelope.transcript),
      options: request.options,
    });
  } catch (cause) {
    throw new PreparedSessionError('prepared_context_drift',
      `Prepared transcript no longer compiles: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (recompiled.body !== request.body || recompiled.endpoint !== request.endpoint) {
    throw new PreparedSessionError('prepared_context_drift', 'Prepared transcript does not compile to the prepared body');
  }
  const derived = derivePreparedProjection(request.body);
  if (derived.counterProjection !== request.counterProjection || derived.kind !== request.projection.kind
    || canonicalPreparedValue(derived.residual) !== canonicalPreparedValue(request.residual)
    || sha256Hex(derived.counterProjection) !== request.projection.digest) {
    throw new PreparedSessionError('prepared_context_drift', 'Prepared projection does not describe the prepared body');
  }
  return deepFreeze(envelope);
}
