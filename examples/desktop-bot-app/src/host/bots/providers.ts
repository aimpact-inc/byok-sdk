/**
 * Which model can take work now, on which login, and in which order the owner wants them.
 *
 * {@link BotModels} answers it for one Bot at one moment, and `bots/product.ts` places turns with it. {@link Providers}
 * keeps what the answer depends on: the settings of the owner, the models without quota, and the last readings of the
 * accounts.
 */
import type { AttemptId } from '@byok-sdk/kernel';
import type { Runs } from '@byok-sdk/host';
import type { TurnView } from '@byok-sdk/bot-collaboration';
import type { Account as SignIn, Replaced } from '@byok-sdk/bot-collaboration/rules';
import type { Runtime, RuntimeModelCatalog, RuntimeModelEntry } from '@byok-sdk/runtime';
import type { TaskOfferPayload } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';
import type { CatalogModel, ModelCatalog, ModelTarget } from '../conversation/catalog.ts';
import { type EffectiveModelProfile, mergeModelProfileBase } from '../keys/model-profiles.ts';
import type { DaemonRuntimeAccess } from '../personal-host.ts';
import { desktopRuntimeInfo } from '../runtime-view.ts';
import type { ProviderConfiguration, ProviderExhaustionView, ProviderModelView, ProviderQuotaSummary, ProvidersView } from '../settings/types.ts';
import type { BotRow } from '../store/types.ts';
import { type HostRows, PROVIDERS, QUOTA, type QuotaMark, SETTINGS_KEY, type Stored } from './rows.ts';

/** What the daemon knows about the runtimes and logins of this computer. Every answer but {@link accountUsage} is from memory. */
export type RuntimeAccess = Pick<DaemonRuntimeAccess,
  'describe' | 'defaultAccountSubscription' | 'turnAdmitted' | 'turnWithheld' | 'accounts' | 'accountUsage'>;

/** `null` is the login that the runtime uses by itself. */
type Account = string | null;
type Usage = Awaited<ReturnType<RuntimeAccess['accountUsage']>>;
type UsageWindow = Extract<Usage, { kind: 'available' }>['windows'][number];

/** The last answer about an account. A try that failed does not change what was known before. */
interface Reading {
  readonly usage: Usage | { readonly kind: 'read_failed' };
  readonly readAt: number;
  readonly triedAt: number;
}

const HOUR_MS = 60 * 60_000;
/** When nobody says how long an account has no quota, it is tried again after this time. */
const THROTTLED_MS = 30_000;

/**
 * Why a model takes no work, as the window knows it (`failureText` in `statusCopy.ts`).
 * `tool_authorization_unsupported`: the owner has to let agents run without asking.
 */
export type WhyNot = 'model_unavailable' | 'tool_authorization_unsupported' | 'quota' | 'auth';

/** A model that can take work. */
export interface Usable {
  readonly model: CatalogModel;
  readonly profile: EffectiveModelProfile;
  /** The logins on which it can run, the one with the most quota first. */
  readonly accounts: readonly Account[];
}

/** What {@link BotModels} looks at. */
export interface ModelFacts {
  readonly bot: Pick<BotRow, 'id' | 'model'>;
  readonly catalog: ModelCatalog;
  readonly settings: ProviderConfiguration;
  readonly marks: readonly QuotaMark[];
  readonly readings: ReadonlyMap<string, Reading>;
  readonly runtime: RuntimeAccess;
  readonly device: string;
  /** What every turn of the Bot needs from a runtime. */
  readonly toolsets: readonly string[];
  readonly skills: readonly string[];
  readonly now: number;
}

/** The models of one Bot at one moment. */
export class BotModels {
  constructor(private readonly of: ModelFacts) {}

