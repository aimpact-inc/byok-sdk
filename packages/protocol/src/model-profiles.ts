/**
 * Built-in logical model catalog (ADR-064 D2). Pure product data; generic vocabulary,
 * overlay types, and merge logic live in `./model-profile-merge.js`.
 */
import type { RuntimeId } from './messages-common.js';
import type { ReasoningEffort } from './messages-task-offer.js';
import {
  mergeModelProfileBase,
  type EffectiveModelProfile,
  type ModelCapability,
  type ModelFamily,
  type ModelProfileOverlay,
  type ModelRelativeCost,
  type ModelRelativeSpeed,
  type ModelRoute,
  type ModelTier,
  type QuotaAccount,
} from './model-profile-merge.js';

export {
  MODEL_FAMILIES,
  QUOTA_ACCOUNTS,
  MODEL_TIERS,
  MODEL_CAPABILITIES,
  MODEL_RELATIVE_SPEEDS,
  MODEL_RELATIVE_COSTS,
} from './model-profile-merge.js';
export type {
  ModelFamily,
  QuotaAccount,
  ModelTier,
  ModelCapability,
  ModelRelativeSpeed,
  ModelRelativeCost,
  ModelRoute,
  ProfileFieldSource,
  SourcedValue,
  ModelClassification,
  ModelProfileOverlay,
  ClassifiedModelProfile,
  UnclassifiedModelProfile,
  EffectiveModelProfile,
} from './model-profile-merge.js';

/** The 14 logical model ids shipped in MODEL_PROFILES (ADR-064 D2). */
export const LOGICAL_MODEL_IDS = Object.freeze([
  'opus',
  'sonnet',
  'agy-opus',
  'fable',
  'haiku',
  'carbon',
  'neon',
  'helium',
  'astra',
  'sol',
  'luna',
  'glm-5.3-flash',
  'glm-5.4',
  'deepseek-v4.1-flash',
] as const);
export type LogicalModelId = (typeof LOGICAL_MODEL_IDS)[number];

/** SDK built-in profile of one logical model (ADR-064 D2). */
export interface ModelProfile {
  readonly id: LogicalModelId;
  readonly family: ModelFamily;
  readonly quotaAccount: QuotaAccount;
  readonly routes: readonly ModelRoute[];
  readonly tier: ModelTier;
  readonly capabilities: readonly ModelCapability[];
  readonly relativeSpeed: ModelRelativeSpeed;
  readonly relativeCost: ModelRelativeCost;
  readonly bestFor: string;
}

const route = (runtimeId: RuntimeId, model: string, effort?: ReasoningEffort): ModelRoute =>
  Object.freeze(effort === undefined ? { runtimeId, model } : { runtimeId, model, effort });

const defineProfile = (profile: ModelProfile): ModelProfile => Object.freeze({
  ...profile,
  routes: Object.freeze([...profile.routes]),
  capabilities: Object.freeze([...profile.capabilities]),
});

