/**
 * The nightly care for the memory of one Bot ("dreaming").
 *
 * Dreaming is off until the owner turns it on. While it is off it never wakes and never starts a turn. With a
 * {@link Nightly} time it starts at most one turn for each local calendar night in that time zone. Turning it
 * off clears the next time and keeps the last night, so turning it on again, or changing the time, in the same
 * night never starts a second turn for that night.
 */
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { nextRoutineOccurrence } from '@byok-sdk/wire/internal';
import type { BotId, TurnId } from '../ids.js';
import type { Bot } from './bot.js';
import { type Refusal, Refused, refusalText } from './decision.js';
import type { BecameOfStart } from './routine.js';
import type { Ending, Failure, TurnEnd } from './turn.js';

/** The usual local time of a dream, 03:00. */
export const DREAM_HOUR = 3;
export const DREAM_MINUTE = 0;

/** A start that comes later than this after its planned time says so. */
const LATE_MS = 60_000;
/** A missed night that is older is left out, so a late dream never runs right before the next one. */
const MISSED_MS = 12 * 60 * 60 * 1000;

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
  /** Whole turns that did not fit, left for the next dream. Also `null` when all did fit. */
  readonly deferredTurns: number | null;
  /** What the Bot replied, if the night succeeded. It can quote the memory. */
  readonly report: string | null;
}

/** Every Bot starts with this: it does not dream until the owner turns it on. */
export function noDream(bot: BotId): Dream {
  return { bot, state: { kind: 'disabled', schedule: null }, last: null };
}

/** When the next dream starts. Always `null` while dreaming is off. */
export function nextDreamAt(dream: Dream): number | null {
  return dream.state.kind === 'enabled' ? dream.state.next : null;
}