  /**
   * The model of the main thread and the logins that it can use. Without one that has quota it runs all the same, and the
   * owner sees what the vendor says. `isNight`: the run changes files, so it is no coordinator.
   */
  lead(isNight = false): Usable | WhyNot {
    const { bot, catalog, runtime, device } = this.of;
    const id = leadOf(this.of.settings, bot);
    const model = catalog.models.get(id);
    const rawDescriptor = model && runtime.describe(device, model.runtime);
    const mode = rawDescriptor && desktopRuntimeInfo(rawDescriptor).coordinator;
    if (model === undefined || mode === undefined) return 'model_unavailable';
    // A runtime that switches its own tools off has nothing to ask for.
    if ((isNight || mode !== 'tools-off') && runtime.turnWithheld(this.#work(model))) return 'tool_authorization_unsupported';
    const profile = this.#profile(model);
    return { model, profile, accounts: this.#accounts(model, profile) };
  }

  /** The model of a thread beside the main one. */
  worker(id: string): Usable | WhyNot {
    const model = this.of.catalog.models.get(id);
    if (model === undefined) return 'model_unavailable';
    const profile = this.#profile(model);
    const refused = this.#refusal(model, profile);
    if (refused !== null) return refused;
    const accounts = this.#accounts(model, profile);
    return accounts.length > 0 ? { model, profile, accounts } : this.#withoutAccount(model, profile);
  }

  /**
   * What a new thread can have: the model that the owner picked for it, or while that one takes no work all others, in the
   * order of the owner. `replaces` says that the picked one is missing.
   */
  forNewThread(): { readonly models: readonly Usable[]; readonly replaces: Replaced | null } {
    const all = this.#ranked().flatMap(model => {
      const usable = this.worker(model.id);
      return typeof usable === 'string' ? [] : [usable];
    });
    const picked = this.#pick()?.model;
    if (picked === undefined) return { models: all, replaces: null };
    const found = all.find(({ model }) => model.id === picked);
    if (found !== undefined) return { models: [found], replaces: null };
    return { models: all, replaces: { picked, reason: replacedFor(this.worker(picked)) } };
  }

  /** Models that take work as soon as the owner lets agents run without asking. */
  withheld(): readonly string[] {
    return this.#ranked().filter(({ id }) => this.worker(id) === 'tool_authorization_unsupported').map(({ id }) => id);
  }

  /** Why a new thread gets no model. The owner hears of a setting only when no model waits for something else. */
  whyNone(): WhyNot {
    const reasons = this.#ranked().map(({ id }) => this.worker(id));
    const order: readonly WhyNot[] = ['quota', 'auth', 'tool_authorization_unsupported'];
    return order.find(reason => reasons.includes(reason)) ?? 'model_unavailable';
  }

  /** The target of a turn on this login, with the effort that the owner picked together with the model. */
  target({ model }: Usable, account: Account, isWorker: boolean): ModelTarget {
    const pick = isWorker ? this.#pick() : undefined;
    const effort = pick?.model === model.id && !this.#isNativeDefault(model) ? pick.effort : undefined;
    return { ...model.target, ...(effort === undefined ? {} : { effort }), ...(account === null ? {} : { account }) };
  }

  /** A model that is gone picks nothing. */
  #pick() {
    const pick = this.of.settings.bots?.[this.of.bot.id]?.threadModel;
    return pick !== undefined && this.of.catalog.models.has(pick.model) ? pick : undefined;
  }

  /** The models that can work on a thread at all, in the order of the owner. */
  #ranked(): readonly CatalogModel[] {
    const rank = (model: CatalogModel) => this.#profile(model).priority ?? Number.MAX_SAFE_INTEGER;
    return [...this.of.catalog.models.values()].filter(model => this.#isKnown(model, this.#profile(model))).sort((one, other) => rank(one) - rank(other));
  }

