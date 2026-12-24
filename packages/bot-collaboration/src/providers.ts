import {
  mergeModelProfile,
  MODEL_CAPABILITIES,
  PROVIDER_ENUM_MAX,
  type AgentRef,
  type EffectiveModelProfile,
  type ModelCapability,
  type ModelClassification,
  type ModelProfileOverlay,
  type ModelRoute,
  type ProfileFieldSource,
  type RuntimeCapabilities,
  type SourcedValue,
  type TaskDeclineCode,
} from '@byok-sdk/protocol';
import type { ExecutionTemplate, LedgerState } from '@byok-sdk/server/execution-core';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { intentFor, type CollaborationState, type Turn } from './model.js';
import type { ProviderSummary } from './rules/schema.js';
import type { ResolveTurnExecution } from './rules/sync.js';
import { isMainThread, type ThreadProviderFallback } from './rules/threads.js';
import type { TurnFailure } from './rules/turn.js';
import { composeBotExecution } from './team.js';
import { executorTurn } from './thread-scheduling.js';

export type BotExecutionTemplate = ExecutionTemplate & {
  readonly logicalModelId?: string;
  /** Optional Host-supplied model profile; bypasses the legacy `@byok-sdk/protocol` built-in catalog when set. */
  readonly modelProfile?: ModelClassification & { readonly routes?: readonly ModelRoute[] };
};
export interface ProviderSettings {
  readonly coordinator?: string;
  readonly overlays?: Readonly<Record<string, ModelProfileOverlay>>;
}
/**
 * The owner's composer pick for the threads a Bot's main opens (ADR-064 D6): one model inside the harness of the Bot's
 * coordinator, so main's own session and cache never move, and an optional reasoning effort for that model. Absent
 * means "auto": main picks from the whole whitelist. It narrows only the choice offered when a thread opens; threads
 * already open keep their provider.
 */
export interface ThreadModelPick {
  readonly model: string;
  readonly effort?: string;
}
export interface BotProviderSettings extends ProviderSettings {
  readonly threadModel?: ThreadModelPick;
}
export interface ProviderConfiguration extends ProviderSettings {
  readonly bots?: Readonly<Record<string, BotProviderSettings>>;
}

type AccountUsageWindow = {
  readonly label?: string;
  readonly usedRatio: number;
  readonly resetsAt?: string;
  readonly scope?: { readonly kind: 'account' } | { readonly kind: 'model' | 'models'; readonly name: string };
};
type AccountUsage =
  | { readonly kind: 'available'; readonly rateLimited: boolean; readonly windows: readonly AccountUsageWindow[] }
  | { readonly kind: 'reauth_required' | 'unavailable' | 'unsupported'; readonly reason?: string };

interface BotRuntimeDescriptor {
  readonly id?: string;
  readonly coordinator?: 'tools-off' | 'prompt-only';
  readonly readerResourceFolders?: boolean;
  readonly supportsEffort?: boolean;
  readonly accounts?: unknown;
  readonly capabilities: Readonly<Pick<RuntimeCapabilities, 'resume' | 'durableLane'>>;
}
/** One managed account of a runtime on a device (ADR-066), in the person's order. */
export interface RuntimeAccountRow {
  readonly id: string;
  /** A paused account is never picked for new work. */
  readonly paused: boolean;
}
/**
 * An account of a runtime on a device: null is the runtime's own default sign-in, a string a managed account's id
 * (ADR-066 D1). It goes on the wire as `target.account` only when it is a string.
 */
export type ProviderAccount = string | null;
/** The Host's device runtime registry and existing daemon control path. */
export interface BotRuntimeAccess {
  /** Return the descriptor of this runtime on the currently bound device. */
  describe(deviceId: string, runtimeId: string): BotRuntimeDescriptor | undefined;
  turnAdmitted(template: BotExecutionTemplate): boolean;
  /** Whether the Turn is not admitted only because the user of the device lets no agent run without asking. */
  turnWithheld?(template: BotExecutionTemplate): boolean;
  /** Whether the confirmed native sign-in supports subscription selection. Unset when unmeasured. */
  defaultAccountSubscription?(deviceId: string, runtimeId: string): boolean | undefined;
  /** The device's managed accounts of a runtime whose descriptor declares `accounts` (the daemon's `accounts.list`). */
  accounts?(deviceId: string, runtimeId: string): readonly RuntimeAccountRow[];
  /** Delegate to the device daemon's runtime.usage control method for one account. */
  accountUsage?(deviceId: string, runtimeId: string, account: ProviderAccount): Promise<AccountUsage>;
  pinReaderSessions?(deviceId: string, agentRef: AgentRef, sessionRefs: readonly string[]): void;
}