/** The local date of a time in the zone of the schedule. */
export function nightOf(schedule: Nightly, at: number): Night {
  const zone = new Intl.DateTimeFormat('en-US', { timeZone: schedule.tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = Object.fromEntries(zone.formatToParts(at).map(({ type, value }) => [type, value]));
  return `${parts['year']}-${parts['month']}-${parts['day']}`;
}

/** The key of the request that starts this night, so that a repeated request starts nothing more. */
export function dreamKey(bot: BotId, schedule: Nightly, night: Night): string {
  // The quotes keep a Bot whose id has a slash apart from a zone.
  return `dream/${JSON.stringify(bot)}/${schedule.tz}/${night}`;
}

/**
 * Turns dreaming on, or changes its time. A suspended Bot can have it on: its nights pass without a turn.
 *
 * @returns the same object when nothing changes.
 * @throws {Refused} `wrong_row` for another Bot, and `bot_archived`.
 */
export function enableDream(dream: Dream, bot: Bot, schedule: Nightly, now: number): Dream {
  if (bot.id !== dream.bot) throw new Refused('wrong_row');
  if (bot.standing === 'archived') throw new Refused('bot_archived');
  if (dream.state.kind === 'enabled' && isSameSchedule(dream.state.schedule, schedule)) return dream;
  return { ...dream, state: { kind: 'enabled', schedule, next: nextNight(schedule, dream.last, now) } };
}

/** Turns dreaming off at once. A night that has passed stays passed. The same object when it is off already. */
export function disableDream(dream: Dream): Dream {
  if (dream.state.kind === 'disabled') return dream;
  return { ...dream, state: { kind: 'disabled', schedule: dream.state.schedule } };
}

/** What to do now. `null` while dreaming is off, and before its time. */
export function dreamDue(dream: Dream, now: number): DreamDue | null {
  if (dream.state.kind === 'disabled') return null;
  const { schedule, next } = dream.state;
  if (next === null || next > now) return null;
  const planned = latestMissed(schedule, next, now);
  if (planned === null) return { kind: 'skip' };
  const night = nightOf(schedule, planned);
  if (dream.last && (planned <= dream.last.planned || isNightOf(schedule, dream.last, night))) return { kind: 'skip' };
  return { kind: 'start', start: { night, planned, isLate: now - planned > LATE_MS } };
}

/** After its time has come. `passed` is what became of the night, or `null` when it was skipped as too old. */
export function dreamPassed(dream: Dream, passed: { readonly start: NightStart; readonly became: BecameOfStart } | null, now: number): Dream {
  const last = passed ? { night: passed.start.night, planned: passed.start.planned, became: passed.became } : dream.last;
  const { state } = dream;
  if (state.kind === 'disabled') return { ...dream, last };
  return { ...dream, last, state: { ...state, next: nextNight(state.schedule, last, now) } };
}

/** The same when the rules refused the turn. A Bot that is archived never comes back, so its dreaming ends. */
export function dreamRefused(dream: Dream, start: NightStart, why: Refusal, now: number): Dream {
  const next = dreamPassed(dream, { start, became: { kind: 'nothing', why: refusalText(why) } }, now);
  return why === 'bot_archived' ? disableDream(next) : next;
}

/** The night after the rules refused its turn. */
export function refusedOccurrence(occurrence: DreamOccurrence, why: Refusal): DreamOccurrence {
  const hasReason = why === 'bot_archived' || why === 'bot_suspended' || why === 'queue_full';
  return { ...occurrence, skipped: hasReason ? why : 'refused' };
}

/** What the owner sees of a night. `null` while its turn has no end. */
export function dreamRecord(occurrence: DreamOccurrence, end: TurnEnd | null): DreamRecord | null {
  const { skipped, offered } = occurrence;
  const outcome = skipped === null ? end && outcomeOf(end.ending) : 'skipped';
  if (outcome === null) return null;
  return {
    occurrenceKey: occurrence.key,
    at: occurrence.at,
    outcome,
    reason: outcome === 'superseded' ? outcome : skipped,
    template: offered?.template ?? null,
    fallback: offered?.fallback ?? null,
    deferredTurns: offered && offered.deferred > 0 ? offered.deferred : null,
    report: occurrence.report,
  };
}

/**
 * The last turn that a dream has covered after this night. Only a dream that succeeded moves it. Ask only for the
 * newest night whose offer has a `through`: any other one gives `null`, and the history would start again.
 */
export function dreamCursor(occurrence: DreamOccurrence, end: TurnEnd | null): TurnId | null {
  if (occurrence.offered === null) return null;
  return end?.ending.kind === 'succeeded' ? occurrence.offered.through : occurrence.offered.after;
}

function outcomeOf(ending: Ending): DreamOutcome {
  return ending.kind === 'failed' ? outcomeOfFailure(ending.failure) : ending.kind;
}

function outcomeOfFailure(failure: Failure): DreamOutcome {
  switch (failure.kind) {
    case 'declined':
    case 'expired': return failure.kind;
    case 'quota':
    case 'no_result':
    case 'run': return 'failed';
  }
}

function isSameSchedule(one: Nightly, other: Nightly): boolean {
  return one.hour === other.hour && one.minute === other.minute && one.tz === other.tz;
}

/** Whether `night` is the one that passed last. The zone can be another one since then. */
function isNightOf(schedule: Nightly, last: PassedNight, night: Night): boolean {
  return nightOf(schedule, last.planned) === night;
}

/** The first time after `now` whose night has not passed. A night never comes again, also when this clock is slow. */
function nextNight(schedule: Nightly, last: PassedNight | null, now: number): number | null {
  let at = nextRoutineOccurrence(schedule, last ? Math.max(now, last.planned) : now);
  while (at !== null && last && isNightOf(schedule, last, nightOf(schedule, at))) at = nextRoutineOccurrence(schedule, at);
  return at;
}

/** The latest time from `next` to `now`, when it is not too old. */
function latestMissed(schedule: Nightly, next: number, now: number): number | null {
  const oldest = now - MISSED_MS;
  let latest: number | null = null;
  let at = next >= oldest ? next : nextRoutineOccurrence(schedule, oldest - 1);
  while (at !== null && at <= now) {
    latest = at;
    at = nextRoutineOccurrence(schedule, at);
  }
  return latest;
}