  #profile(model: CatalogModel): EffectiveModelProfile {
    const { settings, bot } = this.of;
    return mergeModelProfileBase(model.modelProfile, model.logicalModelId, { ...settings.overlays?.[model.id], ...settings.bots?.[bot.id]?.overlays?.[model.id] });
  }

  #isKnown(model: CatalogModel, profile: EffectiveModelProfile): boolean {
    return profile.status === 'classified' || this.#isNativeDefault(model);
  }

  #isNativeDefault(model: CatalogModel): boolean {
    return isNativeDefault(model, this.of.runtime, this.of.device);
  }

  #work({ target }: CatalogModel) {
    const { device, toolsets, skills } = this.of;
    return { deviceId: device, payload: { target, requiredToolsets: [...toolsets], requiredSkills: [...skills] } };
  }

  #refusal(model: CatalogModel, profile: EffectiveModelProfile): WhyNot | null {
    const { runtime, device } = this.of;
    if (!this.#isKnown(model, profile) || !profile.enabled || profile.unavailable || !canWork(runtime, device, model.runtime)) return 'model_unavailable';
    const work = this.#work(model);
    if (runtime.turnWithheld(work)) return 'tool_authorization_unsupported';
    return runtime.turnAdmitted(work) ? null : 'model_unavailable';
  }

  #accounts(model: CatalogModel, profile: EffectiveModelProfile): readonly Account[] {
    const { marks, now } = this.of;
    return this.#pool(model, profile)
      .filter(account => !marks.some(mark => isLive(mark, now) && mark.provider === model.id && mark.account === account))
      .map(account => ({ account, load: this.#load(model, profile, account) }))
      .filter(({ load }) => load !== null)
      .sort((one, other) => Number(one.load) - Number(other.load))
      .map(({ account }) => account);
  }

  #pool(model: CatalogModel, profile: EffectiveModelProfile): readonly Account[] {
    const { runtime, device } = this.of;
    return usesSubscription(model, profile, runtime, device) ? subscriptionAccounts(runtime, device, model.runtime) : [null];
  }

  /** The used part of the quota. A login that nobody could read comes last, and `null` is one that cannot work. */
  #load(model: CatalogModel, profile: EffectiveModelProfile, account: Account): number | null {
    const { runtime, device, readings, now } = this.of;
    if (!usesSubscription(model, profile, runtime, device)) return 0;
    const reading = readings.get(readingKey(model.runtime, account));
    if (reading === undefined || reading.usage.kind === 'read_failed') return Number.MAX_VALUE;
    const { usage } = reading;
    if (usage.kind === 'reauth_required' || usage.kind === 'unavailable') return null;
    if (usage.kind === 'unsupported') return 0;
    if (usedUpUntil(model, usage, reading.readAt) > now) return null;
    return Math.max(0, ...windowsOf(model, usage.windows).map(({ usedRatio }) => usedRatio));
  }

  #withoutAccount(model: CatalogModel, profile: EffectiveModelProfile): WhyNot {
    const { marks, readings, now } = this.of;
    const pool = this.#pool(model, profile);
    const usages = pool.flatMap(account => readings.get(readingKey(model.runtime, account)) ?? []);
    const isUsedUp = usages.some(({ usage, readAt }) => usage.kind === 'available' && usedUpUntil(model, usage, readAt) > now);
    if (isUsedUp || marks.some(mark => isLive(mark, now) && mark.provider === model.id && pool.includes(mark.account))) return 'quota';
    return usages.some(({ usage }) => usage.kind === 'reauth_required') ? 'auth' : 'model_unavailable';
  }
}

/** The model that leads the main thread of a Bot. */
function leadOf(settings: ProviderConfiguration, bot: Pick<BotRow, 'id' | 'model'>): string {
  return settings.bots?.[bot.id]?.coordinator ?? settings.coordinator ?? bot.model;
}

function replacedFor(usable: Usable | WhyNot): Replaced['reason'] {
  if (usable === 'quota') return 'provider_exhausted';
  return usable === 'auth' ? 'reauth_required' : 'unavailable';
}

export function signInOf(account: Account): SignIn {
  return account === null ? { kind: 'default' } : { kind: 'named', name: account };
}

/** Of these logins the one that the thread has, because no other one can go on with its session. */
export function accountFor(accounts: readonly Account[], before: SignIn | null): Account {
  const kept = before === null ? undefined : before.kind === 'default' ? null : before.name;
  return kept !== undefined && accounts.includes(kept) ? kept : accounts[0] ?? null;
}

const isLive = (mark: QuotaMark, now: number): boolean => mark.until > now;

/** Runs a thread beside the main one: it can go on with a session, and read the folders of the owner. */
function canWork(runtime: RuntimeAccess, device: string, id: string): boolean {
  const descriptor = runtime.describe(device, id);
  return descriptor !== undefined && desktopRuntimeInfo(descriptor).readerResourceFolders && canResume(runtime, device, id);
}

export function canResume(runtime: RuntimeAccess, device: string, id: string): boolean {
  const descriptor = runtime.describe(device, id);
  return descriptor !== undefined && desktopRuntimeInfo(descriptor).capabilities.resume;
}

/** The usual model of a runtime whose own login pays for each use. It works on threads although nobody described it. */
function isNativeDefault(model: CatalogModel, runtime: RuntimeAccess, device: string): boolean {
  return model.id === model.runtime && model.logicalModelId === undefined && runtime.defaultAccountSubscription(device, model.runtime) === false;
}