/** The runtime facts needed to enumerate executor providers. */
export interface BotProviderRuntimeAccess extends Pick<BotRuntimeAccess, 'turnAdmitted' | 'turnWithheld' | 'accounts' | 'defaultAccountSubscription'> {
  describe(deviceId: string, runtimeId: string): {
    readonly readerResourceFolders?: boolean;
    readonly accounts?: unknown;
    readonly capabilities: Readonly<Pick<RuntimeCapabilities, 'resume' | 'durableLane'>>;
  } | undefined;
}

/**
 * ADR-066 D4: the accounts a runtime's work may run on, in the person's order: the default sign-in first, then each
 * managed account that is not paused. A runtime without `accounts` (or a Host without the device's list) has only
 * the default sign-in.
 */
export function accountPool(runtime: BotProviderRuntimeAccess | undefined, deviceId: string, runtimeId: string): ProviderAccount[] {
  if (runtime?.describe(deviceId, runtimeId)?.accounts === undefined) return [null];
  return [null, ...(runtime.accounts?.(deviceId, runtimeId) ?? []).filter(row => !row.paused).map(row => row.id)];
}

const HOUR_MS = 3_600_000;
const nextHour = (now: number) => Math.floor(now / HOUR_MS + 1) * HOUR_MS;
type QuotaWindow = Pick<Extract<AccountUsage, { kind: 'available' }>['windows'][number], 'usedRatio' | 'scope' | 'resetsAt'>;
type QuotaRead = { readAt: number } & (
  | { kind: 'available'; rateLimited: boolean; windows: QuotaWindow[] }
  | { kind: 'reauth_required' | 'unavailable' | 'unsupported' | 'read_failed' }
);
interface QuotaMark { deviceId: string; provider: string; account: ProviderAccount; until: number; turnId: string; scope?: TurnFailure['scope'] }
export interface ProviderLedger {
  configuration?: ProviderConfiguration;
  usage?: Record<string, QuotaRead>;
  exhausted?: Record<string, QuotaMark>;
}
interface Provider {
  key: string;
  template: BotExecutionTemplate;
  runtimeId: string;
  profile: EffectiveModelProfile;
  nativeDefault: boolean;
}
type AccountTarget = Omit<Provider, 'profile' | 'nativeDefault'> & { profile: ReturnType<typeof profileFor>; nativeDefault?: boolean };
/** A provider that can take work now, with the accounts it can run on, most remaining quota first (ADR-066 D4). */
export interface AvailableProvider extends Provider {
  accounts: readonly ProviderAccount[];
}

function own<T>(rows: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return rows && Object.hasOwn(rows, key) ? rows[key] : undefined;
}

/** The account an execution runs on: its harness target's `account`, else the runtime's default sign-in. */
export function accountOf(execution: { readonly payload: { readonly target: ExecutionTemplate['payload']['target'] } }): ProviderAccount {
  const { target } = execution.payload;
  return target.lane === 'harness' ? target.account ?? null : null;
}

export function coordinatorKey(state: CollaborationState, botId: string): string | undefined {
  const settings = state.providers?.configuration;
  return own(settings?.bots, botId)?.coordinator ?? settings?.coordinator ?? own(state.team.bots, botId)?.model;
}

export function runtimeIdOf(template: BotExecutionTemplate): string | undefined {
  return template.payload.target.lane === 'harness' ? template.payload.target.harnessId : undefined;
}

export function coordinatorMode(runtime: BotRuntimeAccess | undefined, template: BotExecutionTemplate | undefined) {
  const id = template && runtimeIdOf(template);
  return template && id ? runtime?.describe(template.deviceId, id)?.coordinator : undefined;
}

const EFFORT_TOKEN = /^[\x21-\x7e]{1,64}$/u;

/**
 * Checks the owner's provider configuration against the models this Host lists. `botModel` is each Bot's own model, the
 * coordinator a Bot's `main` runs on when neither its override nor the App default names one ({@link coordinatorKey}),
 * so a composer pick is checked against the harness main actually uses.
 */
