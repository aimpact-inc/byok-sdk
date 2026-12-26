/**
 * Domain types and closed vocabularies owned by the runtime contract.
 *
 * Runtime adapters and the runtime contract depend only on this module (and
 * sibling runtime modules), never on `@byok-sdk/protocol`. The device layer
 * translates wire offers onto these types in one place (`daemon/task-runner/support.ts`).
 */

/** Agent identity carried on runtime operation manifests and tool-authorization tasks. */
export interface AgentRef {
  agentId: string;
  profileRevision: string;
}

/** Logical, host-owned skill identifier. */
export type SkillId = string;

/** Closed built-in runtime ids recognized by the runtime contract. */
export const RUNTIME_IDS = Object.freeze(['pi', 'claude', 'codex', 'agy'] as const);
export type RuntimeId = (typeof RUNTIME_IDS)[number];

/** Model/credential selection modes a runtime adapter can advertise and honor. */
export type SelectionMode = 'device-default' | 'adapter-model' | 'subscription' | 'byok' | 'byok-profile';

/** Selection modes that may omit `modelId` when the adapter has a configured default. */
export type DefaultModelSelectionMode = 'byok' | 'adapter-model' | 'byok-profile';

/** Provider model capabilities required by a local provider profile binding. */
export const PROVIDER_MODEL_CAPABILITIES = ['image-input'] as const;
export type ProviderModelCapability = (typeof PROVIDER_MODEL_CAPABILITIES)[number];

/** Credential-free exact desired local provider profile binding. */
export interface ProviderProfileBinding {
  profileRef: string;
  profileRevision: string;
  profileHash: string;
  requiredCapabilities: ProviderModelCapability[];
}

/** Exact model and credential selection passed to a runtime adapter. */
export type HarnessSelection =
  | { mode: 'device-default' }
  | { mode: 'adapter-model'; modelId?: string }
  | { mode: 'subscription'; modelId: string }
  | { mode: 'byok'; providerId: string; modelId?: string }
  | { mode: 'byok-profile'; providerProfile: ProviderProfileBinding; modelId?: string };

/** Target selection carried to runtime admission and follow-up. */
export type ExecutionTarget =
  | { lane: 'auto' }
  | {
      lane: 'harness';
      harnessId: string;
      selection: HarnessSelection;
      effort?: string;
      serviceTier?: string;
      serviceTierFallback?: 'default';
      account?: string;
    };

/** Out-of-band blob reference carried on unresolved instructions or spilled tool payloads. */
export interface RuntimeBlobRef {
  blobId: string;
  contentHash: string;
  size: number;
  contentType: string;
  url?: string;
}

/** Offer instruction passed to runtime admission or follow-up. */
export type RuntimeTaskInstruction = string | { blobRef: RuntimeBlobRef };

/** Optional execution duration limits passed with a runtime task input. */
export interface RuntimeTaskLimits {
  maxDurationMs?: number;
}

/** Harness todo tools whose calls carry the agent's whole plan. */
export const HARNESS_TODO_TOOLS = ['todo', 'TodoWrite', 'update_plan'] as const;
export type HarnessTodoTool = (typeof HARNESS_TODO_TOOLS)[number];

/** Maximum length and token shape of a runtime-reported service tier. */
export const HARNESS_SERVICE_TIER_MAX_LENGTH = 64;
export const HARNESS_SERVICE_TIER_TOKEN = /^[\x21-\x7e]+$/u;

/** Maximum length of a runtime-reported served model name. */
export const TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH = 160;

/** Descriptor attached to a tool event whose payload was replaced by a bounded preview. */
export interface AgentEventSpill {
  field: 'input' | 'output';
  totalBytes: number;
  omittedBytes: number;
  contentType: 'application/json';
  blob?: RuntimeBlobRef;
  unstoredReason?: string;
}

/** Normalized event shape yielded by every runtime adapter session. */
export type AgentEvent =
  | { type: 'progress'; text: string; agentPath?: string[] }
  | {
      type: 'tool_use';
      agentPath?: string[];
      tool: string;
      mcp?: { server: string; tool: string };
      input?: unknown;
      toolCallId?: string;
      spill?: AgentEventSpill;
    }
  | {
      type: 'tool_result';
      agentPath?: string[];
      tool: string;
      mcp?: { server: string; tool: string };
      output?: unknown;
      toolCallId?: string;
      isError?: boolean;
      spill?: AgentEventSpill;
    }
  | { type: 'artifact'; name: string; contentType: string }
  | { type: 'turn_end' }
  | { type: 'service_tier'; serviceTier: string }
  | { type: 'error'; message: string; agentPath?: string[] }
  | { type: 'subagent_start'; agentPath: string[] }
  | { type: 'subagent_end'; agentPath: string[] }
  | {
      type: 'usage';
      agentPath?: string[];
      inputTokens?: number;
      cachedInputTokens?: number;
      cacheWriteInputTokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
      totalTokens?: number;
      contextTokens?: number;
      contextWindow?: number;
      contextSource?: 'provider' | 'estimate';
      model?: string;
    };

/** Closed runtime failure classes reported by adapters on `RuntimeExecutionFailure`. */
export const RUNTIME_FAILURE_CLASSES = [
  'auth',
  'quota',
  'rate_limited',
  'billing',
  'model_unavailable',
  'input_too_large',
  'invalid_request',
  'overloaded',
  'provider',
  'runtime_exited',
  'limit_reached',
  'output_schema',
  'unknown',
] as const;
export type RuntimeFailureClass = (typeof RUNTIME_FAILURE_CLASSES)[number];

/** Scope of a runtime-reported `quota` failure. */
export const RUNTIME_QUOTA_SCOPES = ['account', 'model'] as const;
export type RuntimeQuotaScope = (typeof RUNTIME_QUOTA_SCOPES)[number];