function usesSubscription(model: CatalogModel, profile: EffectiveModelProfile, runtime: RuntimeAccess, device: string): boolean {
  if (isNativeDefault(model, runtime, device)) return false;
  const account = profile.status === 'classified' ? profile.quotaAccount?.value : undefined;
  return account === undefined ? model.target.selection.mode === 'subscription' : account !== 'api_key';
}

function subscriptionAccounts(runtime: RuntimeAccess, device: string, id: string): readonly Account[] {
  const named = runtime.describe(device, id)?.accounts === undefined ? []
    : runtime.accounts(device, id).filter(({ paused }) => !paused).map(account => account.id);
  return runtime.defaultAccountSubscription(device, id) === false ? named : [null, ...named];
}

const readingKey = (runtime: string, account: Account): string => JSON.stringify([runtime, account]);

/** The limits that count for this model. */
function windowsOf({ target: { selection } }: CatalogModel, windows: readonly UsageWindow[]): readonly UsageWindow[] {
  const id = 'modelId' in selection ? selection.modelId : undefined;
  return windows.filter(({ scope }) => scope === undefined || scope.kind === 'account' || scope.name === id);
}

/** Until when a reading says that nothing is left. 0 when something is. */
function usedUpUntil(model: CatalogModel, { windows, rateLimited }: Extract<Usage, { kind: 'available' }>, readAt: number): number {
  const ends = windowsOf(model, windows).filter(({ usedRatio }) => usedRatio >= 1).map(({ resetsAt }) => {
    const at = Date.parse(resetsAt ?? '');
    return Number.isFinite(at) ? at : readAt + THROTTLED_MS;
  });
  const until = Math.max(0, ...ends);
  if (until > readAt) return until;
  return rateLimited ? readAt + THROTTLED_MS : 0;
}

export interface ProvidersOptions {
  readonly rows: HostRows;
  readonly device: () => string;
  readonly runtime: RuntimeAccess;
  readonly adapters: readonly (Pick<Runtime, 'descriptor'> & { listModels?(options?: { signal?: AbortSignal }): Promise<RuntimeModelCatalog> })[];
  readonly catalog: () => ModelCatalog;
  readonly bot: (id: string) => Pick<BotRow, 'id' | 'model'> | undefined;
  /** Epoch ms. */
  readonly now: () => number;
  /** Something that Settings shows, or that places a turn, has changed: `Roster.changed('all')`. */
  readonly changed: () => Promise<void>;
  /** Hears of an account that could not be read. */
  readonly onError: (error: unknown) => void;
}

/** The two rows that every place of a turn depends on. */
export interface ProviderRows {
  readonly settings: Stored<ProviderConfiguration>;
  readonly quota: Stored<readonly QuotaMark[]>;
}

export class Providers {
  readonly #readings = new Map<string, Reading>();
  readonly #reading = new Set<string>();
  readonly #lists = new ModelLists();

  constructor(private readonly options: ProvidersOptions) {}

  async rows(): Promise<ProviderRows> {
    const { rows, device } = this.options;
    return { settings: await rows.read(PROVIDERS, SETTINGS_KEY), quota: await rows.read(QUOTA, device()) };
  }

