import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { checkRoutineSchedule, nextRoutineOccurrence } from '@byok-sdk/wire/internal';

const MAX_DATE_MS = 8_640_000_000_000_000n;

/** Why something is no schedule. The message tells whoever wrote it what to change. */
export class ScheduleUnfitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleUnfitError';
  }
}

/** When something that repeats comes due: one local time on some days, in one time zone. */
export class Schedule {
  readonly #zone: Intl.DateTimeFormat;

  private constructor(readonly fields: RoutineScheduleFields) {
    this.#zone = new Intl.DateTimeFormat('en-US', {
      timeZone: fields.tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  /** A schedule as a person or a model writes it. Without a day it is every day. */
  static of(fields: RoutineScheduleFields): Schedule {
    const check = checkRoutineSchedule(fields);
    if (!check.ok) throw new ScheduleUnfitError(check.message);
    return new Schedule(structuredClone(fields));
  }

  /**
   * The first time after `now`, both in milliseconds since 1970. A local time that the clocks skip comes
   * later by as much as they skip, and one that they repeat counts once, the first time. Returns `null`
   * only outside the calendar range.
   */
  next(now: bigint): bigint | null {
    if (now < 0n || now > MAX_DATE_MS) return null;
    const next = nextRoutineOccurrence(this.fields, Number(now));
    return next === null ? null : BigInt(next);
  }

  /** A time as a person in the zone of the schedule reads it. */
  local(at: bigint): string {
    if (at < 0n || at > MAX_DATE_MS) return 'an unknown time';
    try {
      const parts = Object.fromEntries(this.#zone.formatToParts(Number(at)).map(({ type, value }) => [type, value]));
      return `${parts['year']}-${parts['month']}-${parts['day']} ${parts['hour']}:${parts['minute']} ${this.fields.tz}`;
    } catch (error) {
      if (error instanceof RangeError) return 'an unknown time';
      throw error;
    }
  }

  /** What is stored. {@link of} reads it back. */
  toJSON(): RoutineScheduleFields {
    return this.fields;
  }
}
