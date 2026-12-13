import { once } from 'node:events';

interface TurnProjectionSource {
  readonly ledger: { onOutbox(listener: () => void): () => void };
  snapshot(): { turns: Readonly<Record<string, { conclusion?: string }>> };
}

/** The Host publishes the Turn only after applying its committed outcome. */
export async function waitForTurnEnd(bot: TurnProjectionSource, turnId: string, signal: AbortSignal): Promise<void> {
  const ended = () => bot.snapshot().turns[turnId]?.conclusion !== undefined;
  if (ended()) return;

  const events = new EventTarget();
  const committed = once(events, 'end', { signal });
  const unsubscribe = bot.ledger.onOutbox(() => {
    if (ended()) events.dispatchEvent(new Event('end'));
  });
  try {
    await committed;
  } finally {
    unsubscribe();
  }
}
