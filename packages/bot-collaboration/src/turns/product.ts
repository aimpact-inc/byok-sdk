/** What a product decides about its Bots. */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import type { RowCheck } from '@byok-sdk/store';
import type { AgentEgressPolicy, AgentMessageEgressRequirement, AgentMessageServerContext, ExecutionTarget } from '@byok-sdk/wire';
import type { Account, Model, OutcomeOffer } from '../content/index.js';
import type { BotId, TurnId } from '../ids.js';
import type { Account as SignIn, Limits, Replaced, Thread, Turn } from '../rules/index.js';

/**
 * The Host asks these questions before each start and at the end of a run. Only an error that can pass may come from
 * them: after an error of {@link choice} a device sends the report of its run again.
 */
export interface Product {
  /**
   * Where the next turn of a thread runs. `Thread.provider` is the model that the thread keeps, and `Thread.account` the
   * sign-in that can go on with its session.
   */
  place(tenant: TenantId, thread: Thread): Promise<Placed>;
  /** What a new thread of a Bot can work with. The Bot chooses from it when it opens the thread. */
  choice(tenant: TenantId, bot: BotId): Promise<Choice>;
  /**
   * Restrictions and choices for this turn. `null` keeps everything. What must still hold at the start belongs into
   * {@link Place.basis}.
   */
  outcomeOffer?(tenant: TenantId, thread: Thread, turn: Turn): Promise<OutcomeOffer | null>;
  /** Asks for one message of the agent beside its result. `Runs` then needs a consumer for it. A dream never sends one. */
  messageEgress?(tenant: TenantId, thread: Thread, turn: Turn): Promise<MessageEgress | null>;
  /**
   * Where a night runs, and for how long. Without it, a night runs at {@link place} for 15 minutes.
   *
   * @param after The last turn that an earlier night has covered.
   */
  dreamPlacement?(tenant: TenantId, thread: Thread, after: TurnId | null): Promise<DreamPlacement>;
  /**
   * Whether a main thread at this place may work itself, with the tools of a task. Without it, a main thread only
   * coordinates. Return `true` only after the owner allowed it. Work with content from outside never gets these tools.
   */
  mainUsesTaskTools?(place: Place): boolean;
}

export type Placed =
  | { readonly kind: 'at'; readonly place: Place }
  /**
   * The owner has to change something first, and `reason` tells him what. After the change the product calls
   * `Turns.retry`. `basis` is as in `Call.basis`.
   */
  | { readonly kind: 'nowhere'; readonly reason: string; readonly basis: readonly RowCheck[] };

export interface Place {
  readonly device: InstallationId;
  /** How many runs of Bots the device takes at once: at least 2, because one place is kept for main threads. */
  readonly deviceLimit: number;
  readonly provider: string;
  readonly runtime: string;
  readonly account: SignIn;
  /** See `Setup.canResume`. */
  readonly canResume: boolean;
  readonly target: ExecutionTarget;
  /** `null` and an empty list say the same. A change of them starts a new session, here and in `skills` and `actions`. */
  readonly toolsets: readonly string[] | null;
  readonly skills: readonly string[] | null;
  /** Changes when the definition of a tool in one of the toolsets changes. */
  readonly toolsVersion: string;
  /** The names of the registered actions that the Bot can propose. */
  readonly actions: readonly string[];
  readonly egress: AgentEgressPolicy;
  /** They hold where the owner set nothing for the root. */
  readonly limits: Limits;
  /** How long the device has to take the introduction of the Bot, and then for the run. */
  readonly waitMs: number;
  /** See `Call.basis`. */
  readonly basis: readonly RowCheck[];
}

export interface Choice {
  readonly models: readonly Model[];
  /** Models that this device keeps back, because its user does not let agents run without asking. */
  readonly withheld: readonly string[];
  /**
   * The model that the owner picked for new threads, when it can take no work and so is not among `models`. A thread that
   * gets its model now shows this as long as it keeps it.
   */
  readonly replaces: Replaced | null;
  /** Where the actions of the Bot can happen. */
  readonly accounts: readonly Account[];
  /** They hold where the owner set nothing for the root. `null` for the usual ones. */
  readonly limits: Limits | null;
  /** See `Call.basis`. */
  readonly basis: readonly RowCheck[];
}

/** The message that an agent has to send, and what the consumer of it gets to know. */
export interface MessageEgress {
  readonly requirement: AgentMessageEgressRequirement;
  /** It stays on the Host. */
  readonly context: AgentMessageServerContext;
}

export interface DreamPlacement {
  /** A night without a place is skipped. Nobody has to act for it. */
  readonly placed: Placed;
  /** Whether the model stands in for one that the product prefers. `null` when the product does not say. */
  readonly fallback: boolean | null;
  /** The time limit of the run. A message of the owner waits behind a night that a device has taken. */
  readonly maxDurationMs: number;
}
