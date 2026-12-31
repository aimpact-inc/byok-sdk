/** Work that a Bot starts by itself at planned times. */
import { canonical } from '@byok-sdk/kernel';
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { nextRoutineOccurrence } from '@byok-sdk/wire/internal';
import { isBlankUnicode, trimUnicode } from './whitespace.js';
import type { BotId, ThreadId, TurnId } from '../ids.js';
import { type Refusal, Refused, UnfitError, refusalText } from './decision.js';
import { TITLE_MAX_CHARS, type Title, toTitle } from './thread.js';
import { type Authority, lowerAuthority } from './turn.js';

/** Routines of one Bot that have not ended. */
export const OPEN_ROUTINES_MAX = 8;
/** The characters (code points) of a {@link Prompt}. */
export const PROMPT_MAX_CHARS = 500;
/** A start that comes later than this after its time says so. */
const LATE_MS = 60_000;
/** Nobody wants a missed start that is older. */
const MISSED_MS = 7 * 24 * 60 * 60 * 1000;

export interface Routine {
  /** Of its thread too. */
  readonly id: ThreadId;
  readonly bot: BotId;
  readonly createdAt: number;
  readonly lifecycle: Lifecycle;
  /** Something has checked it: the contract of a result, or the `Schedule` of the Host. */
  readonly schedule: RoutineScheduleFields;
  readonly prompt: Prompt;
  /** The lowest of all whose words the prompt and the times are. */
  readonly authority: Authority;
  /** When it starts next. `null` when it is paused or has ended. */
  readonly next: number | null;
  /** The latest time that has passed. */
  readonly last: PassedStart | null;
}

/** What every start of a routine is asked: 1 to 500 characters that are not all blank. */
export type Prompt = string & { readonly __byokPrompt: unique symbol };

/**
 * - `paused`: it makes up for nothing that it misses.
 * - `ended`: final.
 */
export type Lifecycle = 'active' | 'paused' | 'ended';

/** A planned time that is over. */
export interface PassedStart {
  readonly planned: number;
  readonly became: BecameOfStart;
}

/** What a planned time started. */
export type BecameOfStart =
  | { readonly kind: 'turn'; readonly turn: TurnId; readonly isLate: boolean }
  /** It started nothing, for example because the Bot is paused. `why` is for a person. */
  | { readonly kind: 'nothing'; readonly why: string };

/** What to do with a routine whose time has come. */
export type RoutineDue =
  /** It starts for this time. */
  | { readonly kind: 'start'; readonly start: PlannedStart }
  /** All that it missed is too old. */
  | { readonly kind: 'too_old' };

export interface PlannedStart {
  readonly planned: number;
  readonly isLate: boolean;
}

/**
 * The routines of a Bot that have not ended. Everybody who opens or ends one writes this row, so two at the same
 * time cannot go over {@link OPEN_ROUTINES_MAX}.
 */
export interface OpenRoutines {
  readonly bot: BotId;
  readonly routines: readonly ThreadId[];
}

/** A change of a routine. It holds for the next start. What runs goes on as it began. */
export type RoutineEdit =
  /** `null` leaves a part as it is. */
  | { readonly kind: 'change'; readonly schedule: RoutineScheduleFields | null; readonly prompt: Prompt | null }
  | { readonly kind: 'pause' }
  /** From now on. What it missed is over. */
  | { readonly kind: 'resume' }
  | { readonly kind: 'end' };

/** @throws {UnfitError} for a prompt that is blank or too long. */
export function toPrompt(value: string): Prompt {
  if (isBlankUnicode(value) || [...value].length > PROMPT_MAX_CHARS) {
    throw new UnfitError(`the prompt of a routine has 1 to ${PROMPT_MAX_CHARS} characters and is not blank`);
  }
  return value as Prompt;
}

/** The first line, as far as it fits. */
export function titleOfPrompt(prompt: Prompt): Title {
  const [line = ''] = trimUnicode(prompt).split(/\r?\n/, 1);
  return toTitle([...line].slice(0, TITLE_MAX_CHARS).join(''));
}

export function newRoutine(of: Pick<Routine, 'id' | 'bot' | 'schedule' | 'prompt' | 'authority'>, now: number): Routine {
  const { id, bot, schedule, prompt, authority } = of;
  return { id, bot, createdAt: now, lifecycle: 'active', schedule, prompt, authority, next: nextRoutineOccurrence(schedule, now), last: null };
}

