/**
 * Bots that work together: each has a main thread, which talks with its owner, and other threads, which work.
 *
 * A Host gives an {@link Ear} to its runs and makes {@link Turns} of them. The types of what is stored, and the rules
 * that change it, are in the entry `./rules`.
 */
export type { BotId, CardId, ClaimId, PersonId, QuestionId, ThreadId, TurnId } from './ids.js';
export { botId, cardId, claimId, personId, questionId, threadId, turnId } from './ids.js';
export type { Account, DraftChoices, Model, OutcomeOffer } from './content/index.js';
export { DEFAULT_OUTCOME_OFFER, DRAFT_CHOICE_VALUES_MAX, OfferError, checkDraft } from './content/index.js';
export type {
  ActionToClaim, At, BotErrorCode, Call, CardStepById, Claim, CleanedReceipts, CommandById, Find, FreedRoom, Intent, PassOn, PendingEffect, Profile,
  QuestionStepById, Request, RunContent, RunStart, StartOutcome,
} from './store/index.js';
export { BotError, Bots, Reader } from './store/index.js';
export type {
  Answer, Approved, Choice, DreamPlacement, MessageEgress, Place, Placed, Product, Round, Said, Trouble, TurnsOptions,
} from './turns/index.js';
export { Ear, Turns } from './turns/index.js';
export type { FailedNight } from './dream.js';
export { Dreaming } from './dream.js';
export type { FailedRoutine, NewRoutine, RoutineChange } from './routine.js';
export { Routines } from './routine.js';
export type {
  Allowed, DueDelivery, Found, HeardMessage, Incoming, MessagingOptions, Outgoing, Platform, ReplyToken, Sent, To,
} from './messaging/index.js';
export { Messaging, MessagingError } from './messaging/index.js';
export type {
  BotView, CardView, Cursor, Known, Listed, Located, Page, PageOf, QuestionView, RoutineView, ThreadView, TurnView, Which,
} from './views.js';
export { PAGE_MAX, UNCLEAR_MS, Views, WORDS_MAX } from './views.js';