export function validateProviderConfiguration(config: ProviderConfiguration, models: Readonly<Record<string, BotExecutionTemplate>>,
  runtime: BotRuntimeAccess | undefined, botModel: (botId: string) => string | undefined = () => undefined): void {
  for (const { coordinator } of [config, ...Object.values(config.bots ?? {})]) {
    if (coordinator !== undefined && !coordinatorMode(runtime, own(models, coordinator))) {
      throw new Error(`Invalid coordinator model: ${coordinator}`);
    }
  }
  for (const [botId, bot] of Object.entries(config.bots ?? {})) {
    const pick = bot.threadModel;
    if (pick === undefined) continue;
    const template = own(models, pick.model);
    const coordinator = bot.coordinator ?? config.coordinator ?? botModel(botId);
    const main = coordinator === undefined ? undefined : own(models, coordinator);
    const runtimeId = template && runtimeIdOf(template);
    // ADR-064 D6: never another harness than main's, so the conversation's session and cache stay where they are.
    if (!template || !main || !runtimeId || runtimeId !== runtimeIdOf(main) || template.deviceId !== main.deviceId) {
      throw new Error(`Invalid thread model: ${pick.model}`);
    }
    if (pick.effort !== undefined && (nativeDefault(runtime, pick.model, template, runtimeId) || !EFFORT_TOKEN.test(pick.effort)
      || runtime?.describe(template.deviceId, runtimeId)?.supportsEffort !== true)) {
      throw new Error(`Invalid thread model effort: ${pick.effort}`);
    }
  }
}

/** The owner's composer pick for `botId`'s new threads, when it names a model this Host still lists. */
export function threadModelPick(state: CollaborationState, botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>): ThreadModelPick | undefined {
  const pick = own(state.providers?.configuration?.bots, botId)?.threadModel;
  return pick && own(models, pick.model) ? pick : undefined;
}

/**
 * The choice a new thread of `botId` gets: only the picked model while it can take work, else the whole list (auto),
 * so a picked model that ran out of quota never leaves main unable to open a thread.
 */
export function threadChoices<P extends { key: string }>(state: CollaborationState, botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, providers: readonly P[]): P[] {
  const pick = threadModelPick(state, botId, models);
  const picked = pick && providers.find(provider => provider.key === pick.model);
  return picked ? [picked] : [...providers];
}

const EMPTY_PROFILE_ROUTES: readonly ModelRoute[] = Object.freeze([]);
const sourcedField = <T>(value: T, source: ProfileFieldSource): SourcedValue<T> => Object.freeze({ value, source });
const trimmedText = (value: string | undefined): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t.length > 0 ? t : undefined;
};

function mergeProvidedModelProfile(
  base: NonNullable<BotExecutionTemplate['modelProfile']>,
  logicalModelId: string | undefined,
  overlay: ModelProfileOverlay | undefined,
): EffectiveModelProfile {
  const baseSet = new Set<ModelCapability>(base.capabilities);
  const addSet = new Set<ModelCapability>(overlay?.addCapabilities ?? []);
  const removeSet = new Set<ModelCapability>(overlay?.removeCapabilities ?? []);
  const capabilities: SourcedValue<ModelCapability>[] = [];
  for (const cap of MODEL_CAPABILITIES) {
    if (removeSet.has(cap)) continue;
    if (baseSet.has(cap)) capabilities.push(sourcedField(cap, 'sdk'));
    else if (addSet.has(cap)) capabilities.push(sourcedField(cap, 'user'));
  }
  const noteText = trimmedText(overlay?.note);
  const bestForText = trimmedText(base.bestFor);
  return Object.freeze({
    status: 'classified' as const,
    ...(logicalModelId === undefined ? {} : { logicalModelId }),
    enabled: overlay?.enabled ?? true,
    ...(overlay?.priority === undefined ? {} : { priority: overlay.priority }),
    unavailable: overlay?.unavailable ?? false,
    ...(noteText === undefined ? {} : { note: sourcedField(noteText, 'user') }),
    baseSource: 'sdk' as const,
    ...(base.family === undefined ? {} : { family: sourcedField(base.family, 'sdk') }),
    ...(base.quotaAccount === undefined ? {} : { quotaAccount: sourcedField(base.quotaAccount, 'sdk') }),
    routes: base.routes ?? EMPTY_PROFILE_ROUTES,
    tier: overlay?.tier === undefined ? sourcedField(base.tier, 'sdk') : sourcedField(overlay.tier, 'user'),
    capabilities: Object.freeze(capabilities),
    ...(base.relativeSpeed === undefined ? {} : { relativeSpeed: sourcedField(base.relativeSpeed, 'sdk') }),
    ...(base.relativeCost === undefined ? {} : { relativeCost: sourcedField(base.relativeCost, 'sdk') }),
    ...(bestForText === undefined ? {} : { bestFor: sourcedField(bestForText, 'sdk') }),
  });
}

function profileFor(state: CollaborationState, botId: string | undefined, key: string, template: BotExecutionTemplate) {
  const config = state.providers?.configuration;
  const local = botId === undefined ? undefined : own(config?.bots, botId);
  const overlay: ModelProfileOverlay = { ...own(config?.overlays, key), ...own(local?.overlays, key) };
  if (template.modelProfile !== undefined) return mergeProvidedModelProfile(template.modelProfile, template.logicalModelId, overlay);
  return mergeModelProfile(template.logicalModelId, overlay);
}

