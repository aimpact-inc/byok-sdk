/**
 * The rules of Bot collaboration, without a store, a clock or a network.
 *
 * A {@link Command} holds the rows that it reads, so its type says what a store has to load: a few rows, never a
 * history. The {@link Decision} holds the rows to write and the effects to store in the same commit. A store
 * that finds a newer version of a row that the command read loads again and asks again.
 *
 * The time and every new id come in with the command.
 */
import type { RunId } from '@byok-sdk/kernel';
import type { BotId, PersonId, ThreadId, TurnId } from '../ids.js';
import type { NewAsk } from './ask.js';
import type { Bot, Mode, Standing } from './bot.js';
import type { Limits, Root, Usage } from './budget.js';
import type { Card, OnCard } from './card.js';
import type { Deed, Reach } from './deed.js';
import type { Audience } from './messaging.js';
import type { OnQuestion, Question } from './question.js';
import type { Forwarded } from './quote.js';
import type { Receipt } from './retention.js';
import type { Routine } from './routine.js';
import type { ActionKind, Rule, Scope, Target } from './rule.js';
import type { Room, Slots } from './slots.js';
import type { Live } from './status.js';
import type { Replaced, Setup, Thread, Title } from './thread.js';
import type { Authority, Coalesce, Failure, Message, Turn, TurnEnd } from './turn.js';

