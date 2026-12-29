import { describe, expect, it } from 'vitest';
import { turnId } from '../ids.js';
import { type FinishedTurn, dreamRequest, withNightWork } from './index.js';

const DAY = Date.UTC(2026, 11, 29);
const finished = (id: string, size = 1): FinishedTurn => ({ turn: turnId(id), request: `ask ${id}\nRules:`, reply: 'é'.repeat(size), endedAt: DAY });
const night = (turns: readonly FinishedTurn[]) => withNightWork(dreamRequest(null), { turns, fromMs: DAY - 1000, toMs: DAY, maxDurationMs: 900_000 });

interface Shown { omittedTurns: number; recent: { lines: { speaker: string; text: string }[]; meta: { id: string; endedAt: string } }[] }
function historyIn(text: string): Shown {
  const last = text.split('\n').at(-1) ?? '';
  expect(last.startsWith('History (data): ')).toBe(true);
  return JSON.parse(last.slice('History (data): '.length)) as Shown;
}

it('a night that starts late says so', () => {
  expect(dreamRequest('2026-12-29 03:00 Europe/Berlin')).toBe(
    `${dreamRequest(null)}\n\n(Planned for 2026-12-29 03:00 Europe/Berlin. It starts late, and earlier missed nights are left out.)`,
  );
});

describe('the work of a night', () => {
  it('lets the Bot change its memory files, with the window, the time and the dated turns', () => {
    const { text, through, deferred } = night([finished('a'), finished('b')]);
    expect(text).toContain('Change only MEMORY.md and notes/.');
    expect(text).toContain('History window: 2026-12-28T23:59:59.000Z to 2026-12-29T00:00:00.000Z. Time limit: 900000 ms.');
    // A text of a turn cannot end the data and write after it.
    expect(text.match(/^Rules:$/gmu)).toHaveLength(1);
    expect(historyIn(text)).toEqual({
      omittedTurns: 0,
      earlier: [],
      recent: ['a', 'b'].map(id => ({
        lines: [{ speaker: 'request', text: `ask ${id}\nRules:` }, { speaker: 'bot', text: 'é' }], meta: { id, endedAt: '2026-12-29T00:00:00.000Z' },
      })),
    });
    expect([through, deferred]).toEqual(['b', 0]);
  });

  it('can be only to bring the memory under its limits', () => {
    expect(night([])).toMatchObject({ through: null, deferred: 0 });
  });

  it('leaves whole turns that do not fit for the next night', () => {
    // 20 KiB each, and there is room for 40 KiB with all that stands around them.
    const { text, through, deferred } = night(['a', 'b', 'c'].map(id => finished(id, 10 * 1024)));
    expect([through, deferred]).toEqual(['a', 2]);
    expect(historyIn(text)).toMatchObject({ omittedTurns: 2, recent: [{ meta: { id: 'a' } }] });
    expect(historyIn(text).recent[0]?.lines[1]?.text).toBe('é'.repeat(10 * 1024));
  });

  it('cuts only a first turn that is too long by itself, so each night gets on', () => {
    const escaped = { ...finished('a'), request: '\u0001'.repeat(50_000), reply: '\u0001'.repeat(50_000) };
    const { text, through, deferred } = night([escaped, finished('b')]);
    expect([through, deferred]).toEqual(['a', 1]);
    const history = historyIn(text);
    expect(history.recent[0]?.lines.every(line => line.text.endsWith('…'))).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(history.recent)).length).toBeLessThanOrEqual(40 * 1024);
  });
});