/** The runtime-named device-default template already used by main can also serve its native non-subscription login. */
function nativeDefault(runtime: BotProviderRuntimeAccess | undefined, key: string, template: BotExecutionTemplate, runtimeId: string): boolean {
  const { target } = template.payload;
  return key === runtimeId && template.logicalModelId === undefined && target.lane === 'harness'
    && target.selection.mode === 'device-default' && runtime?.defaultAccountSubscription?.(template.deviceId, runtimeId) === false;
}

function providerFor(state: CollaborationState, botId: string | undefined, key: string, template: BotExecutionTemplate,
  runtime: BotProviderRuntimeAccess | undefined): Provider | undefined {
  const runtimeId = runtimeIdOf(template);
  if (!runtimeId) return undefined;
  const profile = profileFor(state, botId, key, template);
  const useDefault = nativeDefault(runtime, key, template, runtimeId);
  if (profile.status === 'classified' || useDefault) return { key, template, runtimeId, profile, nativeDefault: useDefault };
}

function modelsOnDevice(state: CollaborationState, botId: string, models: Readonly<Record<string, BotExecutionTemplate>>,
  runtime: BotProviderRuntimeAccess | undefined): Provider[] {
  const bot = own(state.team.bots, botId);
  if (!bot) return [];
  return Object.entries(models).flatMap(([key, template]) => {
    const provider = template.deviceId === bot.execution.deviceId ? providerFor(state, botId, key, template, runtime) : undefined;
    return provider ? [provider] : [];
  });
}

const usageKey = (deviceId: string, runtimeId: string, account: ProviderAccount) => hash([deviceId, runtimeId, account]);
const markKey = (deviceId: string, provider: string, account: ProviderAccount) => hash([deviceId, provider, account]);

function usesSubscription({ profile, template, nativeDefault }: Pick<AccountTarget, 'profile' | 'template' | 'nativeDefault'>): boolean {
  if (nativeDefault) return false;
  const { target } = template.payload;
  const subscription = target.lane === 'harness' && target.selection.mode === 'subscription';
  const quotaAccount = profile.status === 'classified' ? profile.quotaAccount?.value : undefined;
  return quotaAccount === undefined ? subscription : quotaAccount !== 'api_key';
}

function subscriptionAccounts(runtime: BotProviderRuntimeAccess | undefined, deviceId: string, runtimeId: string): ProviderAccount[] {
  const pool = accountPool(runtime, deviceId, runtimeId);
  return runtime?.defaultAccountSubscription?.(deviceId, runtimeId) === false ? pool.filter(account => account !== null) : pool;
}

function providerAccounts(runtime: BotProviderRuntimeAccess | undefined, provider: AccountTarget): ProviderAccount[] {
  return usesSubscription(provider) ? subscriptionAccounts(runtime, provider.template.deviceId, provider.runtimeId) : [null];
}

function matchingWindows(provider: AccountTarget, read: QuotaRead & { kind: 'available' }): QuotaWindow[] {
  const { target } = provider.template.payload;
  const model = target.lane === 'harness' && 'modelId' in target.selection ? target.selection.modelId : undefined;
  return read.windows.filter(window => window.scope === undefined || window.scope.kind === 'account' || window.scope.name === model);
}

function polledExhaustion(provider: AccountTarget, read: QuotaRead, now: number): number | undefined {
  if (read.kind !== 'available') return undefined;
  const windows = matchingWindows(provider, read);
  const exhausted = windows.filter(window => window.usedRatio >= 1);
  const reset = (window: QuotaWindow) => window.resetsAt === undefined ? nextHour(read.readAt) : Date.parse(window.resetsAt);
  const limiting = exhausted.length ? exhausted : read.rateLimited ? windows : [];
  const until = limiting.length ? Math.max(...limiting.map(reset)) : read.rateLimited ? nextHour(read.readAt) : 0;
  return until > now ? until : undefined;
}

function accountMark(state: CollaborationState, deviceId: string, key: string, account: ProviderAccount, now: number): QuotaMark | undefined {
  const mark = state.providers?.exhausted?.[markKey(deviceId, key, account)];
  return mark && mark.until > now ? mark : undefined;
}

/**
 * ADR-066 D4: the provider `key` is exhausted when every account in its pool carries a live quota mark. Returns the
 * mark that lifts first, so the thread shows when the provider can take work again.
 */