  /** What these rows mean for a Bot now. */
  modelsOf(of: Pick<ModelFacts, 'bot' | 'catalog' | 'toolsets' | 'skills'>, { settings, quota }: ProviderRows): BotModels {
    this.#readAccounts();
    const { runtime, device, now } = this.options;
    return new BotModels({ ...of, settings: settings.value, marks: quota.value, readings: this.#readings, runtime, device: device(), now: now() });
  }

  /** The next time at which a model has quota again, epoch ms. Waiting turns are tried then. */
  async nextReset(): Promise<number | null> {
    const { quota } = await this.rows();
    const times = quota.value.map(({ until }) => until).filter(until => until > this.options.now());
    return times.length === 0 ? null : Math.min(...times);
  }

  /** The models that have no quota now, and which one leads the main thread of a Bot. */
  async quotaNow(): Promise<{ readonly exhausted: readonly ProviderExhaustionView[]; readonly leadOf: (bot: Pick<BotRow, 'id' | 'model'>) => string }> {
    const { settings, quota } = await this.rows();
    return { exhausted: this.#exhausted(quota.value), leadOf: bot => leadOf(settings.value, bot) };
  }

  /** Which models the computer takes now. No row tells when it changes, so the board compares it. */
  availability(): string {
    const { runtime, device, catalog } = this.options;
    return JSON.stringify([...catalog().models.values()].map(({ id, target }) => {
      const work = { deviceId: device(), payload: { target } };
      return [id, runtime.turnAdmitted(work), runtime.turnWithheld(work), runtime.accounts(device(), target.harnessId)];
    }));
  }

  /** Remembers that a model has no quota left, when a turn failed for that. Listens to `TurnLog`. */
  async heard({ view, attempt }: { readonly view: TurnView; readonly attempt: AttemptId | null }, runs: Pick<Runs, 'offer'>): Promise<void> {
    const { end } = view;
    if (attempt === null || end?.ending.kind !== 'failed' || end.ending.failure.kind !== 'quota') return;
    const { rows, device, changed } = this.options;
    const offer = await runs.offer(rows.tenant, attempt);
    const model = offer && this.#modelOf(offer.target);
    if (!model || offer.target.lane !== 'harness') return;
    const { resetsAt, scope } = end.ending.failure.quota;
    const reset = Date.parse(resetsAt ?? '');
    const until = reset > end.at ? reset : end.at + THROTTLED_MS;
    const mark = { account: offer.target.account ?? null, since: end.at, until, turn: String(end.turn), resetsAt, scope };
    const providers = scope === 'account' ? this.#sharing(model) : [model.id];
    await rows.edit(QUOTA, device(), marks => providers.reduce((all, provider) => withMark(all, { ...mark, provider }), marks));
    await changed();
  }

  async view(): Promise<ProvidersView> {
    this.#readAccounts();
    const { runtime, device, catalog, adapters, now, changed } = this.options;
    this.#lists.read(adapters, now(), changed);
    const deviceId = device();
    const { settings: { value: configuration }, quota: { value: marks } } = await this.rows();
    const exhausted = this.#exhausted(marks);
    const { models, choices, providers } = catalog();
    const rows = [...choices, ...providers].flatMap((choice): ProviderModelView[] => {
      const model = models.get(choice.id);
      if (model === undefined) return [];
      const rawDescriptor = runtime.describe(deviceId, model.runtime);
      const descriptor = rawDescriptor && desktopRuntimeInfo(rawDescriptor);
      const isDefault = isNativeDefault(model, runtime, deviceId);
      const effort = !isDefault && descriptor?.supportsEffort === true;
      const listed = this.#lists.find(model);
      const quota = isDefault ? undefined : this.#quotaOf(model.runtime);
      const used = exhausted.find(({ provider }) => provider === model.id);
      return [{
        id: model.id,
        label: model.label,
        runtime: model.runtime,
        ...(model.logicalModelId === undefined ? {} : { logicalModelId: model.logicalModelId }),
        ...(descriptor?.coordinator === undefined ? {} : { coordinator: descriptor.coordinator }),
        executor: canWork(runtime, deviceId, model.runtime),
        effort,
        ...(effort && listed?.effortLevels?.length ? { effortLevels: listed.effortLevels } : {}),
        ...(listed?.modelName === undefined ? {} : { modelName: listed.modelName }),
        ...(listed?.modelUnavailable === undefined ? {} : { modelUnavailable: listed.modelUnavailable }),
        admitted: runtime.turnAdmitted({ deviceId, payload: { target: model.target } }),
        keyProfile: model.keyProfile,
        effective: mergeModelProfileBase(model.modelProfile, model.logicalModelId, configuration.overlays?.[model.id]),
        ...(quota === undefined ? {} : { quota }),
        ...(used === undefined ? {} : { exhausted: used }),
      }];
    });
    return { deviceId, configuration, models: rows, exhausted };
  }

  /** @throws {BridgeError} for a model that cannot lead a main thread, or that cannot be picked for new threads. */
  async setConfiguration(configuration: ProviderConfiguration): Promise<ProvidersView> {
    this.#check(configuration);
    await this.options.rows.edit(PROVIDERS, SETTINGS_KEY, () => configuration);
    await this.options.changed();
    return this.view();
  }

  /** The owner wants the model to be tried again now. */
  async clearExhaustion(device: string, provider: string): Promise<ProvidersView> {
    await this.options.rows.edit(QUOTA, device, marks => marks.some(mark => mark.provider === provider)
      ? marks.filter(mark => mark.provider !== provider) : marks);
    await this.options.changed();
    return this.view();
  }

  #check(configuration: ProviderConfiguration): void {
    const { catalog, runtime, device, bot } = this.options;
    const { models } = catalog();
    const descriptorOf = (id: string | undefined) => {
      const model = id === undefined ? undefined : models.get(id);
      const raw = model && runtime.describe(device(), model.runtime);
      return raw && desktopRuntimeInfo(raw);
    };
    for (const { coordinator } of [configuration, ...Object.values(configuration.bots ?? {})]) {
      if (coordinator !== undefined && descriptorOf(coordinator)?.coordinator === undefined) {
        throw new BridgeError('invalid_params', `invalid_coordinator_model: Invalid coordinator model: ${coordinator}`);
      }
    }
    for (const [id, { threadModel: pick }] of Object.entries(configuration.bots ?? {})) {
      if (pick === undefined) continue;
      const known = bot(id);
      const lead = models.get(known === undefined ? configuration.bots?.[id]?.coordinator ?? configuration.coordinator ?? '' : leadOf(configuration, known));
      const model = models.get(pick.model);
      // The main thread and the picked model share one runtime, so a pick never changes who pays.
      if (model === undefined || lead === undefined || model.runtime !== lead.runtime) {
        throw new BridgeError('invalid_params', `invalid_thread_model: Invalid thread model: ${pick.model}`);
      }
      if (pick.effort !== undefined && (isNativeDefault(model, runtime, device()) || !/^[\x21-\x7e]{1,64}$/u.test(pick.effort)
        || descriptorOf(pick.model)?.supportsEffort !== true)) {
        throw new BridgeError('invalid_params', `invalid_thread_model: Invalid thread model effort: ${pick.effort}`);
      }
    }
  }

  /** For each model whose logins are all used up the one that comes back first. */
  #exhausted(marks: readonly QuotaMark[]): readonly ProviderExhaustionView[] {
    const { runtime, device, now, catalog } = this.options;
    const live = marks.filter(mark => isLive(mark, now()));
    return [...new Set(live.map(({ provider }) => provider))].flatMap(provider => {
      const own = live.filter(mark => mark.provider === provider);
      const model = catalog().models.get(provider);
      const pool = model !== undefined && this.#isSubscribed(model) ? subscriptionAccounts(runtime, device(), model.runtime) : [null];
      if (!pool.every(account => own.some(mark => mark.account === account))) return [];
      const { until, turn, scope } = own.reduce((first, mark) => mark.until < first.until ? mark : first);
      const known = scope === 'account' || scope === 'model' || scope === 'unknown' ? { scope } as const : {};
      return [{ deviceId: device(), provider, until, turnId: turn, ...known }];
    });
  }

  /** The model that an offer was made for. A model that the owner has changed since then is not found. */
  #modelOf(target: TaskOfferPayload['target']): CatalogModel | undefined {
    if (target.lane !== 'harness') return undefined;
    const same = JSON.stringify([target.harnessId, target.selection]);
    return [...this.options.catalog().models.values()].find(model => JSON.stringify([model.target.harnessId, model.target.selection]) === same);
  }

