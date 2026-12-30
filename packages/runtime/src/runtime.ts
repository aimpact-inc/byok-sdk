/**
 * Contract between the device and a coding-agent runtime, aligned with
 * `byok-rust` `crates/byok-runtime/src/lib.rs` (63597647) for `#3610`.
 *
 * `Session` and `ToolCall` carry their exact Rust names here; the package root
 * barrel skips re-exporting those two names until the legacy colliding types
 * are deleted in the final `#3610` cutover.
 */
import { isAbsolute } from 'node:path';
import type {
  RuntimeAdapterPrepareInput,
  RuntimeAdapterPrepareResult,
} from './types.js';

/** What {@link OpenError} names in `missing` when a runtime requires {@link Launch.withoutAsking}. */
export const WITHOUT_ASKING = 'without_asking' as const;

/** Maximum byte length of {@link ToolText} `whole` variant. */
export const MAX_TOOL_TEXT = 1024 * 1024;

const NODE_INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

/** Runtime-agnostic declaration of multi-account isolation and login metadata (`ADR-0066`). */
export interface AccountConfig {
  readonly configDirEnv: string;
  readonly keychainServicePrefix?: string;
  readonly loginArgs?: readonly string[];
  readonly loginOrigins?: readonly string[];
  readonly usageProbe?: boolean;
}

/**
 * Replaces any existing case-insensitive binding of `config.configDirEnv` with
 * the absolute `configDir` path on a shallow copy of `env`.
 */
export function applyAccountEnv(
  config: AccountConfig,
  env: Readonly<Record<string, string>>,
  configDir: string,
): Record<string, string> {
  if (!config.configDirEnv) {
    throw new OpenError('failed', 'account configuration variable is empty');
  }
  if (!isAbsolute(configDir)) {
    throw new OpenError('failed', 'account configuration directory must be an absolute path');
  }
  const target = config.configDirEnv.toLowerCase();
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.toLowerCase() !== target) next[name] = value;
  }
  next[config.configDirEnv] = configDir;
  return next;
}

/** Non-secret account identity reported by a runtime's own status probe. */
export interface AccountIdentity {
  readonly email?: string;
  readonly organization?: string;
  readonly organizationName?: string;
  readonly plan?: string;
}

/** Two sign-ins name the same account when email (ASCII case-insensitive) and organization match. */
export function sameAccount(a: AccountIdentity, b: AccountIdentity): boolean {
  if (a.email === undefined || b.email === undefined) return false;
  return a.email.toLowerCase() === b.email.toLowerCase()
    && (a.organization ?? '') === (b.organization ?? '');
}

/** Non-secret sign-in status reported by a runtime's native status command. */
export type AccountStatus =
  | { readonly kind: 'signed_in'; readonly subscription: boolean; readonly identity?: AccountIdentity }
  | { readonly kind: 'signed_out'; readonly reason?: string }
  | { readonly kind: 'unknown'; readonly reason?: string };

/** Scope of one quota window reported by a runtime's native usage probe. */
export type AccountUsageScope =
  | { readonly kind: 'account' }
  | { readonly kind: 'model'; readonly name: string }
  | { readonly kind: 'models'; readonly name: string };

/** One rate-limit or quota window reported by a runtime's native usage probe. */
export interface AccountUsageWindow {
  readonly label: string;
  readonly usedRatio: number;
  readonly resetsAt?: string;
  readonly id?: string;
  readonly durationMs?: number;
  readonly scope?: AccountUsageScope;
}

/** Non-secret credit balance metadata attached to an account usage snapshot. */
export interface AccountCredits {
  readonly available: boolean;
  readonly unlimited?: boolean;
  readonly balance?: string;
}

/** Non-secret account quota snapshot private to the device and local Host. */
export type AccountUsage =
  | {
      readonly kind: 'available';
      readonly plan?: string;
      readonly email?: string;
      readonly displayName?: string;
      readonly rateLimited: boolean;
      readonly windows: readonly AccountUsageWindow[];
      readonly credits?: AccountCredits;
    }
  | { readonly kind: 'reauth_required'; readonly reason?: string }
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'unsupported'; readonly reason: string };

