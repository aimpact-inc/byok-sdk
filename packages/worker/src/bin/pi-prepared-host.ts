import { parseTerminalProjectionSelection } from '@byok-sdk/runtime/internal';
import type { PreparedAgentMemoryMode, TerminalProjectionSelection } from '@byok-sdk/runtime';
// The level set is Pi's own; this reader restates only the value checks.
import { MODEL_THINKING_LEVELS as THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { AGENT_RESULT_TOOL_NAME } from '@byok-sdk/runtime/internal';
import { PI_PROJECTED_KEY_ENV } from '../adapters/provider-credential-environment.js';
import { extractPiConfigDigest, readPiHostConfig } from '../adapters/pi/runtime-host-binding.js';
import { applyPiHostNetworkDefaults } from './pi-host-network-defaults.js';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import process from 'node:process';
import {
  AgentSessionRuntime,
  getAgentDir,
  ModelRuntime,
  runRpcMode,
  type AgentSessionServices,
} from '@earendil-works/pi-coding-agent';
import { type InputPreparationModelV1 } from '@byok-sdk/runtime';
import { inputPreparationRuntimeIdentityString } from '@byok-sdk/runtime/internal';
import { resolvePinnedPiRuntimeIdentity, verifyPreparedPiInput, type PreparedPiInputV1 } from '../adapters/pi/input-preparation.js';
import {
  canonicalPreparedValue,
  PreparedSessionError,
  preparedSessionErrorCode,
} from '../adapters/pi/prepared-request.js';
import {
  createPreparedGate,
  createPreparedPiSession,
  PREPARED_TRIGGER_TEXT,
  registerPreparedProvider,
  type PreparedGateRefusal,
  type PreparedProviderCredential,
} from '../adapters/pi/prepared-session.js';
import {
  parsePreparedPromptCommand,
  readFirstJsonlFrame,
  type PreparedPromptResponseV1,
  type PreparedRunRefusalFrame,
} from '../adapters/pi/prepared-prompt-frame.js';
import { RPC_MAX_FRAME_BYTES } from '@byok-sdk/runtime/internal';
import {
  McpServerPool,
  parseMcpServerSpec,
  parseTaskScopedMcpConfig,
  type TaskScopedMcpConfig,
} from '../adapters/pi/mcp-server-pool.js';
import {
  assemblePreparedPiToolSurface,
  type PreparedPiServerBinding,
} from '../adapters/pi/prepared-tools.js';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import { type McpStdioServerSpec } from '@byok-sdk/runtime';
import { MCP_OBSERVATION_MAX_STDOUT_BYTES } from '@byok-sdk/runtime/internal';
import { parseToolAuthorizationIpcConfig, type ToolAuthorizationIpcConfig } from '../tool-authorization-ipc.js';
import {
  canonicalPreparedAgentMemoryJson,
  parsePreparedAgentMemoryMode,
  validatePreparedAgentMemoryObservation,
} from '@byok-sdk/runtime/internal';
import { type PreparedAgentMemoryState } from '@byok-sdk/runtime';
import { parsePreparedMemoryState } from '@byok-sdk/runtime/internal';

/**
 * The SDK-owned prepared launch entry for the pi runtime, on official Pi.
 *
 * Official `runRpcMode` has no `prompt_prepared` command, so this process
 * answers it itself and then hands the transport to the SAME official RPC
 * loop the CLI runs, so the adapter above it speaks one RPC protocol:
 *
 * 1. Everything that can fail before input arrives fails first, closed, with a
 *    stable reason on stderr: configuration, runtime identity, tool surface,
 *    provider projection and credential presence. The counted model's provider
 *    is registered with the byte gate as its `streamSimple`.
 * 2. The first stdin frame must be `prompt_prepared`. Its envelope is verified
 *    against the durable expectation and re-compiled from its own transcript
 *    (`verifyPreparedPiInput`); a refusal is answered on that command id.
 * 3. A public `createAgentSession` is built with in-memory session and
 *    settings (both retry layers, compaction and cache warming off), an empty
 *    resource loader carrying the Host system message, the authorized tools,
 *    and one extension whose `context_with_system` projects the Host
 *    transcript. The official RPC loop is started, and once it has bound the
 *    session the trigger prompt runs.
 * 4. The `prompt_prepared` response is written at the byte-gate verdict of
 *    request 1: success means D was verified and is being sent.
 *
 * It compiles nothing new and executes nothing of its own: D was compiled at
 * preparation, and MCP servers are reached through the shared pool both Pi
 * entries use (`../adapters/pi/mcp-server-pool.ts`).
 */

const CONFIG_FORMAT = 'byok.pi.prepared-launch';
const CONFIG_VERSION = 8;
/**
 * Where this process's provider credential comes from, and the ONE switch the
 * rest of this file branches on. Written by the adapter from
 * `adapters/pi/runtime-launch.ts`'s own decision; never inferred here from the
 * presence of an environment variable or a file, because "a key happens to be
 * set" is not a statement about which authority the launch was admitted under.
 */
const CREDENTIAL_SOURCES = ['pi-auth-store', 'keys-profile'] as const;
type CredentialSource = (typeof CREDENTIAL_SOURCES)[number];
const EXIT_CONFIG = 78; // EX_CONFIG

function fail(message: string): never {
  process.stderr.write(`byok-pi-prepared: ${message}\n`);
  process.exit(EXIT_CONFIG);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(`${field} must be a non-empty string`);
  return value;
}

function requireStringRecord(value: unknown, field: string): Readonly<Record<string, string>> {
  if (!isPlainObject(value)) fail(`${field} must be an object`);
  const record: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') fail(`${field}.${key} must be a string`);
    record[key] = entry;
  }
  return Object.freeze(record);
}

