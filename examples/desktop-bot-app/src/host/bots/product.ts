/** Where the turns of the Bots run and what they can use: the answers of the desktop to the Host. */
import {
  type BotId, type Choice, type DreamPlacement, type MessageEgress, type Model, type OutcomeOffer, type Place, type Placed, type Product, Reader,
  type ThreadId, Views, botId,
} from '@byok-sdk/bot-collaboration/next';
import { DEFAULT_LIMITS, type Limits, type Root, type Spent, type Thread, isMain, nextTurn, spentBy } from '@byok-sdk/bot-collaboration/next/rules';
import { type TenantId, hash, installationId } from '@byok-sdk/kernel';
import type { RowCheck } from '@byok-sdk/store';
import { AGENT_EGRESS_POLICY, type ModelCatalog } from '../conversation/catalog.ts';
import type { HostStore } from '../store/store.ts';
import type { BotRow } from '../store/types.ts';
import type { Offer } from './action-registry.ts';
import { OWNER, type TopicSpend, purposeOf, topicThread } from './contract.ts';
import { type BotModels, type Providers, type RuntimeAccess, type Usable, type WhyNot, accountFor, canResume, signInOf } from './providers.ts';
import { type HostRows, STAMP, again } from './rows.ts';

/** The device has this long to take the introduction of a Bot, and then a run. */
const WAIT_MS = 60_000;
const NIGHT_MS = 15 * 60_000;
/** A Bot chooses among at most so many models. */
const MODELS_MAX = 16;

/** The window reads the answer while it is written, so the agent sends it as a message too. */
const MESSAGE: MessageEgress = {
  requirement: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 65_536 },
  context: { destinationBinding: 'owner', freshnessCursor: 'desktop' },
};

/** The tools and skills of this computer, as they are switched now. It only reads memory. */
export interface ToolSwitches {
  /** The toolsets that this Bot has beside the ones that the owner picked for it. */
  givenTo(bot: string): readonly string[];
  isToolsetOff(id: string): boolean;
  isSkillOff(id: string): boolean;
  /** Changes when the definition of one of these toolsets changes. */
  versionOf(toolsets: readonly string[]): string;
}

export interface DesktopProductOptions {
  readonly rows: HostRows;
  readonly store: Pick<HostStore, 'bot' | 'topic' | 'topicBots' | 'loggedRoots' | 'firstUnlogged'>;
  readonly providers: Providers;
  readonly catalog: () => ModelCatalog;
  readonly runtime: RuntimeAccess;
  readonly device: () => string;
  /** How many runs the computer takes at once. */
  readonly deviceLimit: number;
  readonly tools: ToolSwitches;
  /** The owner lets agents run without asking. */
  readonly runsWithoutAsking: () => boolean;
  readonly offer: (bot: BotId) => Offer;
  /** The models that tidy the memory at night, the preferred one first. */
  readonly nightModels: () => readonly string[];
  /** The IANA time zones of routines. */
  readonly timeZones: readonly string[];
  /** Epoch ms. */
  readonly now: () => number;
}

/** What a start takes from a Bot and from Settings, read at one moment. */
interface Snapshot {
  readonly bot: BotRow;
  readonly catalog: ModelCatalog;
  readonly toolsets: readonly string[];
  readonly skills: readonly string[];
  readonly toolsVersion: string;
  readonly digest: string;
}

/** A Bot that is ready to work. `basis` are the rows that have to stay as they are until its turn starts. */
interface Ready extends Snapshot {
  readonly models: BotModels;
  readonly basis: readonly RowCheck[];
}

export class DesktopProduct implements Product {
  /** What {@link place} offered to a thread, for {@link outcomeOffer} of the same start. Both have to name the same actions. */
  readonly #offers = new WeakMap<Thread, Offer>();
  readonly #spending: TopicSpending;

  constructor(private readonly options: DesktopProductOptions) {
    this.#spending = new TopicSpending(options);
  }

  /** Whether the Bot is ready to work: see `BotRoster`. */
  async isReady(bot: string): Promise<boolean> {
    return (await this.options.rows.read(STAMP, bot)).value !== null;
  }

  /** Tells the Host the new state of a Bot. From then on no turn starts with an older one. */
  stamp(bot: string): Promise<void> {
    const { rows } = this.options;
    return again(async () => {
      const stamp = await rows.read(STAMP, bot);
      const now = this.#snapshot(bot);
      if (now !== null && now.digest !== stamp.value) await rows.write(stamp, now.digest);
    });
  }