/** What to do with the routine now. `null` when its time has not come. */
export function routineDue(routine: Routine, now: number): RoutineDue | null {
  if (routine.next === null || routine.next > now) return null;
  const planned = latestMissed(routine.schedule, routine.next, now);
  return planned === null ? { kind: 'too_old' } : { kind: 'start', start: { planned, isLate: now - planned > LATE_MS } };
}

/**
 * The routine after its time has come. What passed is over, and `became` says what it did. `passed` is `null` when
 * it started nothing, because all that it missed is too old.
 */
export function routinePassed(
  routine: Routine, passed: { readonly start: PlannedStart; readonly became: BecameOfStart } | null, now: number,
): Routine {
  const last = passed ? { planned: passed.start.planned, became: passed.became } : routine.last;
  return { ...routine, last, next: nextAfter(routine.schedule, last, now) };
}

/** The same when its thread took no turn. */
export function routineRefused(routine: Routine, start: PlannedStart, why: Refusal, now: number): Routine {
  const next = routinePassed(routine, { start, became: { kind: 'nothing', why: refusalText(why) } }, now);
  // Such a Bot never comes back.
  return why === 'bot_archived' ? { ...next, lifecycle: 'ended', next: null } : next;
}

/**
 * The routine after a change. `authority` is that of whoever changes it. The same object when nothing changes.
 *
 * @throws {Refused} `routine_ended`.
 */
export function editRoutine(routine: Routine, edit: RoutineEdit, authority: Authority, now: number): Routine {
  if (routine.lifecycle === 'ended') {
    if (edit.kind === 'end') return routine;
    throw new Refused('routine_ended');
  }
  switch (edit.kind) {
    case 'change': {
      const prompt = edit.prompt ?? routine.prompt;
      const schedule = edit.schedule ?? routine.schedule;
      const isSameSchedule = canonical(schedule) === canonical(routine.schedule);
      if (isSameSchedule && prompt === routine.prompt) return routine;
      const changed: Routine = { ...routine, prompt, schedule, authority: lowerAuthority(routine.authority, authority) };
      return isSameSchedule ? changed : replan(routine, changed, now);
    }
    case 'pause': return routine.lifecycle === 'paused' ? routine : replan(routine, { ...routine, lifecycle: 'paused' }, now);
    case 'resume': return routine.lifecycle === 'active' ? routine : replan(routine, { ...routine, lifecycle: 'active' }, now);
    case 'end': return replan(routine, { ...routine, lifecycle: 'ended' }, now);
  }
}

export function noRoutines(bot: BotId): OpenRoutines {
  return { bot, routines: [] };
}

/** With one more. `null` when there is no room. */
export function withRoutine(open: OpenRoutines, id: ThreadId): OpenRoutines | null {
  return open.routines.length < OPEN_ROUTINES_MAX ? { ...open, routines: [...open.routines, id] } : null;
}

export function withoutRoutine(open: OpenRoutines, id: ThreadId): OpenRoutines {
  return { ...open, routines: open.routines.filter(other => other !== id) };
}

/** Plans the next start anew after `before` got other times or another lifecycle. */
function replan(before: Routine, changed: Routine, now: number): Routine {
  const due = routineDue(before, now);
  // It does not start any more, and the owner can see that.
  const last: PassedStart | null = due?.kind === 'start'
    ? { planned: due.start.planned, became: { kind: 'nothing', why: 'it was changed before it could start' } }
    : changed.last;
  return { ...changed, last, next: changed.lifecycle === 'active' ? nextAfter(changed.schedule, last, now) : null };
}

/** The next time. One that has passed never comes again, also when this clock is slow. */
function nextAfter(schedule: RoutineScheduleFields, last: PassedStart | null, now: number): number | null {
  return nextRoutineOccurrence(schedule, last ? Math.max(now, last.planned) : now);
}

/** The latest time from `next` to `now`, when it is not too old. */
function latestMissed(schedule: RoutineScheduleFields, next: number, now: number): number | null {
  const oldest = now - MISSED_MS;
  let time = next >= oldest ? next : nextRoutineOccurrence(schedule, oldest - 1);
  let latest: number | null = null;
  while (time !== null && time <= now) {
    latest = time;
    time = nextRoutineOccurrence(schedule, time);
  }
  return latest;
}
