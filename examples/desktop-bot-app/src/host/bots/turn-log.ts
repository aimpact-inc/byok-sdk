/** Tells the app of each turn that ended, and remembers what it wants to know of it later. */
import type { ThreadId, TurnView } from '@byok-sdk/bot-collaboration/next';
import { type Thread, queueOf } from '@byok-sdk/bot-collaboration/next/rules';
import type { DeviceTerminal } from '@byok-sdk/host';
import type { AttemptId } from '@byok-sdk/kernel';
import type { TerminalInferenceUsage } from '@byok-sdk/wire';
import type { HostStore } from '../store/store.ts';
import { type BotsHost, type EndedTurn, type LiveTurns, OWNER, type TurnLog } from './contract.ts';

export class EndedTurns implements TurnLog {
  readonly #listeners: ((ended: EndedTurn) => Promise<void>)[] = [];
  /** How many turns of a thread had ended when all of them were told. */
  readonly #told = new Map<ThreadId, number>();
  /** Since when a turn waits or runs. Nothing in the Host says it any more when the turn has ended. */
  readonly #since = new Map<string, number>();

  constructor(private readonly options: {
    readonly host: Pick<BotsHost, 'tenant' | 'runs' | 'views'>;
    readonly store: Pick<HostStore, 'firstUnlogged' | 'loggedTurns' | 'recordTurn'>;
    /** Hears of a thread whose turns could not be told. The next {@link read} tries it again. */
    readonly onError: (error: unknown) => void;
  }) {}

  onEnded(listener: (ended: EndedTurn) => Promise<void>): void {
    this.#listeners.push(listener);
  }

  /**
   * Tells the turns of these threads that ended since the last time. The board calls it with each new picture. `true` when
   * there were some.
   */
  async read(threads: readonly Thread[], live: Pick<LiveTurns, 'of'>): Promise<boolean> {
    let hasTold = false;
    for (const thread of threads) {
      const open = [...queueOf(thread), ...(thread.running ? [thread.running] : [])];
      for (const { turn, since } of open) if (!this.#since.has(turn)) this.#since.set(turn, since);
      const ended = thread.turns - open.length;
      if (this.#told.get(thread.id) === ended) continue;
      try {
        if (await this.#readThread(thread, live)) hasTold = true;
        this.#told.set(thread.id, ended);
      } catch (error) {
        this.options.onError(error);
      }
    }
    return hasTold;
  }

  async #readThread({ id }: Thread, live: Pick<LiveTurns, 'of'>): Promise<boolean> {
    const { host: { tenant, views }, store } = this.options;
    const after = store.firstUnlogged(id) - 1;
    const logged = new Set(store.loggedTurns(id, after).map(({ ordinal }) => ordinal));
    let hasTold = false;
    for (let which: Parameters<typeof views.turns>[3] | null = { after }; which !== null;) {
      const page: Awaited<ReturnType<typeof views.turns>> = await views.turns(tenant, OWNER, id, which);
      for (const view of page.items) {
        if (view.end === null || logged.has(view.turn.ordinal)) continue;
        await this.#tell(view, view.end.at, live);
        hasTold = true;
      }
      which = page.next;
    }
    return hasTold;
  }

  async #tell(view: TurnView, endedAt: number, live: Pick<LiveTurns, 'of'>): Promise<void> {
    const { host: { tenant, views, runs }, store } = this.options;
    const { turn } = view;
    const { bot } = await views.locate(tenant, OWNER, { turn: turn.id });
    const attempt = (await views.attempts(tenant, OWNER, turn.id)).at(-1) ?? null;
    const terminal = attempt === null ? null : await runs.terminal(tenant, attempt);
    const ended: EndedTurn = { bot, thread: turn.thread, view, attempt, usage: terminal && usageOf(terminal) };
    for (const listener of this.#listeners) await listener(ended);
    // Last, so that a crash before it tells the turn again.
    store.recordTurn({
      turn: turn.id, thread: turn.thread, bot, root: turn.root, ordinal: turn.ordinal, attempt,
      askedAt: askedAt(view) ?? this.#since.get(turn.id) ?? endedAt, endedAt, todo: todoOf(attempt, live),
    });
    this.#since.delete(turn.id);
  }
}

function askedAt({ turn: { source } }: TurnView): number | null {
  return source.kind === 'owner' ? source.messages[0]?.receivedAt ?? null : null;
}

function todoOf(attempt: AttemptId | null, live: Pick<LiveTurns, 'of'>) {
  return attempt === null ? null : live.of(attempt).todo;
}

function usageOf({ envelope }: DeviceTerminal): TerminalInferenceUsage | null {
  switch (envelope.type) {
    case 'task.complete':
    case 'task.fail':
    case 'task.cancelled': return envelope.payload.usage ?? null;
    case 'task.decline': return null;
  }
}