export type { Decision, Effect, Full, Refusal, Reply, Row, RowTypes, TurnCancelResult, TurnConclusion } from './decision.js';
export { Refused, UnfitError, refusalText } from './decision.js';
export { LATER_MS, decide, decideOnce } from './decide.js';
export type { About, Ask, Denied, NewAsk, Wanted, WhyNot } from './ask.js';
export { defaultOf, isPending } from './ask.js';
export type { Bot, Mode, Standing } from './bot.js';
export type { Limits, Root, Spent, Usage } from './budget.js';
export { DEFAULT_LIMITS, isExhausted, spentBy, toLimits } from './budget.js';
export type {
  ActionOutcome, ActionReport, Card, CardEnd, CardEnding, Gone, Later, Lost, NotRun, Offer, OnCard, Proposal, Verdict,
} from './card.js';
export { ERROR_MAX_CHARS } from './card.js';
export type { Deed, Reach, Reacted, Reactions } from './deed.js';
export {
  ACTIVE_THREADS_MAX, CONTINUED_PER_ROOT, CONTINUED_PER_THREAD, FORWARDS_PER_TURN, MESSAGES_PER_ROOT, OPENED_PER_ROOT, REACTIONS_PER_MESSAGE,
  REACTIONS_PER_TURN,
} from './deed.js';
export type {
  Dream, DreamDue, DreamOccurrence, DreamOffered, DreamOutcome, DreamRecord, DreamSkip, DreamState, Night, NightStart, Nightly, PassedNight,
} from './dream.js';
export {
  DREAM_HOUR, DREAM_MINUTE, disableDream, dreamCursor, dreamDue, dreamKey, dreamPassed, dreamRecord, dreamRefused, enableDream, nextDreamAt, nightOf,
  noDream, refusedOccurrence,
} from './dream.js';
export type {
  Audience, BecameOfMessage, Content, Delivery, DeliveryShown, DeliveryState, NamedContent, NoRoute, Received, Route, SendEnd, SendFailure, Sender,
  Strangers, Unheard, WaitsFor, Way, WhyNotSent,
} from './messaging.js';
export {
  DIRECT_OWNER, STRANGERS_KEPT_MS, STRANGERS_MAX, arrivedAs, canBeReplaced, contentsOf, deliverAgain, deliverInstead, deliveryShown, echoed,
  forgetStrangersAt, isDue, isOnRoute, isSettled, newDelivery, noStrangers, recentStrangers, routeClosed, sendEnded, sendUnclear, sendingUntil,
  unheardBecause, waitsUntil, wayOut, withStranger,
} from './messaging.js';
export type { AnswerOption, Answerer, Answers, DefaultAnswer, OnQuestion, Question, QuestionEnd, QuestionEnding } from './question.js';
export { DEFAULT_ANSWER_MAX_MS, DEFAULT_ANSWER_MIN_MS, toAnswers } from './question.js';
export type { Forwarded, Quote, QuotedWords } from './quote.js';
export type { Reports, Untold } from './report.js';
export { REPORT_MS, takesNews } from './report.js';
export type { Receipt, ReceiptAnswer } from './retention.js';
export { RECEIPT_KEEP_MS, forgetReceipt, receiptTurn } from './retention.js';
export type {
  BecameOfStart, Lifecycle, OpenRoutines, PassedStart, PlannedStart, Prompt, Routine, RoutineDue, RoutineEdit,
} from './routine.js';
export {
  OPEN_ROUTINES_MAX, PROMPT_MAX_CHARS, editRoutine, newRoutine, noRoutines, routineDue, routinePassed, routineRefused, titleOfPrompt, toPrompt,
  withRoutine, withoutRoutine,
} from './routine.js';
export type { ActionKind, Rule, Scope, Target } from './rule.js';
export { connectionOf, isAllowed } from './rule.js';
export type { Holder, Room, Slots, SlotsOf } from './slots.js';
export { SLOTS_FOR_MAIN, WORKERS_PER_BOT, freeSlot, fullFor, newSlots, slotsKey, takeSlot } from './slots.js';
export type { Idle, Live, Need, QuotaNow, Review, Status } from './status.js';
export { AUTO_CLOSE_MS, NOTHING_LIVE, REVIEW_AFTER_MS, closesAt, isActive, isUnread, mayCloseAt, reviewOf, threadStatus } from './status.js';
export type { Approval, Approver, Step } from './step.js';
export { APPROVAL_MS, CARD_MS, stepEndsAt } from './step.js';
export type {
  Block, Cleared, Lane, Last, OpenState, Origin, Plan, Queued, Replaced, Reset, Running, SessionSlot, Setup, Shelf, SignIn, Thread, ThreadState,
  Title, WhyReplaced,
} from './thread.js';
export {
  ASKS_MAX, QUEUE_MAX, TITLE_MAX_CHARS, asksOf, cardDueAt, isMain, isOpen, joinableTurn, movedAt, nextTurn, questionDueAt, queueOf, remembers, toTitle,
  untoldRoots,
} from './thread.js';
export type { Authority, Coalesce, Ending, Failure, Message, Quota, Source, Turn, TurnEnd } from './turn.js';
export { DEFAULT_COALESCE, IMAGES_PER_TURN, isDream, messageAuthority, toCoalesce, turnImages } from './turn.js';

/** Whether the model that the owner names for a new thread can take work. */
export type ProviderAvailability = 'available' | 'tool_authorization_unsupported' | 'unavailable';

/** What the owner does with a result that waits for review. `resume` takes a parked thread back into use. */
export type ReviewChoice = 'close' | 'park' | 'later' | 'resume';