  async place(_tenant: TenantId, thread: Thread): Promise<Placed> {
    const found = await this.#look(thread.bot);
    if (!('models' in found)) return found;
    const { models } = found;
    if (isMain(thread)) return this.#at(thread, found, models.lead());
    if (thread.provider !== null) return this.#at(thread, found, models.worker(thread.provider));
    // The Host asks for the choice only after the place, so the thread gets the first model of the same list here.
    return this.#at(thread, found, models.forNewThread().models[0] ?? models.whyNone());
  }

  async choice(_tenant: TenantId, bot: BotId): Promise<Choice> {
    const nothing = { models: [], withheld: [], replaces: null, accounts: [], limits: null };
    const found = await this.#look(bot);
    if (!('models' in found)) return { ...nothing, basis: found.basis };
    const { models, replaces } = found.models.forNewThread();
    return { ...nothing, models: models.slice(0, MODELS_MAX).map(modelOf), withheld: found.models.withheld(), replaces, basis: found.basis };
  }

  async outcomeOffer(_tenant: TenantId, thread: Thread): Promise<OutcomeOffer> {
    const { offer, timeZones } = this.options;
    const { draftChoices } = this.#offers.get(thread) ?? offer(thread.bot);
    return { actions: null, timeZones, confirmable: null, draftChoices };
  }

  async messageEgress(): Promise<MessageEgress> {
    return MESSAGE;
  }

  async dreamPlacement(_tenant: TenantId, thread: Thread): Promise<DreamPlacement> {
    const found = await this.#look(thread.bot);
    const preferred = this.options.nightModels();
    if (!('models' in found)) return { placed: found, fallback: null, maxDurationMs: NIGHT_MS };
    for (const id of preferred) {
      const usable = found.models.worker(id);
      if (typeof usable !== 'string') return { placed: await this.#at(thread, found, usable), fallback: false, maxDurationMs: NIGHT_MS };
    }
    return { placed: await this.#at(thread, found, found.models.lead(true)), fallback: preferred.length > 0, maxDurationMs: NIGHT_MS };
  }

  /** What a topic has cost. */
  get spending(): TopicSpend {
    return this.#spending;
  }

  async #at(thread: Thread, found: Ready, usable: Usable | WhyNot): Promise<Placed> {
    if (typeof usable === 'string') return { kind: 'nowhere', reason: usable, basis: found.basis };
    const { runtime, device, deviceLimit, offer } = this.options;
    const { model, accounts } = usable;
    const account = accountFor(accounts, thread.account);
    const offered = offer(thread.bot);
    this.#offers.set(thread, offered);
    const place: Place = {
      device: installationId(device()),
      deviceLimit,
      provider: model.id,
      runtime: model.runtime,
      account: signInOf(account),
      canResume: canResume(runtime, device(), model.runtime),
      target: found.models.target(usable, account, !isMain(thread)),
      toolsets: found.toolsets,
      skills: found.skills,
      toolsVersion: found.toolsVersion,
      actions: offered.names,
      egress: AGENT_EGRESS_POLICY,
      limits: await this.#spending.limitsOf(thread),
      waitMs: WAIT_MS,
      basis: found.basis,
    };
    return { kind: 'at', place };
  }

  /**
   * Reads the Bot, and makes sure that the stamp says the same. The two differ after a crash between the two files, and
   * while an edit is being saved. The stamp is read first, so an old state never replaces a newer one.
   */
  #look(bot: BotId): Promise<Ready | Extract<Placed, { kind: 'nowhere' }>> {
    const { rows, providers } = this.options;
    return again(async () => {
      const stamp = await rows.read(STAMP, bot);
      const saved = await providers.rows();
      const now = this.#snapshot(bot);
      if (now === null || stamp.value === null) return { kind: 'nowhere', reason: 'model_unavailable', basis: [stamp.check] };
      const models = providers.modelsOf(now, saved);
      const { check } = stamp.value === now.digest ? stamp : await rows.write(stamp, now.digest);
      return { ...now, models, basis: [check, saved.settings.check, saved.quota.check] };
    });
  }