  /** All models that the same login pays for. */
  #sharing(failed: CatalogModel): readonly string[] {
    if (!this.#isSubscribed(failed)) return [failed.id];
    return [...this.options.catalog().models.values()].filter(model => model.runtime === failed.runtime && this.#isSubscribed(model)).map(({ id }) => id);
  }

  #isSubscribed(model: CatalogModel): boolean {
    const { runtime, device } = this.options;
    return usesSubscription(model, mergeModelProfileBase(model.modelProfile, model.logicalModelId), runtime, device());
  }

  #quotaOf(runtime: string): ProviderQuotaSummary | undefined {
    const { runtime: access, device } = this.options;
    const reading = subscriptionAccounts(access, device(), runtime).flatMap(account => this.#readings.get(readingKey(runtime, account)) ?? [])[0];
    if (reading === undefined) return undefined;
    const { usage, readAt } = reading;
    if (usage.kind !== 'available') return { kind: usage.kind, readAt };
    return {
      kind: 'available',
      readAt,
      rateLimited: usage.rateLimited,
      windows: usage.windows.map(({ usedRatio, scope, resetsAt }) => ({
        usedRatio, ...(scope === undefined ? {} : { scope }), ...(resetsAt === undefined ? {} : { resetsAt }),
      })),
    };
  }