export function providerExhaustion(state: CollaborationState, runtime: BotProviderRuntimeAccess | undefined,
  models: Readonly<Record<string, BotExecutionTemplate>>, botId: string, deviceId: string, key: string, now: number): QuotaMark | undefined {
  const template = own(models, key);
  const provider = template && template.deviceId === deviceId ? providerFor(state, botId, key, template, runtime) : undefined;
  const pool = provider ? providerAccounts(runtime, provider) : [null];
  const marks = pool.map(account => accountMark(state, deviceId, key, account, now));
  if (marks.length === 0 || marks.some(mark => mark === undefined)) return undefined;
  return (marks as QuotaMark[]).reduce((first, mark) => mark.until < first.until ? mark : first);
}

/** An unread subscription can run main after read accounts; a picked or bound thread also runs on unknown quota. Unpicked automatic choice requires a read. */
function accountLoad(provider: AccountTarget, usage: QuotaRead | undefined, now: number, role: 'main' | 'executor' | 'picked'): number | undefined {
  if (usage === undefined) return role === 'executor' ? undefined : Infinity;
  if (usage.kind === 'read_failed') return role === 'picked' ? Infinity : undefined;
  if (usage.kind === 'reauth_required' || usage.kind === 'unavailable') return undefined;
  if (polledExhaustion(provider, usage, now) !== undefined) return undefined;
  return usage.kind === 'available' ? Math.max(0, ...matchingWindows(provider, usage).map(window => window.usedRatio)) : 0;
}

function rankedAccounts(state: CollaborationState, provider: AccountTarget, runtime: BotProviderRuntimeAccess | undefined,
  now: number, role: 'main' | 'executor' | 'picked'): ProviderAccount[] {
  const { key, template: { deviceId }, runtimeId } = provider;
  const subscription = usesSubscription(provider);
  const pool = providerAccounts(runtime, provider);
  return pool.flatMap(account => {
    if (accountMark(state, deviceId, key, account, now)) return [];
    const load = subscription ? accountLoad(provider, state.providers?.usage?.[usageKey(deviceId, runtimeId, account)], now, role) : 0;
    return load === undefined ? [] : [{ account, load }];
  }).sort((a, b) => a.load - b.load).map(row => row.account);
}

function coordinatorTarget(state: CollaborationState, botId: string, models: Readonly<Record<string, BotExecutionTemplate>>): AccountTarget | undefined {
  const key = coordinatorKey(state, botId);
  if (key === undefined) return undefined;
  const template = own(models, key);
  const runtimeId = template && runtimeIdOf(template);
  if (!template || !runtimeId) return undefined;
  // The coordinator template chooses the harness. The Bot's home chooses the device.
  return { key, runtimeId, template: { ...template, deviceId: state.team.bots[botId]!.execution.deviceId },
    profile: profileFor(state, botId, key, template) };
}

export function coordinatorAccounts(state: CollaborationState, botId: string, models: Readonly<Record<string, BotExecutionTemplate>>,
  runtime: BotProviderRuntimeAccess | undefined, now: number): ProviderAccount[] {
  const provider = coordinatorTarget(state, botId, models);
  return provider ? rankedAccounts(state, provider, runtime, now, 'main') : [];
}

function providerAdmitted(provider: Provider, runtime: BotProviderRuntimeAccess | undefined, bound: (deviceId: string) => boolean,
  answer: 'turnAdmitted' | 'turnWithheld' = 'turnAdmitted'): boolean {
  const { template: { deviceId }, runtimeId, profile } = provider;
  if (!profile.enabled || profile.unavailable || !bound(deviceId) || !runtime?.[answer]?.(provider.template)) return false;
  const descriptor = runtime.describe(deviceId, runtimeId);
  return !!descriptor?.readerResourceFolders && !!descriptor.capabilities.resume && !descriptor.capabilities.durableLane;
}

function availableProvider(state: CollaborationState, provider: Provider, runtime: BotProviderRuntimeAccess | undefined,
  now: number, bound: (deviceId: string) => boolean, role: 'executor' | 'picked'): AvailableProvider | undefined {
  if (!providerAdmitted(provider, runtime, bound)) return undefined;
  const accounts = rankedAccounts(state, provider, runtime, now, role);
  return accounts.length ? { ...provider, accounts } : undefined;
}

export function availableProviderModels(state: CollaborationState, botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, now: number,
  bound: (deviceId: string) => boolean): AvailableProvider[] {
  const pick = threadModelPick(state, botId, models)?.model;
  const selected = modelsOnDevice(state, botId, models, runtime).flatMap((provider): AvailableProvider[] => {
    const candidate = availableProvider(state, provider, runtime, now, bound, provider.key === pick ? 'picked' : 'executor');
    return candidate ? [candidate] : [];
  });
  return selected.sort((a, b) => (a.profile.priority ?? Number.MAX_SAFE_INTEGER) - (b.profile.priority ?? Number.MAX_SAFE_INTEGER));
}

