/** ISO 8601 order, Monday first. */
export const ROUTINE_DAYS_OF_WEEK = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const);
export type RoutineDayOfWeek = (typeof ROUTINE_DAYS_OF_WEEK)[number];

/**
 * One local time per matching day. No daysOfWeek and no dayOfMonth: every
 * day. daysOfWeek: those weekdays only, each at most once. dayOfMonth: that
 * day of every month, or of `month` only. daysOfWeek and dayOfMonth never
 * appear together; `month` needs `dayOfMonth`.
 */
export interface RoutineSchedule {
  readonly minute: number;
  readonly hour: number;
  readonly daysOfWeek?: readonly RoutineDayOfWeek[];
  readonly dayOfMonth?: number;
  readonly month?: number;
  readonly tz: string;
}
/**
 * 368 days: a yearly date can be 366 days plus a DST shift apart (leap year
 * in between, DST state flips). The embedded wake limit must match this value.
 */
export const ROUTINE_HORIZON_MS = 368 * 86_400_000;
/**
 * Maximum epoch ms accepted by JS `Date` and `Intl.DateTimeFormat`.
 */
export const ROUTINE_MAX_DATE_MS = 8_640_000_000_000_000;
export type RoutineScheduleIssueCode = 'schedule_invalid' | 'schedule_unreachable' | 'schedule_beyond_horizon' | 'tz_invalid';
export type RoutineScheduleCheck = { readonly ok: true } | { readonly ok: false; readonly code: RoutineScheduleIssueCode; readonly message: string };

const KEYS = new Set(['minute', 'hour', 'daysOfWeek', 'dayOfMonth', 'month', 'tz']);
/** Days in each month of a common year; February 29 is handled apart. */
const COMMON_YEAR_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const TZ_NAME = /^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/;
const DAY_MS = 86_400_000;
/** Date.getUTCDay() index (0 = Sunday) to the schedule's day name. */
const UTC_DAY_NAME: readonly RoutineDayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

interface Parsed { minute: number; hour: number; days?: Set<RoutineDayOfWeek>; dayOfMonth?: number; month?: number; tz: string }
class ScheduleError extends Error {
  readonly code: RoutineScheduleIssueCode;
  constructor(code: RoutineScheduleIssueCode, message: string) { super(message); this.code = code; }
}
const invalid = (message: string) => new ScheduleError('schedule_invalid', message);
/** {@link nextRoutineOccurrence} was given a schedule that {@link checkRoutineSchedule} refuses. */
export class RoutineScheduleError extends Error {
  readonly code = 'routine_schedule_invalid';
  constructor(message: string) { super(message); this.name = 'RoutineScheduleError'; }
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw invalid(`${name} must be an integer ${min}-${max}`);
  return value;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value!);
    formatters.set(tz, f);
  }
  return f;
}

function checkTz(tz: unknown): string {
  if (typeof tz !== 'string' || !TZ_NAME.test(tz)) throw new ScheduleError('tz_invalid', `${JSON.stringify(tz)} is not an IANA zone name`);
  try {
    // Etc/Unknown and Factory stand for no zone.
    if (/^(etc\/unknown|factory)$/i.test(tz)) throw 0;
    formatter(tz);
  } catch { throw new ScheduleError('tz_invalid', `"${tz}" is not a known IANA zone`); }
  return tz;
}