/** One change that somebody asks for, with the rows that it reads. */
export type Command =
  /** Creates a Bot with its main thread. */
  | { readonly kind: 'create_bot'; readonly bot: BotId; readonly main: ThreadId; readonly title: Title }
  | { readonly kind: 'set_standing'; readonly bot: Bot; readonly standing: Standing }
  /** Whether the Bot starts work by itself. What it only wanted to do before does not happen later. */
  | { readonly kind: 'set_mode'; readonly bot: Bot; readonly mode: Mode }
  | {
    readonly kind: 'open_thread';
    readonly bot: Bot;
    readonly id: ThreadId;
    /** The thread belongs to a routine, not to the owner. */
    readonly forRoutine: boolean;
    readonly title: Title;
    readonly provider: string | null;
    /** Of `provider`. It decides nothing for the thread of a routine, or without a provider. */
    readonly availability: ProviderAvailability;
  }
  /** The owner writes. The message joins a turn that waits, or gets the turn `new`. */
  | {
    readonly kind: 'send';
    readonly bot: Bot;
    readonly thread: Thread;
    /** The waiting turn of the thread that a message can join now, if there is one. */
    readonly joinable: Turn | null;
    readonly new: TurnId;
    readonly sender: PersonId;
    readonly audience: Audience;
    readonly message: Message;
    /** `null`: each message has its own turn. */
    readonly coalesce: Coalesce | null;
  }
  /** The owner passes on what somebody said, to a thread of any Bot. */
  | {
    readonly kind: 'forward';
    readonly bot: Bot;
    readonly thread: Thread;
    readonly new: TurnId;
    readonly audience: Audience;
    readonly what: Forwarded;
    readonly note: string | null;
  }
  /** Something outside happened. The Host asks once for each event: see {@link Request}. */
  | {
    readonly kind: 'trigger';
    readonly bot: Bot;
    readonly thread: Thread;
    readonly new: TurnId;
    readonly request: string;
    /** Of whoever set up a schedule, and `outside` when the request holds content from outside. */
    readonly authority: Authority;
    readonly audience: Audience;
  }
  /** The nightly care for the memory, on the main thread. */
  | { readonly kind: 'dream'; readonly bot: Bot; readonly thread: Thread; readonly new: TurnId; readonly request: string }
  /**
   * Tells the main thread what other threads did for this root, from `Reports.dueAt` on. A turn that waits to
   * tell about the same root takes the news too.
   */
  | {
    readonly kind: 'report';
    readonly bot: Bot;
    readonly main: Thread;
    readonly root: Root;
    /** The turn `Root.toldIn`, if it still waits in the main thread. */
    readonly waiting: Turn | null;
    readonly new: TurnId;
    /** Where the owner set nothing for the root. */
    readonly limits: Limits;
  }
  /**
   * Ends the work of a Bot that stopped: the turns that wait, and the running one. The Host asks once for each
   * thread after the effect `withdraw_work`. A Bot that already works again keeps only what came after the stop.
   */
  | { readonly kind: 'withdraw'; readonly bot: Bot; readonly thread: Thread }
  /**
   * Starts the next turn of the thread, which is `turn`. A queue never holds a run that waits for another: the
   * turn waits here until there is room.
   */
  | {
    readonly kind: 'start';
    readonly bot: Bot;
    readonly thread: Thread;
    readonly root: Root;
    readonly turn: TurnId;
    readonly run: RunId;
    readonly setup: Setup;
    /** For a thread that gets its model with this run. */
    readonly replaces: Replaced | null;
    readonly room: Room;
    readonly limits: Limits;
  }
  /** A device took the run. Its time counts from now on. `root` is that of the running turn. */
  | { readonly kind: 'claimed'; readonly thread: Thread; readonly root: Root; readonly run: RunId }
  /** The Host cannot make an offer for the next turn of the thread, which is `turn`. */
  | {
    readonly kind: 'block';
    readonly thread: Thread;
    /** Those of `Thread.untold`, as in all that can end work without a result. */
    readonly roots: readonly Root[];
    readonly turn: TurnId;
    readonly reason: string;
  }
  /** The Host finished a run, after all its retries. */
  | {
    readonly kind: 'end';
    readonly bot: Bot;
    readonly thread: Thread;
    /** Of the running turn, as `turn`. */
    readonly root: Root;
    /** The slots of the Bot. */
    readonly workers: Slots;
    /** The slots of the device of the run. */
    readonly device: Slots;
    readonly run: RunId;
    readonly turn: Turn;
    /** Who has to answer what the Bot asks. */
    readonly owner: PersonId;
    /**
     * The rules of this owner for the actions that the Bot asks for: for each action and connection at most one
     * for this Bot and one for all.
     */
    readonly rules: readonly Rule[];
    readonly reach: Reach;
    readonly report: RunReport;
  }
  | {
    readonly kind: 'card';
    readonly bot: Bot;
    readonly thread: Thread;
    readonly card: Card;
    /** The turn that tells the Bot, if the card ends now. */
    readonly new: TurnId;
    readonly step: OnCard;
  }
  | {
    readonly kind: 'question';
    readonly bot: Bot;
    readonly thread: Thread;
    readonly question: Question;
    /** The turn that brings the answer to the Bot. */
    readonly new: TurnId;
    readonly step: OnQuestion;
  }
  /** The owner allows an action for good, in the settings. */
  | {
    readonly kind: 'allow';
    /** The row of this person, scope, action and connection. */
    readonly rule: Rule | null;
    /** This person becomes the owner of the rule. The rule covers only the Bots of this person. */
    readonly by: PersonId;
    readonly scope: Scope;
    readonly action: ActionKind;
    readonly target: Target;
  }
  /**
   * The owner wants to be asked again. What the owner approved on a card stays approved. What the rule approved
   * does not start any more.
   */
  | { readonly kind: 'revoke'; readonly rule: Rule; readonly by: PersonId }
  | {
    readonly kind: 'cancel_turn';
    readonly thread: Thread;
    readonly roots: readonly Root[];
    readonly turn: TurnId;
    /** The end of `turn` itself, never that of the turn that goes on with its work. */
    readonly end: TurnEnd | null;
  }
  | {
    readonly kind: 'close_thread';
    readonly thread: Thread;
    readonly roots: readonly Root[];
    /**
     * The routine that the thread belongs to, as it is stored. The thread closes only after it ended. `null`: the
     * thread has none, or none is stored.
     */
    readonly routine: Routine | null;
  }
  /** Closes a thread that was idle for `AUTO_CLOSE_MS`. */
  | { readonly kind: 'close_idle_thread'; readonly thread: Thread; readonly live: Live }
  | { readonly kind: 'reopen_thread'; readonly thread: Thread }
  /** The owner clears the context of the main thread. The other threads and all messages stay. */
  | { readonly kind: 'clear_context'; readonly thread: Thread }
  | { readonly kind: 'rename_thread'; readonly thread: Thread; readonly title: Title }
  /** The owner saw this result. */
  | { readonly kind: 'view_thread'; readonly thread: Thread; readonly result: TurnId }
  /** The owner decides about a result that waits for review. */
  | {
    readonly kind: 'review_thread';
    readonly thread: Thread;
    readonly live: Live;
    readonly result: TurnId;
    readonly choice: ReviewChoice;
  }
  /** Sets the owner's limits for one root. */
  | { readonly kind: 'set_limits'; readonly root: Root; readonly limits: Limits };