/** Options accepted by {@link Runtime.accountStatus} and {@link Runtime.accountUsage}. */
export interface AccountProbeConfig {
  readonly configDir?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

/** Flat description of what a runtime can do. Matches `byok_runtime::Descriptor`. */
export interface Descriptor {
  readonly id: string;
  readonly steer: boolean;
  readonly resume: boolean;
  readonly mcpServers: boolean;
  readonly toolGate: boolean;
  readonly providerKey: boolean;
  readonly effort: boolean;
  readonly instructions: boolean;
  readonly fileScope: boolean;
  readonly readOnly: boolean;
  readonly provider: boolean;
  readonly usagePerRequest: boolean;
  readonly subscription: boolean;
  readonly images: boolean;
  readonly skills: boolean;
  readonly search: boolean;
  readonly accounts?: AccountConfig;
  readonly prepareInput: boolean;
  /** The runtime cannot be prevented from taking actions it would have to ask about, so it starts only with {@link Launch.withoutAsking}. */
  readonly onlyWithoutAsking: boolean;
}

/** Role of one seeded message carried by {@link PreparedLaunch} or {@link PrepareInput}. */
export type PreparedRole = 'user' | 'assistant';

/** One ordered text message preceding the current prompt (`ADR-0015`). */
export interface PreparedHistoryMessage {
  readonly role: PreparedRole;
  readonly text: string;
}

/** Launch-time binding for an `ADR-0015` prepared execution. */
export interface PreparedLaunch {
  readonly sessionId: string;
  readonly history: readonly PreparedHistoryMessage[];
  readonly expectedRequestBodySha256: string;
  readonly hideBuiltInTools: boolean;
}

/** Keyless, networkless request shape matching Rust `byok_runtime::PrepareInput` (`ADR-0015`). */
export interface PrepareInput {
  readonly effort?: string;
  readonly cwd: string;
  readonly scratch: string;
  readonly records: string;
  readonly env: Readonly<Record<string, string>>;
  readonly executable?: string;
  readonly instructions?: string;
  readonly provider: Provider;
  readonly mcpServers: readonly McpServer[];
  readonly images: boolean;
  readonly sessionId: string;
  readonly history: readonly PreparedHistoryMessage[];
  readonly prompt: string;
  readonly hideBuiltInTools: boolean;
}

/** Exact first-request body digest and tool surface returned by Rust `Runtime::prepare`. */
export interface PreparedOutput {
  readonly runtimeName: string;
  readonly runtimeVersion: string;
  readonly runtimeCommit: string;
  readonly bodySha256: string;
  readonly bodyBytes: number;
  readonly toolDefinitionsJson: string;
  readonly toolNames: readonly string[];
}

/** One verified local skill projected into {@link Launch.scratch} for a single execution. */
export interface Skill {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dir: string;
}

/** A directory that a task may use, with everything below it. */
export interface FileRoot {
  readonly path: string;
  readonly writable: boolean;
}

/** How long a model service is asked to keep the start of a request cached. */
export type CacheRetention = 'short' | 'long' | 'off';

/**
 * How a model service is spoken to. Matches `byok_runtime::Protocol`.
 *
 * `PiModelApi` stays scoped to the 3 Pi provider-profile wire APIs
 * (`openai-completions`, `openai-responses`, `anthropic-messages`); it is
 * parity-pinned to `@earendil-works/pi-ai` and does not include Gemini.
 */
export type Protocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai';

/** A model row returned by live endpoint discovery. Matches all 9 `byok_runtime::DiscoveredModel` fields. */
export interface DiscoveredModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly supportsTools?: boolean;
  readonly inputModalities?: readonly string[];
  readonly supportsReasoning?: boolean;
  readonly nativeApis?: readonly Protocol[];
  readonly recommended?: Protocol;
}

