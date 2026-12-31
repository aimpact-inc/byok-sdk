import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { expect, it } from 'vitest';
import { botId, threadId, turnId } from '../ids.js';
import {
  type PlannedStart, type Routine, type RoutineEdit, editRoutine, newRoutine, routineDue, routinePassed, routineRefused, titleOfPrompt, toPrompt,
} from './routine.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-01-01T00:00:00Z');
/** The first start of `daily`. */
const FIRST = NOW + 12 * HOUR;
const daily: RoutineScheduleFields = { minute: 0, hour: 12, tz: 'UTC' };

function plan(schedule: RoutineScheduleFields, now = NOW): Routine {
  return newRoutine({ id: threadId('r'), bot: botId('bot'), schedule, prompt: toPrompt('Daily report\nShort.'), authority: 'owner' }, now);
}

/** The start that is due, and the routine after it made a turn. */
function start(routine: Routine, now: number): { start: PlannedStart; after: Routine } {
  const due = routineDue(routine, now);
  if (due?.kind !== 'start') throw new Error(`nothing starts: ${JSON.stringify(due)}`);
  const became = { kind: 'turn', turn: turnId('t'), isLate: due.start.isLate } as const;
  return { start: due.start, after: routinePassed(routine, { start: due.start, became }, now) };
}

const change = (part: Partial<Extract<RoutineEdit, { kind: 'change' }>>): RoutineEdit => ({ kind: 'change', schedule: null, prompt: null, ...part });

it('starts at its time, and says from one minute on that it is late', () => {
  const routine = plan(daily);
  expect(routine.next).toBe(FIRST);
  expect(routineDue(routine, FIRST - 1)).toBeNull();
  expect(start(routine, FIRST).start).toEqual({ planned: FIRST, isLate: false });
  expect(start(routine, FIRST + 60_000).start.isLate).toBe(false);
  expect(start(routine, FIRST + 60_001).start.isLate).toBe(true);
  expect(start(routine, FIRST).after.next).toBe(FIRST + DAY);
});

it('makes up for the latest missed time only', () => {
  const back = start(plan(daily), FIRST + 30 * DAY + HOUR);
  expect(back.start).toEqual({ planned: FIRST + 30 * DAY, isLate: true });
  expect(back.after.next).toBe(FIRST + 31 * DAY);
});

it('makes up for nothing that is older than seven days', () => {
  const monthly = plan({ minute: 0, hour: 12, dayOfMonth: 1, tz: 'UTC' }, FIRST);
  const february = Date.parse('2026-02-01T12:00:00Z');
  expect(monthly.next).toBe(february);
  expect(start(monthly, february + 7 * DAY).start.planned).toBe(february);
  const later = february + 7 * DAY + 1;
  expect(routineDue(monthly, later)).toEqual({ kind: 'too_old' });
  expect(routinePassed(monthly, null, later)).toEqual({ ...monthly, next: Date.parse('2026-03-01T12:00:00Z') });
});

it.each([
  // 2:30 does not exist on 29 March, and comes an hour later.
  ['skip', '2026-03-27T12:00:00Z', '2026-03-29T10:00:00Z', '2026-03-29T01:30:00Z', '2026-03-30T00:30:00Z'],
  // 2:30 comes twice on 25 October, at 0:30 and at 1:30 in UTC.
  ['repeat', '2026-10-23T12:00:00Z', '2026-10-25T00:30:00Z', '2026-10-25T00:30:00Z', '2026-10-26T01:30:00Z'],
])('starts once on a day on which the clocks %s its time', (_, made, now, planned, next) => {
  const night = start(plan({ minute: 30, hour: 2, tz: 'Europe/Berlin' }, Date.parse(made)), Date.parse(now));
  expect(night.start.planned).toBe(Date.parse(planned));
  expect(night.after.next).toBe(Date.parse(next));
});

it('never starts twice for one time, also when another Host has a slow clock', () => {
  const { after } = start(plan(daily), FIRST);
  expect(routinePassed(after, null, FIRST - HOUR).next).toBe(FIRST + DAY);
  expect(editRoutine(after, change({ schedule: { ...daily, minute: 0, tz: 'Etc/UTC' } }), 'owner', FIRST - HOUR).next).toBe(FIRST + DAY);
});

it('says why it started nothing, and ends with its Bot', () => {
  const planned = { planned: FIRST, isLate: false };
  const paused = routineRefused(plan(daily), planned, 'bot_suspended', FIRST);
  expect(paused).toMatchObject({ lifecycle: 'active', next: FIRST + DAY, last: { planned: FIRST, became: { kind: 'nothing', why: 'the Bot is suspended' } } });
  expect(routineRefused(paused, planned, 'bot_archived', FIRST)).toMatchObject({ lifecycle: 'ended', next: null });
});

it('takes new words for the next start, and new times from now on', () => {
  const routine = plan(daily);
  const prompt = toPrompt('Version 2');
  expect(editRoutine(routine, change({ prompt }), 'owner', FIRST)).toEqual({ ...routine, prompt });
  const evening = editRoutine(routine, change({ schedule: { ...daily, hour: 20 } }), 'owner', FIRST + 1);
  expect(evening.next).toBe(FIRST + 8 * HOUR);
  expect(evening.last).toEqual({ planned: FIRST, became: { kind: 'nothing', why: 'it was changed before it could start' } });
});

it('has the lowest authority of all who wrote it', () => {
  const routine = plan(daily);
  const edited = editRoutine(routine, change({ prompt: toPrompt('Else') }), 'bot', NOW);
  expect(edited.authority).toBe('bot');
  // The owner changes one part, and the other stays in the words of the Bot.
  expect(editRoutine(edited, change({ schedule: { ...daily, hour: 13 } }), 'owner', NOW).authority).toBe('bot');
  expect(editRoutine(routine, change({ prompt: routine.prompt, schedule: { ...daily } }), 'bot', NOW)).toBe(routine);
});

it('makes up for nothing after a pause', () => {
  const paused = editRoutine(plan(daily), { kind: 'pause' }, 'owner', NOW);
  expect(paused.next).toBeNull();
  const moved = editRoutine(paused, change({ schedule: { ...daily, hour: 13 } }), 'owner', NOW);
  expect(moved).toMatchObject({ lifecycle: 'paused', next: null });
  const back = FIRST + 3 * DAY + HOUR;
  expect(editRoutine(paused, { kind: 'resume' }, 'owner', back)).toMatchObject({ lifecycle: 'active', last: null, next: FIRST + 4 * DAY });
});

it('stays ended', () => {
  const ended = editRoutine(plan(daily), { kind: 'end' }, 'owner', NOW);
  expect(ended).toMatchObject({ lifecycle: 'ended', next: null });
  expect(editRoutine(ended, { kind: 'end' }, 'owner', NOW)).toBe(ended);
  expect(() => editRoutine(ended, { kind: 'resume' }, 'owner', NOW)).toThrow('the routine has ended');
});

it('has a prompt of 1 to 500 characters, whose first line names the thread', () => {
  for (const text of ['', ' \n', '\u0085', 'x'.repeat(501)]) expect(() => toPrompt(text)).toThrow('1 to 500 characters');
  // Unicode White_Space excludes U+FEFF (BOM), matching Rust char::is_whitespace.
  expect(titleOfPrompt(toPrompt('\uFEFF'))).toBe('\uFEFF');
  const long = '😀'.repeat(500);
  expect(titleOfPrompt(toPrompt(long))).toBe('😀'.repeat(80));
  expect(titleOfPrompt(toPrompt('\n\u0085 Daily report\r\nShort.'))).toBe('Daily report');
});
