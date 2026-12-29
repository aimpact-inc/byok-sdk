import { type RoutineScheduleFields, checkRoutineSchedule, nextRoutineOccurrence } from '@byok-sdk/wire';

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
   * later by as much as they skip, and one that they repeat counts once, the first time. It throws a
   * `RangeError` for a time before 2000 or after 2199.
   */
  next(now: bigint): bigint {
    const next = nextRoutineOccurrence(this.fields, Number(now));
    // A year has every day that a schedule can name, and the days of 368 days are searched.
    if (next === null) throw new RangeError('no time was found for the schedule');
    return BigInt(next);
  }

  /** A time as a person in the zone of the schedule reads it. It throws a `RangeError` for a time that no `Date` has. */
  local(at: bigint): string {
    const parts = Object.fromEntries(this.#zone.formatToParts(Number(at)).map(({ type, value }) => [type, value]));
    return `${parts['year']}-${parts['month']}-${parts['day']} ${parts['hour']}:${parts['minute']} ${this.fields.tz}`;
  }

  /** What is stored. {@link of} reads it back. */
  toJSON(): RoutineScheduleFields {
    return this.fields;
  }
}