/** A model service for a runtime that has no configuration of its own. */
export interface Provider {
  readonly protocol: Protocol;
  readonly vendor?: string;
  readonly plan?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly contextTokens: number;
  readonly outputTokens: number;
  readonly cacheRetention?: CacheRetention;
  /** Sampling temperature for every request. Must be finite when set. */
  readonly temperature?: number;
  readonly allowLanHttp?: boolean;
  readonly caCertPath?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

const MAX_CUSTOM_HEADERS = 32;
const MAX_HEADER_NAME_BYTES = 128;
const MAX_HEADER_VALUE_BYTES = 4096;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-goog-api-key',
  'cf-aig-authorization', 'cookie', 'set-cookie', 'host', 'content-length',
  'content-type', 'transfer-encoding', 'connection', 'te', 'upgrade',
  'anthropic-version', 'anthropic-beta', 'x-magpie-session',
]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HEADER_VALUE_RE = /^[\t\x20-\x7e\x80-\uffff]*$/u;

/** Checks that an optional temperature is a finite number. Returns an error reason or `undefined`. */
export function checkProviderTemperature(provider: Pick<Provider, 'temperature'>): string | undefined {
  return provider.temperature !== undefined && !Number.isFinite(provider.temperature)
    ? 'must be a finite number'
    : undefined;
}

/** Checks that an optional PEM CA certificate path is absolute and free of control characters. */
export function checkProviderCaCert(provider: Pick<Provider, 'caCertPath'>): string | undefined {
  const path = provider.caCertPath;
  if (path === undefined) return undefined;
  return path.length === 0 || /[\u0000-\u001f\u007f]/u.test(path) || !isAbsolute(path)
    ? 'must be an absolute path without control characters'
    : undefined;
}

/** Checks custom headers against size, RFC token/value, duplicate, forbidden-name, and credential-leak rules. */
export function checkProviderSecrets(
  provider: Pick<Provider, 'headers'>,
  secrets: Iterable<string>,
): string | undefined {
  const headers = provider.headers;
  if (headers === undefined) return undefined;
  const entries = Object.entries(headers);
  if (entries.length > MAX_CUSTOM_HEADERS) return 'too many custom headers';
  const nonEmptySecrets = [...secrets].filter((value) => value.length > 0);
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    const nameBytes = Buffer.byteLength(name, 'utf8');
    const valueBytes = Buffer.byteLength(value, 'utf8');
    if (nameBytes === 0 || nameBytes > MAX_HEADER_NAME_BYTES || valueBytes > MAX_HEADER_VALUE_BYTES) {
      return 'invalid custom header size';
    }
    if (!HEADER_NAME_RE.test(name)) return 'invalid custom header name';
    if (!HEADER_VALUE_RE.test(value)) return 'invalid custom header value';
    const lower = name.toLowerCase();
    if (seen.has(lower)) return 'duplicate custom header name';
    seen.add(lower);
    if (FORBIDDEN_CUSTOM_HEADERS.has(lower)) return 'custom header name is not permitted';
    if (nonEmptySecrets.some((secret) => name.includes(secret) || value.includes(secret))) {
      return 'custom headers must not contain a credential';
    }
  }
  return undefined;
}

/** Checks custom headers against an optional {@link ProviderKey}. */
export function checkProviderHeaders(
  provider: Pick<Provider, 'headers'>,
  key?: ProviderKey,
): string | undefined {
  return checkProviderSecrets(provider, key === undefined ? [] : [key.expose()]);
}

/** Native session identifier owned by a runtime. Never leaves the device. */
export type SessionRef = string;

/** What a user says to the agent at one time. */
export interface UserInput {
  readonly text: string;
  readonly images: readonly string[];
}

/** A loopback MCP server. The trailing URL path segment is a capability secret. */
export interface McpServer {
  readonly name: string;
  readonly url: string;
}

