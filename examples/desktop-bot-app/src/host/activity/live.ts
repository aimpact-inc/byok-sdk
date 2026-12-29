/** What the running attempts do right now. Nothing of it is stored. */
import type { WaitingApproval } from '@byok-sdk/host';
import type { ThreadId, TurnId } from '@byok-sdk/bot-collaboration/next';
import type { AttemptId } from '@byok-sdk/kernel';
import { type BotsHost, type DecidedApproval, type LiveTurns, OWNER, type RunningTurn } from '../bots/contract.ts';
import type { ToolApprovalView } from '../conversation/card-types.ts';
import { type ActivityCard, activityCard, approvalSnapshot, type AskedTool, LiveTimelineFold, todoProgress, toolApproval } from './cards.ts';

/** So many cards stay, also after their attempt has ended. */
const KEPT = 50;

type WatchHost = Pick<BotsHost, 'tenant' | 'app' | 'runs' | 'views' | 'now'>;

export interface AttemptWatchDeps {
  readonly host: WatchHost;
  /** The tool that Settings, Permissions knows by the words of a runtime. */
  readonly toolOf: (summary: string) => ToolApprovalView['tool'];
}

type Verdict = Parameters<BotsHost['runs']['decideApproval']>[3];

interface Watched {
  readonly of: RunningTurn;
  readonly steps: LiveTimelineFold;
  readonly stop: AbortController;
  isFollowed: boolean;
  /** The oldest first. Only the last one can wait. */
  asked: readonly AskedTool[];
  /** The position of the turn, once somebody asked. */
  ordinal: number | undefined;
}

/** Watches the attempts that the board follows, and keeps what they did for their cards. */
export class AttemptWatch implements LiveTurns {
  readonly #host: WatchHost;
  readonly #toolOf: AttemptWatchDeps['toolOf'];
  /** The one that started last comes last. */
  readonly #watched = new Map<AttemptId, Watched>();
  readonly #reading = new Set<Promise<void>>();
  readonly #onChanged: (() => void)[] = [];
  readonly #onDecided: ((decided: DecidedApproval) => void)[] = [];

  constructor({ host, toolOf }: AttemptWatchDeps) {
    this.#host = host;
    this.#toolOf = toolOf;
  }

