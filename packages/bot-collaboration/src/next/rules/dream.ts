/**
 * The nightly care for the memory of one Bot ("dreaming").
 *
 * Dreaming is off until the owner turns it on. While it is off it never wakes and never starts a turn. With a
 * {@link Nightly} time it starts at most one turn for each local calendar night in that time zone. Turning it
 * off clears the next time and keeps the last night, so turning it on again, or changing the time, in the same
 * night never starts a second turn for that night.
 */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import type { BotId, TurnId } from '../ids.js';
import type { BecameOfStart } from './routine.js';

/** The usual local time of a dream, 03:00. */
export const DREAM_HOUR = 3;
export const DREAM_MINUTE = 0;

/** When a Bot dreams: one local time every night, in the IANA time zone `tz`. */
export type Nightly = Pick<RoutineScheduleFields, 'hour' | 'minute' | 'tz'>;

/** One local calendar date in the time zone of a Bot's dreams, as `YYYY-MM-DD`. */
export type Night = string;

/** The dreaming of one Bot. */
export interface Dream {
  readonly bot: BotId;
  readonly state: DreamState;
  /** The latest night that has passed. */
  readonly last: PassedNight | null;
}

export type DreamState =
  /** `schedule` is kept from when dreaming was on, if ever. */
  | { readonly kind: 'disabled'; readonly schedule: Nightly | null }
  /** `next` is when the next dream starts. */
  | { readonly kind: 'enabled'; readonly schedule: Nightly; readonly next: number | null };

export interface PassedNight {
  readonly night: Night;
  readonly planned: number;
  readonly became: BecameOfStart;
}

/** What to do with a dream whose time has come. */
export type DreamDue =
  | { readonly kind: 'start'; readonly start: NightStart }
  /** What it missed is too old, or that night has passed already. It moves on without a turn. */
  | { readonly kind: 'skip' };

export interface NightStart {
  readonly night: Night;
  readonly planned: number;
  readonly isLate: boolean;
}

/** One night of a Bot, by the turn that it has or would have had. How the turn ended is in its `TurnEnd`. */
export interface DreamOccurrence {
  readonly bot: BotId;
  readonly turn: TurnId;
  readonly planned: number;
  /** The key of the request that starts it, so one night starts once. */
  readonly key: string;
  readonly at: number;
  /** Why the night has no result of a turn. */
  readonly skipped: DreamSkip | null;
  /** What the turn was given. `null` until the Host made its offer. */
  readonly offered: DreamOffered | null;
  /** What the Bot replied, if the night succeeded. */
  readonly report: string | null;
}

export interface DreamOffered {
  /** The provider that the product chose. */
  readonly template: string;
  /** Whether it stands in for one that the product prefers. `null` when the product does not say. */
  readonly fallback: boolean | null;
  /** Whole turns that did not fit, left for the next dream. */
  readonly deferred: number;
  /** The last turn that an earlier dream covered. */
  readonly after: TurnId | null;
  /** The last turn that this dream covers. Only a dream that succeeded moves the next one behind it. */
  readonly through: TurnId | null;
}

/** How a closed night ended. A dream that waits or runs has no outcome yet. */
export type DreamOutcome = 'skipped' | 'succeeded' | 'failed' | 'declined' | 'cancelled' | 'expired' | 'superseded';

/**
 * Why a night was skipped.
 * - `no_new_turns`: no turn of the Bot ended since the last dream that succeeded.
 * - `no_place`: the product had no device or no model for it.
 * - `refused`: every other refusal of the rules.
 */
export type DreamSkip = 'bot_archived' | 'bot_suspended' | 'queue_full' | 'refused' | 'no_new_turns' | 'no_place';

/** What became of the night that closed last. */
export interface DreamRecord {
  readonly occurrenceKey: string;
  /** When its turn was queued, or when it was skipped. */
  readonly at: number;
  readonly outcome: DreamOutcome;
  /** `null` when the outcome says it all. */
  readonly reason: DreamSkip | 'superseded' | null;
  /** The provider of the turn. `null` when it got no offer, as in the next two. */
  readonly template: string | null;
  readonly fallback: boolean | null;
  /** Whole turns that did not fit, left for the next dream. */
  readonly deferredTurns: number | null;
  /** What the Bot replied, if the night succeeded. It can quote the memory. */
  readonly report: string | null;
}
