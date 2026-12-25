import type { WatchCondition, WatchCooldown } from '../contract.js';

/**
 * ADR-059 D2 condition vectors (§4 acceptance: edge triggering, `crosses`
 * needs the other side first, `sustain`, `cooldown`, the `pctMove` day base).
 * Each step is one successful reading at `minute` minutes after the start;
 * `date` is the watch's local trading date for `pctMove`/`day`; `hit` is the
 * expected hit of that reading, or null.
 */
export interface ConditionVector {
  readonly name: string;
  readonly condition: WatchCondition;
  readonly sustain: number;
  readonly cooldown: WatchCooldown;
  readonly steps: ReadonlyArray<{
    readonly minute: number;
    readonly value: number;
    readonly date?: string;
    readonly hit: { readonly value: number; readonly previous: number | null } | null;
  }>;
}

export const conditionVectors: readonly ConditionVector[] = [
  {
    name: 'lt fires once on entry, even at creation, and re-arms after sustain false checks',
    condition: { op: 'lt', value: 100 }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 99, hit: { value: 99, previous: null } },
      { minute: 1, value: 98, hit: null },
      { minute: 2, value: 101, hit: null },
      { minute: 20, value: 97, hit: { value: 97, previous: 101 } },
    ],
  },
  {
    name: 'lte and gte include the threshold',
    condition: { op: 'gte', value: 10 }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 9.99, hit: null },
      { minute: 1, value: 10, hit: { value: 10, previous: 9.99 } },
    ],
  },
  {
    name: 'lte includes the threshold',
    condition: { op: 'lte', value: 10 }, sustain: 1, cooldown: '15m',
    steps: [{ minute: 0, value: 10, hit: { value: 10, previous: null } }],
  },
  {
    name: 'sustain counts consecutive checks for both the hit and the re-arm',
    condition: { op: 'gt', value: 10 }, sustain: 2, cooldown: '15m',
    steps: [
      { minute: 0, value: 11, hit: null },
      { minute: 20, value: 9, hit: null },
      { minute: 40, value: 11, hit: null },
      { minute: 60, value: 12, hit: { value: 12, previous: 11 } },
      { minute: 80, value: 13, hit: null },
      { minute: 100, value: 9, hit: null },
      { minute: 120, value: 11, hit: null },
      { minute: 140, value: 9, hit: null },
      { minute: 160, value: 9, hit: null },
      { minute: 180, value: 11, hit: null },
      { minute: 200, value: 11, hit: { value: 11, previous: 11 } },
    ],
  },
  {
    name: 'crosses down does not fire for a value already below at creation',
    condition: { op: 'crosses', value: 380, direction: 'down' }, sustain: 1, cooldown: '2h',
    steps: [
      { minute: 0, value: 370, hit: null },
      { minute: 5, value: 375, hit: null },
      { minute: 10, value: 385, hit: null },
      { minute: 15, value: 379, hit: { value: 379, previous: 385 } },
      { minute: 20, value: 378, hit: null },
    ],
  },
  {
    name: 'crosses down with sustain 2 needs two checks on each side',
    condition: { op: 'crosses', value: 380, direction: 'down' }, sustain: 2, cooldown: '15m',
    steps: [
      { minute: 0, value: 385, hit: null },
      { minute: 5, value: 379, hit: null },
      { minute: 10, value: 386, hit: null },
      { minute: 15, value: 387, hit: null },
      { minute: 20, value: 379, hit: null },
      { minute: 25, value: 378, hit: { value: 378, previous: 379 } },
    ],
  },
  {
    name: 'crosses counts the threshold itself as the other side',
    condition: { op: 'crosses', value: 380, direction: 'down' }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 380, hit: null },
      { minute: 5, value: 379.5, hit: { value: 379.5, previous: 380 } },
    ],
  },
  {
    name: 'crosses up mirrors crosses down',
    condition: { op: 'crosses', value: 380, direction: 'up' }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 390, hit: null },
      { minute: 5, value: 370, hit: null },
      { minute: 10, value: 381, hit: { value: 381, previous: 370 } },
    ],
  },
  {
    name: 'a hit held back by the cooldown stays armed and fires at the first true check after it',
    condition: { op: 'lt', value: 100 }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 99, hit: { value: 99, previous: null } },
      { minute: 1, value: 101, hit: null },
      { minute: 2, value: 99, hit: null },
      { minute: 10, value: 98, hit: null },
      { minute: 15, value: 97, hit: { value: 97, previous: 98 } },
    ],
  },
  {
    name: 'changes compares with the previous check and never fires on the first',
    condition: { op: 'changes', minDelta: 5 }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 100, hit: null },
      { minute: 1, value: 103, hit: null },
      { minute: 2, value: 109, hit: { value: 109, previous: 103 } },
      { minute: 3, value: 120, hit: null },
      { minute: 4, value: 121, hit: null },
      { minute: 30, value: 130, hit: { value: 130, previous: 121 } },
    ],
  },
  {
    name: 'pctMove check compares with the previous check',
    condition: { op: 'pctMove', pct: 2, window: 'check' }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 100, hit: null },
      { minute: 1, value: 101, hit: null },
      { minute: 2, value: 103.1, hit: { value: 103.1, previous: 101 } },
    ],
  },
  {
    name: 'pctMove day measures from the first reading of the trading date and re-bases on a new date',
    condition: { op: 'pctMove', pct: 5, window: 'day' }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, date: '2026-12-24', value: 100, hit: null },
      { minute: 5, date: '2026-12-24', value: 104, hit: null },
      { minute: 10, date: '2026-12-24', value: 105, hit: { value: 105, previous: 104 } },
      { minute: 1440, date: '2026-12-28', value: 200, hit: null },
      { minute: 1445, date: '2026-12-28', value: 196, hit: null },
      { minute: 1450, date: '2026-12-28', value: 189, hit: { value: 189, previous: 196 } },
    ],
  },
  {
    name: 'pctMove never fires against a zero base',
    condition: { op: 'pctMove', pct: 1, window: 'check' }, sustain: 1, cooldown: '15m',
    steps: [
      { minute: 0, value: 0, hit: null },
      { minute: 1, value: 5, hit: null },
      { minute: 2, value: 10, hit: { value: 10, previous: 5 } },
    ],
  },
];