  follow(running: ReadonlyMap<AttemptId, RunningTurn>): void {
    for (const [attempt, watched] of this.#watched) {
      if (running.has(attempt)) continue;
      watched.isFollowed = false;
      watched.stop.abort();
    }
    for (const [attempt, of] of running) {
      if (!this.#watched.get(attempt)?.isFollowed) this.#start(attempt, of);
    }
    for (const [attempt, { isFollowed }] of this.#watched) {
      if (this.#watched.size <= KEPT) break;
      if (!isFollowed) this.#watched.delete(attempt);
    }
  }

  of(attempt: AttemptId): ReturnType<LiveTurns['of']> {
    const watched = this.#watched.get(attempt);
    if (!watched?.isFollowed) return { approvals: [], todo: null };
    const steps = watched.steps.snapshot();
    return {
      approvals: watched.asked.filter(({ answer }) => answer === null).map(tool => toolApproval(tool, this.#toolOf)),
      todo: (steps && todoProgress(steps)) ?? null,
    };
  }

  onChanged(listener: () => void): void {
    this.#onChanged.push(listener);
  }

  onDecided(listener: (decided: DecidedApproval) => void): void {
    this.#onDecided.push(listener);
  }

  /** The newest first. */
  cards(): Promise<ActivityCard[]> {
    return Promise.all([...this.#watched.keys()].reverse().map(attempt => this.card(attempt)));
  }

  /** @throws {BotError} for an attempt that works for no turn of the owner. */
  async card(attempt: AttemptId): Promise<ActivityCard> {
    const { tenant, runs } = this.#host;
    const watched = this.#watched.get(attempt);
    const { bot, thread, turn } = watched?.of ?? await this.#host.views.locate(tenant, OWNER, { attempt });
    const ordinal = watched?.ordinal ?? await this.#ordinal(thread, turn);
    if (watched) watched.ordinal = ordinal;
    const facts = await runs.facts(tenant, attempt);
    return activityCard({
      taskId: attempt,
      botId: bot,
      turnId: turn,
      ...(ordinal === undefined ? {} : { turnOrdinal: ordinal }),
      ...(facts === null ? {} : { startedAt: Date.parse(facts.offeredAt) }),
      ...(facts?.terminalAt === undefined ? {} : { endedAt: Date.parse(facts.terminalAt) }),
      timeline: watched?.steps.snapshot(),
      approvals: watched?.asked.length ? approvalSnapshot(attempt, watched.asked) : undefined,
    });
  }

  /**
   * Answers a tool that an agent asked for.
   *
   * @throws {ApprovalRefusedError} when it no longer waits, or somebody else said the opposite.
   * @throws {BotError} for an attempt that works for no turn of the owner.
   */
  async decide(attempt: AttemptId, approvalId: string, verdict: Verdict): Promise<void> {
    const { tenant, runs, views, now } = this.#host;
    const { bot, thread, turn } = await views.locate(tenant, OWNER, { attempt });
    // The question is gone once it is answered.
    const waiting = await runs.approval(tenant, attempt);
    const at = now();
    const applied = await runs.decideApproval(tenant, attempt, approvalId, verdict, at);
    // The same answer came before, and its turn was told then.
    if (applied === 'replayed' || waiting?.request.approvalId !== approvalId) return;
    const watched = this.#watched.get(attempt);
    if (watched) {
      const answer = { decision: verdict.decision, at: Number(at) };
      watched.asked = [...watched.asked.filter(asked => asked.approvalId !== approvalId), { ...askedTool(waiting), answer }];
    }
    this.#changed();
    const decided: DecidedApproval = {
      bot, thread, turn, approvalId,
      kind: verdict.decision === 'approve' ? 'approve' : 'decline',
      question: askedTool(waiting).summary ?? '',
      at: Number(at),
    };
    for (const listener of this.#onDecided) {
      try {
        listener(decided);
      } catch (error) {
        // The device has the answer already, so the owner may not hear that it failed.
        console.warn('An answered tool approval was not written down', { attempt, approvalId, error });
      }
    }
  }

  async close(): Promise<void> {
    this.follow(new Map());
    await Promise.all(this.#reading);
  }

  #start(attempt: AttemptId, of: RunningTurn): void {
    const watched: Watched = {
      of, steps: new LiveTimelineFold(attempt), stop: new AbortController(), isFollowed: true, asked: [], ordinal: undefined,
    };
    // An attempt that runs again after it was let go is the newest one.
    this.#watched.delete(attempt);
    this.#watched.set(attempt, watched);
    const reading = this.#read(attempt, watched).catch((error: unknown) => {
      // The next picture of the board starts it again.
      if (this.#watched.get(attempt) === watched) this.#watched.delete(attempt);
      console.warn('The live activity of a task stopped', { attempt, error });
    });
    this.#reading.add(reading);
    void reading.finally(() => this.#reading.delete(reading));
  }

  /** The run can have another attempt before or after this one. */
  async #read(attempt: AttemptId, watched: Watched): Promise<void> {
    const { app, tenant } = this.#host;
    for await (const seen of await app.watch(tenant, watched.of.run, { signal: watched.stop.signal }) ?? []) {
      switch (seen.kind) {
        case 'output':
          if (seen.output.task_id === attempt && watched.steps.apply(seen.output)) this.#changed();
          break;
        case 'approval':
          this.#waits(watched, seen.approval?.attempt === attempt ? seen.approval : null);
          break;
        case 'missed':
          watched.steps.missed(seen.count);
          break;
        case 'run':
          break;
      }
    }
    this.#waits(watched, null);
  }

  /** One that waits no more and was not answered here is left out: only its device knows what the owner said. */
  #waits(watched: Watched, approval: WaitingApproval | null): void {
    const answered = watched.asked.filter(({ answer }) => answer !== null);
    const isAnswered = answered.some(({ approvalId }) => approvalId === approval?.request.approvalId);
    if (answered.length === watched.asked.length && (approval === null || isAnswered)) return;
    watched.asked = approval === null || isAnswered ? answered : [...answered, askedTool(approval)];
    this.#changed();
  }

  /** `undefined` when the owner has queued a whole page of turns behind this one. */
  async #ordinal(thread: ThreadId, turn: TurnId): Promise<number | undefined> {
    const { items } = await this.#host.views.turns(this.#host.tenant, OWNER, thread, 'newest');
    return items.find(view => view.turn.id === turn)?.turn.ordinal;
  }

  #changed(): void {
    for (const listener of this.#onChanged) listener();
  }
}

function askedTool({ request }: WaitingApproval): AskedTool {
  return { approvalId: request.approvalId, ...(request.sealed === undefined ? { summary: request.summary } : {}), answer: null };
}
