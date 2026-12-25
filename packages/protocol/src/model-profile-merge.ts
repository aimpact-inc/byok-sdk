/**
 * Generic model profile vocabulary, overlay types, and pure overlay merge (ADR-064 D2–D4).
 * Carries no product model catalog; pure data and pure functions only, no Node built-ins.
 */
import type { RuntimeId } from './messages-common.js';
import type { ReasoningEffort } from './messages-task-offer.js';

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

/** Origin of a value in a merged effective model profile (ADR-064 D3). */
export type ProfileFieldSource = 'sdk' | 'user';

/** A profile field value paired with its provenance (`sdk` built-in vs `user` overlay). */
export interface SourcedValue<T> {
  readonly value: T;
  readonly source: ProfileFieldSource;
}

/** User-supplied classification for a template outside MODEL_PROFILES (ADR-064 D2–D3). */
export interface ModelClassification {
  readonly tier: ModelTier;
  readonly capabilities: readonly ModelCapability[];
  readonly bestFor?: string;
  readonly family?: ModelFamily;
  readonly quotaAccount?: QuotaAccount;
  readonly relativeSpeed?: ModelRelativeSpeed;
  readonly relativeCost?: ModelRelativeCost;
}

/** Host-stored user delta over a built-in ModelProfile or custom classification (ADR-064 D3). */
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