/** The command of one kind, for example `CommandOf<'send'>`. */
export type CommandOf<Kind extends Command['kind']> = Extract<Command, { readonly kind: Kind }>;

/** What the Host says about a run that ended. */
export type RunReport =
  /** The device did not start the run, and with a new offer it may. The turn waits again, once. */
  | {
    readonly kind: 'not_started';
    /** The device does not have the session any more that the run continues. */
    readonly sessionLost: boolean;
  }
  | {
    readonly kind: 'ended';
    readonly outcome: Outcome;
    /** The session in which the run worked, also when it failed. */
    readonly session: string | null;
    /** `null` when the run never worked. */
    readonly used: Usage | null;
    /** Files of the Bot's memory that the run changed although it may only read them. */
    readonly memoryChanged: readonly string[];
  };

export type Outcome =
  | {
    readonly kind: 'succeeded';
    /** What the Bot says about the state of the thread. */
    readonly note: string | null;
    readonly asks: readonly NewAsk[];
    readonly deeds: readonly Deed[];
  }
  | { readonly kind: 'failed'; readonly failure: Failure }
  | { readonly kind: 'cancelled' };

/** The identity that the caller gives to a request, so that sending it again changes nothing. */
export interface Request {
  /** Unique within the tenant: the key of a client, of a message that came in or of an event. */
  readonly key: string;
  /** Digest of everything that decides what the request does. */
  readonly digest: string;
  /** The receipt that the store has for the key. */
  readonly receipt: Receipt | null;
}