/**
 * Whether only the user of the device, who lets no agent run without asking, keeps a thread of `botId` on the model
 * `key` from work; without `key`, a thread that found no model. A Bot with another admitted model waits for that one's
 * account or quota, so the user is not told to change the setting.
 */
export function threadWithheld(state: CollaborationState, botId: string, key: string | undefined,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, bound: (deviceId: string) => boolean): boolean {
  const providers = modelsOnDevice(state, botId, models, runtime);
  return providers.some(provider => (key === undefined || provider.key === key) && providerAdmitted(provider, runtime, bound, 'turnWithheld'))
    && (key !== undefined || !providers.some(provider => providerAdmitted(provider, runtime, bound)));
}

/** Why the model `key`, which is not in `botId`'s available list, cannot take work. */
function refusalReason(state: CollaborationState, botId: string, key: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, now: number,
  bound: (deviceId: string) => boolean): ThreadProviderFallback['reason'] {
  const provider = modelsOnDevice(state, botId, models, runtime).find(candidate => candidate.key === key);
  if (!provider || !providerAdmitted(provider, runtime, bound)) return 'unavailable';
  const { template: { deviceId }, runtimeId } = provider;
  const accounts = providerAccounts(runtime, provider);
  const reads = usesSubscription(provider) ? accounts.map(account => state.providers?.usage?.[usageKey(deviceId, runtimeId, account)]) : [];
  if (accounts.some(account => accountMark(state, deviceId, key, account, now))
    || reads.some(read => read && polledExhaustion(provider, read, now) !== undefined)) return 'provider_exhausted';
  return reads.some(read => read?.kind === 'reauth_required') ? 'reauth_required' : 'unavailable';
}

/** Why a Turn waits, and why a named model is refused, while the user lets no agent run without asking: the device's own decline code. */
export const WITHHELD_REASON = 'tool_authorization_unsupported' satisfies TaskDeclineCode;

export interface ThreadProviderSelection<P = AvailableProvider> {
  readonly providers: readonly P[];
  readonly fallback?: ThreadProviderFallback;
}

/** The choices for a new thread of `botId`. `fallback` is set when the owner's pick is not among them. */
export function selectThreadProviders(state: CollaborationState, botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, now: number,
  bound: (deviceId: string) => boolean): ThreadProviderSelection {
  const providers = threadChoices(state, botId, models, availableProviderModels(state, botId, models, runtime, now, bound));
  const picked = threadModelPick(state, botId, models)?.model;
  if (picked === undefined || providers.some(provider => provider.key === picked)) return { providers };
  return { providers, fallback: { picked, reason: refusalReason(state, botId, picked, models, runtime, now, bound) } };
}

/** Resolves an already-bound thread's provider, letting it keep running while its quota stays unknown (ADR-064 D5/D6). */
export function boundThreadProvider(state: CollaborationState, botId: string, key: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, now: number,
  bound: (deviceId: string) => boolean): AvailableProvider | undefined {
  const provider = modelsOnDevice(state, botId, models, runtime).find(candidate => candidate.key === key);
  return provider && availableProvider(state, provider, runtime, now, bound, 'picked');
}

export function availableProviders(ledger: LedgerState, state: CollaborationState, botId: string,
  models: Readonly<Record<string, BotExecutionTemplate>>, runtime: BotProviderRuntimeAccess | undefined, now: number,
  bound: (deviceId: string) => boolean, limit = PROVIDER_ENUM_MAX): Array<AvailableProvider & { summary: ProviderSummary }> {
  const sourced = (field: { value: string; source: string }) => `${field.value} (${field.source})`;
  return threadChoices(state, botId, models, availableProviderModels(state, botId, models, runtime, now, bound)).slice(0, limit).map((provider, index) => {
    const { key, template: { deviceId }, runtimeId, profile } = provider;
    // The account the provider's next thread would run on.
    const read = usesSubscription(provider) ? state.providers?.usage?.[usageKey(deviceId, runtimeId, provider.accounts[0]!)] : undefined;
    const windows = read?.kind === 'available' ? matchingWindows(provider, read) : undefined;
    const activeThreads = Object.values(state.turns).filter(turn => turn.provider === key && !turn.conclusion
      && intentFor(ledger, turn.id)?.execution.deviceId === deviceId
      && intentFor(ledger, turn.id)?.phase === 'inflight').length;
    const summary: ProviderSummary = {
      key, priority: index + 1, activeThreads,
      ...(profile.status === 'classified' ? { tier: sourced(profile.tier), capabilities: profile.capabilities.map(sourced) } : {}),
      ...(profile.logicalModelId === undefined ? {} : { logicalModelId: profile.logicalModelId }),
      ...(profile.status === 'classified' && profile.bestFor !== undefined ? { bestFor: sourced(profile.bestFor) } : {}),
      ...(profile.note === undefined ? {} : { note: sourced(profile.note) }),
      quota: read?.kind ?? (usesSubscription(provider) ? 'not_read' : 'unsupported'),
      ...(read === undefined ? {} : { quotaReadAt: read.readAt }),
      ...(windows === undefined ? {} : { quotaWindows: windows.map(({ usedRatio, resetsAt }) => ({ usedRatio, ...(resetsAt === undefined ? {} : { resetsAt }) })) }),
    };
    return { ...provider, summary };
  });
}