/** Read-only built-in catalog of logical model profiles keyed by LogicalModelId (ADR-064 D2). */
export const MODEL_PROFILES: Readonly<Record<LogicalModelId, ModelProfile>> = Object.freeze({
  opus: defineProfile({
    id: 'opus',
    family: 'anthropic',
    quotaAccount: 'claude',
    routes: [route('claude', 'opus', 'high')],
    tier: 'deep',
    capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'slow',
    relativeCost: 'high',
    bestFor: 'Complex architecture, multi-step tool orchestration, and demanding code or frontend work',
  }),
  sonnet: defineProfile({
    id: 'sonnet',
    family: 'anthropic',
    quotaAccount: 'claude',
    routes: [route('claude', 'sonnet', 'high')],
    tier: 'deep',
    capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'medium',
    relativeCost: 'medium',
    bestFor: 'Everyday coding, writing, and analysis at balanced speed and cost',
  }),
  'agy-opus': defineProfile({
    id: 'agy-opus',
    family: 'anthropic',
    quotaAccount: 'agy_other',
    routes: [route('agy', 'claude-opus-5-5-high')],
    tier: 'deep',
    capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'slow',
    relativeCost: 'high',
    bestFor: 'Complex coding, reasoning, and frontend work routed via Antigravity',
  }),
  fable: defineProfile({
    id: 'fable',
    family: 'anthropic',
    quotaAccount: 'claude',
    routes: [route('claude', 'fable', 'high')],
    tier: 'deep',
    capabilities: ['coding', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'slow',
    relativeCost: 'high',
    bestFor: 'High-difficulty design review, deep analysis, and complex diagnostics',
  }),
  haiku: defineProfile({
    id: 'haiku',
    family: 'anthropic',
    quotaAccount: 'claude',
    routes: [route('claude', 'haiku', 'high')],
    tier: 'fast',
    capabilities: ['coding', 'vision', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'Fast lookup, lightweight Q&A, synthesis, and simple read-only exploration',
  }),
  carbon: defineProfile({
    id: 'carbon',
    family: 'google',
    quotaAccount: 'agy_gemini',
    routes: [
      route('agy', 'gemini-4-carbon-high'),
      route('pi', 'antigravity-acp/gemini-4-carbon', 'high'),
    ],
    tier: 'deep',
    capabilities: ['coding', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'medium',
    relativeCost: 'high',
    bestFor: 'Deep reasoning, cross-file review, and complex design tradeoffs',
  }),
  neon: defineProfile({
    id: 'neon',
    family: 'google',
    quotaAccount: 'agy_gemini',
    routes: [
      route('agy', 'gemini-4-neon-high'),
      route('pi', 'antigravity-acp/gemini-4-neon', 'xhigh'),
    ],
    tier: 'deep',
    capabilities: ['coding', 'frontend', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'medium',
    relativeCost: 'medium',
    bestFor: 'General engineering, frontend UI implementation, and long-context work',
  }),
  helium: defineProfile({
    id: 'helium',
    family: 'google',
    quotaAccount: 'agy_gemini',
    routes: [
      route('agy', 'gemini-helium', 'xhigh'),
      route('pi', 'google-ai-ultra/gemini-helium', 'xhigh'),
    ],
    tier: 'fast',
    capabilities: ['coding', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'High-quality fast coding, reasoning, parallel subtasks, and large-text triage',
  }),
  astra: defineProfile({
    id: 'astra',
    family: 'openai',
    quotaAccount: 'chatgpt',
    routes: [
      route('codex', 'gpt-6.2-astra', 'high'),
      route('pi', 'magpie/codex/gpt-6.2-astra', 'high'),
    ],
    tier: 'deep',
    capabilities: ['coding', 'vision', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'slow',
    relativeCost: 'high',
    bestFor: 'High-complexity system design, multi-angle review, and hard debugging',
  }),
  sol: defineProfile({
    id: 'sol',
    family: 'openai',
    quotaAccount: 'chatgpt',
    routes: [
      route('codex', 'gpt-6.2-sol', 'high'),
      route('pi', 'magpie/codex/gpt-6.2-sol', 'high'),
    ],
    tier: 'deep',
    capabilities: ['coding', 'vision', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'medium',
    relativeCost: 'medium',
    bestFor: 'Primary code implementation, bug localization, test verification, and deep reasoning',
  }),
  luna: defineProfile({
    id: 'luna',
    family: 'openai',
    quotaAccount: 'chatgpt',
    routes: [
      route('codex', 'gpt-6-luna', 'high'),
      route('pi', 'magpie/codex/gpt-6-luna', 'high'),
    ],
    tier: 'fast',
    capabilities: ['coding', 'vision', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'Fast code exploration, information gathering, and lightweight execution',
  }),
  'glm-5.3-flash': defineProfile({
    id: 'glm-5.3-flash',
    family: 'zhipu',
    quotaAccount: 'api_key',
    routes: [route('pi', 'zai/glm-5.3-flash')],
    tier: 'fast',
    capabilities: ['coding', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'Low-cost fast lookup, routine organization, and lightweight parallel tasks',
  }),
  'glm-5.4': defineProfile({
    id: 'glm-5.4',
    family: 'zhipu',
    quotaAccount: 'api_key',
    routes: [route('pi', 'magpie/zcode/GLM-5.4')],
    tier: 'fast',
    capabilities: ['coding', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'Routine code edits, verification checks, and cost-effective execution',
  }),
  'deepseek-v4.1-flash': defineProfile({
    id: 'deepseek-v4.1-flash',
    family: 'deepseek',
    quotaAccount: 'api_key',
    routes: [route('pi', 'magpie/group/deepseek-v4.1-flash', 'high')],
    tier: 'fast',
    capabilities: ['coding', 'long_context', 'reasoning', 'tool_reliability'],
    relativeSpeed: 'fast',
    relativeCost: 'low',
    bestFor: 'High-quality fast coding, reasoning, verification checks, and parallel exploration',
  }),
});

/** True when `id` names an entry in {@link MODEL_PROFILES}. */
export function isLogicalModelId(id: string): id is LogicalModelId {
  return Object.hasOwn(MODEL_PROFILES, id);
}

/**
 * Pure merge of a built-in {@link MODEL_PROFILES} entry (when `logicalModelId` is known)
 * with a Host-stored {@link ModelProfileOverlay} (ADR-064 D2–D4). Returns `status: 'unclassified'`
 * when `logicalModelId` is missing or unknown and `overlay.classification` is absent.
 */
export function mergeModelProfile(
  logicalModelId: string | undefined,
  overlay?: ModelProfileOverlay,
): EffectiveModelProfile {
  const base = logicalModelId !== undefined && isLogicalModelId(logicalModelId)
    ? MODEL_PROFILES[logicalModelId]
    : undefined;
  return mergeModelProfileBase(base, logicalModelId, overlay);
}