  /** `null` when there is no such Bot. Nothing is awaited here, so all of it is from one moment. */
  #snapshot(id: string): Snapshot | null {
    const { store, tools, runsWithoutAsking } = this.options;
    const bot = store.bot(id);
    if (bot === undefined) return null;
    const catalog = this.options.catalog();
    const toolsets = [...new Set([...tools.givenTo(id), ...bot.toolsets ?? []])].filter(toolset => !tools.isToolsetOff(toolset));
    const skills = (bot.skills ?? []).filter(skill => !tools.isSkillOff(skill));
    const toolsVersion = tools.versionOf(toolsets);
    const targets = [...catalog.models.values()].map(model => [model.id, model.target]);
    const digest = hash([bot.model, bot.archived, toolsets, skills, toolsVersion, runsWithoutAsking(), targets]);
    return { bot, catalog, toolsets, skills, toolsVersion, digest };
  }
}

/** The model as the main thread sees it when it chooses. It never says how much quota is left, because that changes all the time. */
function modelOf({ model, profile }: Usable): Model {
  const owner = profile.note === undefined ? [] : [`The owner says: ${profile.note.value}`];
  if (profile.status === 'unclassified') return { id: model.id, note: owner[0] ?? null };
  const { tier, capabilities, bestFor } = profile;
  const facts = [
    tier.value === 'deep' ? 'For hard work' : 'For quick work',
    ...(capabilities.length === 0 ? [] : [`good at ${capabilities.map(({ value }) => value.replaceAll('_', ' ')).join(', ')}`]),
    ...(bestFor === undefined ? [] : [bestFor.value]),
  ];
  return { id: model.id, note: [facts.join('; '), ...owner].join('. ') };
}

/** The work of the topics. The spending of one post is that of its root, which counts everything that the post started. */
class TopicSpending implements TopicSpend {
  constructor(private readonly options: Pick<DesktopProductOptions, 'rows' | 'store' | 'now'>) {}

  async of(topic: string): Promise<Spent> {
    return sumOf(await this.#roots(topic), this.options.now());
  }

  /** The work of a topic gets what the rest of the topic has left. */
  async limitsOf(thread: Thread): Promise<Limits> {
    const purpose = purposeOf(thread.id);
    if (purpose.kind !== 'topic') return DEFAULT_LIMITS;
    const { budget } = this.options.store.topic(purpose.topic);
    if (budget === null) return DEFAULT_LIMITS;
    const root = nextTurn(thread)?.root;
    const others = (await this.#roots(purpose.topic)).filter(({ id }) => id !== root);
    return { ...DEFAULT_LIMITS, tokens: Math.max(0, budget - sumOf(others, this.options.now()).tokens) };
  }

  /** The turn log has those of the turns that all listeners have heard of. The Host has the others. */
  async #roots(topic: string): Promise<readonly Root[]> {
    const { rows, store } = this.options;
    const reader = new Reader(rows.store);
    const views = new Views(rows.store);
    const threads: ThreadId[] = store.topicBots(topic).map(({ botId: bot }) => topicThread(topic, botId(bot)));
    const ids = new Set(store.loggedRoots(threads));
    for (const id of threads) {
      if (await reader.thread(rows.tenant, id) === null) continue;
      for (let which: Parameters<Views['turns']>[3] | null = { after: store.firstUnlogged(id) - 1 }; which !== null;) {
        const page: Awaited<ReturnType<Views['turns']>> = await views.turns(rows.tenant, OWNER, id, which);
        for (const { turn } of page.items) ids.add(turn.root);
        which = page.next;
      }
    }
    const roots = await Promise.all([...ids].map(id => reader.root(rows.tenant, id as Root['id'])));
    return roots.filter(root => root !== null);
  }
}

function sumOf(roots: readonly Root[], now: number): Spent {
  return roots.map(root => spentBy(root, now)).reduce((sum, { ms, tokens }) => ({ ms: sum.ms + ms, tokens: sum.tokens + tokens }), { ms: 0, tokens: 0 });
}

/** The zone of this computer and UTC. */
export function localTimeZones(local: string = Intl.DateTimeFormat().resolvedOptions().timeZone): readonly string[] {
  const zone = zoneOf(local);
  return zone === null || zone === 'UTC' || zone === 'Etc/UTC' ? ['UTC'] : [zone, 'UTC'];
}

/** The usual name of a zone. `null` for one that this version of Node does not know. */
function zoneOf(name: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}