/** Provider key stored privately so inspection and JSON serialization always redact it. */
export class ProviderKey {
  #secret: string;

  constructor(secret: string) {
    this.#secret = secret;
  }

  expose(): string {
    return this.#secret;
  }

  toJSON(): string {
    return 'ProviderKey(redacted)';
  }

  toString(): string {
    return 'ProviderKey(redacted)';
  }

  [NODE_INSPECT_CUSTOM](): string {
    return 'ProviderKey(redacted)';
  }
}

/** Tool call submitted to a {@link ToolGate}. Matches `byok_runtime::ToolCall`. */
export interface ToolCall {
  readonly name: string;
  readonly arguments: string;
}

/** Decision returned by a {@link ToolGate}. Matches `byok_runtime::Verdict`. */
export type Verdict =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string };

export interface ToolGate {
  authorize(call: ToolCall): Promise<Verdict>;
}

/** Bounded tool input/output text matching `byok_runtime::ToolText`. */
export type ToolText =
  | { readonly kind: 'whole'; readonly text: string }
  | { readonly kind: 'cut'; readonly head: string; readonly tail: string; readonly total: number };

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

/** Bounds UTF-8 text to {@link MAX_TOOL_TEXT} bytes without splitting UTF-8 code points. */
export function boundToolText(text: string): ToolText {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= MAX_TOOL_TEXT) return { kind: 'whole', text };
  const half = MAX_TOOL_TEXT / 2;
  let headEnd = half;
  while (headEnd > 0 && (bytes[headEnd]! & 0xc0) === 0x80) headEnd -= 1;
  let tailStart = bytes.byteLength - half;
  while (tailStart < bytes.byteLength && (bytes[tailStart]! & 0xc0) === 0x80) tailStart += 1;
  return {
    kind: 'cut',
    head: UTF8_DECODER.decode(bytes.subarray(0, headEnd)),
    tail: UTF8_DECODER.decode(bytes.subarray(tailStart)),
    total: bytes.byteLength,
  };
}

/** Failure classes matching `byok_runtime::FailureClass`. */
export type FailureClass =
  | { readonly kind: 'auth' }
  | { readonly kind: 'quota'; readonly resetsAt?: string }
  | { readonly kind: 'rate_limited' }
  | { readonly kind: 'billing' }
  | { readonly kind: 'model_unavailable' }
  | { readonly kind: 'input_too_large' }
  | { readonly kind: 'invalid_request' }
  | { readonly kind: 'overloaded' }
  | { readonly kind: 'provider' }
  | { readonly kind: 'runtime_exited' }
  | { readonly kind: 'limit_reached' }
  | { readonly kind: 'output_schema' }
  | { readonly kind: 'unknown' };

/** Outcome of an accepted prompt. */
export type TurnEnd =
  | { readonly kind: 'completed' }
  | { readonly kind: 'interrupted' }
  | { readonly kind: 'failed'; readonly message: string; readonly class: FailureClass };

/** Ordered events emitted on {@link Session.events}. Matches `byok_runtime::Event`. */
export type Event =
  | { readonly kind: 'text'; readonly delta: string }
  | { readonly kind: 'tool_started'; readonly call: string; readonly name: string; readonly input?: ToolText }
  | { readonly kind: 'tool_ended'; readonly call: string; readonly failed: boolean; readonly output?: ToolText }
  | {
      readonly kind: 'usage';
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cacheReadTokens?: number;
      readonly cacheWriteTokens?: number;
    }
  | { readonly kind: 'turn_ended'; readonly end: TurnEnd };

/** Local runtime unavailability causes matching `byok_runtime::UnavailableCause` (distinct from wire `RuntimeUnavailableCause`). */
export type UnavailableCause =
  | 'not_installed'
  | 'not_executable'
  | 'too_old'
  | 'timed_out'
  | 'unrecognized';

/** Why an agent cannot run on this device. */
export interface Unavailable {
  readonly cause: UnavailableCause;
  readonly reason: string;
}