function parse(schedule: RoutineSchedule): Parsed {
  if (schedule === null || typeof schedule !== 'object' || Array.isArray(schedule)) throw invalid('schedule must be an object');
  for (const key of Object.keys(schedule)) if (!KEYS.has(key)) throw invalid(`unknown field ${key}`);
  const p: Parsed = { minute: integer(schedule.minute, 'minute', 0, 59), hour: integer(schedule.hour, 'hour', 0, 23), tz: checkTz(schedule.tz) };
  if (schedule.daysOfWeek !== undefined && schedule.dayOfMonth !== undefined) throw invalid('daysOfWeek and dayOfMonth cannot both appear');
  if (schedule.month !== undefined && schedule.dayOfMonth === undefined) throw invalid('month needs dayOfMonth');
  if (schedule.daysOfWeek !== undefined) {
    if (!Array.isArray(schedule.daysOfWeek) || schedule.daysOfWeek.length < 1 || schedule.daysOfWeek.length > 7) throw invalid('daysOfWeek must list 1-7 days');
    for (const d of schedule.daysOfWeek) if (!(ROUTINE_DAYS_OF_WEEK as readonly unknown[]).includes(d)) throw invalid(`unknown day ${JSON.stringify(d)}`);
    p.days = new Set(schedule.daysOfWeek);
    if (p.days.size !== schedule.daysOfWeek.length) throw invalid('daysOfWeek repeats a day');
  }
  if (schedule.dayOfMonth !== undefined) {
    p.dayOfMonth = integer(schedule.dayOfMonth, 'dayOfMonth', 1, 31);
    if (schedule.month !== undefined) {
      p.month = integer(schedule.month, 'month', 1, 12);
      if (p.month === 2 && p.dayOfMonth === 29) {
        throw new ScheduleError('schedule_beyond_horizon', 'February 29 exists only in leap years; the next one can be up to 8 years away, beyond the 368-day horizon');
      }
      if (p.dayOfMonth > COMMON_YEAR_DAYS[p.month - 1]!) {
        throw new ScheduleError('schedule_unreachable', `month ${p.month} has no day ${p.dayOfMonth}`);
      }
    }
  }
  return p;
}

/** Validation only. The bot-turn-outcome.v4 contract runs it on every create_routine / update_routine schedule. */
export function checkRoutineSchedule(schedule: RoutineSchedule): RoutineScheduleCheck {
  try { parse(schedule); return { ok: true }; } catch (e) {
    if (e instanceof ScheduleError) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** Local wall-clock fields of an instant, written as a UTC epoch ("local as UTC"). */
function localAsUtc(tz: string, instant: number): number {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(instant)) if (part.type !== 'literal') p[part.type] = +part.value;
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
}
const offsetAt = (tz: string, t: number) => Math.abs(t) <= ROUTINE_MAX_DATE_MS ? localAsUtc(tz, t) - Math.floor(t / 1000) * 1000 : null;
function resolve(tz: string, local: number): { instant: number; shifted: boolean } | null {
  const cur = offsetAt(tz, local);
  if (cur === null) return null;
  const before = offsetAt(tz, local - DAY_MS) ?? cur;
  const valid = [...new Set([before, cur, offsetAt(tz, local + DAY_MS) ?? cur])]
    .map(o => local - o).filter(i => offsetAt(tz, i) === local - i);
  if (valid.length) return { instant: Math.min(...valid), shifted: false };
  return Math.abs(local - before) <= ROUTINE_MAX_DATE_MS ? { instant: local - before, shifted: true } : null;
}

function matchesDate(p: Parsed, day: Date): boolean {
  if (p.days) return p.days.has(UTC_DAY_NAME[day.getUTCDay()]!);
  if (p.dayOfMonth !== undefined) return day.getUTCDate() === p.dayOfMonth && (p.month === undefined || day.getUTCMonth() + 1 === p.month);
  return true;
}

/**
 * The first occurrence strictly after `now` (epoch ms): the instant at which
 * the zone's wall clock shows the schedule's whole local minute on a matching
 * date. Null when none falls within ROUTINE_HORIZON_MS. Throws on an invalid
 * schedule.
 *
 * Scan from the local date before `now`; keep the running minimum `best` of
 * candidates after `now`; stop at the first unshifted candidate, because a
 * later local time never resolves earlier. Assumes a gap is at most one day.
 */
export function nextRoutineOccurrence(schedule: RoutineSchedule, now: number): number | null {
  let p: Parsed;
  try { p = parse(schedule); } catch (error) {
    if (error instanceof ScheduleError) throw new RoutineScheduleError(error.message);
    throw error;
  }
  if (!Number.isSafeInteger(now) || now < 0 || now > ROUTINE_MAX_DATE_MS) return null;
  const day0 = Math.floor(localAsUtc(p.tz, now) / DAY_MS) * DAY_MS;
  let best = Infinity;
  for (let k = -1; k <= 368; k += 1) {
    const ms = day0 + k * DAY_MS;
    if (Math.abs(ms) > ROUTINE_MAX_DATE_MS || !matchesDate(p, new Date(ms))) continue;
    const found = resolve(p.tz, ms + p.hour * 3_600_000 + p.minute * 60_000);
    if (!found || found.instant <= now) continue;
    best = Math.min(best, found.instant);
    if (!found.shifted) break;
  }
  return best - now <= ROUTINE_HORIZON_MS ? best : null;
}