/**
 * The two optional model declarations, re-validated here against this reader's
 * own closed shapes.
 *
 * Restated rather than shared with the daemon's reader
 * (`../daemon/control-protocol.ts`) or with `@byok-sdk/protocol`'s zod schema:
 * this process re-validates the record field by field precisely because it may
 * not take another reader's word for a value the native verifier will compare.
 * The three must never DISAGREE about the closed set, which
 * `../__tests__/input-preparation-model-parity.test.ts` pins by feeding one
 * fixture table through all of them.
 */
const COMPAT_FLAGS = [
  'supportsStore',
  'supportsDeveloperRole',
  'supportsReasoningEffort',
  'supportsUsageInStreaming',
  'zaiToolStream',
] as const;
const MAX_TOKENS_FIELDS = ['max_completion_tokens', 'max_tokens'] as const;
const THINKING_FORMATS = [
  'openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai', 'qwen',
  'chat-template', 'qwen-chat-template', 'string-thinking', 'ant-ling',
] as const;

/** One provider-side effort token: bounded, portable, non-empty. */
function isThinkingEffort(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && /^[a-zA-Z0-9_-]+$/u.test(value);
}

/**
 * Exactly the seven declared levels, each an effort token or `null`. A missing
 * level is refused rather than read as unsupported.
 */
function parseThinkingLevelMap(value: unknown): InputPreparationModelV1['thinkingLevelMap'] {
  if (!isPlainObject(value)) return undefined;
  if (Object.keys(value).some((key) => !(THINKING_LEVELS as readonly string[]).includes(key))) return undefined;
  for (const level of THINKING_LEVELS) {
    if (!Object.hasOwn(value, level)) return undefined;
    const entry = value[level];
    if (entry !== null && !isThinkingEffort(entry)) return undefined;
  }
  const map = value as Record<(typeof THINKING_LEVELS)[number], string | null>;
  return {
    off: map.off,
    minimal: map.minimal,
    low: map.low,
    medium: map.medium,
    high: map.high,
    xhigh: map.xhigh,
    max: map.max,
  };
}

/** The declared compatibility flags: every member optional, no member invented. */
function parseModelCompat(value: unknown): InputPreparationModelV1['compat'] {
  if (!isPlainObject(value)) return undefined;
  const admitted: readonly string[] = [...COMPAT_FLAGS, 'maxTokensField', 'thinkingFormat'];
  if (Object.keys(value).some((key) => !admitted.includes(key))) return undefined;
  const parsed: Record<string, unknown> = {};
  for (const flag of COMPAT_FLAGS) {
    if (!Object.hasOwn(value, flag)) continue;
    if (typeof value[flag] !== 'boolean') return undefined;
    parsed[flag] = value[flag];
  }
  if (Object.hasOwn(value, 'maxTokensField')) {
    if (!(MAX_TOKENS_FIELDS as readonly unknown[]).includes(value['maxTokensField'])) return undefined;
    parsed['maxTokensField'] = value['maxTokensField'];
  }
  if (Object.hasOwn(value, 'thinkingFormat')) {
    if (!(THINKING_FORMATS as readonly unknown[]).includes(value['thinkingFormat'])) return undefined;
    parsed['thinkingFormat'] = value['thinkingFormat'];
  }
  return parsed as InputPreparationModelV1['compat'];
}

/**
 * The exact model identity the durable record pinned, re-validated field by field.
 *
 * Exported for the parser-parity test alone: it is one of three INDEPENDENT
 * readers of the same model, and a parity table that could not reach this one
 * would pin only the other two.
 */
export function parsePreparedExpectedModel(value: unknown): InputPreparationModelV1 {
  if (!isPlainObject(value)) fail('expected.model must be an object');
  if (value.api !== 'openai-completions') fail('expected.model.api must be "openai-completions"');
  if (typeof value.reasoning !== 'boolean') fail('expected.model.reasoning must be a boolean');
  if (!Array.isArray(value.input) || value.input.some((entry) => entry !== 'text' && entry !== 'image')) {
    fail('expected.model.input must be an array of "text" | "image"');
  }
  if (!isPlainObject(value.cost)) fail('expected.model.cost must be an object');
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    if (typeof value.cost[key] !== 'number') fail(`expected.model.cost.${key} must be a number`);
  }
  for (const key of ['contextWindow', 'maxTokens']) {
    if (typeof value[key] !== 'number') fail(`expected.model.${key} must be a number`);
  }
  // The two declarations the launched model entry may carry, re-validated here
  // against the SAME closed shapes the daemon's parser applies — a key this
  // reader dropped would hand the native session an expected model that no
  // longer equals the session model, which is `prepared_model_drift`.
  let thinkingLevelMap: InputPreparationModelV1['thinkingLevelMap'];
  if (value.thinkingLevelMap !== undefined) {
    thinkingLevelMap = parseThinkingLevelMap(value.thinkingLevelMap);
    if (thinkingLevelMap === undefined) fail('expected.model.thinkingLevelMap must map exactly the seven declared levels to an effort token or null');
  }
  let compat: InputPreparationModelV1['compat'];
  if (value.compat !== undefined) {
    compat = parseModelCompat(value.compat);
    if (compat === undefined) fail('expected.model.compat declares an unknown key or an unsupported value');
  }
  return Object.freeze({
    id: requireString(value.id, 'expected.model.id'),
    name: requireString(value.name, 'expected.model.name'),
    api: 'openai-completions',
    provider: requireString(value.provider, 'expected.model.provider'),
    baseUrl: requireString(value.baseUrl, 'expected.model.baseUrl'),
    reasoning: value.reasoning,
    input: Object.freeze([...(value.input as ('text' | 'image')[])]),
    cost: Object.freeze({
      input: value.cost.input as number,
      output: value.cost.output as number,
      cacheRead: value.cost.cacheRead as number,
      cacheWrite: value.cost.cacheWrite as number,
    }),
    contextWindow: value.contextWindow as number,
    maxTokens: value.maxTokens as number,
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap: Object.freeze(thinkingLevelMap) }),
    ...(compat === undefined ? {} : { compat: Object.freeze(compat) }),
  });
}