/** At least one process of the session may still run; the workspace must stay locked. */
export class StillRunning extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`the runtime is not proven stopped: ${message}`, options);
    this.name = 'StillRunning';
  }
}

export type OpenErrorKind =
  | 'unsupported'
  | 'missing'
  | 'not_resumable'
  | 'unavailable'
  | 'failed'
  | 'still_running';

/** Error thrown by {@link open}, {@link probe}, and {@link Runtime.start}. Matches `byok_runtime::OpenError`. */
export class OpenError extends Error {
  readonly kind: OpenErrorKind;
  readonly detail: string;
  readonly unavailable?: Unavailable;
  readonly stillRunning?: StillRunning;

  constructor(
    kind: OpenErrorKind,
    detail: string,
    extra?: { readonly unavailable?: Unavailable; readonly stillRunning?: StillRunning; readonly cause?: unknown },
  ) {
    const message = kind === 'unsupported'
      ? `the runtime cannot honor \`${detail}\``
      : kind === 'missing'
        ? `the runtime needs \`${detail}\``
        : kind === 'not_resumable'
          ? `the session cannot be resumed: ${detail}`
          : kind === 'unavailable'
            ? `the runtime is not available: ${extra?.unavailable?.reason ?? detail}`
            : kind === 'still_running'
              ? extra?.stillRunning?.message ?? `the runtime is not proven stopped: ${detail}`
              : `the runtime did not start: ${detail}`;
    super(message, extra?.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'OpenError';
    this.kind = kind;
    this.detail = detail;
    this.unavailable = extra?.unavailable;
    this.stillRunning = extra?.stillRunning;
  }

  static unsupported(option: string): OpenError { return new OpenError('unsupported', option); }
  static missing(option: string): OpenError { return new OpenError('missing', option); }
  static notResumable(reason: string): OpenError { return new OpenError('not_resumable', reason); }
  static unavailable(cause: UnavailableCause, reason: string): OpenError {
    return new OpenError('unavailable', reason, { unavailable: { cause, reason } });
  }
  static failed(reason: string, cause?: unknown): OpenError { return new OpenError('failed', reason, { cause }); }
  static fromStillRunning(error: StillRunning): OpenError {
    return new OpenError('still_running', error.message, { stillRunning: error, cause: error });
  }
}

export type ControlErrorCode = 'not_running' | 'busy' | 'closed' | 'unsupported' | 'too_long';

/** Error thrown by {@link Control} operations. Matches `byok_runtime::ControlError`. */
export class ControlError extends Error {
  readonly code: ControlErrorCode;

