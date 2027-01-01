/**
 * Domain types and closed vocabularies owned by the brain contract.
 *
 * Brain adapters and the brain contract depend only on this module (and
 * sibling brain modules), never on `@byok-sdk/protocol`. The device layer
 * translates wire offers onto these types in one place (`daemon/task-runner/support.ts`).
 */

/** Agent identity carried on brain operation manifests and tool-authorization tasks. */
export interface AgentRef {
  agentId: string;
  profileRevision: string;
}

/** Logical, host-owned skill identifier. */
export type SkillId = string;

/** Closed built-in brain ids recognized by the brain contract. */
export const BRAIN_IDS = Object.freeze(['pi', 'claude', 'codex', 'agy'] as const);
export type BrainId = (typeof BRAIN_IDS)[number];

/** Model/credential selection modes a brain adapter can advertise and honor. */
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

/** Exact model and credential selection passed to a brain adapter. */
export type HarnessSelection =
  | { mode: 'device-default' }
  | { mode: 'adapter-model'; modelId?: string }
  | { mode: 'subscription'; modelId: string }
  | { mode: 'byok'; providerId: string; modelId?: string }
  | { mode: 'byok-profile'; providerProfile: ProviderProfileBinding; modelId?: string };

/** Target selection carried to brain admission and follow-up. */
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
export interface BrainBlobRef {
  blobId: string;
  contentHash: string;
  size: number;
  contentType: string;
  url?: string;
}

/** Offer instruction passed to brain admission or follow-up. */
export type BrainTaskInstruction = string | { blobRef: BrainBlobRef };

/** Optional execution duration limits passed with a brain task input. */
export interface BrainTaskLimits {
  maxDurationMs?: number;
}

/** Harness todo tools whose calls carry the agent's whole plan. */
export const HARNESS_TODO_TOOLS = ['todo', 'TodoWrite', 'update_plan'] as const;
export type HarnessTodoTool = (typeof HARNESS_TODO_TOOLS)[number];

/** Maximum length and token shape of a brain-reported service tier. */
export const HARNESS_SERVICE_TIER_MAX_LENGTH = 64;
export const HARNESS_SERVICE_TIER_TOKEN = /^[\x21-\x7e]+$/u;

/** Maximum length of a brain-reported served model name. */
export const TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH = 160;

/** Descriptor attached to a tool event whose payload was replaced by a bounded preview. */
export interface AgentEventSpill {
  field: 'input' | 'output';
  totalBytes: number;
  omittedBytes: number;
  contentType: 'application/json';
  blob?: BrainBlobRef;
  unstoredReason?: string;
}

/** Normalized event shape yielded by every brain adapter session. */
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

/** Closed brain failure classes reported by adapters on `BrainExecutionFailure`. */
export const BRAIN_FAILURE_CLASSES = [
  'auth',
  'quota',
  'rate_limited',
  'billing',
  'model_unavailable',
  'input_too_large',
  'invalid_request',
  'overloaded',
  'provider',
  'brain_exited',
  'limit_reached',
  'output_schema',
  'unknown',
] as const;
export type BrainFailureClass = (typeof BRAIN_FAILURE_CLASSES)[number];

/** Scope of a brain-reported `quota` failure. */
export const BRAIN_QUOTA_SCOPES = ['account', 'model'] as const;
export type BrainQuotaScope = (typeof BRAIN_QUOTA_SCOPES)[number];

/** Structured failure evidence carried by a brain execution failure. */
export type TaskFailure =
  | { class: 'quota'; resetsAt?: string; scope?: BrainQuotaScope }
  | { class: Exclude<BrainFailureClass, 'quota'> };

/** Append-only machine-readable causes why a brain is unavailable before claim. */
export const BRAIN_UNAVAILABLE_CAUSES = Object.freeze([
  'not_installed',
  'not_executable',
  'probe_timeout',
  'probe_failed',
  'app_server_unavailable',
  'acp_unavailable',
  'platform_unsupported',
  'environment_unavailable',
  'version_blocked',
  'brain_not_configured',
  'brain_not_allowed',
  'none_available',
  'agent_user_context_unavailable',
  'needs_user_consent',
] as const);
export type BrainUnavailableCause = (typeof BRAIN_UNAVAILABLE_CAUSES)[number];

/** Redacted version-policy verdict projection (`matched` and block lists stay local). */
export interface BrainVersionPolicyProjection {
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

/** Pre-claim decline codes admitted by the brain contract. */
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
  'brain_unavailable',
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
  'preparation_brain_identity_mismatch',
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
  'brain_identity_unavailable',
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
export const INPUT_PREPARATION_CONTRACT_VERSION = 10 as const;

/** Resources owned by one execution. `release()` is part of its disposal receipt. */
export interface ExecutionScratch {
  readonly token: string;
  readonly sdkDir: string;
  readonly brainDir: string;
  readonly env: Readonly<{ TMPDIR: string; TEMP: string; TMP: string }>;
  release(): Promise<void>;
}

/** Required upgrade advice projected when brain detection refuses a version below the minimum (#2772). */
export interface BrainUpgradeAdvice {
  readonly state: 'required';
  readonly installedVersion?: string;
  readonly minimumVersion: string;
  /** A Host SDK call for managed brains or the vendor's command. */
  readonly command: string;
}