// ---------------------------------------------------------------------------
// The BYOK consent gate
// ---------------------------------------------------------------------------

/** The reference the projection uses to name the env var the keys launcher delivers the device secret under. */
const PREPARED_PROVIDER_KEY_REFERENCE = `$${PI_PROJECTED_KEY_ENV}`;

/**
 * Every model field the consent gate compares between the durable record and
 * the launcher-minted projection, in one list.
 *
 * `baseUrl` and `api` are declared on the PROVIDER in the projection and on the
 * MODEL in the record; `provider` is the projection's own provider id. The
 * other eight are model-entry fields compared verbatim.
 *
 * Why a single exported constant: every one of these decides either the bytes
 * of D or where those bytes are sent, so a body-affecting field added to
 * `InputPreparationModelV1` (or to the device's `PiModelConfigSchema`) that
 * escaped this list would be a field the device could declare one way and the
 * Host another, with the secret already in this process.
 * `../__tests__/prepared-provider-consent.test.ts` fails on any wire field that
 * is in neither this list nor {@link PREPARED_PROJECTION_EXCLUDED_MODEL_FIELDS}.
 */
export const PREPARED_PROJECTION_COMPARED_MODEL_FIELDS = Object.freeze([
  'api', 'baseUrl', 'compat', 'contextWindow', 'id', 'input', 'maxTokens', 'name',
  'provider', 'reasoning', 'thinkingLevelMap',
] as const);

/**
 * The wire model fields deliberately NOT compared, each with its reason.
 *
 * - `cost` — accounting metadata the Host states for its own counting. The
 *   device profile does not declare it, `buildPiProviderProjection` never emits
 *   it, and the native compiler never puts it in D. Comparing it would refuse
 *   every real launch over a field the projection cannot carry.
 */
export const PREPARED_PROJECTION_EXCLUDED_MODEL_FIELDS = Object.freeze(['cost'] as const);

/**
 * The compared fields that live on the projection's MODEL ENTRY, derived from
 * the list above rather than restated.
 *
 * `api` and `baseUrl` are declared on the PROVIDER in the projection and
 * `provider` is the provider id itself, so those three are compared by their
 * own dedicated checks (which can say which one differed); everything else in
 * {@link PREPARED_PROJECTION_COMPARED_MODEL_FIELDS} is a model-entry field. This
 * list is both the admitted key set of the projected entry and the exact set of
 * keys the equality below compares, so a field added to the constant cannot
 * silently escape the comparison and a field outside it cannot silently enter.
 */
const PREPARED_PROJECTION_COMPARED_ENTRY_FIELDS: readonly string[] = Object.freeze(
  PREPARED_PROJECTION_COMPARED_MODEL_FIELDS
    .filter((field) => field !== 'api' && field !== 'baseUrl' && field !== 'provider'),
);

/**
 * The two provider-registration failure sites, each a FIXED literal.
 *
 * `registerProvider` and `getAuth` are the two calls on this path that touch
 * the resolved device credential, and the runtime composes its own error strings
 * from caller-supplied provider and model values — so a foreign exception
 * message is the one value here that could carry, or be derived from, the
 * secret. Nothing about the caught error reaches the refusal: the site is named
 * by a token this file chose, exactly as every other refusal in this file is a
 * fixed literal. `../__tests__/prepared-provider-consent.test.ts` forces a real
 * runtime exception whose message carries a synthetic secret and pins that neither
 * the secret nor the message appears in what this process would write.
 */
const PREPARED_PROVIDER_REGISTRATION_DETAIL = Object.freeze({
  register: 'provider registration threw',
  resolve: 'the registered provider did not resolve a credential for the counted model',
});

export type PreparedProviderRegistrationSite = keyof typeof PREPARED_PROVIDER_REGISTRATION_DETAIL;

/** The whole refusal text for a registration failure site, and the only source of it. */
export function preparedProviderRegistrationRefusal(site: PreparedProviderRegistrationSite): string {
  return `prepared_provider_registration_failed: ${PREPARED_PROVIDER_REGISTRATION_DETAIL[site]}`;
}