  constructor(code: ControlErrorCode, message?: string) {
    const defaultMessage = code === 'not_running' ? 'no turn is running'
      : code === 'busy' ? 'a turn is already running'
        : code === 'closed' ? 'the session is closed'
          : code === 'too_long' ? 'the text is too long for the runtime'
            : 'the runtime does not support it';
    super(message ?? defaultMessage);
    this.name = 'ControlError';
    this.code = code;
  }
}

/** The agent that a launch would start. Matches `byok_runtime::Found`. */
export interface Found {
  readonly executable: string;
  readonly version?: string;
}

/** Everything a runtime may use. Matches `#3610`-scoped `byok_runtime::Launch`. */
export interface Launch {
  readonly cwd: string;
  readonly scratch: string;
  readonly state: string;
  readonly env: Readonly<Record<string, string>>;
  readonly executable?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly instructions?: string;
  readonly provider?: Provider;
  readonly subscription: boolean;
  readonly resume?: SessionRef;
  readonly providerKey?: ProviderKey;
  readonly mcpServers: readonly McpServer[];
  readonly toolGate?: ToolGate;
  readonly fileScope?: readonly FileRoot[];
  readonly readOnly: boolean;
  readonly withoutAsking: boolean;
  readonly images: boolean;
  readonly skills: readonly Skill[];
  readonly prepared?: PreparedLaunch;
  readonly signal?: AbortSignal;
}

/** Control half of a {@link Session}. No call waits for an event consumer. */
export interface Control {
  sessionRef(): SessionRef;
  prompt(input: UserInput): Promise<void>;
  steer(input: UserInput): Promise<void>;
  followUp(input: UserInput): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

/** Split control/events session handle matching `byok_runtime::Session`. Type alias avoids colliding with legacy `export interface Session {` in the API golden during coexistence. */
export type Session = {
  readonly control: Control;
  readonly events: AsyncIterable<Event>;
};

/**
 * Runtime contract aligned with `byok_runtime::Runtime`.
 *
 * Difference from Rust: `prepare` keeps TypeScript's admission/compilation
 * contract (`RuntimeAdapterPrepareInput` -> `RuntimeAdapterPrepareResult`)
 * rather than Rust's digest-only `PrepareInput` -> `PreparedOutput` (#3610).
 */
export interface Runtime {
  descriptor(): Descriptor;
  probe(launch: Launch): Promise<Found>;
  prepare?(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult>;
  start(launch: Launch, signal?: AbortSignal): Promise<Session>;
  accountStatus?(config?: AccountProbeConfig): Promise<AccountStatus>;
  accountUsage?(config?: AccountProbeConfig): Promise<AccountUsage>;
}

/** Checks `launch` against `descriptor` with the refusal rules of `byok_runtime::check`. */
export function checkLaunch(can: Descriptor, launch: Launch): void {
  const checks: ReadonlyArray<readonly [boolean, boolean, string]> = [
    [launch.resume !== undefined, can.resume, 'resume'],
    [launch.mcpServers.length > 0, can.mcpServers, 'mcp_servers'],
    [launch.toolGate !== undefined, can.toolGate, 'tool_gate'],
    [launch.providerKey !== undefined, can.providerKey, 'provider_key'],
    [launch.effort !== undefined, can.effort, 'effort'],
    [launch.instructions !== undefined, can.instructions, 'instructions'],
    [launch.fileScope !== undefined, can.fileScope, 'file_scope'],
    [launch.readOnly, can.readOnly, 'read_only'],
    [launch.provider !== undefined, can.provider, 'provider'],
    [launch.model !== undefined && launch.provider !== undefined, false, 'model'],
    [launch.subscription, can.subscription && launch.providerKey === undefined, 'subscription'],
    [launch.images, can.images, 'images'],
    [launch.skills.length > 0, can.skills, 'skills'],
    [launch.prepared !== undefined, can.prepareInput, 'prepare_input'],
  ];
  for (const [requested, supported, option] of checks) {
    if (requested && !supported) throw OpenError.unsupported(option);
  }
  if (can.provider && launch.provider === undefined) throw OpenError.missing('provider');
  if (can.onlyWithoutAsking && launch.readOnly) throw OpenError.unsupported('read_only');
  if (can.onlyWithoutAsking && !launch.withoutAsking) throw OpenError.missing(WITHOUT_ASKING);
  if (launch.fileScope !== undefined && launch.toolGate === undefined) throw OpenError.missing('tool_gate');
  if (launch.provider !== undefined) {
    const temperatureIssue = checkProviderTemperature(launch.provider);
    if (temperatureIssue !== undefined) throw OpenError.unsupported(`temperature: ${temperatureIssue}`);
  }
}

/** Validates `launch` against `runtime.descriptor()`, then starts a session. */
export async function open(runtime: Runtime, launch: Launch): Promise<Session> {
  checkLaunch(runtime.descriptor(), launch);
  return runtime.start(launch, launch.signal);
}

/** Validates `launch` against `runtime.descriptor()`, then probes the runtime installation. */
export async function probe(runtime: Runtime, launch: Launch): Promise<Found> {
  checkLaunch(runtime.descriptor(), launch);
  return runtime.probe(launch);
}
