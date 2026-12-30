/**
 * How many runs work at the same time.
 *
 * Who holds a slot is a row, and a start and an end write it. Two threads that take the last slot at the same
 * time therefore write the same row, and the store refuses the second.
 */
import type { InstallationId, RunId } from '@byok-sdk/kernel';
import type { BotId, ThreadId } from '../ids.js';
import { type Full, Refused } from './decision.js';
import { type Thread, isMain } from './thread.js';
import { type Turn, isFromOutside } from './turn.js';

/** Workers of one Bot that run at the same time. A device takes as many readers of one home. */
export const WORKERS_PER_BOT = 8;
/** The slots of a device that only main threads use, so that a Bot always answers. */
export const SLOTS_FOR_MAIN = 1;

/** What runs for one Bot or on one device. */
export interface Slots {
  readonly of: SlotsOf;
  /** Each holder once. The order means nothing. */
  readonly holders: readonly Holder[];
}

export type Holder =
  /** A worker thread. */
  | { readonly kind: 'thread'; readonly thread: ThreadId }
  /** A main thread. It takes room of its device, and not of the workers there. */
  | { readonly kind: 'main'; readonly thread: ThreadId }
  /** A run that a product starts beside the Bots. It takes room of its device like any other. */
  | { readonly kind: 'run'; readonly run: RunId };

export type SlotsOf =
  /** The workers of a Bot. Its main thread is not one of them. */
  | { readonly kind: 'bot'; readonly bot: BotId }
  | { readonly kind: 'device'; readonly device: InstallationId };

/** What a run of a thread needs before it can start. */
export interface Room {
  /** The slots of the Bot. */
  readonly workers: Slots;
  /** The slots of the device that takes the run. */
  readonly device: Slots;
  readonly deviceLimit: number;
  /** Another run writes in the home of the Bot, and this one has to write there too. See `writesHome`. */
  readonly homeTaken: boolean;
}

/** The row that is missing in the store before the first start. */
export function newSlots(of: SlotsOf): Slots {
  return { of, holders: [] };
}

/** The row after a run of a product started on the device, or `null` when that has no room. */
export function takeSlot(slots: Slots, run: RunId, limit: number): Slots | null {
  return hasRoom(slots, false, limit) ? withHolder(slots, { kind: 'run', run }) : null;
}

/** The row after a run of a product ended. */
export function freeSlot(slots: Slots, run: RunId): Slots {
  return { ...slots, holders: slots.holders.filter(holder => holder.kind !== 'run' || holder.run !== run) };
}

/** The row after a run of the thread started. */
export function withThread(slots: Slots, thread: Thread): Slots {
  return withHolder(slots, { kind: isMain(thread) ? 'main' : 'thread', thread: thread.id });
}

/** The row after the run of the thread ended. */
export function withoutThread(slots: Slots, thread: ThreadId): Slots {
  return { ...slots, holders: slots.holders.filter(holder => holder.kind === 'run' || holder.thread !== thread) };
}

/**
 * Whether the run of this turn takes the home of the Bot for itself. The other threads read the home, side by side. A
 * device can only take the tools away from a run that has the home, so a turn from outside takes it in every thread.
 */
export function writesHome(thread: Thread, turn: Turn): boolean {
  return isMain(thread) || isFromOutside(turn);
}

/** What a thread waits for before it can start, or `null` when it can. `main`: it is the main thread. */
export function fullFor(room: Room, main: boolean): Full | null {
  if (room.homeTaken) return 'home';
  if (!main && room.workers.holders.length >= WORKERS_PER_BOT) return 'bot';
  return hasRoom(room.device, main, room.deviceLimit) ? null : 'device';
}

/** @throws {Refused} when these are the slots of something else. */
export function checkSlots(slots: Slots, of: SlotsOf): void {
  if (slotsKey(slots.of) !== slotsKey(of)) throw new Refused('wrong_row');
}

/** The name of the row, for example `device/mac-1`. */
export function slotsKey(of: SlotsOf): string {
  switch (of.kind) {
    case 'bot': return `bot/${of.bot}`;
    case 'device': return `device/${of.device}`;
  }
}

function hasRoom(slots: Slots, main: boolean, limit: number): boolean {
  if (slots.holders.length >= limit) return false;
  // The place for main threads stays free among the others, whoever came first.
  return main || slots.holders.filter(holder => holder.kind !== 'main').length < limit - SLOTS_FOR_MAIN;
}

function withHolder(slots: Slots, holder: Holder): Slots {
  const key = holderKey(holder);
  return slots.holders.some(other => holderKey(other) === key) ? slots : { ...slots, holders: [...slots.holders, holder] };
}

function holderKey(holder: Holder): string {
  return `${holder.kind}/${holder.kind === 'run' ? holder.run : holder.thread}`;
}