/** Key-sorted, absence-preserving canonical form. An absent key and a present `undefined` differ. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The one provider the launcher projected, as this process will register it. */
interface PreparedProviderRegistration {
  readonly providerId: string;
  readonly config: {
    readonly baseUrl: string;
    readonly api: 'openai-completions';
    readonly apiKey: string;
    readonly authHeader?: true;
    readonly models: readonly Record<string, unknown>[];
  };
}

/**
 * Read the launcher-minted `models.json` and refuse unless it declares exactly
 * the provider and model the durable record pinned.
 *
 * This is the SDK's endpoint/declaration binding, and it is the reason a device
 * secret may be wired into this process at all. The prepared request is sent to
 * the RECORD's `model.baseUrl`, which the Host decided, and the native
 * `prepared_endpoint_mismatch` check compares the record's model with itself —
 * so without this gate a Host-chosen URL would receive a device secret. The
 * profile the device configured is the only authority on where its own
 * credential may go, and the launcher-minted projection is that profile,
 * written by the process that read the KeyStore, into a directory only it
 * and this child can see.
 *
 * Fail closed in every direction: a missing or unreadable projection, an
 * unknown key, two providers, two model entries, or one field that differs. The
 * reader is closed and restated here rather than shared, for the same reason
 * {@link parsePreparedExpectedModel} is: this process may not take another
 * reader's word for a value that decides where a secret is sent.
 */
