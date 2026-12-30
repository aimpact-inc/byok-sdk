/** Starts the next turn of a thread: finds its place, introduces the Bot to the device and makes the offer. */
import { Home, type Runs } from '@byok-sdk/host';
import { ExtensionError, type Registry } from '@byok-sdk/host/extensions';
import { type InstallationId, type TenantId, runId } from '@byok-sdk/kernel';
import { ByokCloudError, type CloudErrorCode, type RowCheck, StoreNotRegisteredError } from '@byok-sdk/store';
import {
  type Opening, OfferError, type Proposable, digestOf, freezeOpening, hasTaskTools, introduction, makeOffer, memoryOf, messageOf, name, openingDigest,
} from '../content/index.js';
import type { ThreadId } from '../ids.js';
import { SEND, blockedMessage } from '../messaging/out.js';
import { type Queued, type Thread, type Turn, isDream, isMain, nextTurn, turnImages } from '../rules/index.js';
import { BotError, type Bots, type Profile } from '../store/index.js';
import { THREADS, TURNS, roomOf } from '../store/rows.js';
import { change, load } from '../store/table.js';
import { type Context, contextOf, requestIn, stateOf } from './context.js';
import { offeredAction } from './ear.js';
import { type Night, nightOf } from './night.js';
import type { Place, Placed, Product } from './product.js';
import { TOLD } from './rows.js';

/** How often a start begins again because something changed while it was prepared. */
const MAX_OUTDATED = 4;
/**
 * The pause before a device gets an introduction again that it refused. It ends a loop with a device that refuses every
 * one.
 */
const ASK_AGAIN_MS = 60n * 1000n;

/**
 * The room where a turn waits after its start was tried, see `FreedRoom.row`. `null` when it waits for no room, or for
 * the introduction of its Bot.
 */
export type WaitsIn = string | null;

/** The text that stands before every run of a Bot. */
export function introductionOf(profile: Pick<Profile, 'name' | 'instructions'>): string {
  return introduction(profile.name, profile.instructions);
}

/** The turn whose start is prepared. */
interface Next {
  readonly tenant: TenantId;
  readonly thread: Thread;
  readonly queued: Queued;
  readonly turn: Turn;
  readonly turnRevision: number;
  readonly now: bigint;
  /** Rows that decide where and how the turn runs. It grows with what was read. */
  readonly basis: RowCheck[];
}

export class Starts {
  readonly #runs: Runs;
  readonly #bots: Bots;
  readonly #product: Product;
  readonly #registry: Registry;

  constructor({ runs, bots, product, registry }: { readonly runs: Runs; readonly bots: Bots; readonly product: Product; readonly registry: Registry }) {
    this.#runs = runs;
    this.#bots = bots;
    this.#product = product;
    this.#registry = registry;
  }

  /** Starts the next turn of a thread, or lets it wait, or blocks it. */
  async start(tenant: TenantId, id: ThreadId, now: bigint): Promise<WaitsIn> {
    for (let tries = 1; ; tries += 1) {
      try {
        return await this.#tryStart(tenant, id, now);
      } catch (error) {
        // Somebody else changed something, and the next try sees that. When it goes on, a run that is no turn has the lane
        // of the thread, and then the caller has to hear of it.
        const isOutdated = error instanceof BotError
          && (error.code === 'outdated' || error.refusal === 'thread_busy' || error.refusal === 'nothing_to_start');
        if (!isOutdated || tries === MAX_OUTDATED) throw error;
      }
    }
  }

