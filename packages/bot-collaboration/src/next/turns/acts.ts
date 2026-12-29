/**
 * Carries out the actions of approved cards.
 *
 * The rows of a card say that its action started in the same commit as the `Actions` of the Host do, and the same holds
 * for the end. So no crash leaves a card that knows less than the other side, and the id of the card is the key that
 * keeps the action from happening twice.
 */
import { type Actions, type Asker, type Ending, ExtensionError, type Registry, type Request } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import { type Clock, RUN_STORE_MAX_CONFLICTS, type RowChange, type RunStore, StoreConflictError } from '@byok-sdk/store';
import { name } from '../content/index.js';
import { type CardId, type TurnId, cardId, claimId, turnId } from '../ids.js';
import { type ActionReport, type Step, asksOf, connectionOf } from '../rules/index.js';
import { BotError, type Bots, endOfAction } from '../store/index.js';
import { kindOf, offeredAction } from './ear.js';

/** How long an action waits that cannot start, for example because its account is gone. */
const PAUSE_MS = 10n * 60n * 1000n;

/** The action that sends a message on a chat platform. No Bot can propose it, and what it sends has no card. */
export const SEND = 'channel/send';

/** A card whose action has to start. See `Turns.act`. */
export interface Approved {
  readonly tenant: TenantId;
  readonly card: CardId;
}

/** The turn that tells a Bot how a card or a question ended. */
export function turnAfter(ended: string): TurnId {
  return turnId(name(ended, 'end', 0));
}

/** The actions that this process carries out now. */
export class Acts {
  readonly #stops = new Map<string, AbortController>();

  constructor(private readonly parts: {
    readonly bots: Bots; readonly actions: Actions; readonly registry: Registry; readonly clock: Clock; readonly signal: AbortSignal | undefined;
  }) {}

  /** Another process of the Host does not hear of it, and there the action goes on to its end. */
  stop(tenant: TenantId, card: CardId): void {
    this.#stops.get(keyOf({ tenant, card }))?.abort();
  }

  /** See `Turns.act`. */
  async act(approved: Approved): Promise<void> {
    const key = keyOf(approved);
    if (this.#stops.has(key)) return;
    const stop = new AbortController();
    this.#stops.set(key, stop);
    try {
      await this.#carryOut(approved, stop.signal);
    } finally {
      this.#stops.delete(key);
    }
  }

  async #carryOut({ tenant, card: id }: Approved, stop: AbortSignal): Promise<void> {
    const { bots, actions, registry, clock, signal } = this.parts;
    // Then an early end is no error. Before the start the card stays due, and after it `Actions.advance` finds out what
    // became of the action.
    const isStopped = () => stop.aborted || signal?.aborted === true;
    for (let lost = 0; lost < RUN_STORE_MAX_CONFLICTS; lost += 1) {
      const card = await bots.card(tenant, id);
      if (!card) throw new BotError('not_found');
      const { proposal, about: { thread } } = card;
      if (proposal.kind !== 'action' || (await this.#step(tenant, id))?.kind !== 'approved' || isStopped()) return;
      const offered = offeredAction(registry, proposal.action.name);
      const offer = offered && { action: kindOf(offered), runMs: offered.definition.limitMs };
      const claim = claimId(crypto.randomUUID());
      const now = BigInt(clock.now().getTime());
      const request: Request = {
        key: id, action: proposal.action.name, contract: proposal.action.contract, input: proposal.draft, connection: connectionOf(proposal.target),
      };
      try {
        const claimed = await bots.claim(tenant, { card: id, new: turnAfter(id), claim, offer }, now);
        // Without a claim its card has ended.
        if (claimed) await actions.start(tenant, request, { ...claimed, signal: stop });
        return;
      } catch (error) {
        if (isStopped()) return;
        // Somebody else was faster.
        if (error instanceof BotError && error.refusal === 'card_not_ready') return;
        if (error instanceof ExtensionError) await bots.postpone(tenant, thread, now, now + PAUSE_MS);
        if (!(error instanceof StoreConflictError)) throw error;
        const step = await this.#step(tenant, id);
        // It did start, and the store said so too late.
        if (step?.kind === 'acting' && step.claim === claim) return;
      }
    }
    throw new StoreConflictError();
  }

  async #step(tenant: TenantId, id: CardId): Promise<Step | null> {
    const { bots } = this.parts;
    const card = await bots.card(tenant, id);
    const thread = card && await bots.thread(tenant, card.about.thread);
    const ask = thread && asksOf(thread).find(ask => ask.kind === 'card' && ask.card === id);
    return ask?.kind === 'card' ? ask.step : null;
  }
}

function keyOf({ tenant, card }: Approved): string {
  return JSON.stringify([tenant, card]);
}

/** Tells the card of an action how it ended. */
export class Cards implements Asker {
  constructor(private readonly store: RunStore, private readonly clock: Clock) {}

  ended(tenant: TenantId, request: Request, ending: Ending): Promise<readonly RowChange[]> {
    const now = BigInt(this.clock.now().getTime());
    if (request.action === SEND) return endedSend(this.store, tenant, request, ending, now);
    const card = cardId(request.key);
    return endOfAction(this.store, tenant, { card, new: turnAfter(card), report: reportOf(ending) }, now);
  }
}

function reportOf(ending: Ending): ActionReport {
  switch (ending.kind) {
    case 'done': return { kind: 'done', result: ending.receipt };
    case 'not_done': return { kind: 'failed', error: ending.why };
    case 'unknown': return { kind: 'not_found_out' };
  }
}

/** Rows of a message to the owner whose action {@link SEND} ended, for the commit of the receipt. */
export async function endedSend(
  _store: RunStore, _tenant: TenantId, _request: Request, _ending: Ending, _now: bigint,
): Promise<readonly RowChange[]> {
  return [];
}