function admitPreparedProviderProjection(
  modelsPath: string,
  model: InputPreparationModelV1,
): PreparedProviderRegistration {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(modelsPath, 'utf8')) as unknown;
  } catch (cause) {
    fail(`prepared_provider_projection_missing: ${modelsPath} could not be read as JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const refuse = (detail: string): never => fail(`prepared_provider_projection_mismatch: ${detail}`);

  if (!isPlainObject(parsed) || Object.keys(parsed).length !== 1 || !isPlainObject(parsed.providers)) {
    refuse('the launcher projection must declare exactly one "providers" object');
  }
  const providers = (parsed as { providers: Record<string, unknown> }).providers;
  const providerIds = Object.keys(providers);
  if (providerIds.length !== 1) refuse(`the launcher projection declares ${providerIds.length} providers; exactly one is admitted`);
  const providerId = providerIds[0]!;
  if (providerId !== model.provider) {
    refuse('the launcher projection declares a provider the counted request was not compiled for');
  }
  const provider = providers[providerId];
  if (!isPlainObject(provider)) refuse('the projected provider must be an object');
  const providerKeys = Object.keys(provider as Record<string, unknown>).sort();
  const admittedProviderKeys = ['api', 'apiKey', 'authHeader', 'baseUrl', 'models'];
  if (providerKeys.some((key) => !admittedProviderKeys.includes(key))) {
    refuse('the projected provider declares an unknown key');
  }
  const entry = provider as Record<string, unknown>;
  // Never the literal secret, and never a reference to some OTHER name: the
  // launcher delivers the device credential under exactly one environment
  // variable, and a projection naming anything else would either resolve to a
  // value this process cannot account for or be a secret written to disk.
  if (entry.apiKey !== PREPARED_PROVIDER_KEY_REFERENCE) {
    refuse('the projected provider must reference the launcher-delivered credential and nothing else');
  }
  if (entry.authHeader !== undefined && entry.authHeader !== true) refuse('the projected provider declares an unsupported authHeader');
  if (entry.baseUrl !== model.baseUrl) refuse('the projected provider endpoint differs from the counted model endpoint');
  if (entry.api !== model.api) refuse('the projected provider API differs from the counted model API');
  if (!Array.isArray(entry.models) || entry.models.length !== 1) {
    refuse('the projected provider must declare exactly one model entry');
  }
  const projected = (entry.models as unknown[])[0];
  if (!isPlainObject(projected)) refuse('the projected model entry must be an object');
  const projectedEntry = projected as Record<string, unknown>;

  if (Object.keys(projectedEntry).some((key) => !PREPARED_PROJECTION_COMPARED_ENTRY_FIELDS.includes(key))) {
    refuse('the projected model entry declares an unknown key');
  }
  // Re-validated against this file's own closed shapes before being compared:
  // an entry whose `compat` carried an unknown key would otherwise compare
  // equal to nothing and be reported as a plain difference.
  let projectedThinkingLevelMap: InputPreparationModelV1['thinkingLevelMap'];
  if (projectedEntry.thinkingLevelMap !== undefined) {
    projectedThinkingLevelMap = parseThinkingLevelMap(projectedEntry.thinkingLevelMap);
    if (projectedThinkingLevelMap === undefined) refuse('the projected model entry declares an invalid thinkingLevelMap');
  }
  let projectedCompat: InputPreparationModelV1['compat'];
  if (projectedEntry.compat !== undefined) {
    projectedCompat = parseModelCompat(projectedEntry.compat);
    if (projectedCompat === undefined) refuse('the projected model entry declares an invalid compat');
  }
  // Both sides are projected THROUGH the compared-field list, so the equality
  // below is the list: a name added to the constant is compared from that
  // moment, and a field outside it is compared by nobody.
  const normalizedProjected: Record<string, unknown> = {
    ...projectedEntry,
    ...(projectedThinkingLevelMap === undefined ? {} : { thinkingLevelMap: projectedThinkingLevelMap }),
    ...(projectedCompat === undefined ? {} : { compat: projectedCompat }),
  };
  const countedModel = model as unknown as Record<string, unknown>;
  const comparable: Record<string, unknown> = {};
  const counted: Record<string, unknown> = {};
  for (const field of PREPARED_PROJECTION_COMPARED_ENTRY_FIELDS) {
    if (normalizedProjected[field] !== undefined) comparable[field] = normalizedProjected[field];
    if (countedModel[field] !== undefined) counted[field] = countedModel[field];
  }
  if (canonicalJson(comparable) !== canonicalJson(counted)) {
    refuse('the projected model entry differs from the counted model');
  }
  return Object.freeze({
    providerId,
    config: Object.freeze({
      baseUrl: entry.baseUrl as string,
      api: 'openai-completions' as const,
      // The REFERENCE, never the value. The runtime resolves `$NAME` from this
      // process's environment at request time, and a literal here would put
      // the device secret into an object the session can serialize.
      apiKey: PREPARED_PROVIDER_KEY_REFERENCE,
      ...(entry.authHeader === true ? { authHeader: true as const } : {}),
      models: Object.freeze([Object.freeze({ ...projectedEntry })]),
    }),
  });
}

/** What the pi adapter writes for exactly one prepared operation. */
interface PreparedLaunchConfig {
  readonly terminalProjection?: TerminalProjectionSelection;
  readonly resultCall: McpStdioServerSpec | null;
  readonly credentialSource: CredentialSource;
  readonly cwd: string;
  readonly model: InputPreparationModelV1;
  readonly toolBindingDigest: string;
  readonly observationDigest: string;
  readonly toolsetDefinitionRevisions: Readonly<Record<string, string>>;
  readonly agentMemory: PreparedAgentMemoryMode;
  readonly memory: PreparedAgentMemoryState | null;
  /** Private execution helper configuration, kept outside the Host MCP map. */
  readonly memoryCall: McpStdioServerSpec | null;
  readonly mcp: TaskScopedMcpConfig;
  /** The task's loopback `auto` gate; null when the task is not gated. */
  readonly toolAuthorization: ToolAuthorizationIpcConfig | null;
}

function loadConfig(configPath: string, digest: string): PreparedLaunchConfig {
  let parsed: unknown;
  try {
    parsed = readPiHostConfig(configPath, digest);
  } catch (cause) {
    fail(`${configPath} could not be read as JSON: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (!isPlainObject(parsed)) fail('the prepared launch configuration must be an object');
  const keys = ['format','version','credentialSource','cwd','expected','toolBindingDigest','observationDigest','toolsetDefinitionRevisions','agentMemory','memory','memoryCall','terminalProjection','resultCall','mcp','toolAuthorization'];
  if (Object.keys(parsed).length !== keys.length || !keys.every(key => Object.hasOwn(parsed, key))) fail('prepared config has missing or unknown keys');
  if (parsed.format !== CONFIG_FORMAT) fail(`the prepared launch configuration must declare format ${CONFIG_FORMAT}`);
  if (parsed.version !== CONFIG_VERSION) fail(`the prepared launch configuration must declare version ${CONFIG_VERSION}`);

  if (!isPlainObject(parsed.expected)) fail('expected must be an object');

  const credentialSource = parsed.credentialSource;
  if (typeof credentialSource !== 'string' || !(CREDENTIAL_SOURCES as readonly string[]).includes(credentialSource)) {
    fail(`credentialSource must be one of [${CREDENTIAL_SOURCES.join(', ')}]`);
  }

  const cwd = requireString(parsed.cwd, 'cwd');
  if (!isAbsolute(cwd)) fail('cwd must be an absolute path');

  const mcp = parseTaskScopedMcpConfig(parsed.mcp, fail);
  let memoryMode: PreparedAgentMemoryMode;
  try {
    memoryMode = parsePreparedAgentMemoryMode(parsed.agentMemory);
  } catch (error) {
    fail('agentMemory is invalid: ' + (error instanceof Error ? error.message : String(error)));
  }
  let memory: PreparedAgentMemoryState | null;
  try {
    memory = parsePreparedMemoryState(parsed.memory);
  } catch (error) {
    fail('memory is invalid: ' + (error instanceof Error ? error.message : String(error)));
  }
  let memoryCall: McpStdioServerSpec | null;
  if (parsed.memoryCall === null) {
    memoryCall = null;
  } else {
    if (!isPlainObject(parsed.memoryCall)
      || Object.keys(parsed.memoryCall).some((key) => key !== 'command' && key !== 'args' && key !== 'env')) {
      fail('memoryCall must be null or an exact MCP server specification');
    }
    const parsedMemoryCall = parseMcpServerSpec('memoryCall', parsed.memoryCall, fail);
    if ('url' in parsedMemoryCall) fail('memoryCall must be a stdio MCP server specification');
    memoryCall = parsedMemoryCall;
  }
  if (memoryMode === 'none' ? memory !== null || memoryCall !== null : memory === null || memoryCall === null) {
    fail('agentMemory does not agree with its sealed memory state and private execution helper');
  }

  const terminalProjection = parsed.terminalProjection === null ? undefined : parseTerminalProjectionSelection(parsed.terminalProjection);
  let resultCall: McpStdioServerSpec | null = null;
  if (parsed.resultCall !== null) {
    const parsedResultCall = parseMcpServerSpec('resultCall', parsed.resultCall, fail);
    if ('url' in parsedResultCall) fail('resultCall must be a stdio MCP server specification');
    resultCall = parsedResultCall;
  }
  if (terminalProjection?.mode === 'result-document' ? resultCall === null : resultCall !== null) {
    fail('result helper does not agree with the frozen result selection');
  }
  let toolAuthorization: ToolAuthorizationIpcConfig | null;
  try {
    toolAuthorization = parsed.toolAuthorization === null ? null : parseToolAuthorizationIpcConfig(parsed.toolAuthorization);
  } catch (error) {
    fail('toolAuthorization is invalid: ' + (error instanceof Error ? error.message : String(error)));
  }
  return Object.freeze({
    ...(terminalProjection === undefined ? {} : { terminalProjection }),
    resultCall,
    toolAuthorization,
    credentialSource: credentialSource as CredentialSource,
    cwd,
    model: parsePreparedExpectedModel(parsed.expected.model),
    toolBindingDigest: requireString(parsed.toolBindingDigest, 'toolBindingDigest'),
    observationDigest: requireString(parsed.observationDigest, 'observationDigest'),
    toolsetDefinitionRevisions: requireStringRecord(parsed.toolsetDefinitionRevisions, 'toolsetDefinitionRevisions'),
    agentMemory: memoryMode,
    memory,
    memoryCall,
    mcp,
  });
}

interface PreparedHelperCall {
  call(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): ReturnType<McpStdioClient['callTool']>;
  close(): Promise<void>;
}

/**
 * Handshake the task-bound execution helper before model setup. The helper
 * descriptor must equal the prepared task-free descriptor exactly. It is not
 * added to the Host MCP pool or its observation map.
 */
export async function openPreparedMemoryCall(config: Pick<PreparedLaunchConfig, 'agentMemory' | 'memory' | 'memoryCall' | 'mcp' | 'cwd'>): Promise<PreparedHelperCall | undefined> {
  if (config.agentMemory === 'none') return undefined;
  const memory = config.memory;
  const server = config.memoryCall;
  if (memory === null || server === null) fail('selected Agent memory has no execution helper');
  const client = new McpStdioClient(server, {
    label: 'prepared Agent memory helper',
    env: config.mcp.mcpEnv,
    cwd: config.cwd,
    maxStdoutBytes: MCP_OBSERVATION_MAX_STDOUT_BYTES,
    timeoutMs: 10_000,
  });
  try {
    await client.connect();
    const observed = validatePreparedAgentMemoryObservation({
      serverInfo: client.serverInfo(),
      protocolVersion: client.protocolVersion(),
      tools: await client.listTools(),
    });
    if (canonicalPreparedAgentMemoryJson(observed) !== canonicalPreparedAgentMemoryJson(memory.observation)) {
      throw new Error('prepared Agent memory execution helper descriptor differs from the sealed descriptor');
    }
  } catch (error) {
    await client.close();
    throw error;
  }
  return Object.freeze({
    call: (
      toolName: string,
      args: Readonly<Record<string, unknown>>,
      signal?: AbortSignal,
    ) => client.callTool(toolName, args, signal === undefined ? undefined : { signal }),
    close: () => client.close(),
  });
}

async function openPreparedResultCall(config: PreparedLaunchConfig): Promise<PreparedHelperCall | undefined> {
  if (config.terminalProjection?.mode !== 'result-document') return undefined;
  if (config.resultCall === null) fail('selected result document has no execution helper');
  const client = new McpStdioClient(config.resultCall, {
    label: 'prepared result helper', env: config.mcp.mcpEnv, cwd: config.cwd,
    maxStdoutBytes: MCP_OBSERVATION_MAX_STDOUT_BYTES, timeoutMs: 10_000,
  });
  try {
    await client.connect();
    const tools = await client.listTools();
    if (tools.length !== 1 || tools[0]!.name !== AGENT_RESULT_TOOL_NAME
      || canonicalPreparedValue(tools[0]!.inputSchema) !== canonicalPreparedValue(config.terminalProjection.schema)) {
      throw new Error('prepared result helper differs from the frozen result schema');
    }
  } catch (error) { await client.close(); throw error; }
  return Object.freeze({
    call: (toolName: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal) => client.callTool(toolName, args, signal === undefined ? undefined : { signal }),
    close: () => client.close(),
  });
}

async function closePreparedMcpResources(pool: McpServerPool, memoryCall: PreparedHelperCall | undefined, resultCall: PreparedHelperCall | undefined): Promise<void> {
  await Promise.all([pool.close(), memoryCall?.close(), resultCall?.close()]);
}

/**
 * The projected servers, in the canonical order the preparation digested them
 * in: by server name, byte-wise.
 *
 * Derived from the pool's own configuration rather than carried as a second
 * list. The binding digest commits to `(serverName, toolsetId, command, args)`,
 * and every one of those already travels in the task-scoped MCP configuration —
 * a separate copy could disagree with the servers this process actually starts.
 * The digest covers the configured argv. The frozen taskContext declaration
 * identifies exactly the servers whose last argument the daemon added.
 */
export function projectedServerBindings(mcp: TaskScopedMcpConfig): readonly PreparedPiServerBinding[] {
  return Object.freeze(Object.keys(mcp.observation)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .map((serverName) => {
      const server = mcp.mcpServers[serverName]!;
      if ('url' in server) fail(`prepared MCP server ${JSON.stringify(serverName)} must be a stdio server`);
      const args = server.args ?? [];
      return Object.freeze({
        serverName,
        toolsetId: mcp.observation[serverName]!.toolsetId,
        command: server.command,
        args: server.taskContext === true ? Object.freeze(args.slice(0, -1)) : args,
      });
    }));
}

function parseArgs(argv: readonly string[]): string {
  if (argv.length !== 2 || argv[0] !== '--config') fail('usage: byok-pi-prepared --config <path>');
  const configPath = argv[1]!;
  if (!isAbsolute(configPath)) fail('--config must be an absolute path');
  return configPath;
}

export async function runPiPreparedHost(argv: readonly string[]): Promise<void> {
  applyPiHostNetworkDefaults();
  const owned = extractPiConfigDigest(argv, fail);
  const config = loadConfig(parseArgs(owned.args), owned.digest);

  // Derived from the SDK's Pi pin, never from the configuration: a runtime
  // identity a caller could state is a fingerprint input a caller could choose.
  let runtimeIdentity: string;
  try {
    runtimeIdentity = inputPreparationRuntimeIdentityString(resolvePinnedPiRuntimeIdentity());
  } catch (cause) {
    fail(`the pinned pi runtime identity could not be resolved: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  const pool = new McpServerPool(config.mcp, fail);
  let memoryCall: PreparedHelperCall | undefined;
  let resultCall: PreparedHelperCall | undefined;
  try {
    // This opens the execution helper and checks its raw
    // initialize/tools/list answer before a provider or model is constructed.
    memoryCall = await openPreparedMemoryCall(config);
    resultCall = await openPreparedResultCall(config);
  } catch (cause) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    fail('prepared SDK helper could not be verified: ' + (cause instanceof Error ? cause.message : String(cause)));
  }
  try {
  const surface = await assemblePreparedPiToolSurface({
    agentMemory: config.agentMemory,
    memory: config.memory,
    terminalProjection: config.terminalProjection,
    ...(resultCall === undefined ? {} : { resultCall }),
    observation: config.mcp.observation,
    toolsetDefinitionRevisions: config.toolsetDefinitionRevisions,
    servers: projectedServerBindings(config.mcp),
    runtimeIdentity,
    expectedToolBindingDigest: config.toolBindingDigest,
    expectedObservationDigest: config.observationDigest,
    host: pool,
    ...(memoryCall === undefined ? {} : { memoryCall }),
  });
  if (!surface.ok) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    fail(`${surface.code}: ${surface.message}`);
  }

  // pi's OWN resolution of where its per-user state lives, run in THIS process
  // where HOME is the task's.
  const agentDir = getAgentDir();

  // The BYOK branch, and the ONLY branch: under `keys-profile` this process's
  // agent directory IS the fresh per-launch projection directory the client
  // minted and the launcher wrote into, so the device's own Pi auth store is
  // structurally out of reach. Under `pi-auth-store` the runtime's own auth
  // store for the counted provider is the credential.
  let credential: PreparedProviderCredential = {};
  if (config.credentialSource === 'keys-profile') {
    const projection = admitPreparedProviderProjection(join(agentDir, 'models.json'), config.model);
    credential = {
      apiKey: projection.config.apiKey,
      ...(projection.config.authHeader === true ? { authHeader: true as const } : {}),
    };
    // Presence only. The value is never read into a message, a log line, a
    // configuration file or an argument — the runtime resolves the `$`
    // reference from this environment when it builds the request.
    const delivered = process.env[PI_PROJECTED_KEY_ENV];
    if (typeof delivered !== 'string' || delivered.length === 0) {
      fail(`prepared_provider_credential_unavailable: the credential-custody launcher delivered no ${PI_PROJECTED_KEY_ENV}`);
    }
  }

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    // No catalog file and no catalog refresh: the model this session sends with
    // is the one the record pinned, registered below. A network refresh here
    // would be an unrelated egress on a path whose whole point is that the
    // request was already decided.
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  // The counted model's provider, registered in memory with the byte gate as
  // its `streamSimple`. The gate is armed only once a verified envelope exists.
  const writeRaw = process.stdout.write.bind(process.stdout);
  const gate = createPreparedGate({ onRefusal: (refusal) => {
    // Request 1 has its correlated command response. Later refusals are
    // terminal runtime authority, never a second response to that command.
    if (refusal.sequence < 2) return;
    const frame: PreparedRunRefusalFrame = {
      type: 'prepared_run_refused', code: refusal.code, sequence: refusal.sequence,
    };
    writeRaw(`${JSON.stringify(frame)}\n`);
  } });
  let model;
  try {
    model = registerPreparedProvider(modelRuntime, config.model, credential, gate);
  } catch (cause) {
    // A typed refusal carries a fixed literal. Anything else is unnamed and
    // unread: see `preparedProviderRegistrationRefusal`.
    if (cause instanceof PreparedSessionError) fail(`${cause.code}: ${cause.message}`);
    fail(preparedProviderRegistrationRefusal('register'));
  }
  if (config.credentialSource === 'keys-profile') {
    // The registration is only useful if it makes the COUNTED model
    // resolvable; otherwise the refusal would surface as "no API key found"
    // after a session existed.
    let resolved: unknown;
    try {
      resolved = await modelRuntime.getAuth(model);
    } catch {
      fail(preparedProviderRegistrationRefusal('resolve'));
    }
    if (resolved === undefined) fail(preparedProviderRegistrationRefusal('resolve'));
  }

  // --- the one prepared command --------------------------------------------
  // Captured BEFORE the official loop takes stdout over; each response is one
  // whole LF-terminated line, so it never interleaves inside another frame.
  const writeResponse = (response: PreparedPromptResponseV1, then?: () => void): void => {
    writeRaw(`${JSON.stringify(response)}\n`, () => then?.());
  };
  const refuseCommand = (id: string | undefined, code: string, error: string): never => {
    writeResponse({ id, type: 'response', command: 'prompt_prepared', success: false, error, code }, () => {
      process.exit(EXIT_CONFIG);
    });
    // Never returns: the process exits once the refusal is flushed.
    return new Promise<never>(() => {}) as never;
  };

  let line: string;
  try {
    line = await readFirstJsonlFrame(process.stdin, RPC_MAX_FRAME_BYTES);
  } catch (cause) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    fail(`prepared_input_invalid: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const command = parsePreparedPromptCommand(line);
  if ('error' in command) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    return refuseCommand(command.id, 'prepared_input_invalid', command.error);
  }
  let envelope: PreparedPiInputV1;
  try {
    // The command's expectation and this process's configuration both come
    // from the same durable record; the model must be the one registered.
    const expectedModel = (command.expected as { model?: unknown }).model;
    if (canonicalPreparedValue(expectedModel) !== canonicalPreparedValue(config.model)) {
      throw new PreparedSessionError('prepared_expectation_mismatch', 'The prepared expectation names a model this launch was not configured for.');
    }
    envelope = await verifyPreparedPiInput(command.input, command.expected);
  } catch (cause) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    return refuseCommand(command.id, preparedSessionErrorCode(cause), cause instanceof Error ? cause.message : String(cause));
  }

  let answered = false;
  const answer = (refusal: PreparedGateRefusal | { code: string; message: string } | undefined, sessionId: string): void => {
    if (answered) return;
    answered = true;
    writeResponse(refusal === undefined
      ? { id: command.id, type: 'response', command: 'prompt_prepared', success: true,
          data: { sessionId, preparedDigest: envelope.digest } }
      : { id: command.id, type: 'response', command: 'prompt_prepared', success: false,
          error: refusal.message, code: refusal.code });
  };
  let sessionIdForVerdict = '';
  gate.arm(envelope, (refusal) => answer(refusal, sessionIdForVerdict));

  let startRun: () => void = () => {};
  let handle;
  try {
    handle = await createPreparedPiSession({
      envelope,
      gate,
      model,
      cwd: config.cwd,
      agentDir,
      modelRuntime,
      tools: surface.tools.map((entry) => ({ name: entry.name, identity: entry.identity, tool: entry.tool as never })),
      ...(config.toolAuthorization === null ? {} : { toolAuthorization: config.toolAuthorization }),
      // `session_start` fires inside the official loop's bind; its subscription
      // to session events is installed in the same microtask chain, so the run
      // starts on the next macrotask with every event already forwarded.
      onSessionStart: () => {
        setImmediate(() => startRun());
      },
    });
  } catch (cause) {
    await closePreparedMcpResources(pool, memoryCall, resultCall);
    return refuseCommand(command.id, preparedSessionErrorCode(cause), cause instanceof Error ? cause.message : String(cause));
  }
  const { session } = handle;
  sessionIdForVerdict = session.sessionId;

  let started = false;
  startRun = () => {
    if (started) return;
    started = true;
    // The official loop's reader is attached by now; the first-frame reader
    // left stdin paused so nothing the adapter writes next can be lost.
    process.stdin.resume();
    void session.prompt(PREPARED_TRIGGER_TEXT)
      .then(() => {
        // The run ended without request 1 reaching the gate — an abort, or a
        // failure in auth or transport setup. D was never sent.
        answer({ code: 'prepared_failed', message: 'The prepared run settled before its first provider request reached the byte gate.' }, session.sessionId);
      })
      .catch((cause: unknown) => {
        answer({ code: preparedSessionErrorCode(cause), message: cause instanceof Error ? cause.message : String(cause) }, session.sessionId);
      });
  };

  // No session-shutdown hook is registered for the pool: `runRpcMode` never
  // returns, and the adapter that spawned this process owns its whole tree
  // (`../adapters/pi/rpc-client.ts`'s `adoptOwnedProcessTree`), so the server
  // children are reaped with it.

  const services: AgentSessionServices = {
    cwd: config.cwd,
    agentDir,
    modelRuntime,
    settingsManager: handle.settingsManager,
    resourceLoader: handle.resourceLoader,
    diagnostics: [],
  };
  // The runtime host `runRpcMode` drives. Its session-replacement factory
  // refuses: a prepared session must never be replaced, because the
  // replacement would carry no byte gate and would silently become an
  // ordinary session on the same transport.
  const runtime = new AgentSessionRuntime(
    session,
    services,
    async () => {
      throw new Error('a prepared pi session is never replaced; start a new prepared operation instead');
    },
  );

  await runRpcMode(runtime);
  } finally {
    // The process normally owns this tree for its lifetime, but every
    // pre-model refusal and any unexpected runRpcMode return/rejection must
    // still release both independently opened MCP resources.
    await closePreparedMcpResources(pool, memoryCall, resultCall);
  }
}
