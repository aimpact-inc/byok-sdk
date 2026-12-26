import type { Json } from '@byok-sdk/host';
import type { BotCollaboration } from './host';
import type { CardConnector, CardStart } from './commit';

/** A test connector that settles each started card itself, as a short ADR-058 D4 action does. */
export interface SettlingConnector extends CardConnector {
  /** Every card that `start` received, in order. */
  readonly started: CardStart[];
  /** Resolves once every settle that a start began has committed. */
  idle(): Promise<void>;
}
/**
 * Each `start` returns at once and then settles the card on `host()` with `run(card)`: its value as the result, or the
 * message of its throw as the error. `idle` waits for those settles, so a test can read the card after `decide`.
 */
export function settlingConnector(host: () => Pick<BotCollaboration, 'settleCard'> | undefined, run: (card: CardStart) => Json | Promise<Json> = card => ({ ok: true, externalId: card.id }))
  : SettlingConnector {
  const started: CardStart[] = [], pending = new Set<Promise<unknown>>();
  return {
    started,
    start(card) {
      started.push(card);
      const settle = (async () => {
        let outcome: { result: Json } | { error: string };
        try { outcome = { result: await run(card) }; } catch (error) { outcome = { error: error instanceof Error ? error.message : String(error) }; }
        await host()?.settleCard(card.id, outcome);
      })().catch(() => {}).finally(() => pending.delete(settle));
      pending.add(settle);
    },
    async idle() { while (pending.size) await Promise.all(pending); },
  };
}
