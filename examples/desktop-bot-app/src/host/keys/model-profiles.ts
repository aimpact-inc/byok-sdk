/**
 * The words that describe a model, the profiles of the models that the desktop knows, and what the owner changes about
 * them in Settings.
 */
import type { ReasoningEffort, RuntimeId } from '@byok-sdk/wire';

/** Vendor families represented in model profiles. */
export const MODEL_FAMILIES = Object.freeze(['anthropic', 'google', 'openai', 'zhipu', 'deepseek'] as const);
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

/** Quota account buckets used to group subscription limits; `api_key` has no subscription quota window. */
export const QUOTA_ACCOUNTS = Object.freeze(['claude', 'chatgpt', 'agy_gemini', 'agy_other', 'antigravity_acp', 'api_key'] as const);
export type QuotaAccount = (typeof QUOTA_ACCOUNTS)[number];

/** Complexity tier for coordinator thread routing. */
export const MODEL_TIERS = Object.freeze(['fast', 'deep'] as const);
export type ModelTier = (typeof MODEL_TIERS)[number];

/** Closed set of task capability tags used in model profiles and user overlays. */
export const MODEL_CAPABILITIES = Object.freeze([
  'coding',
  'frontend',
  'vision',
  'long_context',
  'reasoning',
  'tool_reliability',
] as const);
export type ModelCapability = (typeof MODEL_CAPABILITIES)[number];

/** Relative latency tier of a model profile. */
export const MODEL_RELATIVE_SPEEDS = Object.freeze(['fast', 'medium', 'slow'] as const);
export type ModelRelativeSpeed = (typeof MODEL_RELATIVE_SPEEDS)[number];

/** Relative cost tier of a model profile. */
export const MODEL_RELATIVE_COSTS = Object.freeze(['low', 'medium', 'high'] as const);
export type ModelRelativeCost = (typeof MODEL_RELATIVE_COSTS)[number];

/** One runtime route for invoking a logical model. */
export interface ModelRoute {
  readonly runtimeId: RuntimeId;
  readonly model: string;
  readonly effort?: ReasoningEffort;
}

/** Who said a value of an effective profile: `sdk` is the profile that ships with the desktop, `user` is the owner. */
export type ProfileFieldSource = 'sdk' | 'user';

/** A value and who said it. */
export interface SourcedValue<T> {
  readonly value: T;
  readonly source: ProfileFieldSource;
}

/** User-supplied classification for a template outside MODEL_PROFILES. */
export interface ModelClassification {
  readonly tier: ModelTier;
  readonly capabilities: readonly ModelCapability[];
  readonly bestFor?: string;
  readonly family?: ModelFamily;
  readonly quotaAccount?: QuotaAccount;
  readonly relativeSpeed?: ModelRelativeSpeed;
  readonly relativeCost?: ModelRelativeCost;
}

/** Host-stored user delta over a built-in ModelProfile or custom classification. */
export interface ModelProfileOverlay {
  /** Whitelist enable switch. Defaults to true when omitted. */
  readonly enabled?: boolean;
  /** User priority rank (lower ranks higher; advisory for coordinator selection and truncation above PROVIDER_ENUM_MAX). */
  readonly priority?: number;
  /** Overrides the effective tier (`fast` | `deep`). */
  readonly tier?: ModelTier;
  /** Capability tags added by the user. */
  readonly addCapabilities?: readonly ModelCapability[];
  /** Capability tags removed by the user (takes precedence over `addCapabilities`). */
  readonly removeCapabilities?: readonly ModelCapability[];
  /** Custom user note surfaced to the coordinator with provenance `user`. */
  readonly note?: string;
  /** Classification for a template whose `logicalModelId` is absent or outside MODEL_PROFILES. */
  readonly classification?: ModelClassification;
  /** Manual unavailable mark (notably for `api_key` templates without quota windows). */
  readonly unavailable?: boolean;
}

/** Merged effective profile for a classified model (built-in or user-classified). */
export interface ClassifiedModelProfile {
  readonly status: 'classified';
  readonly logicalModelId?: string;
  readonly baseSource: ProfileFieldSource;
  readonly family?: SourcedValue<ModelFamily>;
  readonly quotaAccount?: SourcedValue<QuotaAccount>;
  readonly routes: readonly ModelRoute[];
  readonly tier: SourcedValue<ModelTier>;
  readonly capabilities: readonly SourcedValue<ModelCapability>[];
  readonly relativeSpeed?: SourcedValue<ModelRelativeSpeed>;
  readonly relativeCost?: SourcedValue<ModelRelativeCost>;
  readonly bestFor?: SourcedValue<string>;
  readonly note?: SourcedValue<string>;
  readonly enabled: boolean;
  readonly priority?: number;
  readonly unavailable: boolean;
}

/** Merged result for a template whose `logicalModelId` is absent or unknown and lacks user classification. */
export interface UnclassifiedModelProfile {
  readonly status: 'unclassified';
  readonly logicalModelId?: string;
  readonly enabled: boolean;
  readonly priority?: number;
  readonly unavailable: boolean;
  readonly note?: SourcedValue<string>;
}

