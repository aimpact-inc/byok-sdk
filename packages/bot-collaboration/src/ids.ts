/**
 * The names of the things that a Bot works with. Each is a string that its own function has checked, so
 * one cannot stand in for another. Check a string once, where it arrives, and pass the id on.
 */
import { type AgentId, ByokCoreError, type Lane, agentId, lane } from '@byok-sdk/kernel';

function checked(name: string, value: string): string {
  // Postgres has no text with a NUL byte.
  if (value === '' || value.includes('\0')) throw new ByokCoreError('id_invalid', `${name} must have at least 1 byte and no NUL byte`);
  return value;
}

/** One Bot. It is the Agent that owns the home, under the name that a product uses. At most 160 bytes. */
export type BotId = AgentId & { readonly __byokBotId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function botId(value: string): BotId {
  return agentId(value) as BotId;
}

/** One line of conversation and work of a Bot. Its runs share a {@link Lane} with this name. At most 128 bytes. */
export type ThreadId = Lane & { readonly __byokThreadId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function threadId(value: string): ThreadId {
  return lane(value) as ThreadId;
}

/** One piece of work in a thread, answered by one reply. */
export type TurnId = string & { readonly __byokTurnId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function turnId(value: string): TurnId {
  return checked('TurnId', value) as TurnId;
}

/** One thing that a Bot wants to do and that the owner has to allow. */
export type CardId = string & { readonly __byokCardId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function cardId(value: string): CardId {
  return checked('CardId', value) as CardId;
}

/** One take-over of an action. The Host makes it, and can tell from it which of its processes carries the action out. */
export type ClaimId = string & { readonly __byokClaimId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function claimId(value: string): ClaimId {
  return checked('ClaimId', value) as ClaimId;
}

/** One question of a Bot to the owner. */
export type QuestionId = string & { readonly __byokQuestionId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function questionId(value: string): QuestionId {
  return checked('QuestionId', value) as QuestionId;
}

/** A person as the Host verified them. */
export type PersonId = string & { readonly __byokPersonId: unique symbol };

/** @throws {ByokCoreError} code `id_invalid`. */
export function personId(value: string): PersonId {
  return checked('PersonId', value) as PersonId;
}