  async #tryStart(tenant: TenantId, id: ThreadId, now: bigint): Promise<WaitsIn> {
    const { store } = this.#bots;
    const found = await load(store, tenant, THREADS, id);
    if (!found) throw new BotError('not_found');
    const thread = found.value;
    const queued = nextTurn(thread);
    if (!queued) return null;
    const turn = await load(store, tenant, TURNS, queued.turn);
    if (!turn) throw new BotError('not_found');
    // The owner can clear the context while the product looks for a place, and then nothing from before it may be told.
    const basis = [{ area: THREADS.area, key: id, revision: found.revision }];
    const next: Next = { tenant, thread, queued, turn: turn.value, turnRevision: turn.revision, now, basis };
    let night: Night | null = null;
    try {
      const request = await requestIn(store, tenant, next.turn);
      if (request === null) throw new OfferError('this version of the Host cannot give this request to an agent');
      if (!isDream(next.turn)) return await this.#offer(next, request, await this.#product.place(tenant, thread), null);
      night = await nightOf({ product: this.#product, store, tenant, thread, turn: next.turn, request }, Number(now));
      return await this.#offer(next, night.request, night.placed, night);
    } catch (error) {
      const reason = whyNever(error);
      if (reason === null) throw error;
      await this.#giveUp(next, reason, night);
      return null;
    }
  }

  /** @throws {OfferError} when the turn cannot start until somebody changes something. */
  async #offer(next: Next, request: string, placed: Placed, night: Night | null): Promise<WaitsIn> {
    const { tenant, thread, queued, turn, turnRevision, now, basis } = next;
    const product = this.#product;
    if (placed.kind === 'nowhere') {
      basis.push(...placed.basis);
      throw new OfferError(placed.reason);
    }
    const { place } = placed;
    if (place.deviceLimit < 2) throw new RangeError(`deviceLimit (${place.deviceLimit}) must be at least 2: one place is kept for main threads`);
    basis.push(...place.basis);
    const hasModel = isMain(thread) || thread.provider !== null;
    const choice = hasModel ? null : await product.choice(tenant, thread.bot);
    if (choice) basis.push(...choice.basis);
    const context = await contextOf(this.#bots.store, tenant, thread, turn);
    // The owner can describe the Bot anew while the product looks for a place.
    basis.push(context.profileIs);
    const actions = this.#proposable(place.actions);
    const home = await this.#introduce(next, place.device, BigInt(place.waitMs), context.profile);
    if (!home) return null;

    const egress = night ? null : await product.messageEgress?.(tenant, thread, turn) ?? null;
    const role = night ? 'dream' : isMain(thread) ? 'main' : 'worker';
    const opening: Opening = {
      bot: thread.bot,
      role,
      memory: memoryOf(role, turn.authority),
      hasTaskTools: hasTaskTools(role, turn, product.mainUsesTaskTools?.(place) === true),
      target: place.target,
      toolsets: listOf(place.toolsets),
      skills: listOf(place.skills),
      toolsVersion: place.toolsVersion,
      actions,
      messageEgress: egress?.requirement ?? null,
      maxDurationMs: night?.maxDurationMs ?? null,
    };
    const frozen = freezeOpening(opening, night ? null : await product.outcomeOffer?.(tenant, thread, turn) ?? null);
    const envelope = { profileRevision: String(home.revision), egress: place.egress };
    const message = await this.#message(next, context, frozen.actions);
    const started = await this.#bots.start(tenant, {
      thread: thread.id,
      turn: turn.id,
      turnRevision,
      run: runId(name(turn.id, 'run', queued.tries)),
      owner: context.profile.owner,
      setup: {
        provider: place.provider,
        runtime: place.runtime,
        account: place.account,
        opening: openingDigest(frozen, envelope),
        canResume: place.canResume && !mayHaveBroken(thread),
      },
      replaces: choice?.replaces ?? null,
      device: place.device,
      deviceLimit: place.deviceLimit,
      limits: place.limits,
      wait: BigInt(place.waitMs),
      basis,
      beside: [...message.beside, ...night?.started ?? []],
      exhausted: async before => isDream(turn) ? [] : blockedMessage(this.#bots.store, tenant, before, turn, 'budget_exhausted', Number(now)),
    }, plan => ({
      offer: makeOffer(frozen, { plan, earlier: context.earlier, message: message.text(request, plan.kind === 'fresh'), images: turnImages(turn) }, envelope),
      ...(egress ? { messageContext: egress.context } : {}),
    }), now);
    return started.kind === 'waits' ? roomOf(started.full, thread.bot, place.device) : null;
  }

  /** What stands around the request, and the rows that say that the thread was told. */
  async #message({ tenant, thread, turn }: Next, { items, refused, news }: Context, actions: readonly Proposable[]) {
    if (isDream(turn)) return { beside: [], text: (request: string) => request };
    const { store } = this.#bots;
    const state = await stateOf(this.#bots, this.#product, tenant, thread, actions);
    const digest = state && digestOf(state);
    const before = await load(store, tenant, TOLD, thread.id);
    // Only a turn that ended well has certainly read its message.
    const hasRead = before !== null && before.value.turn === thread.last?.turn && thread.last.ending.kind === 'succeeded';
    const isKnown = hasRead && before.value.state === digest;
    return {
      beside: [change(TOLD, { thread: thread.id, turn: turn.id, state: digest, news: items }, before?.revision ?? null)],
      text: (request: string, isFresh: boolean) => messageOf(request, { state: isFresh || !isKnown ? state : null, refused, news }),
    };
  }