/** ADR-064 D4, D6: an open executor thread without a provider takes the first available model in user order, recording any composer-pick fallback. */
export function assignThreadProviders(state: CollaborationState, selectionFor: (botId: string) => ThreadProviderSelection<Provider>): void {
  const byBot = new Map<string, ThreadProviderSelection<Provider>>();
  for (const thread of Object.values(state.threads)) {
    if (thread.state !== 'open' || thread.origin === 'main' || thread.provider !== undefined) continue;
    let selection = byBot.get(thread.botId);
    if (!selection) { selection = selectionFor(thread.botId); byBot.set(thread.botId, selection); }
    const first = selection.providers[0];
    if (first) {
      thread.provider = first.key;
      if (selection.fallback) thread.providerFallback = selection.fallback;
    }
  }
}

export function resolveTurnExecution(state: CollaborationState, turn: Turn, models: Readonly<Record<string, BotExecutionTemplate>>,
  runtime: BotRuntimeAccess | undefined, boundProvider: (botId: string, key: string) => AvailableProvider | undefined, now: number,
  withheld: (botId: string, key: string | undefined) => boolean = () => false): ReturnType<ResolveTurnExecution<ExecutionTemplate>> {
  const bot = state.team.bots[turn.botId]!;
  const main = isMainThread(state, bot.id, turn.threadId), reader = !main && executorTurn(turn);
  if (!main && !reader) {
    return own(models, bot.model) ? { execution: bot.execution } : { reason: `Unavailable model: ${bot.model}` };
  }
  const thread = state.threads[turn.threadId!];
  const key = reader ? thread?.provider : coordinatorKey(state, bot.id);
  const available = key === undefined || main ? undefined : boundProvider(bot.id, key);
  const model = key === undefined ? undefined : main ? own(models, key) : available?.template;
  if (reader && !model && withheld(bot.id, key)) return { reason: WITHHELD_REASON };
  if (key === undefined || !model) return { reason: main && key !== undefined ? `Unavailable coordinator model: ${key}`
    : main ? 'Unavailable coordinator model' : 'Provider unavailable' };
  const execution = composeBotExecution(model, bot);
  // The Bot's Agent home stays on its bound device when App coordinator settings change.
  execution.deviceId = bot.execution.deviceId;
  if (main && runtime !== undefined && !coordinatorMode(runtime, execution)) return { reason: 'Unavailable coordinator runtime' };
  const pick = reader ? threadModelPick(state, bot.id, models) : undefined;
  if (pick?.model === key && pick.effort !== undefined && !available?.nativeDefault && execution.payload.target.lane === 'harness') {
    execution.payload.target.effort = pick.effort;
  }
  execution.payload.agentRef = { agentId: bot.id, profileRevision: bot.revision };
  if (reader) {
    execution.payload.homeAccess = 'memory-reader';
    if (execution.payload.agentMemory === 'read-write' || execution.payload.agentMemory === 'read-write-if-admitted') {
      execution.payload.agentMemory = 'read-if-admitted';
    }
    delete execution.payload.agentMemoryCommit;
  } else {
    delete execution.payload.homeAccess;
  }
  // ADR-066 D4: a thread stays on its account while that account can take work, else moves to the least used one.
  const accounts = main ? coordinatorAccounts(state, bot.id, models, runtime, now) : available!.accounts;
  const account = thread?.account !== undefined && accounts.includes(thread.account) ? thread.account : accounts[0] ?? null;
  if (execution.payload.target.lane === 'harness') {
    if (account !== null) execution.payload.target.account = account;
    else if (main) delete execution.payload.target.account;
  }
  if (main || !thread || turn.sealedRoutine) return { execution, provider: key, account };
  const prior = thread.session;
  const sessionReset = turn.sessionReset === 'resume_failed' ? 'resume_failed'
    : thread.reopened ? 'reopen'
    : !prior ? undefined : prior.provider !== key ? 'retarget'
    : prior.runtimeId !== runtimeIdOf(model) ? 'runtime_changed'
    : (prior.account ?? null) !== account ? 'account_changed'
    : prior.profileRevision !== bot.revision ? 'profile_changed' : undefined;
  const session = prior && !sessionReset
    ? { mode: 'resume' as const, sessionRef: prior.sessionRef } : { mode: 'fresh' as const };
  return { execution, provider: key, account, session, sessionReset };
}