/** Output of {@link mergeModelProfile}. */
export type EffectiveModelProfile = ClassifiedModelProfile | UnclassifiedModelProfile;

/** Base profile shape accepted by {@link mergeModelProfileBase}, independent of any hardcoded catalog IDs. */
export interface ModelProfileBase extends ModelClassification {
  readonly routes?: readonly ModelRoute[];
}

/** The 14 logical model ids shipped in MODEL_PROFILES. */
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

/** What the desktop knows about one model. */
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

/** Read-only built-in catalog of logical model profiles keyed by LogicalModelId. */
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

const EMPTY_ROUTES: readonly ModelRoute[] = Object.freeze([]);
const sourced = <T>(value: T, source: ProfileFieldSource): SourcedValue<T> => Object.freeze({ value, source });
const trimmed = (value: string | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
};

function mergeCapabilities(
  base: readonly ModelCapability[],
  baseSource: ProfileFieldSource,
  overlay: ModelProfileOverlay | undefined,
): readonly SourcedValue<ModelCapability>[] {
  const baseSet = new Set<ModelCapability>(base);
  const addSet = new Set<ModelCapability>(overlay?.addCapabilities ?? []);
  const removeSet = new Set<ModelCapability>(overlay?.removeCapabilities ?? []);
  const out: SourcedValue<ModelCapability>[] = [];
  for (const cap of MODEL_CAPABILITIES) {
    if (removeSet.has(cap)) continue;
    if (baseSet.has(cap)) out.push(sourced(cap, baseSource));
    else if (addSet.has(cap)) out.push(sourced(cap, 'user'));
  }
  return Object.freeze(out);
}

/**
 * Pure merge of an optional base profile (with `sdk` provenance) and a Host-stored
 * {@link ModelProfileOverlay}. Returns `status: 'unclassified'` when neither `base`
 * nor `overlay.classification` is supplied.
 */
export function mergeModelProfileBase(
  base: ModelProfileBase | undefined,
  logicalModelId: string | undefined,
  overlay?: ModelProfileOverlay,
): EffectiveModelProfile {
  const enabled = overlay?.enabled ?? true;
  const unavailable = overlay?.unavailable ?? false;
  const priority = overlay?.priority;
  const noteText = trimmed(overlay?.note);
  const note = noteText === undefined ? undefined : sourced(noteText, 'user');
  const common = {
    ...(logicalModelId === undefined ? {} : { logicalModelId }),
    enabled,
    ...(priority === undefined ? {} : { priority }),
    unavailable,
    ...(note === undefined ? {} : { note }),
  };

  if (base !== undefined) {
    const bestForText = trimmed(base.bestFor);
    return Object.freeze({
      status: 'classified' as const,
      ...common,
      baseSource: 'sdk' as const,
      ...(base.family === undefined ? {} : { family: sourced(base.family, 'sdk') }),
      ...(base.quotaAccount === undefined ? {} : { quotaAccount: sourced(base.quotaAccount, 'sdk') }),
      routes: base.routes ?? EMPTY_ROUTES,
      tier: overlay?.tier === undefined ? sourced(base.tier, 'sdk') : sourced(overlay.tier, 'user'),
      capabilities: mergeCapabilities(base.capabilities, 'sdk', overlay),
      ...(base.relativeSpeed === undefined ? {} : { relativeSpeed: sourced(base.relativeSpeed, 'sdk') }),
      ...(base.relativeCost === undefined ? {} : { relativeCost: sourced(base.relativeCost, 'sdk') }),
      ...(bestForText === undefined ? {} : { bestFor: sourced(bestForText, 'sdk') }),
    });
  }

  const classification = overlay?.classification;
  if (classification === undefined) {
    return Object.freeze({ status: 'unclassified' as const, ...common });
  }

  const bestForText = trimmed(classification.bestFor);
  return Object.freeze({
    status: 'classified' as const,
    ...common,
    baseSource: 'user' as const,
    ...(classification.family === undefined ? {} : { family: sourced(classification.family, 'user') }),
    ...(classification.quotaAccount === undefined ? {} : { quotaAccount: sourced(classification.quotaAccount, 'user') }),
    routes: EMPTY_ROUTES,
    tier: sourced(overlay?.tier ?? classification.tier, 'user'),
    capabilities: mergeCapabilities(classification.capabilities, 'user', overlay),
    ...(classification.relativeSpeed === undefined ? {} : { relativeSpeed: sourced(classification.relativeSpeed, 'user') }),
    ...(classification.relativeCost === undefined ? {} : { relativeCost: sourced(classification.relativeCost, 'user') }),
    ...(bestForText === undefined ? {} : { bestFor: sourced(bestForText, 'user') }),
  });
}

/** True when `id` names an entry in {@link MODEL_PROFILES}. */
export function isLogicalModelId(id: string): id is LogicalModelId {
  return Object.hasOwn(MODEL_PROFILES, id);
}

/**
 * Pure merge of a built-in {@link MODEL_PROFILES} entry (when `logicalModelId` is known)
 * with a Host-stored {@link ModelProfileOverlay}. Returns `status: 'unclassified'`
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