/** Structured failure evidence carried by a runtime execution failure. */
export type TaskFailure =
  | { class: 'quota'; resetsAt?: string; scope?: RuntimeQuotaScope }
  | { class: Exclude<RuntimeFailureClass, 'quota'> };

/** Append-only machine-readable causes why a runtime is unavailable before claim. */
export const RUNTIME_UNAVAILABLE_CAUSES = Object.freeze([
  'not_installed',
  'not_executable',
  'probe_timeout',
  'probe_failed',
  'app_server_unavailable',
  'acp_unavailable',
  'platform_unsupported',
  'environment_unavailable',
  'version_blocked',
  'runtime_not_configured',
  'runtime_not_allowed',
  'none_available',
  'agent_user_context_unavailable',
  'needs_user_consent',
] as const);
export type RuntimeUnavailableCause = (typeof RUNTIME_UNAVAILABLE_CAUSES)[number];

/** Redacted version-policy verdict projection (`matched` and block lists stay local). */
export interface RuntimeVersionPolicyProjection {
  state: 'allow' | 'block';
  minimumVersion: string;
}

/** Explicit prepared Agent-memory modes. */
export const PREPARED_AGENT_MEMORY_MODES = ['none', 'read', 'read-write'] as const;
export type PreparedAgentMemoryMode = (typeof PREPARED_AGENT_MEMORY_MODES)[number];

export function isPreparedAgentMemoryMode(value: unknown): value is PreparedAgentMemoryMode {
  return typeof value === 'string' && PREPARED_AGENT_MEMORY_MODES.some((mode) => mode === value);
}

/** Admitted JSON Schema keywords for a structured result document. */
export const RESULT_SCHEMA_KEYWORDS = Object.freeze([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'oneOf',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'description',
] as const);

export const RESULT_SCHEMA_INSTANCE_TYPES = Object.freeze([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
] as const);
export type ResultSchemaInstanceType = (typeof RESULT_SCHEMA_INSTANCE_TYPES)[number];

/** Admitted subset of JSON Schema draft 2020-12 for structured task outcomes. */
export interface ResultSchema {
  readonly type?: ResultSchemaInstanceType | readonly ResultSchemaInstanceType[];
  readonly properties?: { readonly [name: string]: ResultSchema };
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
  readonly items?: ResultSchema;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly oneOf?: readonly ResultSchema[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly description?: string;
}

/** Offer-scoped structured-result selection carried to prepared launches. */
export type TerminalProjectionSelection =
  | { mode: 'none' }
  | { mode: 'result-document'; contract: string; schema: ResultSchema };

/** Pre-claim decline codes admitted by the runtime contract. */
export const TASK_DECLINE_CODES = [
  'agent_home_writer_busy',
  'agent_home_reader_busy',
  'sealed_key_unavailable',
  'sealed_open_failed',
  'sealed_content_mac_mismatch',
  'sealing_policy_mismatch',
  'native_sessions_unsupported',
  'agent_memory_selection_invalid',
  'native_sessions_selection_invalid',
  'invalid_request',
  'model_unavailable',
  'runtime_unavailable',
  'offer_capability_missing',
  'preparation_store_unavailable',
  'agent_memory_commit_unavailable',
  'agent_memory_unavailable',
  'tool_authorization_unsupported',
  'file_scope_conflicts_with_all',
  'file_scope_unsupported',
  'result_contract_unknown',
  'preparation_lane_unconfigured',
  'preparation_result_schema_mismatch',
  'preparation_not_found',
  'preparation_not_ready',
  'preparation_device_mismatch',
  'preparation_agent_mismatch',
  'preparation_profile_revision_mismatch',
  'preparation_policy_revision_mismatch',
  'preparation_request_digest_mismatch',
  'preparation_artifact_digest_mismatch',
  'agent_memory_mismatch',
  'preparation_runtime_identity_mismatch',
  'preparation_tool_set_mismatch',
  'preparation_tool_binding_digest_mismatch',
  'preparation_observation_digest_mismatch',
  'preparation_tool_surface_unfingerprintable',
  'preparation_already_pinned',
  'input_preparation_unconfigured',
  'bad_request',
  'authority_unavailable',
  'scope_denied',
  'policy_revision_mismatch',
  'runtime_identity_unavailable',
  'unsupported_input',
  'limit_exceeded',
  'request_conflict',
  'not_found',
  'counter_unavailable',
  'counter_interrupted',
  'durable_write_failed',
  'cancelled',
  'context_unresolvable',
  'context_hash_mismatch',
  'toolsets_unobservable',
  'deadline_elapsed',
  'observation_drift',
  'rpc_frame_too_large',
  'input_preparation_record_log_unsupported',
  'reader_session_unavailable',
  'coordinator_unsupported',
] as const;
export type TaskDeclineCode = (typeof TASK_DECLINE_CODES)[number];

/** Version number of the local input-preparation request, receipt, and artifact contract. */
export const INPUT_PREPARATION_CONTRACT_VERSION = 9 as const;

/** Resources owned by one execution. `release()` is part of its disposal receipt. */
export interface ExecutionScratch {
  readonly token: string;
  readonly sdkDir: string;
  readonly runtimeDir: string;
  readonly env: Readonly<{ TMPDIR: string; TEMP: string; TMP: string }>;
  release(): Promise<void>;
}

/** Required upgrade advice projected when runtime detection refuses a version below the minimum (#2772). */
export interface RuntimeUpgradeAdvice {
  readonly state: 'required';
  readonly installedVersion?: string;
  readonly minimumVersion: string;
  /** A Host SDK call for managed runtimes or the vendor's command. */
  readonly command: string;
}
