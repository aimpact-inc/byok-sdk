import { expect, it } from 'vitest';
import { botId, threadId, turnId } from '../ids.js';
import type { Bot } from './bot.js';
import {
  type Dream, type DreamOccurrence, type Nightly, disableDream, dreamCursor, dreamDue, dreamKey, dreamPassed, dreamRecord, enableDream,
  nextDreamAt, noDream,
} from './dream.js';
import type { Ending } from './turn.js';

const bot: Bot = { id: botId('bot'), main: threadId('main'), standing: 'active', mode: 'auto', stoppedAt: null };
const utc: Nightly = { hour: 3, minute: 0, tz: 'UTC' };
const at = (time: string) => Date.parse(time);
const NIGHT = at('2026-01-01T03:00Z');

function dreaming(schedule: Nightly, now: string): Dream {
  return enableDream(noDream(bot.id), bot, schedule, at(now));
}

/** Starts the dream that is due. */
function slept(dream: Dream, now: number): Dream {
  const due = dreamDue(dream, now);
  if (due?.kind !== 'start') throw new Error('no dream starts');
  return dreamPassed(dream, { start: due.start, became: { kind: 'turn', turn: turnId('t'), isLate: due.start.isLate } }, now);
}

it.each([
  ['a minute after its time', '2026-01-01T03:01:00Z', { kind: 'start', start: { night: '2026-01-01', planned: NIGHT, isLate: false } }],
  ['later than a minute', '2026-01-01T03:01:01Z', { kind: 'start', start: { night: '2026-01-01', planned: NIGHT, isLate: true } }],
  ['12 hours after its time', '2026-01-01T15:00:00Z', { kind: 'start', start: { night: '2026-01-01', planned: NIGHT, isLate: true } }],
  ['later than 12 hours', '2026-01-01T15:00:01Z', { kind: 'skip' }],
])('a Host that comes back %s', (_, now, due) => {
  expect(dreamDue(dreaming(utc, '2026-01-01T00:00Z'), at(now))).toEqual(due);
});

it('starts no second dream in a night that is the same in another zone', () => {
  const dream = slept(dreaming(utc, '2026-01-01T00:00Z'), NIGHT);
  // The dream was at 19:00 of December 31 there, and it is 19:05 now.
  const moved = enableDream(dream, bot, { hour: 20, minute: 0, tz: 'America/Los_Angeles' }, at('2026-01-01T03:05Z'));
  expect(nextDreamAt(moved)).toBe(at('2026-01-02T04:00Z'));
});

it('starts no second dream when the clock of the Host goes back', () => {
  const dream = slept(dreaming(utc, '2026-01-01T00:00Z'), NIGHT);
  const again = enableDream(disableDream(dream), bot, { ...utc, hour: 2 }, at('2026-01-01T00:00Z'));
  expect(nextDreamAt(again)).toBe(at('2026-01-02T02:00Z'));
});

it.each([
  // 02:30 does not exist on March 8, so it is 03:30.
  ['skip its time', { hour: 2, minute: 30 }, '2026-03-08T05:00Z', '2026-03-08T07:30Z', '2026-03-09T06:30Z'],
  // 01:30 comes twice on November 1.
  ['repeat its time', { hour: 1, minute: 30 }, '2026-11-01T04:00Z', '2026-11-01T05:30Z', '2026-11-02T06:30Z'],
])('dreams once in a night in which the clocks %s', (_, time, now, first, second) => {
  const dream = dreaming({ ...time, tz: 'America/New_York' }, now);
  expect(nextDreamAt(dream)).toBe(at(first));
  expect(nextDreamAt(slept(dream, at(first)))).toBe(at(second));
});

it('leaves out a missed night right before the next one, also after a day of 25 hours', () => {
  const dream = dreaming({ ...utc, tz: 'America/New_York' }, '2026-10-31T04:00Z');
  const now = at('2026-11-01T07:30Z');
  expect(dreamDue(dream, now)).toEqual({ kind: 'skip' });
  expect(nextDreamAt(dreamPassed(dream, null, now))).toBe(at('2026-11-01T08:00Z'));
});

it('does not mix up the id of a Bot and a zone', () => {
  const key = dreamKey(bot.id, { ...utc, tz: 'Etc/GMT' }, '2026-01-01');
  expect(key).toBe('dream/"bot"/Etc/GMT/2026-01-01');
  expect(dreamKey(botId('bot/Etc'), { ...utc, tz: 'GMT' }, '2026-01-01')).not.toBe(key);
});

const occurrence: DreamOccurrence = {
  bot: bot.id,
  turn: turnId('dream'),
  planned: NIGHT,
  key: 'night',
  at: NIGHT,
  skipped: null,
  offered: { template: 'default', fallback: true, deferred: 2, after: turnId('previous'), through: turnId('covered') },
  report: null,
};

it.each<[string, Ending, string | null]>([
  ['succeeded', { kind: 'succeeded', note: null }, null],
  ['cancelled', { kind: 'cancelled' }, null],
  ['superseded', { kind: 'superseded' }, 'superseded'],
  ['declined', { kind: 'failed', failure: { kind: 'declined' } }, null],
  ['expired', { kind: 'failed', failure: { kind: 'expired' } }, null],
  ['failed', { kind: 'failed', failure: { kind: 'quota', quota: { resetsAt: null, scope: null } } }, null],
  ['failed', { kind: 'failed', failure: { kind: 'no_result' } }, null],
  ['failed', { kind: 'failed', failure: { kind: 'run', class: 'unknown', reason: null } }, null],
])('records a dream as %s after %j, and only success moves the history', (outcome, ending, reason) => {
  const end = { turn: occurrence.turn, at: NIGHT + 1, ending, claimed: false, refused: [], memoryChanged: [] };
  expect(dreamRecord(occurrence, end)).toEqual({
    occurrenceKey: 'night', at: NIGHT, outcome, reason, template: 'default', fallback: true, deferredTurns: 2, report: null,
  });
  expect(dreamCursor(occurrence, end)).toBe(outcome === 'succeeded' ? 'covered' : 'previous');
});

it('records a night without new turns as skipped, and a dream that runs not at all', () => {
  const skipped = dreamRecord({ ...occurrence, offered: null, skipped: 'no_new_turns' }, null);
  expect(skipped).toMatchObject({ outcome: 'skipped', reason: 'no_new_turns', template: null, deferredTurns: null });
  expect(dreamRecord(occurrence, null)).toBeNull();
});