export function dueQuotaReads(state: CollaborationState, models: Readonly<Record<string, BotExecutionTemplate>>,
  runtime: BotProviderRuntimeAccess | undefined, now: number) {
  const reads = new Map<string, { deviceId: string; runtimeId: string; account: ProviderAccount }>();
  function readPool(deviceId: string, runtimeId: string) {
    for (const account of subscriptionAccounts(runtime, deviceId, runtimeId)) {
      const id = usageKey(deviceId, runtimeId, account), last = state.providers?.usage?.[id];
      if (!last || nextHour(last.readAt) <= now) reads.set(id, { deviceId, runtimeId, account });
    }
  }
  for (const [key, template] of Object.entries(models)) {
    const runtimeId = runtimeIdOf(template);
    if (!runtimeId) continue;
    const { deviceId } = template;
    const users = [undefined, ...Object.keys(state.team.bots)];
    if (!users.some(botId => {
      const provider = providerFor(state, botId, key, template, runtime);
      return provider?.profile.enabled && usesSubscription(provider);
    })) continue;
    readPool(deviceId, runtimeId);
  }
  for (const bot of Object.values(state.team.bots)) {
    const provider = coordinatorTarget(state, bot.id, models);
    if (provider && usesSubscription(provider)) readPool(provider.template.deviceId, provider.runtimeId);
  }
  return reads;
}

export function recordQuotaRead(state: CollaborationState, id: string, usage: AccountUsage | undefined, now: number): void {
  const data = state.providers ??= {};
  (data.usage ??= {})[id] = usage?.kind === 'available' ? {
    kind: 'available', readAt: now, rateLimited: usage.rateLimited,
    windows: usage.windows.map(({ usedRatio, resetsAt, scope }) => ({
      usedRatio, ...(scope === undefined ? {} : { scope }), ...(resetsAt === undefined ? {} : { resetsAt }),
    })),
  } : { kind: usage?.kind ?? 'read_failed', readAt: now };
}

export function quotaDue(state: CollaborationState, now: number): number[] {
  const provider = state.providers;
  return [
    ...Object.values(provider?.usage ?? {}).flatMap(read => [
      nextHour(Math.max(now, read.readAt)),
      ...(read.kind === 'available' ? read.windows.flatMap(window => window.resetsAt ? [Date.parse(window.resetsAt)] : []) : []),
    ]),
    ...Object.values(provider?.exhausted ?? {}).map(mark => mark.until),
  ].filter(due => due > now);
}

/**
 * Marks the account a Turn ran on as out of quota for its provider until the reported reset (else the next hour). An
 * account-wide limit marks the same account for every subscription model of the same runtime (ADR-066 D4).
 */
export function markQuotaFailure(state: CollaborationState, models: Readonly<Record<string, BotExecutionTemplate>>,
  turn: { id: string; botId: string; provider: string }, deviceId: string, account: ProviderAccount, failure: TurnFailure, now: number,
  runtime?: BotProviderRuntimeAccess): void {
  const providers = modelsOnDevice(state, turn.botId, models, runtime);
  const failed = providers.find(row => row.key === turn.provider);
  const keys = new Set([turn.provider]);
  if (failure.scope === 'account' && failed && usesSubscription(failed)) {
    for (const row of providers) if (row.runtimeId === failed.runtimeId && usesSubscription(row)) keys.add(row.key);
  }
  const reset = failure.resetsAt === undefined ? 0 : Date.parse(failure.resetsAt);
  const until = reset > now ? reset : nextHour(now);
  const data = state.providers ??= {}, marks = data.exhausted ??= {};
  for (const provider of keys) {
    const id = markKey(deviceId, provider, account);
    if ((marks[id]?.until ?? 0) > until) continue;
    marks[id] = { deviceId, provider, account, until, turnId: turn.id, ...(failure.scope === undefined ? {} : { scope: failure.scope }) };
  }
}

/** Lifts every account's quota mark of `provider` on `deviceId`. */
export function clearQuotaFailure(state: CollaborationState, deviceId: string, provider: string): void {
  const marks = state.providers?.exhausted;
  if (!marks) return;
  for (const [id, mark] of Object.entries(marks)) if (mark.deviceId === deviceId && mark.provider === provider) delete marks[id];
}
