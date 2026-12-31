import { describe, expect, it } from 'vitest';
import { Schedule, ScheduleUnfitError } from '../schedule.js';

const at = (text: string) => BigInt(Date.parse(text));

describe('Schedule', () => {
  it('comes next at its local time, also when the clocks skip it, and reads back what was stored', () => {
    const schedule = Schedule.of({ minute: 30, hour: 2, tz: 'America/New_York' });
    const stored = Schedule.of(JSON.parse(JSON.stringify(schedule)));
    const first = stored.next(at('2026-03-07T17:00:00Z'));
    expect(first).toBe(at('2026-03-08T07:30:00Z'));
    expect(stored.next(first!)).toBe(at('2026-03-09T06:30:00Z'));
    expect(stored.local(first!)).toBe('2026-03-08 03:30 America/New_York');
    expect(Schedule.of({ minute: 5, hour: 0, tz: 'Asia/Shanghai' }).local(at('2026-01-01T16:05:00Z'))).toBe('2026-01-02 00:05 Asia/Shanghai');
  });

  it('refuses what is no schedule', () => {
    expect(() => Schedule.of({ minute: 60, hour: 2, tz: 'UTC' })).toThrow(ScheduleUnfitError);
    expect(() => Schedule.of({ minute: 0, hour: 9, dayOfMonth: 29, month: 2, tz: 'UTC' })).toThrow(ScheduleUnfitError);
    for (const tz of ['Etc/Unknown', 'Factory', 'factory']) {
      expect(() => Schedule.of({ minute: 0, hour: 9, tz })).toThrow(ScheduleUnfitError);
    }
  });

  it('returns null from next and unknown time from local outside the calendar range', () => {
    const schedule = Schedule.of({ minute: 0, hour: 9, tz: 'UTC' });
    const max = 8_640_000_000_000_000n;
    expect(schedule.next(-1n)).toBeNull();
    expect(schedule.next(max)).toBeNull();
    expect(schedule.next(max + 1n)).toBeNull();
    expect(schedule.next(0n)).toBe(BigInt(Date.UTC(1970, 0, 1, 9, 0)));
    expect(schedule.local(-1n)).toBe('an unknown time');
    expect(schedule.local(max + 1n)).toBe('an unknown time');
  });
});