  /** Reads each login again that nobody has read in this hour. Nobody waits for it. */
  #readAccounts(): void {
    const { catalog, runtime, device, now, changed, onError } = this.options;
    const subscribed = new Set([...catalog().models.values()].filter(model => this.#isSubscribed(model)).map(model => model.runtime));
    for (const id of subscribed) {
      for (const account of subscriptionAccounts(runtime, device(), id)) {
        const key = readingKey(id, account);
        const before = this.#readings.get(key);
        if (this.#reading.has(key) || (before !== undefined && now() < readAgainAt(before))) continue;
        this.#reading.add(key);
        void this.#readAccount(id, account, before).then(async isNews => {
          this.#reading.delete(key);
          if (isNews) await changed();
        }).catch(onError);
      }
    }
  }

  /** Whether the answer says something else than before. */
  async #readAccount(runtime: string, account: Account, before: Reading | undefined): Promise<boolean> {
    const { runtime: access, device, now } = this.options;
    const key = readingKey(runtime, account);
    try {
      const usage = await access.accountUsage(device(), runtime, account);
      this.#readings.set(key, { usage, readAt: now(), triedAt: now() });
      return JSON.stringify(before?.usage) !== JSON.stringify(usage);
    } catch {
      this.#readings.set(key, before === undefined ? { usage: { kind: 'read_failed' }, readAt: now(), triedAt: now() } : { ...before, triedAt: now() });
      return false;
    }
  }
}

function readAgainAt({ usage, triedAt }: Reading): number {
  return usage.kind === 'available' && usage.rateLimited ? triedAt + THROTTLED_MS : (Math.floor(triedAt / HOUR_MS) + 1) * HOUR_MS;
}

/** A mark never gets shorter: two turns can fail at once, and only one of them knows the time. */
function withMark(marks: readonly QuotaMark[], mark: QuotaMark): readonly QuotaMark[] {
  const isSame = (other: QuotaMark) => other.provider === mark.provider && other.account === mark.account;
  if (marks.some(other => isSame(other) && other.until > mark.until)) return marks;
  return [...marks.filter(other => !isSame(other) && other.until > mark.since), mark];
}

/** A list is read again after this time, and after the shorter one when it could not be read. */
const LIST_MS = 5 * 60_000;
const LIST_AGAIN_MS = 60_000;

/** The models that each runtime says it has. Settings shows their names and efforts, and which one is missing. */
class ModelLists {
  readonly #lists = new Map<string, readonly RuntimeModelEntry[]>();
  readonly #readAgainAt = new Map<string, number>();

  /** Begins to read what is too old. `changed` hears of a list that is not the same as before. */
  read(adapters: ProvidersOptions['adapters'], now: number, changed: () => Promise<void>): void {
    for (const adapter of adapters) {
      const { id } = adapter.descriptor();
      if (adapter.listModels === undefined || now < (this.#readAgainAt.get(id) ?? 0)) continue;
      this.#readAgainAt.set(id, now + LIST_AGAIN_MS);
      void adapter.listModels({ signal: AbortSignal.timeout(30_000) }).then(async (listed: RuntimeModelCatalog) => {
        if (listed.kind !== 'ok') return;
        this.#readAgainAt.set(id, now + LIST_MS);
        const isSame = JSON.stringify(this.#lists.get(id)) === JSON.stringify(listed.models);
        this.#lists.set(id, listed.models);
        if (!isSame) await changed();
      }).catch(() => { /* The last list stays, and the next view tries again. */ });
    }
  }

  /** `undefined` until the list is read, and for a model that runs with a saved key. */
  find({ runtime, target: { selection } }: CatalogModel): Pick<ProviderModelView, 'effortLevels' | 'modelName' | 'modelUnavailable'> | undefined {
    const list = this.#lists.get(runtime);
    if (list === undefined || (selection.mode !== 'subscription' && selection.mode !== 'device-default')) return undefined;
    const entry = selection.mode === 'subscription'
      ? list.find(({ id }) => id === selection.modelId) ?? list.find(({ resolvedId }) => resolvedId === selection.modelId)
      : list.find(known => known.default === true || known.id === 'default');
    if (entry === undefined) return { modelUnavailable: 'not_listed' };
    const { effortLevels, displayName, disabled } = entry;
    return {
      ...(effortLevels === undefined ? {} : { effortLevels }),
      ...(displayName === undefined ? {} : { modelName: displayName }),
      ...(disabled === undefined ? {} : { modelUnavailable: disabled.reason }),
    };
  }
}