  /** Of these actions, each once. */
  #proposable(names: readonly string[]): readonly Proposable[] {
    return [...new Set(names)].sort().map(name => {
      const offered = name === SEND ? null : offeredAction(this.#registry, name);
      if (!offered) throw new OfferError(`the Host does not offer the action ${JSON.stringify(name)} to Bots`);
      const { about, connector, repeatable } = offered.definition;
      return { name, description: about.description, inputSchema: about.inputSchema, hasAccount: connector !== null, isRepeatable: repeatable };
    });
  }

  /**
   * Gives the device the introduction of the Bot. `null` while the device owes the answer, which wakes the thread.
   *
   * @throws {OfferError} when the device does not take it.
   */
  async #introduce({ tenant, thread, queued, now, basis }: Next, device: InstallationId, wait: bigint, profile: Profile): Promise<Home | null> {
    const text = introductionOf(profile);
    const before = await Home.load(this.#bots.store, tenant, device, thread.bot);
    const refusedAt = before?.home.text === text ? before.home.refusedAt : null;
    if (before && refusedAt !== null && now < refusedAt + ASK_AGAIN_MS) {
      basis.push(before.check);
      throw new OfferError('the device does not take the instructions of this Bot');
    }
    const given = await this.#runs.giveHome(tenant, device, thread.bot, text, now);
    const { home, check } = given;
    if (home.waitsSince !== null) {
      const since = BigInt(queued.since);
      const until = (home.waitsSince > since ? home.waitsSince : since) + wait;
      if (until > now) {
        await this.#bots.waitFor(tenant, thread.id, given, until, now);
        return null;
      }
      basis.push(check);
      throw new OfferError('the device did not say in time that it has the instructions of this Bot');
    }
    basis.push(check);
    return home;
  }

  /** The turn waits for the owner. A night does not: nobody has to act for it, so it ends. */
  async #giveUp({ tenant, thread, turn, turnRevision, now, basis }: Next, reason: string, night: Night | null): Promise<void> {
    const of = { thread: thread.id, turn: turn.id };
    const read = [...basis, { area: TURNS.area, key: turn.id, revision: turnRevision }];
    if (isDream(turn)) {
      await this.#bots.execute(tenant, { basis: read, beside: night?.skipped ?? [], intent: { kind: 'cancel_turn', ...of } }, now);
      return;
    }
    const message = await blockedMessage(this.#bots.store, tenant, thread, turn, 'no_offer', Number(now));
    // Another Host can block the turn at the same time, and then the message is there.
    const isNew = message.map(({ area, key }) => ({ area, key, revision: null }));
    await this.#bots.execute(tenant, { basis: [...read, ...isNew], beside: message, intent: { kind: 'block', ...of, reason } }, now);
  }
}

/** For these, the same offer to the same device fails in the same way each time. */
const PERMANENT: ReadonlySet<CloudErrorCode> = new Set<CloudErrorCode>(['agent_capability_missing', 'invalid_request', 'coordination_input_invalid']);

/** Why trying again would not help, for the owner. `null` for an error that can pass. */
function whyNever(error: unknown): string | null {
  if (error instanceof OfferError) return error.message;
  // Only the owner or the product can pair it again or name another one.
  if (error instanceof StoreNotRegisteredError) return 'the device of this Bot is not paired with the Host any more';
  return error instanceof ByokCloudError && PERMANENT.has(error.code) ? error.message : null;
}

/** An empty list of a product means none. */
function listOf(names: readonly string[] | null): readonly string[] | null {
  return names?.length === 0 ? null : names;
}

/**
 * The last turn failed without a reason that the device knows. An agent that cannot open its old session after the claim
 * looks like this too, and then no later turn could go on with it.
 */
function mayHaveBroken({ last }: Thread): boolean {
  if (last?.ending.kind !== 'failed' || last.ending.failure.kind !== 'run') return false;
  return ['unknown', 'runtime_exited'].includes(last.ending.failure.class);
}
